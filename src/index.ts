import { Hono } from "hono";
import { analysisRoutes } from "./analysis.js";
import { runScheduledBuildSync } from "./builds.js";
import { performanceReportSchema } from "./protocol/schema.js";
import routes from "./protocol/routes.json";
import {
  DAY_MS,
  MAX_REPORT_BYTES,
  RETENTION_DAYS,
  eligibleDate,
  overviewForStorage,
  summarize,
  utcDate,
  type Overview,
} from "./quality.js";

type Rate = { limit(input: { key: string }): Promise<{ success: boolean }> };
export interface Env {
  DB: D1Database;
  INGEST_ENABLED?: string;
  ADMIN_TOKEN?: string;
  INGEST_RATE?: Rate;
  GLOBAL_RATE?: Rate;
  BUILD_SYNC_ENABLED?: string;
  /** Optional dedicated read-only GitHub credential; never sent to clients. */
  BUILD_SYNC_GITHUB_TOKEN?: string;
  ASSETS?: Fetcher;
}
const schema = performanceReportSchema(new Set(routes));
const app = new Hono<{ Bindings: Env }>();
const encoder = new TextEncoder();
app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
});
app.onError((_e, c) => c.json({ error: "internal_error" }, 500));
app.notFound((c) => c.json({ error: "not_found" }, 404));
app.get("/", (c) =>
  c.json({
    name: "InsightFlare Pulse",
    protocol: 1,
    ingest: c.env.INGEST_ENABLED === "1",
  }),
);
app.get("/healthz", (c) => c.json({ ok: true }));
// Public shell contains no privileged data; all private API calls require the admin token.
app.get("/app", (c) => c.redirect("/app/", 302));
app.get("/app/", async (c) => {
  if (!c.env.ASSETS) return c.text("Dashboard not built", 503);
  const url = new URL(c.req.url);
  url.pathname = "/index.html";
  url.search = "";
  const response = await c.env.ASSETS.fetch(
    new Request(url, { method: "GET" }),
  );
  const headers = new Headers(response.headers);
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Cache-Control", "no-store");
  return new Response(response.body, { status: response.status, headers });
});
app.get("/assets/*", (c) =>
  c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.notFound(),
);

