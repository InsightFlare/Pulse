# InsightFlare Pulse

Open-source performance reporting receiver for InsightFlare. Hono + Cloudflare Workers + D1, MIT licensed.

## Scope

The public POST /api/v1/reports endpoint accepts the current InsightFlare Performance Report V1 schema. No client authentication, signing, source keys, or registration. Instance IDs and Git SHAs are claims, not verified identities. Reports are untrusted. First accepted report wins for a claimed instance/date; spoofing and Sybil attacks remain possible.

The server validates the structure of payloads and the form and length of every name in them, limits streamed request bodies to 128 KiB, accepts only the previous three completed UTC days, and uses atomic D1 admission limits (500 reports, 100 new identities, 8 MiB of request bodies per UTC day). The new-identity count is relative to retained reports. D1 limits protect accepted writes, not total requests or failed database operations. Cloudflare rate-limit bindings are regional and approximate. Configure edge WAF separately for production. No IP or incoming headers are stored; platform observability is disabled by default.

The admin API requires a separately configured ADMIN_TOKEN of at least 32 characters. Do not expose individual reports publicly. GET /api/admin/summary?date=YYYY-MM-DD returns report-level P95 medians per historical build, excludes internally inconsistent or insufficient samples and flags statistical outliers in cohorts of at least ten; includeOutliers=1 restores statistically flagged samples. This is not a global request P95 or proof of authenticity. GET /api/admin/reports and GET /api/admin/reports/:instance/:date provide bounded inspection.

Raw reports are retained for 14 days; hourly bounded cleanup. The protected analysis API provides instance history, observed main-commit indexing, paired build/endpoint comparison, resource metrics, SQL hotspots, error samples and DO snapshots. See [analysis API](docs/analysis-api.md) for coverage, filtering and query limits. A private-data dashboard is served at /app/ by the same Worker, with no additional database tables. Durable aggregation remains a later milestone.

## Local development

Requires Node.js 24 and pnpm. Run pnpm install, pnpm check, pnpm test, pnpm test:workerd, pnpm db:local, then pnpm dev. In a local ignored .dev.vars file set INGEST_ENABLED=1 and ADMIN_TOKEN to a random secret (at least 32 characters). The checked-in database ID is a placeholder, production ingestion is off and workers.dev/preview URLs are disabled. Create a real D1 binding, set a secret with wrangler, configure a custom domain and WAF, apply remote migrations explicitly and only enable ingestion after end-to-end acceptance. No remote data is used in tests.

## Deployment

wrangler.jsonc only holds safe placeholders. pnpm run deploy builds the dashboard, fills in the production values from environment variables and deploys. It stops before deploying if any value is missing or invalid.

| Variable | Value |
| --- | --- |
| PULSE_DATABASE_ID | Production D1 database ID |
| PULSE_INGEST_ENABLED | 1 to accept reports, otherwise 0 |
| PULSE_BUILD_SYNC_ENABLED | 1 to synchronize the build index, otherwise 0 |
| PULSE_INGEST_RATE_NAMESPACE_ID | Rate limit namespace ID, unique in the account |
| PULSE_GLOBAL_RATE_NAMESPACE_ID | Rate limit namespace ID, unique in the account |

To deploy automatically, connect the repository in the Worker's Settings > Builds, use main as the production branch, leave the build command empty, set the deploy command to pnpm run deploy, disable builds for other branches and add the variables above as build variables. They override the matching runtime settings on every deployment. ADMIN_TOKEN and other Worker secrets are kept.

Deployment does not apply database migrations. Apply a new remote migration before merging code that needs it. Workers Builds does not wait for GitHub Actions, so merge only after CI passes.

## Build index synchronization

When BUILD_SYNC_ENABLED=1, the scheduled Worker observes bounded recent main-branch commit history from the fixed GitHub API endpoint. Anonymous access remains supported. If GitHub rejects or rate-limits anonymous requests, optionally configure a dedicated, least-privilege read-only GitHub credential as a Worker secret named BUILD_SYNC_GITHUB_TOKEN (for example, using wrangler secret put with the intended deployment configuration). Do not reuse the admin token or a developer's broad GitHub credential. The secret is used only for the fixed GitHub API request, is not exposed through the dashboard or API, and is never followed across redirects. No token is required by report senders. The existing three-slot daily retry bound and safe error categories remain unchanged.

## Protocol

src/protocol/schema.ts defines Performance Report V1. The structure is strict: unknown fields are rejected, and a different structure needs a new schemaVersion, accepted here before a sender uses it. Routes, query IDs, error messages and other names are checked for form and length only, not against a list, so reports from newer and older InsightFlare versions are accepted without a change here. The sender is responsible for writing only names from its own lists. InsightFlare CI sends reports with all of its names to this endpoint and checks that they are stored unchanged.

## Dashboard

Open /app/ on the local Worker after configuring ADMIN_TOKEN. The login shell and hashed static assets are public; all diagnostic data and admission budget APIs require the administrator bearer token. The token remains in React session memory, is not persisted in localStorage, sessionStorage, cookies or URLs, and must be entered again after reload. Sign-out cancels queries and clears the query cache. Use HTTPS in production; a Cloudflare Access policy restricted to the management page and APIs is recommended as an additional layer, not enabled by this repository. Never protect the public reporting endpoint with that policy.

The frontend uses the published @insightflare/ui package, React, TanStack Router and Query, Vite and Tailwind. It is a static application served via Workers Assets, not TanStack Start SSR. No private data is included in the build. pnpm dev and pnpm run deploy build the assets first. The repository does not contain a production database ID or a production token.

Pages: Overview, Builds, Endpoints, SQL hotspots, Errors, Durable Objects, Instances, Reports and Ingestion. Date filters use UTC; comparisons pair matching claimed UUIDs, and the dashboard preserves the analysis API's sample and coverage limitations. Admission settings are read-only; change deployment variables to change receiver behavior.

Run pnpm exec playwright install chromium and pnpm test:browser to run a real local Worker/D1/Chromium test with synthetic reports. The CI runs this test as well as unit tests and frontend/backend type checks. For Windows systems with a compatible installed Edge browser, set PULSE_BROWSER_CHANNEL=msedge if needed.
