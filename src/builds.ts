const UPSTREAM = "https://api.github.com/repos/RavelloH/InsightFlare/commits";
const SHA = /^[0-9a-f]{40}$/;
export const MAX_SYNC_PAGES = 2;
export const COMMITS_PER_PAGE = 50;
export type BuildCommit = { gitSha: string; committedAt: string };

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
        },
        // Older Workers compatibility dates only accept follow or manual.
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!response.ok) throw new Error("build_index_upstream_failed");
    const length = Number(response.headers.get("content-length") ?? 0);
    if (length > 2 * 1024 * 1024)
      throw new Error("build_index_response_too_large");
    const reader = response.body?.getReader();
    if (!reader) throw new Error("build_index_empty_response");
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const r = await reader.read();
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
  await db.batch(statements);
  return { observed: items.length };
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
