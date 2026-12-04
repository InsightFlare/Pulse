import type { z } from "zod";
import type { performanceReportSchema } from "./protocol/schema.js";
export type Report = z.infer<ReturnType<typeof performanceReportSchema>>;
export type BuildOverview = Report["overview"]["builds"][number];
export const MAX_REPORT_BYTES = 128 * 1024;
export const RETENTION_DAYS = 14;
export const DAY_MS = 86400000;
export function utcDate(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}
export function eligibleDate(date: string, now: number) {
  return date >= utcDate(now - 3 * DAY_MS) && date <= utcDate(now - DAY_MS);
}
export function overviewForStorage(report: Report) {
  return report.overview.builds.map((b) => ({
    build: b.build,
    retainedSamples: b.retainedSamples,
    estimatedInvocations: b.estimatedInvocations,
    handlerWeight: b.handlerWeight,
    p50: b.p50,
    p95: b.p95,
    p99: b.p99,
    failureWeight: b.failureWeight,
    d1RowsRead: b.weighted.d1RowsRead.value,
    d1RowsWritten: b.d1RowsWritten.observed,
  }));
}
export type Overview = ReturnType<typeof overviewForStorage>[number];
export function invocationQualityReason(b: Overview): string | null {
  if (b.retainedSamples < 10 || b.estimatedInvocations <= 0)
    return "insufficient_samples";
  if (
    b.retainedSamples > b.estimatedInvocations ||
    b.handlerWeight > b.estimatedInvocations ||
    (b.failureWeight !== null && b.failureWeight > b.estimatedInvocations)
  )
    return "inconsistent_weights";
  return null;
}
export function qualityReason(b: Overview): string | null {
  const reason = invocationQualityReason(b);
  if (reason) return reason;
  if (b.handlerWeight <= 0) return "no_http_handler_samples";
  if (b.p95 === null) return "missing_p95";
  if ((b.p50 !== null && b.p50 > b.p95) || (b.p99 !== null && b.p99 < b.p95))
    return "inconsistent_percentiles";
  return null;
}
export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b),
    i = Math.floor(s.length / 2);
  return s.length % 2 ? s[i]! : (s[i - 1]! + s[i]!) / 2;
}
/** Use equal-weight report samples, never call this a global invocation P95.
 * Flag statistical outliers only for sufficiently large cohorts; don't delete them. */
export function summarize(values: Overview[], includeOutliers = false) {
  const reasons: Record<string, number> = {};
  const valid = values.filter((b) => {
    const reason = qualityReason(b);
    if (reason) reasons[reason] = (reasons[reason] ?? 0) + 1;
    return !reason;
  });
  const invocationEligible = values.filter((b) => !invocationQualityReason(b));
  const center = median(valid.map((b) => b.p95!));
  const mad =
    center === null
      ? null
      : median(valid.map((b) => Math.abs(b.p95! - center)));
  const threshold =
    center === null
      ? Infinity
      : Math.max(5, center * 0.25, 6 * (mad ?? 0) * 1.4826);
  const outliers =
    valid.length >= 10 && center !== null
      ? valid.filter((b) => Math.abs(b.p95! - center) > threshold)
      : [];
  const omitted = new Set(outliers);
  const included = includeOutliers
    ? valid
    : valid.filter((b) => !omitted.has(b));
  return {
    received: values.length,
    eligible: valid.length,
    included: included.length,
    excludedReasons: reasons,
    statisticalOutliers: outliers.length,
    medianReportP50Ms: median(
      included.flatMap((b) => (b.p50 === null ? [] : [b.p50])),
    ),
    medianReportP95Ms: median(included.map((b) => b.p95!)),
    medianReportP99Ms: median(
      included.flatMap((b) => (b.p99 === null ? [] : [b.p99])),
    ),
    invocationEligible: invocationEligible.length,
    medianReportFailureRate: median(
      invocationEligible.flatMap((b) =>
        b.failureWeight === null || b.estimatedInvocations <= 0
          ? []
          : [b.failureWeight / b.estimatedInvocations],
      ),
    ),
    unfilteredMedianReportP95Ms: center,
  };
}
