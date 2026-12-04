# InsightFlare Pulse

Open-source performance reporting receiver for InsightFlare. Hono + Cloudflare Workers + D1, MIT licensed.

## Scope

The public POST /api/v1/reports endpoint accepts the current InsightFlare Performance Report V1 schema. No client authentication, signing, source keys, or registration. Instance IDs and Git SHAs are claims, not verified identities. Reports are untrusted. First accepted report wins for a claimed instance/date; spoofing and Sybil attacks remain possible.

The server validates payloads against code-owned route/query/diagnostic vocabularies, limits streamed request bodies to 128 KiB, accepts only the previous three completed UTC days, and uses atomic D1 admission limits (500 reports, 100 new identities, 8 MiB of request bodies per UTC day). The new-identity count is relative to retained reports. D1 limits protect accepted writes, not total requests or failed database operations. Cloudflare rate-limit bindings are regional and approximate. Configure edge WAF separately for production. No IP or incoming headers are stored; platform observability is disabled by default.

The admin API requires a separately configured ADMIN_TOKEN of at least 32 characters. Do not expose individual reports publicly. GET /api/admin/summary?date=YYYY-MM-DD returns report-level P95 medians per historical build, excludes internally inconsistent or insufficient samples and flags statistical outliers in cohorts of at least ten; includeOutliers=1 restores statistically flagged samples. This is not a global request P95 or proof of authenticity. GET /api/admin/reports and GET /api/admin/reports/:instance/:date provide bounded inspection.

Raw reports are retained for 14 days; hourly bounded cleanup. The protected analysis API provides instance history, observed main-commit indexing, paired build/endpoint comparison, resource metrics, SQL hotspots, error samples and DO snapshots. See [analysis API](docs/analysis-api.md) for coverage, filtering and query limits. Durable aggregation and dashboard are later milestones.

## Local development

Requires Node.js 24 and pnpm. Run pnpm install, pnpm check, pnpm test, pnpm test:workerd, pnpm db:local, then pnpm dev. In a local ignored .dev.vars file set INGEST_ENABLED=1 and ADMIN_TOKEN to a random secret (at least 32 characters). The checked-in database ID is a placeholder, production ingestion is off and workers.dev/preview URLs are disabled. Create a real D1 binding, set a secret with wrangler, configure a custom domain and WAF, apply remote migrations explicitly and only enable ingestion after end-to-end acceptance. No remote data is used in tests.

## Protocol

src/protocol is a versioned snapshot from the InsightFlare sender's current V1 development worktree (base 06df1029). Route keys were extracted from actual Hono route registrations, query IDs from the actual query registry, and safe diagnostic decoding and schema from the sender. Snapshot must be synchronized when the sender changes; a shared versioned protocol package is a future improvement. No production credentials or reports are included.