class InvalidBody extends Error {
  constructor(readonly status: 400 | 413) {
    super("invalid_body");
  }
}
async function readBody(request: Request) {
  const length = request.headers.get("Content-Length");
  if (
    length !== null &&
    (!/^\d+$/.test(length) || Number(length) > MAX_REPORT_BYTES)
  )
    throw new InvalidBody(413);
  const reader = request.body?.getReader();
  if (!reader) throw new InvalidBody(400);
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_REPORT_BYTES) {
        void reader.cancel().catch(() => {});
        throw new InvalidBody(413);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const all = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  let body: string;
  try {
    body = new TextDecoder("utf-8", { fatal: true }).decode(all);
  } catch {
    throw new InvalidBody(400);
  }
  // Bound nesting before JSON/schema recursion, ignoring braces within strings.
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const char of body) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[") {
      if (++depth > 32) throw new InvalidBody(400);
    } else if (char === "}" || char === "]") depth--;
  }
  return { body, bytes, all };
}
async function hash(data: Uint8Array<ArrayBuffer>) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
app.post("/api/v1/reports", async (c) => {
  const env = c.env;
  if (env.INGEST_ENABLED !== "1")
    return c.json({ error: "ingest_disabled" }, 503);
  const contentType = c.req
    .header("Content-Type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json")
    return c.json({ error: "unsupported_media_type" }, 415);
  if (
    c.req.header("Content-Encoding") &&
    c.req.header("Content-Encoding") !== "identity"
  )
    return c.json({ error: "unsupported_encoding" }, 415);
  // Cloudflare-supplied network identity only for ephemeral rate limiting. Never store it.
  const ip = c.req.header("CF-Connecting-IP") ?? "unknown";
  if (
    (env.GLOBAL_RATE &&
      !(await env.GLOBAL_RATE.limit({ key: "reports" })).success) ||
    (env.INGEST_RATE && !(await env.INGEST_RATE.limit({ key: ip })).success)
  ) {
    c.header("Retry-After", "60");
    return c.json({ error: "rate_limited" }, 429);
  }
  let input: Awaited<ReturnType<typeof readBody>>, decoded: unknown;
  try {
    input = await readBody(c.req.raw);
    decoded = JSON.parse(input.body);
  } catch (e) {
    return c.json(
      {
        error:
          e instanceof InvalidBody && e.status === 413
            ? "payload_too_large"
            : "invalid_body",
      },
      e instanceof InvalidBody ? e.status : 400,
    );
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) return c.json({ error: "invalid_report" }, 400);
  const report = parsed.data,
    now = Date.now();
  if (!eligibleDate(report.reportDate, now))
    return c.json({ error: "invalid_report_date" }, 400);
  const { instanceId, gitSha, version } = report.identity;
  const digest = await hash(input.all);
  try {
    // No client authentication: instance ID is merely a claimed pseudonym.
    // Save a re-encoded validated object, not arbitrary JSON text.
    const result = await env.DB.prepare(
      `INSERT INTO reports(instance_id,report_date,git_sha,app_version,received_at,receive_date,payload_hash,payload_bytes,payload_json,overview_json)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(instance_id,report_date) DO NOTHING RETURNING instance_id`,
    )
      .bind(
        instanceId,
        report.reportDate,
        gitSha,
        version,
        Math.floor(now / 1000),
        utcDate(now),
        digest,
        input.bytes,
        JSON.stringify(report),
        JSON.stringify(overviewForStorage(report)),
      )
      .first<{ instance_id: string }>();
    if (result?.instance_id === instanceId)
      return c.json({ ok: true, status: "accepted" }, 201);
    const existing = await env.DB.prepare(
      "SELECT payload_hash FROM reports WHERE instance_id=? AND report_date=?",
    )
      .bind(instanceId, report.reportDate)
      .first<{ payload_hash: string }>();
    if (existing?.payload_hash === digest)
      return c.json({ ok: true, status: "duplicate" }, 200);
    return c.json({ error: "report_conflict" }, 409);
  } catch (e) {
    if (e instanceof Error && e.message.includes("pulse_admission_budget")) {
      c.header("Retry-After", "3600");
      return c.json({ error: "admission_budget" }, 429);
    }
    return c.json({ error: "storage_unavailable" }, 503);
  }
});
app.all("/api/v1/reports", (c) => {
  c.header("Allow", "POST");
  return c.json({ error: "method_not_allowed" }, 405);
});

