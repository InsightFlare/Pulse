# Pulse analysis API

All endpoints below use the existing administrator bearer token. The ingestion endpoint remains unauthenticated. Instance IDs and build labels are self-reported; even a known upstream commit is not proof that the client runs it.

## Endpoints

| Method and path (under /api/admin) | Query parameters / semantics                                                                                          |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| GET /summary                       | date, includeOutliers=1; overall report-level build statistics                                                        |
| GET /instances                     | cursor (instance UUID); retained instance list, 50 per page                                                           |
| GET /instances/:instance/history   | Retained report history with per-build overview and current DO/AE availability                                        |
| GET /builds                        | cursor (full SHA); indexed upstream main commits, 100 per page, last successful sync                                  |
| GET /builds/resolve                | build (historical build label or full SHA); known_commit, unique_in_index, ambiguous, unresolved                      |
| GET /endpoints                     | date; catalog of source/trigger/routeKey/build dimensions and report counts                                           |
| GET /endpoints/detail              | date, source, trigger, routeKey, build, includeOutliers=1; report-level latency, failure rate, resource medians       |
| GET /compare                       | baseDate, compareDate, baseBuild, compareBuild; optionally source, trigger, routeKey for endpoint-specific comparison |
| GET /errors                        | date; structurally valid weighted error aggregates and separate retained error fingerprint samples                    |
| GET /hotspots                      | date; structurally valid SQL hotspot aggregates by build, route, query, variant and granularity                       |
| GET /durable-objects               | date, metric (protocol metric name, defaults to cursorLag); sample coverage and snapshot statistics                   |

Dates are UTC YYYY-MM-DD. Unless noted otherwise, default date is the previous UTC day. Comparison requires both dates and exact historical build labels, such as 0.8.0+0123456789ab. A date/build comparison uses only UUIDs appearing in both selected cohorts. It excludes ambiguous duplicate dimensions, insufficient samples and inconsistent weights/percentiles; large valid deltas remain included. The percent delta is computed per pair, excluding zero baseline or nonfinite percent results.

## Statistical interpretation and bounded queries

- Daily analysis scans up to 500 reports, deterministically by instance UUID. The coverage/truncated fields indicate this bound; it is not a random sample, and incomplete cohorts must not be presented as global statistics.
- Catalogs return at most 100 entries with catalogTruncated when applicable. Route detail selects a specific registered route and build. Duplicate identical dimensions within a report are not aggregated.
- Latency medians are medians of each report's own percentile, **not** globally pooled request percentiles. Statistical latency outliers are flagged for cohorts of at least ten eligible reports. includeOutliers=1 restores valid outliers, not structurally invalid data. Paired comparisons intentionally retain large valid changes.
- Covered resource values use observed/applicable only when the metric has complete coverage, no partial weight and a positive denominator. They are per applicable invocation; report medians do not imply a global invocation-weighted average. Resource eligibility is independent of latency statistical outlier filtering.
- Error and SQL hotspot counts are estimates reported by untrusted clients. Structurally invalid or duplicate dimensions are excluded; medians are available alongside sums, which remain susceptible to malicious reports. Fingerprint counts refer to reports containing sampled diagnostics, not extrapolated error frequencies.
- DO metrics are sampled snapshots, not complete site inventories or daily cumulative totals. Inconsistent coverage and metric sums are excluded.
- These checks cannot establish client authenticity, detect all plausible fabrications, or prevent Sybil attacks. The first accepted report still wins for a claimed UUID/date.

## Build registry

Migration 0002 creates builds and build_sync_state. The scheduled worker can sync the fixed public upstream main branch at 00:17 UTC once per day with BUILD_SYNC_ENABLED=1. The checked-in configuration leaves it disabled. It fetches at most two pages of 50 commits, validates SHA and timestamp, and commits the index updates atomically. No request can supply an upstream URL or trigger a network fetch. The index is a bounded recent-history sync (not complete Git history), and historical short SHA resolution is only unique within the current index. Failures leave the last successful index intact.

## Development and scope

Analysis uses SQL projections over the retained report store, not per-metric write fan-out. Raw reports and analysis remain subject to the existing 14-day retention. Longer-lived rollups, production D1 cost testing, full commit backfill, longitudinal dashboard charts, and deployment are separate milestones. No real reports or admin credentials are included in tests.

## Dashboard session and admission status

GET /api/admin/session checks the existing administrator token without querying D1. GET /api/admin/status returns the UTC admission budget and read-only deployment flags. Both use the same bearer-token middleware as the other admin endpoints.

### Independent metric eligibility

Invocation counts and failure rates use invocation-weight eligibility, independently of HTTP handler latency. DO, alarm and scheduled dimensions have no HTTP handler percentile; this is not missing resource coverage. Covered resource medians require a positive applicable weight no greater than the estimated invocation count and complete, non-partial coverage. Statistical HTTP P95 outlier filtering does not change resource or failure-rate eligibility.
