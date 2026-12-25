import { Hono } from "hono";
import type { Env } from "./index.js";
import {
  DAY_MS,
  median,
  qualityReason,
  invocationQualityReason,
  summarize,
  utcDate,
  type Overview,
} from "./quality.js";
import {
  build as buildLabel,
  metricName,
  routeKey as routeTemplate,
} from "./protocol/schema.js";
import { resolveBuild } from "./builds.js";

const app = new Hono<{ Bindings: Env }>();
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const COHORT_LIMIT = 500;
const CATALOG_LIMIT = 100;
function validDate(s: string) {
  return (
    DATE.test(s) &&
    Number.isFinite(Date.parse(s + "T00:00:00Z")) &&
    utcDate(Date.parse(s + "T00:00:00Z")) === s
  );
}
function dateOrDefault(s?: string) {
  return s ?? utcDate(Date.now() - DAY_MS);
}
function validBuild(s: string) {
  return buildLabel.safeParse(s).success;
}
type Row = { instance_id: string; value: string; copies?: number };
const cohort =
  "WITH cohort AS (SELECT instance_id,payload_json,overview_json FROM reports WHERE report_date=? ORDER BY instance_id LIMIT " +
  COHORT_LIMIT +
  ") ";
async function cohortInfo(db: D1Database, date: string) {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM (SELECT instance_id FROM reports WHERE report_date=? LIMIT 501)",
    )
    .bind(date)
    .first<{ n: number }>();
  return {
    reportsScanned: Math.min(row?.n ?? 0, COHORT_LIMIT),
    truncated: (row?.n ?? 0) > COHORT_LIMIT,
  };
}
function decode<T>(rows: Row[]): Array<{ instanceId: string; value: T }> {
  return rows.map((row) => ({
    instanceId: row.instance_id,
    value: JSON.parse(row.value) as T,
  }));
}
type Covered = {
  observed: number | null;
  applicable: number | null;
  complete: number | null;
  partial: number | null;
};
type RouteMetric = Omit<Overview, "d1RowsRead" | "d1RowsWritten"> & {
  routeKey: string;
  source: string;
  trigger: string;
  weighted: Record<string, Covered>;
  d1RowsWritten: Covered;
  workerD1Statements: number;
  doFetchCalls: number;
};
function routeOverview(b: RouteMetric): Overview {
  return {
    ...b,
    d1RowsRead: b.weighted.d1RowsRead?.observed ?? null,
    d1RowsWritten: b.d1RowsWritten.observed,
  };
}
/** Duplicate dimensions inside one untrusted report are ambiguous, not additive. */
function unique<T>(rows: Array<{ instanceId: string; value: T }>) {
  const counts = new Map<string, number>();
  for (const row of rows)
    counts.set(row.instanceId, (counts.get(row.instanceId) ?? 0) + 1);
  return {
    items: rows.filter((row) => counts.get(row.instanceId) === 1),
    duplicates: [...counts.values()].filter((n) => n > 1).length,
  };
}
const dims =
  "json_extract(j.value,'$.source') AS source,json_extract(j.value,'$.trigger') AS trigger,json_extract(j.value,'$.routeKey') AS routeKey,json_extract(j.value,'$.build') AS build";
const routeFilter =
  "json_extract(j.value,'$.source')=? AND json_extract(j.value,'$.trigger')=? AND json_extract(j.value,'$.routeKey')=? AND json_extract(j.value,'$.build')=?";
