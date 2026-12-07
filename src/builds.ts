const UPSTREAM = "https://api.github.com/repos/RavelloH/InsightFlare/commits";
const SHA = /^[0-9a-f]{40}$/;
export const MAX_SYNC_PAGES = 2;
export const COMMITS_PER_PAGE = 50;
export type BuildCommit = { gitSha: string; committedAt: string };

class UpstreamHttpError extends Error {
  constructor(readonly status: number) {
    super("build_index_upstream_failed");
  }
}
class SyncStageError extends Error {
  constructor(
    readonly code:
      | "upstream_fetch_failed"
      | "upstream_read_failed"
      | "upstream_timeout"
      | "database_write_failed",
  ) {
    super(code);
  }
}
function upstreamError(
  error: unknown,
  stage: "upstream_fetch_failed" | "upstream_read_failed",
) {
  return new SyncStageError(
    error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
      ? "upstream_timeout"
      : stage,
  );
}

export function decodeCommits(input: unknown): BuildCommit[] {
  if (!Array.isArray(input) || input.length > COMMITS_PER_PAGE)
    throw new Error("invalid_commit_response");
  const result: BuildCommit[] = [];
  const seen = new Set<string>();
  for (const row of input) {
    const sha = row?.sha,
      time = row?.commit?.committer?.date;
    if (
      typeof sha !== "string" ||
      !SHA.test(sha) ||
      typeof time !== "string" ||
      !Number.isFinite(Date.parse(time))
    )
      throw new Error("invalid_commit");
    if (!seen.has(sha)) {
      seen.add(sha);
      result.push({ gitSha: sha, committedAt: new Date(time).toISOString() });
    }
  }
  return result;
}
/** Fixed upstream, no request-supplied URLs or SHAs. Bounded recent main history. */
export async function syncBuildIndex(
  db: D1Database,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
  githubToken?: string,
) {
  const commits = new Map<string, BuildCommit>();
  for (let page = 1; page <= MAX_SYNC_PAGES; page++) {
    const response = await fetchImpl(
      UPSTREAM + "?sha=main&per_page=" + COMMITS_PER_PAGE + "&page=" + page,
      {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "InsightFlare-Pulse",
          "X-GitHub-Api-Version": "2022-11-28",
          ...(githubToken ? { Authorization: "Bearer " + githubToken } : {}),
        },
        // Older Workers compatibility dates only accept follow or manual.
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      },
    ).catch((error: unknown) => {
      throw upstreamError(error, "upstream_fetch_failed");
    });
    if (!response.ok) throw new UpstreamHttpError(response.status);
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > 2 * 1024 * 1024)
      throw new Error("build_index_response_too_large");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("build_index_empty_response");
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const r = await reader.read().catch((error: unknown) => {
          throw upstreamError(error, "upstream_read_failed");
        });
        if (r.done) break;
        size += r.value.byteLength;
        if (size > 2 * 1024 * 1024) {
          void reader.cancel().catch(() => {});
          throw new Error("build_index_response_too_large");
        }
        chunks.push(r.value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const parsed = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    for (const row of decodeCommits(parsed)) commits.set(row.gitSha, row);
    if (parsed.length < COMMITS_PER_PAGE) break;
  }
  const items = [...commits.values()];
  if (!items.length) throw new Error("build_index_empty");
  const statements: D1PreparedStatement[] = [];
  const stamp = Math.floor(now / 1000);
  for (let i = 0; i < items.length; i += 20) {
    const part = items.slice(i, i + 20);
    statements.push(
      db
        .prepare(
          "INSERT INTO builds(git_sha,committed_at,first_indexed_at) VALUES " +
            part.map(() => "(?,?,?)").join(",") +
            " ON CONFLICT(git_sha) DO NOTHING",
        )
        .bind(...part.flatMap((b) => [b.gitSha, b.committedAt, stamp])),
    );
  }
  statements.push(
    db
      .prepare(
        "INSERT INTO build_sync_state(id,last_success_at,observed_commits) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET last_success_at=excluded.last_success_at,observed_commits=excluded.observed_commits",
      )
      .bind(stamp, items.length),
  );
  await db.batch(statements).catch(() => {
    throw new SyncStageError("database_write_failed");
  });
  return { observed: items.length };
}
// Store only bounded diagnostic categories, never upstream text or stack traces.
function syncFailureCode(error: unknown): string {
  if (error instanceof SyncStageError) return error.code;
  if (error instanceof UpstreamHttpError)
    return Number.isInteger(error.status) &&
      error.status >= 100 &&
      error.status <= 599
      ? "upstream_http_" + error.status
      : "upstream_http_unknown";
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return "upstream_timeout";
    if (
      [
        "invalid_commit_response",
        "invalid_commit",
        "build_index_response_too_large",
        "build_index_empty_response",
        "build_index_empty",
      ].includes(error.message)
    )
      return error.message;
    if (error instanceof SyntaxError) return "invalid_json";
  }
  return "sync_failed";
}

/** At most one attempt per hourly slot, three slots per UTC day.
 * A successful run suppresses later attempts. A stale completion cannot
 * overwrite a newer attempt. No upstream errors or report data are stored.
 */
export async function runScheduledBuildSync(
  db: D1Database,
  scheduledTime: number,
  fetchImpl: typeof fetch = fetch,
  githubToken?: string,
) {
  const date = new Date(scheduledTime);
  if (!Number.isFinite(date.getTime()) || date.getUTCHours() > 2) return;
  const day = date.toISOString().slice(0, 10);
  const slot = Math.floor(scheduledTime / 3600000);
  const claim = await db
    .prepare(
      "INSERT INTO build_sync_attempt_state(id,day,last_slot,attempts,status,error_code) VALUES(1,?,?,1,'running',NULL) " +
        "ON CONFLICT(id) DO UPDATE SET day=excluded.day,last_slot=excluded.last_slot,attempts=CASE WHEN day=excluded.day THEN attempts+1 ELSE 1 END,status='running',error_code=NULL " +
        "WHERE day<excluded.day OR (day=excluded.day AND last_slot<excluded.last_slot AND attempts<3 AND status<>'success') RETURNING id",
    )
    .bind(day, slot)
    .first();
  if (!claim) return;
  let code: string | null = null;
  try {
    await syncBuildIndex(db, fetchImpl, Date.now(), githubToken);
  } catch (error) {
    code = syncFailureCode(error);
  }
  await db
    .prepare(
      "UPDATE build_sync_attempt_state SET status=?,error_code=? WHERE id=1 AND day=? AND last_slot=?",
    )
    .bind(code ? "failed" : "success", code, day, slot)
    .run();
  if (code) console.warn("pulse_build_index_sync_failed", code);
}

export function buildPrefix(value: string): string | null {
  if (SHA.test(value)) return value;
  return /\+([0-9a-f]{7,12})$/.exec(value)?.[1] ?? null;
}
export async function resolveBuild(db: D1Database, value: string) {
  const prefix = buildPrefix(value);
  if (!prefix) return { status: "unresolved", matches: [] };
  const rows = await db
    .prepare(
      "SELECT git_sha,committed_at FROM builds WHERE git_sha>=? AND git_sha<? ORDER BY git_sha LIMIT 2",
    )
    .bind(prefix, prefix + "g")
    .all<{ git_sha: string; committed_at: string }>();
  return {
    status:
      rows.results.length === 1
        ? prefix.length === 40
          ? "known_commit"
          : "unique_in_index"
        : rows.results.length > 1
          ? "ambiguous"
          : "unresolved",
    matches: rows.results,
  };
}
