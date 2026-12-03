import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { app, cleanup, type Env } from "../src/index.js";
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
  let prepares = 0;
  const binding = {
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
