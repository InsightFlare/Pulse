// Local Workerd integration test. Uses a temporary D1 store and synthetic reports only.
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import assert from "node:assert/strict";
const state = await mkdtemp(join(tmpdir(), "pulse-smoke-"));
const wrangler = join(
  process.cwd(),
  "node_modules",
  "wrangler",
  "bin",
  "wrangler.js",
);
const env = { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" };
const run = (args) =>
  new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [wrangler, ...args], {
      env,
      stdio: "inherit",
    });
    p.once("error", reject);
    p.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error("Wrangler exit " + code)),
    );
  });
const port = await new Promise((resolve, reject) => {
  const server = createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});
const url = "http://127.0.0.1:" + port;
let child;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
try {
  await run([
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--persist-to",
    state,
  ]);
  child = spawn(
    process.execPath,
    [
      wrangler,
      "dev",
      "--local",
      "--ip",
      "127.0.0.1",
      "--port",
      String(port),
      "--persist-to",
      state,
      "--var",
      "INGEST_ENABLED:1",
      "--var",
      "ADMIN_TOKEN:pulse-local-smoke-test-token-only-123456",
    ],
    { env, stdio: "inherit" },
  );
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (child.exitCode !== null) throw new Error("Workerd stopped");
    try {
      ready = (await fetch(url + "/healthz")).ok;
    } catch {}
    if (ready) break;
    await wait(500);
  }
  assert(ready, "Workerd did not start");
  const report = {
    schemaVersion: 1,
    reportDate: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    identity: {
      instanceId: "00000000-0000-8000-8000-000000000001",
      version: "0.8.0",
      gitSha: "a".repeat(40),
    },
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
    scheduledTasks: { status: "no_data", items: [] },
    truncated: false,
  };
  const send = (value) =>
    fetch(url + "/api/v1/reports", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
  let response = await send(report);
  assert.equal(response.status, 201, await response.text());
  response = await send(report);
  assert.equal(response.status, 200, await response.text());
  response = await send({ ...report, truncated: true });
  assert.equal(response.status, 409, await response.text());
  response = await send({ ...report, unknown: "test" });
  assert.equal(response.status, 400, await response.text());
  assert.equal((await fetch(url + "/api/admin/reports")).status, 401);
  const headers = {
    Authorization: "Bearer pulse-local-smoke-test-token-only-123456",
  };
  response = await fetch(
    url +
      "/api/admin/reports/" +
      report.identity.instanceId +
      "/" +
      report.reportDate,
    { headers },
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), report);
  response = await fetch(url + "/api/admin/summary?date=" + report.reportDate, {
    headers,
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).reportsScanned, 1);
  const build = "0.8.0+aaaaaaaaaaaa";
  const nextBuild = "0.8.0+bbbbbbbbbbbb";
  const dims = {
    source: "worker",
    trigger: "request",
    routeKey: "api:/api/private/admin/sites",
  };
  const covered = {
    applicable: 40,
    complete: 40,
    partial: 0,
    observed: 200,
    value: 200,
    coverage: "complete",
    lowerBound: false,
  };
  const m = (build, p95) => ({
    build,
    retainedSamples: 20,
    estimatedInvocations: 40,
    maxSampleInterval: 2,
    handlerWeight: 40,
    p50: 10,
    p95,
    p99: 200,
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
      ].map((k) => [k, covered]),
    ),
    d1RowsWritten: { observed: 40, applicable: 40, complete: 40, partial: 0 },
    d1Failures: 0,
    d1Retries: 0,
    failureWeight: 2,
  });
  const older = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  const instanceId = "00000000-0000-8000-8000-000000000002";
  for (const [date, b, p95] of [
    [older, build, 100],
    [report.reportDate, nextBuild, 50],
  ]) {
    const metric = m(b, p95),
      d = { ...dims, build: b };
    const payload = {
      ...report,
      reportDate: date,
      identity: { ...report.identity, instanceId },
      overview: { status: "ready", builds: [metric] },
      routes: { status: "ready", items: [{ ...dims, ...metric }] },
      diagnostics: {
        status: "ready",
        hotspots: [
          {
            ...d,
            kind: "scan",
            queryId: "analytics.overview",
            variant: null,
            granularity: "provider-family",
            retainedSamples: 2,
            estimatedInvocations: 4,
            weightedValue: 500,
          },
        ],
        errors: [
          {
            ...d,
            code: "d1_operation_failed",
            operation: "d1.all",
            category: "database",
            resultClass: "failure",
            retainedSamples: 2,
            estimatedInvocations: 4,
            maxSampleInterval: 2,
          },
        ],
        errorSamples: [],
        slowSamples: [],
        limited: [],
      },
    };
    response = await send(payload);
    assert.equal(response.status, 201, await response.text());
  }
  async function query(path) {
    const r = await fetch(url + "/api/admin/" + path, { headers });
    const text = await r.text();
    assert.equal(r.status, 200, text);
    return JSON.parse(text);
  }
  const detail = new URLSearchParams({
    date: report.reportDate,
    ...dims,
    build: nextBuild,
  });
  assert.equal(
    (await query("endpoints/detail?" + detail)).medianReportP95Ms,
    50,
  );
  assert.equal(
    (await query("endpoints?date=" + report.reportDate)).items.length,
    1,
  );
  assert.equal(
    (
      await query(
        "compare?" +
          new URLSearchParams({
            baseDate: older,
            compareDate: report.reportDate,
            baseBuild: build,
            compareBuild: nextBuild,
            ...dims,
          }),
      )
    ).medianPairedDeltaMs,
    -50,
  );
  assert.equal(
    (await query("errors?date=" + report.reportDate)).aggregates[0]
      .medianReportEstimatedInvocations,
    4,
  );
  assert.equal(
    (await query("hotspots?date=" + report.reportDate)).items[0]
      .medianReportWeightedValue,
    500,
  );
  assert.equal(
    (await query("durable-objects?date=" + report.reportDate)).medianReportMean,
    3,
  );
  assert.equal(
    (await query("instances/" + instanceId + "/history")).items.length,
    2,
  );
  assert.equal((await query("instances")).items.length, 2);
  assert.equal((await query("builds")).items.length, 0);
  console.log(
    "Workerd analysis smoke: endpoint detail, paired regression, error/hotspot aggregation, DO coverage, instance history and build index routes OK.",
  );

  console.log(
    "Workerd smoke: 201 accepted, 200 duplicate, 409 conflict, 400 invalid, 401 protected admin; real D1 readback OK.",
  );
} finally {
  if (child && child.exitCode === null) {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } else child.kill();
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      wait(3000),
    ]);
  }
  await rm(state, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  }).catch(() => {});
}
