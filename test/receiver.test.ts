import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { app, cleanup, type Env } from "../src/index.js";
import { runScheduledBuildSync, syncBuildIndex } from "../src/builds.js";
import { summarize, type Overview } from "../src/quality.js";

const date = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const id = (i = 1) =>
  "00000000-0000-8000-8000-" + i.toString(16).padStart(12, "0");
const token = "local-test-token-not-for-production-123";
function report(i = 1) {
  return {
    schemaVersion: 1,
    reportDate: date,
    identity: { instanceId: id(i), version: "0.8.0", gitSha: "a".repeat(40) },
    overview: { status: "unavailable", builds: [] },
    routes: { status: "unavailable", items: [] },
    diagnostics: {
      status: "unavailable",
      hotspots: [],
      errors: [],
      errorSamples: [],
      slowSamples: [],
      limited: [],
    },
    durableObjects: {
      status: "ready",
      coverage: { requested: 1, observed: 1, failed: 0, complete: 1 },
      engines: { v1: 0, v2: 1 },
      metrics: { cursorLag: { observed: 1, sum: 3, max: 3 } },
    },
    scheduledTasks: {
      status: "ready",
      items: [
        {
          taskKey: "database_maintenance",
          status: "success",
          runs: 1,
          durationSum: 20,
          durationMax: 20,
        },
      ],
    },
    truncated: false,
  };
}
const dbs: DatabaseSync[] = [];
function fixture() {
  const db = new DatabaseSync(":memory:");
  dbs.push(db);
  db.exec(
    readFileSync(
      new URL("../migrations/0001_reports.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL("../migrations/0002_build_index.sql", import.meta.url),
      "utf8",
    ),
  );
  db.exec(
    readFileSync(
      new URL(
        "../migrations/0003_build_sync_attempt_state.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  let prepares = 0;
  const binding = {
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const stmt of statements) results.push(await stmt.run());
        db.exec("COMMIT");
        return results;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    prepare(sql: string) {
      prepares++;
      const stmt = db.prepare(sql);
      let args: (string | number | null)[] = [];
      const wrapped = {
        bind(...values: (string | number | null)[]) {
          args = values;
          return wrapped;
        },
        async run() {
          const r = stmt.run(...args);
          return { success: true, meta: { changes: Number(r.changes) } };
        },
        async first() {
          return stmt.get(...args) ?? null;
        },
        async all() {
          return { success: true, results: stmt.all(...args) };
        },
      };
      return wrapped;
    },
  };
  const env = {
    DB: binding as unknown as D1Database,
    INGEST_ENABLED: "1",
    ADMIN_TOKEN: token,
  };
  const send = (value: unknown = report()) =>
    app.request(
      "/api/v1/reports",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(value),
      },
      env,
    );
  const admin = (path: string, auth = true) =>
    app.request(
      path,
      { headers: auth ? { Authorization: "Bearer " + token } : {} },
      env,
    );
  return { db, env, send, admin, prepares: () => prepares };
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});
describe("public report ingestion", () => {
  it("accepts a valid report without any token, key or signature; preserves the first report", async () => {
    const { db, send } = fixture();
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(200);
    const changed = report();
    changed.durableObjects.metrics.cursorLag.sum = 4;
    expect((await send(changed)).status).toBe(409);
    expect(db.prepare("SELECT COUNT(*) AS n FROM reports").get()?.n).toBe(1);
    expect(
      db.prepare("SELECT reports,new_instances FROM ingest_budgets").get(),
    ).toMatchObject({ reports: 1, new_instances: 1 });
    expect(
      JSON.parse(
        String(
          db.prepare("SELECT payload_json FROM reports").get()?.payload_json,
        ),
      ),
    ).toEqual(report());
  });
  it("fails closed when ingest is disabled or rate limited before touching D1", async () => {
    const { env, send, prepares } = fixture();
    env.INGEST_ENABLED = "0";
    expect((await send()).status).toBe(503);
    env.INGEST_ENABLED = "1";
    const r = await app.request(
      "/api/v1/reports",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report()),
      },
      { ...env, GLOBAL_RATE: { limit: async () => ({ success: false }) } },
    );
    expect(r.status).toBe(429);
    expect(prepares()).toBe(0);
  });
  it("rejects unexpected fields, invalid dates and arbitrary route/metric strings before D1", async () => {
    const { send, prepares } = fixture();
    expect(
      (await send({ ...report(), domain: "private.example" })).status,
    ).toBe(400);
    expect((await send({ ...report(), reportDate: "2026-02-30" })).status).toBe(
      400,
    );
    expect((await send({ ...report(), reportDate: "2000-01-01" })).status).toBe(
      400,
    );
    const r = report();
    Object.assign(r.durableObjects.metrics, {
      "private.example": { observed: 1, sum: 1, max: 1 },
    });
    expect((await send(r)).status).toBe(400);
    expect(prepares()).toBe(0);
  });
  it("bounds both content length and streamed bodies and rejects deep JSON", async () => {
    const { env, prepares } = fixture();
    for (const [body, expected] of [
      ["x".repeat(131073), 413],
      ["[".repeat(33) + "0" + "]".repeat(33), 400],
      ["{", 400],
    ] as const) {
      const r = await app.request(
        "/api/v1/reports",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
        },
        env,
      );
      expect(r.status).toBe(expected);
    }
    expect(prepares()).toBe(0);
  });
  it("enforces atomic admission limits while duplicates remain idempotent", async () => {
    const { db, send } = fixture();
    expect((await send()).status).toBe(201);
    db.exec("UPDATE ingest_budgets SET new_instances=100");
    expect((await send(report(2))).status).toBe(429);
    expect((await send()).status).toBe(200);
    db.exec("UPDATE ingest_budgets SET reports=500");
    expect(
      (
        await send({
          ...report(),
          reportDate: new Date(Date.now() - 2 * 86400000)
            .toISOString()
            .slice(0, 10),
        })
      ).status,
    ).toBe(429);
    db.exec(
      "UPDATE ingest_budgets SET reports=1,new_instances=1,bytes=8388608",
    );
    expect((await send(report(2))).status).toBe(429);
    expect(db.prepare("SELECT COUNT(*) AS n FROM reports").get()?.n).toBe(1);
  });
  it("handles concurrent duplicates without counting extra admissions", async () => {
    const { send, db } = fixture();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => send()),
    );
    expect(responses.filter((r) => r.status === 201)).toHaveLength(1);
    expect(responses.filter((r) => r.status === 200)).toHaveLength(7);
    expect(
      db.prepare("SELECT reports FROM ingest_budgets").get()?.reports,
    ).toBe(1);
  });
  it("expires reports and budgets using receiver time", async () => {
    const { env, send, db } = fixture();
    await send();
    db.exec(
      "UPDATE reports SET received_at=1; UPDATE ingest_budgets SET day='2000-01-01';",
    );
    await cleanup(env);
    expect(db.prepare("SELECT COUNT(*) AS n FROM reports").get()?.n).toBe(0);
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM ingest_budgets").get()?.n,
    ).toBe(0);
  });
});
describe("query-time quality filtering", () => {
  const b = (p95: number, overrides: Partial<Overview> = {}): Overview => ({
    build: "0.8.0+aaaaaaaaaaaa",
    retainedSamples: 20,
    estimatedInvocations: 40,
    handlerWeight: 40,
    p50: 10,
    p95,
    p99: Math.max(200, p95),
    failureWeight: 0,
    d1RowsRead: 100,
    d1RowsWritten: 5,
    ...overrides,
  });
  it("does not distort a cohort with an extreme value, and allows inspecting all statistical outliers", () => {
    const items = [
      ...Array.from({ length: 10 }, () => b(100)),
      b(10000),
      b(100, { retainedSamples: 1 }),
      b(100, { p50: 200 }),
    ];
    expect(summarize(items)).toMatchObject({
      received: 13,
      eligible: 11,
      included: 10,
      statisticalOutliers: 1,
      medianReportP95Ms: 100,
      excludedReasons: { insufficient_samples: 1, inconsistent_percentiles: 1 },
    });
    expect(summarize(items, true)).toMatchObject({
      included: 11,
      statisticalOutliers: 1,
    });
  });
  it("does not flag statistical outliers in a tiny cohort", () => {
    expect(summarize([b(100), b(10000)])).toMatchObject({
      included: 2,
      statisticalOutliers: 0,
    });
  });
  it("protects admin reports and permits bounded inspection with admin token", async () => {
    const { send, admin } = fixture();
    await send();
    expect((await admin("/api/admin/reports", false)).status).toBe(401);
    const list = (await (
      await admin("/api/admin/reports?date=" + date)
    ).json()) as { items: unknown[] };
    expect(list.items).toHaveLength(1);
    expect(
      await (await admin("/api/admin/reports/" + id() + "/" + date)).json(),
    ).toEqual(report());
    expect(
      await (await admin("/api/admin/summary?date=" + date)).json(),
    ).toMatchObject({ reportsScanned: 1, builds: [] });
  });
});