async function routeRows(
  db: D1Database,
  date: string,
  source: string,
  trigger: string,
  routeKey: string,
  build: string,
) {
  const result = await db
    .prepare(
      cohort +
        "SELECT c.instance_id,MIN(j.value) AS value,COUNT(*) AS copies FROM cohort c,json_each(c.payload_json,'$.routes.items') j WHERE " +
        routeFilter +
        " GROUP BY c.instance_id ORDER BY c.instance_id LIMIT 500",
    )
    .bind(date, source, trigger, routeKey, build)
    .all<Row>();
  return {
    rows: decode<RouteMetric>(result.results.filter((row) => row.copies === 1)),
    duplicates: result.results.filter((row) => row.copies !== 1).length,
  };
}
app.get("/instances", async (c) => {
  const cursor = c.req.query("cursor") ?? "";
  if (cursor && !UUID.test(cursor))
    return c.json({ error: "invalid_cursor" }, 400);
  const rows = await c.env.DB.prepare(
    "SELECT instance_id,MIN(report_date) AS firstReportDate,MAX(report_date) AS lastReportDate,COUNT(*) AS reports FROM reports WHERE instance_id>? GROUP BY instance_id ORDER BY instance_id LIMIT 51",
  )
    .bind(cursor)
    .all<{ instance_id: string }>();
  return c.json({
    items: rows.results.slice(0, 50),
    nextCursor: rows.results.length > 50 ? rows.results[49]?.instance_id : null,
    identityVerified: false,
  });
});
app.get("/instances/:instance/history", async (c) => {
  const id = c.req.param("instance");
  if (!UUID.test(id)) return c.json({ error: "invalid_instance" }, 400);
  const rows = await c.env.DB.prepare(
    "SELECT report_date,git_sha,app_version,received_at,payload_bytes,overview_json,json_extract(payload_json,'$.durableObjects.status') AS doStatus,json_extract(payload_json,'$.overview.status') AS aeStatus FROM reports WHERE instance_id=? ORDER BY report_date DESC LIMIT 31",
  )
    .bind(id)
    .all<{ overview_json: string }>();
  return c.json({
    instanceId: id,
    identityVerified: false,
    items: rows.results.map(({ overview_json, ...row }) => ({
      ...row,
      overview: JSON.parse(overview_json),
    })),
  });
});
app.get("/builds", async (c) => {
  const cursor = c.req.query("cursor") ?? "";
  if (cursor && !/^[0-9a-f]{40}$/.test(cursor))
    return c.json({ error: "invalid_cursor" }, 400);
  const rows = await c.env.DB.prepare(
    "SELECT git_sha,committed_at FROM builds WHERE git_sha>? ORDER BY git_sha LIMIT 101",
  )
    .bind(cursor)
    .all<{ git_sha: string; committed_at: string }>();
  const state = await c.env.DB.prepare(
    "SELECT last_success_at,observed_commits FROM build_sync_state WHERE id=1",
  ).first();
  const attempt = await c.env.DB.prepare(
    "SELECT day,last_slot,attempts,status,error_code FROM build_sync_attempt_state WHERE id=1",
  ).first();
  return c.json({
    items: rows.results.slice(0, 100),
    nextCursor: rows.results.length > 100 ? rows.results[99]?.git_sha : null,
    sync: state,
    attempt,
    scope: "observed_main_commits",
    clientIdentityVerified: false,
  });
});
app.get("/builds/resolve", async (c) => {
  const build = c.req.query("build") ?? "";
  if (!validBuild(build) && !/^[0-9a-f]{40}$/.test(build))
    return c.json({ error: "invalid_build" }, 400);
  return c.json({
    build,
    ...(await resolveBuild(c.env.DB, build)),
    clientIdentityVerified: false,
  });
});
app.get("/endpoints", async (c) => {
  const date = dateOrDefault(c.req.query("date"));
  if (!validDate(date)) return c.json({ error: "invalid_date" }, 400);
  const info = await cohortInfo(c.env.DB, date);
  const rows = await c.env.DB.prepare(
    cohort +
      "SELECT " +
      dims +
      ",COUNT(DISTINCT c.instance_id) AS reports FROM cohort c,json_each(c.payload_json,'$.routes.items') j GROUP BY source,trigger,routeKey,build ORDER BY reports DESC,routeKey,build,source,trigger LIMIT 101",
  )
    .bind(date)
    .all();
  return c.json({
    date,
    ...info,
    items: rows.results.slice(0, CATALOG_LIMIT),
    catalogTruncated: rows.results.length > CATALOG_LIMIT,
  });
});
function endpointParams(
  c: { req: { query(name: string): string | undefined } },
  buildOverride?: string,
) {
  const source = c.req.query("source") ?? "",
    trigger = c.req.query("trigger") ?? "",
    routeKey = c.req.query("routeKey") ?? "",
    build = buildOverride ?? c.req.query("build") ?? "";
  if (
    !["worker", "do"].includes(source) ||
    !["request", "alarm", "scheduled", "websocket"].includes(trigger) ||
    !routeTemplate.safeParse(routeKey).success ||
    !validBuild(build)
  )
    return null;
  return { source, trigger, routeKey, build };
}
app.get("/endpoints/detail", async (c) => {
  const date = dateOrDefault(c.req.query("date")),
    p = endpointParams(c);
  if (!validDate(date) || !p)
    return c.json({ error: "invalid_endpoint_query" }, 400);
  const info = await cohortInfo(c.env.DB, date);
  const selected = await routeRows(
    c.env.DB,
    date,
    p.source,
    p.trigger,
    p.routeKey,
    p.build,
  );
  const items = selected.rows.map((row) => row.value);
  const eligible = items.filter(
    (row) => !invocationQualityReason(routeOverview(row)),
  );
  function covered(metric: Covered | undefined, invocations: number) {
    if (
      !metric ||
      metric.observed === null ||
      metric.applicable === null ||
      metric.complete === null ||
      metric.partial === null ||
      metric.applicable <= 0 ||
      metric.applicable > invocations ||
      metric.complete !== metric.applicable ||
      metric.partial !== 0
    )
      return null;
    const value = metric.observed / metric.applicable;
    return Number.isFinite(value) ? value : null;
  }
  function measure(project: (row: RouteMetric) => number | null) {
    const values = eligible
      .map(project)
      .filter((n): n is number => n !== null && Number.isFinite(n));
    return { reports: values.length, median: median(values) };
  }
  const resources = {
    d1RowsReadPerApplicableInvocation: measure((r) =>
      p.source === "worker"
        ? covered(r.weighted.d1RowsRead, r.estimatedInvocations)
        : null,
    ),
    d1RowsWrittenPerApplicableInvocation: measure((r) =>
      p.source === "worker"
        ? covered(r.d1RowsWritten, r.estimatedInvocations)
        : null,
    ),
    d1EngineMsPerApplicableInvocation: measure((r) =>
      p.source === "worker"
        ? covered(r.weighted.d1SqlEngineMs, r.estimatedInvocations)
        : null,
    ),
    d1ApiMsPerApplicableInvocation: measure((r) =>
      p.source === "worker"
        ? covered(r.weighted.d1ApiWallMs, r.estimatedInvocations)
        : null,
    ),
    doFetchMsPerApplicableInvocation: measure((r) =>
      covered(r.weighted.doFetchWallMs, r.estimatedInvocations),
    ),
    doSqlRowsReadPerApplicableInvocation: measure((r) =>
      p.source === "do"
        ? covered(r.weighted.doSqlRowsRead, r.estimatedInvocations)
        : null,
    ),
    d1StatementsPerInvocation: measure((r) =>
      p.source === "worker" && r.estimatedInvocations > 0
        ? r.workerD1Statements / r.estimatedInvocations
        : null,
    ),
    doFetchCallsPerInvocation: measure((r) =>
      r.estimatedInvocations > 0
        ? r.doFetchCalls / r.estimatedInvocations
        : null,
    ),
  };
  return c.json({
    date,
    ...p,
    ...info,
    duplicateReports: selected.duplicates,
    ...summarize(
      items.map(routeOverview),
      c.req.query("includeOutliers") === "1",
    ),
    resources,
  });
});
async function overviewRows(db: D1Database, date: string, build: string) {
  const r = await db
    .prepare(
      cohort +
        "SELECT c.instance_id,MIN(j.value) AS value,COUNT(*) AS copies FROM cohort c,json_each(c.overview_json) j WHERE json_extract(j.value,'$.build')=? GROUP BY c.instance_id ORDER BY c.instance_id LIMIT 500",
    )
    .bind(date, build)
    .all<Row>();
  return {
    rows: decode<Overview>(r.results.filter((row) => row.copies === 1)),
    duplicates: r.results.filter((row) => row.copies !== 1).length,
  };
}
/** Same-instance paired comparisons. Do not discard large changes just because
 * they are large: they may be real regressions. Median of per-pair deltas. */