// No public access to raw or instance-level data. Admin API is independent of
// the intentionally unauthenticated ingestion protocol.
app.use("/api/admin/*", async (c, next) => {
  const expected = c.env.ADMIN_TOKEN;
  if (!expected || expected.length < 32)
    return c.json({ error: "admin_unavailable" }, 503);
  const supplied = c.req.header("Authorization") ?? "";
  if (supplied.length > 4096) return c.json({ error: "unauthorized" }, 401);
  const a = await hash(encoder.encode(supplied)),
    b = await hash(encoder.encode("Bearer " + expected));
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  if (diff) return c.json({ error: "unauthorized" }, 401);
  await next();
});
app.get("/api/admin/session", (c) => c.json({ ok: true }));
app.get("/api/admin/status", async (c) => {
  const day = utcDate(Date.now());
  const budget = await c.env.DB.prepare(
    "SELECT reports,new_instances,bytes FROM ingest_budgets WHERE day=?",
  )
    .bind(day)
    .first();
  return c.json({
    day,
    ingestEnabled: c.env.INGEST_ENABLED === "1",
    buildSyncEnabled: c.env.BUILD_SYNC_ENABLED === "1",
    retentionDays: RETENTION_DAYS,
    maxReportBytes: MAX_REPORT_BYTES,
    budget,
    limits: { reports: 500, newInstances: 100, bytes: 8388608 },
  });
});
app.route("/api/admin", analysisRoutes);
app.get("/api/admin/summary", async (c) => {
  const date = c.req.query("date") ?? utcDate(Date.now() - DAY_MS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)))
    return c.json({ error: "invalid_date" }, 400);
  const rows = await c.env.DB.prepare(
    "SELECT overview_json FROM reports WHERE report_date=? ORDER BY instance_id LIMIT 501",
  )
    .bind(date)
    .all<{ overview_json: string }>();
  const groups = new Map<string, Overview[]>();
  for (const row of rows.results.slice(0, 500)) {
    const items = JSON.parse(row.overview_json) as Overview[];
    const counts = new Map<string, number>();
    for (const b of items) counts.set(b.build, (counts.get(b.build) ?? 0) + 1);
    for (const b of items) {
      if (counts.get(b.build) !== 1) continue;
      const list = groups.get(b.build) ?? [];
      list.push(b);
      groups.set(b.build, list);
    }
  }
  const builds = [...groups]
    .map(([build, items]) => ({
      build,
      ...summarize(items, c.req.query("includeOutliers") === "1"),
    }))
    .sort((a, b) => b.received - a.received || a.build.localeCompare(b.build));
  return c.json({
    date,
    reportsScanned: Math.min(rows.results.length, 500),
    truncated: rows.results.length > 500,
    builds,
  });
});
app.get("/api/admin/reports", async (c) => {
  const date = c.req.query("date") ?? utcDate(Date.now() - DAY_MS);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date))
    return c.json({ error: "invalid_date" }, 400);
  const cursor = c.req.query("cursor") ?? "";
  if (cursor.length > 36) return c.json({ error: "invalid_cursor" }, 400);
  const result = await c.env.DB.prepare(
    "SELECT instance_id,report_date,app_version,git_sha,payload_bytes,received_at FROM reports WHERE report_date=? AND instance_id>? ORDER BY instance_id LIMIT 51",
  )
    .bind(date, cursor)
    .all<{ instance_id: string }>();
  const items = result.results.slice(0, 50);
  return c.json({
    items,
    nextCursor: result.results.length > 50 ? items.at(-1)?.instance_id : null,
  });
});
app.get("/api/admin/reports/:instance/:date", async (c) => {
  const { instance, date } = c.req.param();
  if (!/^[0-9a-f-]{36}$/.test(instance) || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    return c.json({ error: "invalid_id" }, 400);
  const row = await c.env.DB.prepare(
    "SELECT payload_json FROM reports WHERE instance_id=? AND report_date=?",
  )
    .bind(instance, date)
    .first<{ payload_json: string }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.body(row.payload_json, 200, { "Content-Type": "application/json" });
});
export async function cleanup(env: Env, now = Date.now()) {
  const cutoff = Math.floor((now - RETENTION_DAYS * DAY_MS) / 1000);
  await env.DB.prepare(
    "DELETE FROM reports WHERE (instance_id,report_date) IN (SELECT instance_id,report_date FROM reports WHERE received_at<? ORDER BY received_at LIMIT 500)",
  )
    .bind(cutoff)
    .run();
  await env.DB.prepare("DELETE FROM ingest_budgets WHERE day<?")
    .bind(utcDate(now - RETENTION_DAYS * DAY_MS))
    .run();
}
export default {
  fetch: app.fetch,
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(cleanup(env));
    if (env.BUILD_SYNC_ENABLED === "1") {
      ctx.waitUntil(
        runScheduledBuildSync(
          env.DB,
          controller.scheduledTime,
          fetch,
          env.BUILD_SYNC_GITHUB_TOKEN,
        ),
      );
    }
  },
};
export { app };