describe("analysis API", () => {
  const before = "0.8.0+aaaaaaaaaaaa",
    after = "0.8.0+bbbbbbbbbbbb";
  const older = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const route = "api:/api/private/admin/sites";
  const weighted = {
    applicable: 40,
    complete: 40,
    partial: 0,
    observed: 200,
    value: 200,
    coverage: "complete",
    lowerBound: false,
  };
  function metric(build: string, p95: number) {
    return {
      build,
      retainedSamples: 20,
      estimatedInvocations: 40,
      maxSampleInterval: 2,
      handlerWeight: 40,
      p50: 10,
      p95,
      p99: Math.max(p95, 200),
      invocationWallMs: 1000,
      workerD1Statements: 80,
      doFetchCalls: 20,
      weighted: Object.fromEntries(
        [
          "d1RowsRead",
          "d1SqlEngineMs",
          "d1ApiWallMs",
          "doFetchWallMs",
          "doSqlRowsRead",
        ].map((k) => [k, weighted]),
      ),
      d1RowsWritten: { observed: 40, applicable: 40, complete: 40, partial: 0 },
      d1Failures: 0,
      d1Retries: 0,
      failureWeight: 0,
    };
  }
  const dims = { source: "worker", trigger: "request", routeKey: route };
  function data(i: number, build: string, p95: number, day = date) {
    const r = report(i);
    const m = metric(build, p95);
    return {
      ...r,
      reportDate: day,
      overview: { status: "ready", builds: [m] },
      routes: { status: "ready", items: [{ ...dims, ...m }] },
    };
  }
  it("preserves collect and submit as distinct bounded routes through ingestion and analysis", async () => {
    const { db, env, send, admin, prepares } = fixture();
    const ready = await app.request("/healthz", {}, env);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ ok: true });

    const legacy = data(1, before, 100);
    legacy.routes.items[0]!.routeKey = "api:/collect";
    expect((await send(legacy)).status).toBe(201);

    const current = data(2, before, 120);
    current.routes.items[0]!.routeKey = "api:/collect";
    current.routes.items.push({
      ...dims,
      ...metric(before, 170),
      routeKey: "api:/submit",
    });

    for (const routeKey of [
      "private.example",
      "api:/submit?extra=1",
      "api:/users/a@example.com",
    ]) {
      const bad = data(3, before, 120);
      bad.routes.items[0]!.routeKey = routeKey;
      const statements = prepares();
      expect((await send(bad)).status).toBe(400);
      expect(prepares()).toBe(statements);
    }
    expect((await send(current)).status).toBe(201);

    const counts = db
      .prepare(
        "SELECT json_extract(j.value, '$.routeKey') AS routeKey, COUNT(*) AS reports FROM reports AS r, json_each(r.payload_json, '$.routes.items') AS j WHERE json_extract(r.payload_json, '$.routes.status') = 'ready' GROUP BY routeKey ORDER BY routeKey",
      )
      .all();
    expect(counts).toEqual([
      { routeKey: "api:/collect", reports: 2 },
      { routeKey: "api:/submit", reports: 1 },
    ]);
    const catalog = await admin("/api/admin/endpoints?date=" + date);
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      items: [
        { ...dims, routeKey: "api:/collect", build: before, reports: 2 },
        { ...dims, routeKey: "api:/submit", build: before, reports: 1 },
      ],
    });
    for (const [routeKey, included, medianReportP95Ms] of [
      ["api:/collect", 2, 110],
      ["api:/submit", 1, 170],
    ] as const) {
      const params = new URLSearchParams({
        date,
        ...dims,
        routeKey,
        build: before,
      });
      const detail = await admin("/api/admin/endpoints/detail?" + params);
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        routeKey,
        included,
        medianReportP95Ms,
      });
    }
  });

  it("keeps non-HTTP resource and failure statistics without handler latency", async () => {
    const { send, admin } = fixture();
    const r = data(1, before, 100);
    const row = {
      ...r.routes.items[0]!,
      source: "do",
      trigger: "alarm",
      routeKey: "do.alarm",
      handlerWeight: 0,
      p50: null,
      p95: null,
      p99: null,
      failureWeight: 2,
    };
    expect(
      (await send({ ...r, routes: { status: "ready", items: [row] } })).status,
    ).toBe(201);
    const detail = await admin(
      "/api/admin/endpoints/detail?" +
        new URLSearchParams({
          date,
          source: "do",
          trigger: "alarm",
          routeKey: "do.alarm",
          build: before,
        }),
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      included: 0,
      invocationEligible: 1,
      medianReportP95Ms: null,
      medianReportFailureRate: 0.05,
      resources: {
        doSqlRowsReadPerApplicableInvocation: { reports: 1, median: 5 },
      },
    });
  });

  it("lists claimed instances, loads history, and compares matched cohorts, not different populations", async () => {
    const { send, admin } = fixture();
    for (const r of [
      data(1, before, 100, older),
      data(2, before, 200, older),
      data(1, after, 50),
      data(2, after, 400),
      data(3, after, 2000),
    ]) {
      expect((await send(r)).status).toBe(201);
    }
    const result = await (
      await admin(
        "/api/admin/compare?" +
          new URLSearchParams({
            baseDate: older,
            compareDate: date,
            baseBuild: before,
            compareBuild: after,
          }),
      )
    ).json();
    expect(result).toMatchObject({
      matchedPairs: 2,
      baseReports: 2,
      compareReports: 3,
      medianPairedDeltaMs: 75,
      medianPairedDeltaPercent: 25,
      improved: 1,
      regressed: 1,
      identityVerified: false,
    });
    expect(
      await (
        await admin(
          "/api/admin/compare?" +
            new URLSearchParams({
              baseDate: older,
              compareDate: date,
              baseBuild: before,
              compareBuild: after,
              ...dims,
            }),
        )
      ).json(),
    ).toMatchObject({ matchedPairs: 2, medianPairedDeltaMs: 75, scope: dims });
    expect(await (await admin("/api/admin/instances")).json()).toMatchObject({
      items: [
        { instance_id: id(1), reports: 2 },
        { instance_id: id(2), reports: 2 },
        { instance_id: id(3), reports: 1 },
      ],
    });
    expect(
      await (await admin("/api/admin/instances/" + id(1) + "/history")).json(),
    ).toMatchObject({ items: [{ report_date: date }, { report_date: older }] });
    expect((await admin("/api/admin/instances", false)).status).toBe(401);
  });
  it("aggregates endpoints with exact dimensions and rejects duplicate entries in one report", async () => {
    const { send, admin } = fixture();
    const a = data(1, before, 100),
      b = data(2, before, 150);
    const duplicate = data(3, before, 1000);
    duplicate.routes.items.push(duplicate.routes.items[0]!);
    for (const r of [a, b, duplicate]) expect((await send(r)).status).toBe(201);
    const params = new URLSearchParams({ date, ...dims, build: before });
    expect(
      await (await admin("/api/admin/endpoints?date=" + date)).json(),
    ).toMatchObject({
      items: [{ ...dims, build: before, reports: 3 }],
      reportsScanned: 3,
    });
    expect(
      await (await admin("/api/admin/endpoints/detail?" + params)).json(),
    ).toMatchObject({
      duplicateReports: 1,
      medianReportP95Ms: 125,
      resources: {
        d1RowsReadPerApplicableInvocation: { reports: 2, median: 5 },
        d1RowsWrittenPerApplicableInvocation: { reports: 2, median: 1 },
        d1StatementsPerInvocation: { reports: 2, median: 2 },
      },
    });
    expect(
      (
        await admin(
          "/api/admin/endpoints/detail?" +
            new URLSearchParams({
              ...dims,
              build: before,
              routeKey: "private.example",
            }),
        )
      ).status,
    ).toBe(400);
  });
  it("keeps error estimates and retained fingerprint samples separate, and filters inconsistent aggregates", async () => {
    const { send, admin } = fixture();
    const r = data(1, before, 100);
    const d = { ...dims, build: before };
    const error = {
      ...d,
      code: "d1_operation_failed",
      operation: "d1.all",
      category: "database",
      resultClass: "failure",
      retainedSamples: 2,
      estimatedInvocations: 4,
      maxSampleInterval: 2,
    };
    const hotspot = {
      ...d,
      kind: "scan",
      queryId: "analytics.overview",
      variant: null,
      granularity: "provider-family",
      retainedSamples: 2,
      estimatedInvocations: 4,
      weightedValue: 500,
    };
    const diag = {
      category: "database",
      code: "d1_operation_failed",
      operation: "d1.all",
      name: "Error",
      message: "Missing database column",
      messageRedacted: true,
      stack: [{ file: "src/lib/edge/worker.ts", line: 12, column: 3 }],
      causes: [],
      context: { queryId: "analytics.overview", variant: "raw.filtered" },
      fingerprint: "0123abcd",
      count: 1,
    };
    for (const bad of [
      { ...diag, message: "no such column: a@example.com" },
      { ...diag, message: "x".repeat(97) },
      { ...diag, stack: [{ file: "/home/me/a.ts", line: 1, column: 1 }] },
      { ...diag, stack: [{ file: "src/../a.ts", line: 1, column: 1 }] },
      { ...diag, context: { host: "private.example" } },
    ])
      expect(
        (
          await send({
            ...r,
            diagnostics: {
              ...r.diagnostics,
              errorSamples: [{ ...d, diagnostic: bad }],
            },
          })
        ).status,
      ).toBe(400);
    expect(
      (
        await send({
          ...r,
          diagnostics: {
            status: "ready",
            hotspots: [hotspot],
            errors: [error],
            errorSamples: [{ ...d, diagnostic: diag }],
            slowSamples: [],
            limited: [],
          },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await send({
          ...data(2, before, 200),
          diagnostics: {
            status: "ready",
            hotspots: [{ ...hotspot, retainedSamples: 20 }],
            errors: [{ ...error, retainedSamples: 20 }],
            errorSamples: [],
            slowSamples: [],
            limited: [],
          },
        })
      ).status,
    ).toBe(201);
    expect(
      await (await admin("/api/admin/errors?date=" + date)).json(),
    ).toMatchObject({
      aggregates: [
        {
          reports: 1,
          estimatedInvocations: 4,
          medianReportEstimatedInvocations: 4,
        },
      ],
      fingerprints: [
        { reports: 1, example: { message: "Missing database column" } },
      ],
    });
    expect(
      await (await admin("/api/admin/hotspots?date=" + date)).json(),
    ).toMatchObject({
      items: [
        {
          reports: 1,
          reportedWeightedValue: 500,
          medianReportWeightedValue: 500,
        },
      ],
    });
  });
  it("stores names that it does not know, but no other text", async () => {
    const { send } = fixture();
    const withPhase = (i: number, id: string) => ({
      ...data(i, before, 100),
      diagnostics: {
        status: "ready",
        hotspots: [],
        errors: [],
        errorSamples: [],
        slowSamples: [
          {
            ...dims,
            build: before,
            code: null,
            operation: null,
            category: null,
            resultClass: "ok",
            invocationWallMs: 400,
            handlerWallMs: 350,
            httpStatus: 200,
            sampleInterval: 2,
            dominantPhase: id,
            phases: [{ id, count: 1, wallMs: 300 }],
            queries: [],
            coverage: null,
          },
        ],
        limited: [],
      },
    });
    expect((await send(withPhase(1, "dashboard.ssr.analytics"))).status).toBe(
      201,
    );
    expect((await send(withPhase(2, "a.later.version"))).status).toBe(201);
    let i = 3;
    for (const bad of ["", "two words", "a/b", "a@b.c", "<b>", "a..b"])
      expect((await send(withPhase(i++, bad))).status).toBe(400);
  });
  it("uses DO coverage to reject inconsistent snapshots", async () => {
    const { send, admin } = fixture();
    const invalid = report(2);
    invalid.durableObjects.metrics.cursorLag.sum = 99;
    expect((await send(report(1))).status).toBe(201);
    expect((await send(invalid)).status).toBe(201);
    expect(
      await (
        await admin(
          "/api/admin/durable-objects?date=" + date + "&metric=cursorLag",
        )
      ).json(),
    ).toMatchObject({
      reportSamples: 2,
      eligibleReports: 1,
      excludedReports: 1,
      medianReportMean: 3,
    });
    expect(
      await (await admin("/api/admin/durable-objects?date=" + date)).json(),
    ).toMatchObject({ metrics: ["cursorLag"] });
    expect(
      (await admin("/api/admin/durable-objects?metric=private.example")).status,
    ).toBe(400);
  });
  it("bounds daily build sync retries, records safe failures and suppresses duplicate or successful slots", async () => {
    const { db, env, admin } = fixture();
    const day = Date.UTC(2026, 11, 6, 0, 17);
    const hour = 3600000;
    const failure = vi.fn(
      async () => new Response("private upstream text", { status: 403 }),
    );
    const success = vi.fn(async () =>
      Response.json([
        {
          sha: "b".repeat(40),
          commit: { committer: { date: "2026-12-01T10:00:00Z" } },
        },
      ]),
    );
    await runScheduledBuildSync(env.DB, day, failure);
    await runScheduledBuildSync(env.DB, day, failure);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(await (await admin("/api/admin/builds")).json()).toMatchObject({
      sync: null,
      attempt: {
        day: "2026-12-06",
        attempts: 1,
        status: "failed",
        error_code: "upstream_http_403",
      },
    });
    await runScheduledBuildSync(env.DB, day + hour, success);
    await runScheduledBuildSync(env.DB, day + 2 * hour, failure);
    await runScheduledBuildSync(env.DB, day + 3 * hour, failure);
    expect(success).toHaveBeenCalledTimes(1);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM builds").get()?.n).toBe(1);
    expect(await (await admin("/api/admin/builds")).json()).toMatchObject({
      sync: { observed_commits: 1 },
      attempt: { attempts: 2, status: "success", error_code: null },
    });
    for (let i = 0; i < 4; i++)
      await runScheduledBuildSync(env.DB, day + 24 * hour + i * hour, failure);
    expect(failure).toHaveBeenCalledTimes(4);
    expect(await (await admin("/api/admin/builds")).json()).toMatchObject({
      sync: { observed_commits: 1 },
      attempt: {
        day: "2026-12-07",
        attempts: 3,
        status: "failed",
        error_code: "upstream_http_403",
      },
    });
  });
  it("uses a dedicated optional build sync credential only for the fixed upstream without redirecting or exposing it", async () => {
    const { db, env, admin } = fixture();
    const day = Date.UTC(2026, 11, 6, 0, 17);
    const token = "synthetic-read-only-build-sync-token";
    const upstream = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, {
          status: 307,
          headers: { location: "https://example.invalid" },
        }),
    );
    await runScheduledBuildSync(env.DB, day, upstream, token);
    expect(upstream).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalledWith(
      "https://api.github.com/repos/RavelloH/InsightFlare/commits?sha=main&per_page=50&page=1",
      expect.objectContaining({
        redirect: "manual",
        headers: expect.objectContaining({ Authorization: "Bearer " + token }),
      }),
    );
    const result = await (await admin("/api/admin/builds")).json();
    expect(result).toMatchObject({
      sync: null,
      attempt: { status: "failed", error_code: "upstream_http_307" },
    });
    expect(JSON.stringify(result)).not.toContain(token);
    expect(db.prepare("SELECT COUNT(*) AS n FROM builds").get()?.n).toBe(0);
    const anonymous = vi.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) =>
        Response.json([
          {
            sha: "b".repeat(40),
            commit: { committer: { date: "2026-12-01T10:00:00Z" } },
          },
        ]),
    );
    await runScheduledBuildSync(env.DB, day + 3600000, anonymous);
    expect(anonymous).toHaveBeenCalledOnce();
    expect(
      new Headers(anonymous.mock.calls[0][1]?.headers).has("Authorization"),
    ).toBe(false);
  });
  it("classifies network and database faults without persisting raw exceptions", async () => {
    const { db, env, admin } = fixture();
    const day = Date.UTC(2026, 11, 6, 0, 17);
    const hour = 3600000;
    const network = vi.fn(async () => {
      throw new Error("raw private network detail");
    });
    await runScheduledBuildSync(env.DB, day, network);
    expect(await (await admin("/api/admin/builds")).json()).toMatchObject({
      attempt: { error_code: "upstream_fetch_failed" },
    });
    const timeout = vi.fn(async () => {
      throw new DOMException("raw timeout detail", "TimeoutError");
    });
    await runScheduledBuildSync(env.DB, day + hour, timeout);
    expect(await (await admin("/api/admin/builds")).json()).toMatchObject({
      attempt: { error_code: "upstream_timeout" },
    });
    db.exec(
      "CREATE TRIGGER deny_test_build BEFORE INSERT ON builds BEGIN SELECT RAISE(ABORT,'raw db detail'); END",
    );
    const valid = vi.fn(async () =>
      Response.json([
        {
          sha: "b".repeat(40),
          commit: { committer: { date: "2026-12-01T10:00:00Z" } },
        },
      ]),
    );
    await runScheduledBuildSync(env.DB, day + 2 * hour, valid);
    const result = await (await admin("/api/admin/builds")).json();
    expect(result).toMatchObject({
      sync: null,
      attempt: {
        attempts: 3,
        status: "failed",
        error_code: "database_write_failed",
      },
    });
    expect(JSON.stringify(result)).not.toContain("raw ");
  });
  it("indexes upstream commits without treating claimed builds as verified, and detects ambiguous short SHA", async () => {
    const { db, env, admin } = fixture();
    const full = "a".repeat(40),
      other = "a".repeat(12) + "b".repeat(28);
    const fetchImpl = vi.fn(async () =>
      Response.json(
        [full, other].map((sha) => ({
          sha,
          commit: { committer: { date: "2026-12-01T10:00:00Z" } },
        })),
      ),
    );
    await syncBuildIndex(
      env.DB,
      fetchImpl as unknown as typeof fetch,
      Date.UTC(2026, 11, 2),
    );
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining(
        "https://api.github.com/repos/RavelloH/InsightFlare/commits?",
      ),
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM builds").get()?.n).toBe(2);
    const redirected = vi.fn(
      async () =>
        new Response(null, {
          status: 307,
          headers: { location: "https://example.invalid" },
        }),
    );
    await expect(syncBuildIndex(env.DB, redirected)).rejects.toThrow(
      "build_index_upstream_failed",
    );
    expect(redirected).toHaveBeenCalledOnce();
    expect(db.prepare("SELECT COUNT(*) AS n FROM builds").get()?.n).toBe(2);
    expect(
      await (
        await admin(
          "/api/admin/builds/resolve?build=" + encodeURIComponent(before),
        )
      ).json(),
    ).toMatchObject({ status: "ambiguous", clientIdentityVerified: false });
    expect(
      await (await admin("/api/admin/builds/resolve?build=" + full)).json(),
    ).toMatchObject({ status: "known_commit" });
    expect(await (await admin("/api/admin/builds")).json()).toMatchObject({
      sync: { observed_commits: 2 },
      scope: "observed_main_commits",
    });
    await expect(
      syncBuildIndex(env.DB, async () => Response.json([{ sha: "fake" }])),
    ).rejects.toThrow("invalid_commit");
    expect(db.prepare("SELECT COUNT(*) AS n FROM builds").get()?.n).toBe(2);
  });
});