export function comparePaired(
  base: Array<{ instanceId: string; value: Overview }>,
  next: Array<{ instanceId: string; value: Overview }>,
) {
  const a = unique(base),
    b = unique(next);
  const after = new Map(b.items.map((row) => [row.instanceId, row.value]));
  const pairs: Array<{
    base: number;
    compare: number;
    deltaMs: number;
    deltaPercent: number | null;
  }> = [];
  let rejected = 0;
  for (const row of a.items) {
    const n = after.get(row.instanceId);
    if (!n) continue;
    if (qualityReason(row.value) || qualityReason(n)) {
      rejected++;
      continue;
    }
    const before = row.value.p95!,
      compare = n.p95!;
    const percent = before > 0 ? ((compare - before) / before) * 100 : NaN;
    pairs.push({
      base: before,
      compare,
      deltaMs: compare - before,
      deltaPercent: Number.isFinite(percent) ? percent : null,
    });
  }
  return {
    baseReports: a.items.length,
    compareReports: b.items.length,
    duplicateBaseReports: a.duplicates,
    duplicateCompareReports: b.duplicates,
    rejectedPairs: rejected,
    matchedPairs: pairs.length,
    medianBaseP95Ms: median(pairs.map((p) => p.base)),
    medianCompareP95Ms: median(pairs.map((p) => p.compare)),
    medianPairedDeltaMs: median(pairs.map((p) => p.deltaMs)),
    medianPairedDeltaPercent: median(
      pairs.flatMap((p) => (p.deltaPercent === null ? [] : [p.deltaPercent])),
    ),
    improved: pairs.filter((p) => p.deltaMs < 0).length,
    regressed: pairs.filter((p) => p.deltaMs > 0).length,
    unchanged: pairs.filter((p) => p.deltaMs === 0).length,
  };
}
app.get("/compare", async (c) => {
  const baseDate = c.req.query("baseDate") ?? "",
    compareDate = c.req.query("compareDate") ?? "",
    baseBuild = c.req.query("baseBuild") ?? "",
    compareBuild = c.req.query("compareBuild") ?? "";
  if (
    !validDate(baseDate) ||
    !validDate(compareDate) ||
    !validBuild(baseBuild) ||
    !validBuild(compareBuild)
  )
    return c.json({ error: "invalid_comparison" }, 400);
  const hasEndpoint = ["routeKey", "source", "trigger"].some(
    (key) => c.req.query(key) !== undefined,
  );
  const p = hasEndpoint ? endpointParams(c, baseBuild) : null;
  if (hasEndpoint && !p)
    return c.json({ error: "invalid_endpoint_query" }, 400);
  const read = async (date: string, build: string) => {
    if (!p) return overviewRows(c.env.DB, date, build);
    const r = await routeRows(
      c.env.DB,
      date,
      p.source,
      p.trigger,
      p.routeKey,
      build,
    );
    return {
      duplicates: r.duplicates,
      rows: r.rows.map((row) => ({ ...row, value: routeOverview(row.value) })),
    };
  };
  const [base, next, bi, ni] = await Promise.all([
    read(baseDate, baseBuild),
    read(compareDate, compareBuild),
    cohortInfo(c.env.DB, baseDate),
    cohortInfo(c.env.DB, compareDate),
  ]);
  return c.json({
    baseDate,
    compareDate,
    baseBuild,
    compareBuild,
    baseCoverage: bi,
    compareCoverage: ni,
    truncated: bi.truncated || ni.truncated,
    ...comparePaired(base.rows, next.rows),
    duplicateBaseReports: base.duplicates,
    duplicateCompareReports: next.duplicates,
    method: "paired_report_p95",
    scope: p
      ? { source: p.source, trigger: p.trigger, routeKey: p.routeKey }
      : null,
    identityVerified: false,
  });
});
// Group valid error aggregate rows separately from retained diagnostic samples.
// Deduplicate an exact dimension within one report rather than adding untrusted duplicates.
app.get("/errors", async (c) => {
  const date = dateOrDefault(c.req.query("date"));
  if (!validDate(date)) return c.json({ error: "invalid_date" }, 400);
  const info = await cohortInfo(c.env.DB, date);
  const code = "json_extract(j.value,'$.code')",
    operation = "json_extract(j.value,'$.operation')",
    category = "json_extract(j.value,'$.category')",
    result = "json_extract(j.value,'$.resultClass')",
    retained = "json_extract(j.value,'$.retainedSamples')",
    estimated = "json_extract(j.value,'$.estimatedInvocations')";
  const agg = await c.env.DB.prepare(
    cohort +
      ", valid AS (SELECT c.instance_id," +
      dims +
      "," +
      code +
      " AS code," +
      operation +
      " AS operation," +
      category +
      " AS category," +
      result +
      " AS resultClass,MAX(" +
      retained +
      ") AS retained,MAX(" +
      estimated +
      ") AS estimated FROM cohort c,json_each(c.payload_json,'$.diagnostics.errors') j GROUP BY c.instance_id,source,trigger,routeKey,build,code,operation,category,resultClass HAVING COUNT(*)=1 AND MAX(" +
      retained +
      ")<=MAX(" +
      estimated +
      ")), ranked AS (SELECT *,ROW_NUMBER() OVER (PARTITION BY source,trigger,routeKey,build,code,operation,category,resultClass ORDER BY estimated,instance_id) AS rn,COUNT(*) OVER (PARTITION BY source,trigger,routeKey,build,code,operation,category,resultClass) AS n FROM valid) SELECT source,trigger,routeKey,build,code,operation,category,resultClass,COUNT(*) AS reports,SUM(retained) AS retainedSamples,SUM(estimated) AS estimatedInvocations,AVG(CASE WHEN rn IN ((n+1)/2,(n+2)/2) THEN estimated END) AS medianReportEstimatedInvocations FROM ranked GROUP BY source,trigger,routeKey,build,code,operation,category,resultClass ORDER BY reports DESC,estimatedInvocations DESC,build,routeKey,code LIMIT 101",
  )
    .bind(date)
    .all();
  const samples = await c.env.DB.prepare(
    cohort +
      "SELECT " +
      dims +
      ",json_extract(j.value,'$.diagnostic.fingerprint') AS fingerprint,json_extract(j.value,'$.diagnostic.code') AS code,COUNT(DISTINCT c.instance_id) AS reports,MIN(json_extract(j.value,'$.diagnostic')) AS example FROM cohort c,json_each(c.payload_json,'$.diagnostics.errorSamples') j GROUP BY source,trigger,routeKey,build,fingerprint,code ORDER BY reports DESC,fingerprint LIMIT 101",
  )
    .bind(date)
    .all<{ example: string }>();
  return c.json({
    date,
    ...info,
    aggregates: agg.results.slice(0, 100),
    fingerprints: samples.results
      .slice(0, 100)
      .map(({ example, ...row }) => ({ ...row, example: JSON.parse(example) })),
    catalogTruncated: agg.results.length > 100 || samples.results.length > 100,
    estimatedCountsAreUntrusted: true,
  });
});
app.get("/hotspots", async (c) => {
  const date = dateOrDefault(c.req.query("date"));
  if (!validDate(date)) return c.json({ error: "invalid_date" }, 400);
  const info = await cohortInfo(c.env.DB, date);
  const kind = "json_extract(j.value,'$.kind')",
    qid = "json_extract(j.value,'$.queryId')",
    variant = "json_extract(j.value,'$.variant')",
    granularity = "json_extract(j.value,'$.granularity')",
    retained = "json_extract(j.value,'$.retainedSamples')",
    estimated = "json_extract(j.value,'$.estimatedInvocations')",
    weight = "json_extract(j.value,'$.weightedValue')";
  const result = await c.env.DB.prepare(
    cohort +
      ", valid AS (SELECT c.instance_id," +
      dims +
      "," +
      kind +
      " AS kind," +
      qid +
      " AS queryId," +
      variant +
      " AS variant," +
      granularity +
      " AS granularity,MAX(" +
      weight +
      ") AS value,MAX(" +
      estimated +
      ") AS estimated FROM cohort c,json_each(c.payload_json,'$.diagnostics.hotspots') j GROUP BY c.instance_id,source,trigger,routeKey,build,kind,queryId,variant,granularity HAVING COUNT(*)=1 AND MAX(" +
      retained +
      ")<=MAX(" +
      estimated +
      ")), ranked AS (SELECT *,ROW_NUMBER() OVER (PARTITION BY source,trigger,routeKey,build,kind,queryId,variant,granularity ORDER BY value,instance_id) AS rn,COUNT(*) OVER (PARTITION BY source,trigger,routeKey,build,kind,queryId,variant,granularity) AS n FROM valid) SELECT source,trigger,routeKey,build,kind,queryId,variant,granularity,COUNT(*) AS reports,SUM(value) AS reportedWeightedValue,SUM(estimated) AS estimatedInvocations,AVG(CASE WHEN rn IN ((n+1)/2,(n+2)/2) THEN value END) AS medianReportWeightedValue FROM ranked GROUP BY source,trigger,routeKey,build,kind,queryId,variant,granularity ORDER BY reports DESC,reportedWeightedValue DESC,queryId LIMIT 101",
  )
    .bind(date)
    .all();
  return c.json({
    date,
    ...info,
    items: result.results.slice(0, 100),
    catalogTruncated: result.results.length > 100,
    estimatedCountsAreUntrusted: true,
  });
});
app.get("/durable-objects", async (c) => {
  const date = dateOrDefault(c.req.query("date")),
    metric = c.req.query("metric") ?? "cursorLag";
  if (!validDate(date) || !metricName.safeParse(metric).success)
    return c.json({ error: "invalid_do_query" }, 400);
  const info = await cohortInfo(c.env.DB, date);
  const rows = await c.env.DB.prepare(
    cohort +
      "SELECT json_extract(payload_json,?) AS observed,json_extract(payload_json,?) AS total,json_extract(payload_json,?) AS maximum,json_extract(payload_json,'$.durableObjects.coverage.observed') AS coverage,json_extract(payload_json,'$.durableObjects.coverage.requested') AS requested,json_extract(payload_json,'$.durableObjects.coverage.failed') AS failed,json_extract(payload_json,'$.durableObjects.coverage.complete') AS complete,json_extract(payload_json,'$.durableObjects.engines.v1') AS v1,json_extract(payload_json,'$.durableObjects.engines.v2') AS v2 FROM cohort WHERE json_extract(payload_json,?) IS NOT NULL",
  )
    .bind(
      date,
      "$.durableObjects.metrics." + metric + ".observed",
      "$.durableObjects.metrics." + metric + ".sum",
      "$.durableObjects.metrics." + metric + ".max",
      "$.durableObjects.metrics." + metric,
    )
    .all<{
      observed: number;
      total: number;
      maximum: number;
      coverage: number;
      requested: number;
      failed: number;
      complete: number;
      v1: number;
      v2: number;
    }>();
  const names = await c.env.DB.prepare(
    cohort +
      "SELECT DISTINCT j.key AS name FROM cohort c,json_each(c.payload_json,'$.durableObjects.metrics') j ORDER BY name LIMIT 100",
  )
    .bind(date)
    .all<{ name: string }>();
  const valid = rows.results.filter(
    (r) =>
      r.observed > 0 &&
      r.observed <= r.coverage &&
      r.coverage + r.failed <= r.requested &&
      r.complete <= r.coverage &&
      r.v1 + r.v2 === r.coverage &&
      r.maximum <= r.total &&
      r.total <= r.maximum * r.observed + 1e-6,
  );
  return c.json({
    date,
    metric,
    metrics: names.results.map((row) => row.name),
    ...info,
    reportSamples: rows.results.length,
    eligibleReports: valid.length,
    excludedReports: rows.results.length - valid.length,
    medianReportMaximum: median(valid.map((r) => r.maximum)),
    medianReportMean: median(valid.map((r) => r.total / r.observed)),
    maximumObserved: valid.length
      ? Math.max(...valid.map((r) => r.maximum))
      : null,
    sampledOnly: true,
  });
});
export { app as analysisRoutes };
