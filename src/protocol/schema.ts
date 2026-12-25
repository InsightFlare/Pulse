import { z } from "zod";

/**
 * Pulse receives reports from many InsightFlare versions, so it checks the form
 * of routes, queries, messages and other names, but keeps no list of them. The
 * sender only writes words from its own lists; it removes private data before a
 * report leaves the instance. The report structure is fixed per schemaVersion.
 */
const text = (pattern: RegExp, max: number) =>
  z.string().max(max).regex(pattern);
/** A name in code, for example `d1.all` or `api-hot`. */
const name = text(/^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/, 96);
/** A route template, never a requested URL with a query. */
export const routeKey = text(
  /^(?:api:\/[A-Za-z0-9_.:*/-]*|(?:api|page|server_function|do|scheduled)(?:\.[a-z0-9_]+)+)$/,
  160,
);
export const build = text(
  /^(?:unknown|\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev|nightly)(?:[.-]\d{1,8})?)?(?:\+[0-9a-f]{7,12})?)$/,
  64,
);
/** Also part of a JSON path in the analysis. */
export const metricName = text(/^[A-Za-z][A-Za-z0-9]*$/, 64);
const message = text(/^[A-Za-z][A-Za-z0-9 _.,:;()'/-]*$/, 96);
const file = text(/^(?!.*\.\.)[A-Za-z0-9_@][A-Za-z0-9_@./-]*\.[a-z]+$/, 160);

const num = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const count = num.int();
const nullable = num.nullable();
const status = z.enum(["ready", "partial", "no_data", "unavailable", "failed"]);
const coverage = z.enum(["complete", "partial", "unavailable"]);
const weighted = z.strictObject({
  applicable: num,
  complete: num,
  partial: num,
  observed: num,
  value: nullable,
  coverage,
  lowerBound: z.boolean(),
});
const weightedMetrics = z.strictObject({
  d1RowsRead: weighted,
  d1SqlEngineMs: weighted,
  d1ApiWallMs: weighted,
  doFetchWallMs: weighted,
  doSqlRowsRead: weighted,
});
const metrics = {
  retainedSamples: count,
  estimatedInvocations: num,
  maxSampleInterval: nullable,
  handlerWeight: num,
  p50: nullable,
  p95: nullable,
  p99: nullable,
  invocationWallMs: num,
  workerD1Statements: num,
  doFetchCalls: num,
  weighted: weightedMetrics,
  d1RowsWritten: z.strictObject({
    observed: nullable,
    applicable: nullable,
    complete: nullable,
    partial: nullable,
  }),
  d1Failures: nullable,
  d1Retries: nullable,
  failureWeight: nullable,
};
const result = z.enum(["ok", "client_error", "failure", "canceled"]);
const errorFields = {
  code: name.nullable(),
  operation: name.nullable(),
  category: name.nullable(),
};
const phases = z.array(z.strictObject({ id: name, count, wallMs: num })).max(6);
const queries = z
  .array(
    z.strictObject({
      id: name,
      variant: name,
      granularity: name,
      count,
      apiWallMs: num,
      sqlEngineMs: num,
      rowsRead: num,
      rowsWritten: num,
      attempts: num,
      failed: z.boolean(),
      coverage: z.strictObject({
        api: coverage,
        engine: coverage,
        rowsRead: coverage,
        rowsWritten: coverage,
        attempts: coverage,
      }),
    }),
  )
  .max(6);
const sampleCoverage = z
  .strictObject({
    query: z.enum(["complete", "partial"]),
    queryGranularity: name,
    templateStatements: count,
    familyStatements: count,
  })
  .nullable();
const aggregateMetric = z.strictObject({ observed: count, sum: num, max: num });
const position = z.number().int().min(1).max(10_000_000);
const errorDiagnostic = z.strictObject({
  category: name,
  code: name,
  operation: name.nullable(),
  name,
  message: message.nullable(),
  messageRedacted: z.literal(true),
  stack: z
    .array(z.strictObject({ file, line: position, column: position }))
    .max(8),
  causes: z.array(message).max(3),
  context: z.strictObject({
    view: name.optional(),
    statement: name.optional(),
    providerStatus: z.number().int().min(100).max(599).optional(),
    reason: name.optional(),
    errorCode: name.optional(),
    retryable: z.boolean().optional(),
    durationMs: count.max(3_600_000).optional(),
    queryId: name.optional(),
    variant: name.optional(),
    statementCount: count.min(1).max(100_000).optional(),
  }),
  fingerprint: z.string().regex(/^[0-9a-f]{8}$/),
  count: count.min(1).max(1_000_000_000),
});
const dimensions = {
  source: z.enum(["worker", "do"]),
  trigger: z.enum(["request", "alarm", "scheduled", "websocket"]),
  routeKey,
  build,
};
export const performanceReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  reportDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine((value) => {
      const time = Date.parse(value + "T00:00:00Z");
      return (
        Number.isFinite(time) &&
        new Date(time).toISOString().slice(0, 10) === value
      );
    }),
  identity: z.strictObject({
    instanceId: z
      .string()
      .regex(
        /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      ),
    version: build,
    gitSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
  }),
  overview: z.strictObject({
    status,
    builds: z.array(z.strictObject({ build, ...metrics })).max(100),
  }),
  routes: z.strictObject({
    status,
    items: z.array(z.strictObject({ ...dimensions, ...metrics })).max(100),
  }),
  diagnostics: z.strictObject({
    status,
    hotspots: z
      .array(
        z.strictObject({
          ...dimensions,
          kind: z.enum(["api-hot", "sql-engine-fallback", "scan"]),
          queryId: name,
          variant: name.nullable(),
          granularity: name,
          retainedSamples: count,
          estimatedInvocations: num,
          weightedValue: num,
        }),
      )
      .max(45),
    errors: z
      .array(
        z.strictObject({
          ...dimensions,
          ...errorFields,
          resultClass: result,
          retainedSamples: count,
          estimatedInvocations: num,
          maxSampleInterval: nullable,
        }),
      )
      .max(100),
    errorSamples: z
      .array(z.strictObject({ ...dimensions, diagnostic: errorDiagnostic }))
      .max(20),
    slowSamples: z
      .array(
        z.strictObject({
          ...dimensions,
          ...errorFields,
          resultClass: result,
          invocationWallMs: num,
          handlerWallMs: nullable,
          httpStatus: z.number().int().min(100).max(599).nullable(),
          sampleInterval: num,
          dominantPhase: name.nullable(),
          phases,
          queries,
          coverage: sampleCoverage,
        }),
      )
      .max(12),
    limited: z.array(name).max(10),
  }),
  durableObjects: z.strictObject({
    status,
    coverage: z.strictObject({
      requested: count.max(20),
      observed: count.max(20),
      failed: count.max(20),
      complete: count.max(20),
    }),
    engines: z.strictObject({ v1: count.max(20), v2: count.max(20) }),
    metrics: z
      .record(metricName, aggregateMetric)
      .refine((value) => Object.keys(value).length <= 100),
  }),
  scheduledTasks: z.strictObject({
    status,
    items: z
      .array(
        z.strictObject({
          taskKey: name,
          status: z.enum(["success", "partial", "failed", "skipped"]),
          runs: count,
          durationSum: nullable,
          durationMax: nullable,
        }),
      )
      .max(12),
  }),
  truncated: z.boolean(),
});
