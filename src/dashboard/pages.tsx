import { useState } from "react";
import { Button } from "@insightflare/ui/button";
import { useApi, useDate, yesterday } from "./api";
import {
  Coverage,
  DataTable,
  Empty,
  Field,
  JsonView,
  Load,
  MetricBars,
  Notice,
  PageTitle,
  Panel,
  Pager,
  Stat,
  bytes,
  ms,
  num,
  pct,
  short,
} from "./components";
type Cohort = {
  reportsScanned: number;
  truncated: boolean;
  catalogTruncated?: boolean;
};
type Build = {
  build: string;
  received: number;
  eligible: number;
  included: number;
  statisticalOutliers: number;
  medianReportP50Ms: number | null;
  medianReportP95Ms: number | null;
  medianReportP99Ms: number | null;
  medianReportFailureRate: number | null;
  unfilteredMedianReportP95Ms: number | null;
  excludedReasons: Record<string, number>;
};
type Summary = Cohort & { builds: Build[] };
type Dim = {
  source: string;
  trigger: string;
  routeKey: string;
  build: string;
  reports: number;
};
type Page<T> = { items: T[]; nextCursor: string | null };
const key = (r: Dim) =>
  JSON.stringify([r.source, r.trigger, r.routeKey, r.build]);
const tableBuilds = [
  {
    name: "Build",
    cell: (b: Build) => <span className="font-mono">{b.build}</span>,
  },
  { name: "Reports", cell: (b: Build) => num(b.received, 0) },
  { name: "Included", cell: (b: Build) => num(b.included, 0) },
  { name: "P50", cell: (b: Build) => ms(b.medianReportP50Ms) },
  { name: "P95", cell: (b: Build) => ms(b.medianReportP95Ms) },
  { name: "P99", cell: (b: Build) => ms(b.medianReportP99Ms) },
  { name: "Failure rate", cell: (b: Build) => pct(b.medianReportFailureRate) },
  { name: "Outliers", cell: (b: Build) => num(b.statisticalOutliers, 0) },
];
function OutlierToggle({
  value,
  onChange,
}: {
  value: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 text-xs">
      <input
        type="checkbox"
        checked={value}
        onChange={(e) => onChange(e.target.checked)}
      />
      Include statistical outliers
    </label>
  );
}
export function Overview() {
  const { date } = useDate();
  const [outliers, setOutliers] = useState(false);
  const q = useApi<Summary>("/api/admin/summary", {
    date,
    includeOutliers: outliers ? "1" : undefined,
  });
  return (
    <>
      <PageTitle
        title="Overview"
        description="Performance across self-reported builds on the selected UTC day."
        actions={<OutlierToggle value={outliers} onChange={setOutliers} />}
      />
      <Notice>
        Reports are unverified. P95 values below are medians of report-level
        percentiles, not global request percentiles.
      </Notice>
      <Load query={q}>
        {(d) => (
          <>
            <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
              <Stat label="Reports scanned" value={num(d.reportsScanned, 0)} />
              <Stat label="Historical builds" value={num(d.builds.length, 0)} />
              <Stat
                label="Eligible build samples"
                value={num(
                  d.builds.reduce((s, b) => s + b.eligible, 0),
                  0,
                )}
              />
              <Stat
                label="Flagged outliers"
                value={num(
                  d.builds.reduce((s, b) => s + b.statisticalOutliers, 0),
                  0,
                )}
              />
            </div>
            <Panel
              title="Performance by build"
              description="Report-level latency and quality indicators"
            >
              <div className="mb-4">
                <MetricBars
                  items={d.builds.slice(0, 10).map((b) => ({
                    label: b.build,
                    value: b.medianReportP95Ms,
                  }))}
                />
              </div>
              <DataTable
                rows={d.builds}
                columns={tableBuilds}
                rowKey={(b) => b.build}
              />
              <Coverage data={d} />
            </Panel>
          </>
        )}
      </Load>
    </>
  );
}
type Registry = {
  items: { git_sha: string; committed_at: string }[];
  nextCursor: string | null;
  sync: { last_success_at: number; observed_commits: number } | null;
  attempt: {
    day: string;
    last_slot: number;
    attempts: number;
    status: "running" | "success" | "failed";
    error_code: string | null;
  } | null;
};
type Resolve = {
  status: string;
  matches: { git_sha: string; committed_at: string }[];
};
type Compare = {
  matchedPairs: number;
  medianBaseP95Ms: number | null;
  medianCompareP95Ms: number | null;
  medianPairedDeltaMs: number | null;
  medianPairedDeltaPercent: number | null;
  improved: number;
  regressed: number;
  unchanged: number;
  rejectedPairs: number;
  truncated: boolean;
  duplicateBaseReports: number;
  duplicateCompareReports: number;
};
function usePages() {
  const [cursors, setCursors] = useState([""]);
  return {
    cursor: cursors.at(-1)!,
    page: cursors.length - 1,
    previous: () => setCursors((v) => (v.length > 1 ? v.slice(0, -1) : v)),
    next: (s: string) => setCursors((v) => [...v, s]),
  };
}
export function Builds() {
  const { date } = useDate();
  const p = usePages();
  const registry = useApi<Registry>("/api/admin/builds", { cursor: p.cursor });
  const [lookup, setLookup] = useState("");
  const [resolved, setResolved] = useState("");
  const resolve = useApi<Resolve>(
    "/api/admin/builds/resolve",
    { build: resolved },
    !!resolved,
  );
  const [baseDate, setBaseDate] = useState(
    new Date(Date.parse(date + "T00:00:00Z") - 86400000)
      .toISOString()
      .slice(0, 10),
  );
  const base = useApi<Summary>(
    "/api/admin/summary",
    { date: baseDate },
    !!baseDate,
  );
  const compare = useApi<Summary>("/api/admin/summary", { date });
  const [baseBuild, setBaseBuild] = useState("");
  const [nextBuild, setNextBuild] = useState("");
  const [params, setParams] = useState<Record<string, string>>({});
  const result = useApi<Compare>(
    "/api/admin/compare",
    params,
    !!params.baseBuild,
  );
  return (
    <>
      <PageTitle
        title="Builds"
        description="Compare historical build labels, and resolve reported Git SHAs against the observed upstream commit index."
      />
      <Panel
        title="Same-instance comparison"
        description="Large valid regressions are retained. Only matched claimed UUIDs contribute."
      >
        <form
          className="grid gap-3 md:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            setParams({
              baseDate,
              compareDate: date,
              baseBuild,
              compareBuild: nextBuild,
            });
          }}
        >
          <Field label="Baseline UTC date">
            <input
              className="pulse-control"
              type="date"
              required
              max={yesterday()}
              value={baseDate}
              onChange={(e) => {
                setBaseDate(e.target.value);
                setBaseBuild("");
              }}
            />
          </Field>
          <Field label="Comparison UTC date">
            <span className="pulse-control">{date}</span>
          </Field>
          <Field label="Baseline build">
            <select
              className="pulse-control"
              required
              value={baseBuild}
              onChange={(e) => setBaseBuild(e.target.value)}
            >
              <option value="">Select build</option>
              {base.data?.builds.map((b) => (
                <option key={b.build}>{b.build}</option>
              ))}
            </select>
          </Field>
          <Field label="Comparison build">
            <select
              className="pulse-control"
              required
              value={nextBuild}
              onChange={(e) => setNextBuild(e.target.value)}
            >
              <option value="">Select build</option>
              {compare.data?.builds.map((b) => (
                <option key={b.build}>{b.build}</option>
              ))}
            </select>
          </Field>
          <Button type="submit" disabled={!baseBuild || !nextBuild}>
            Compare builds
          </Button>
        </form>
        {params.baseBuild && (
          <div className="mt-4">
            <Load query={result}>
              {(d) => (
                <>
                  <p className="mb-3 text-xs text-muted-foreground">
                    {params.baseDate} · {params.baseBuild} →{" "}
                    {params.compareDate} · {params.compareBuild}
                  </p>
                  <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                    <Stat
                      label="Matched reports"
                      value={num(d.matchedPairs, 0)}
                    />
                    <Stat
                      label="Baseline median P95"
                      value={ms(d.medianBaseP95Ms)}
                    />
                    <Stat
                      label="Comparison median P95"
                      value={ms(d.medianCompareP95Ms)}
                    />
                    <Stat
                      label="Median paired change"
                      value={
                        d.medianPairedDeltaPercent === null
                          ? "—"
                          : num(d.medianPairedDeltaPercent) + "%"
                      }
                      note={ms(d.medianPairedDeltaMs)}
                    />
                  </div>
                  <div className="mt-4">
                    <MetricBars
                      items={[
                        { label: "Baseline", value: d.medianBaseP95Ms },
                        { label: "Comparison", value: d.medianCompareP95Ms },
                      ]}
                    />
                  </div>
                  <div className="mt-3 flex flex-wrap gap-4 text-xs">
                    <span className="text-success-text">
                      {d.improved} improved
                    </span>
                    <span className="text-danger-text">
                      {d.regressed} regressed
                    </span>
                    <span>{d.unchanged} unchanged</span>
                    <span className="text-muted-foreground">
                      {d.rejectedPairs} invalid pairs ·{" "}
                      {d.duplicateBaseReports + d.duplicateCompareReports}{" "}
                      duplicate report dimensions
                    </span>
                  </div>
                  <Coverage data={d} />
                </>
              )}
            </Load>
          </div>
        )}
      </Panel>
      <Panel
        title="Resolve build"
        description="Known commits do not establish client authenticity."
      >
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setResolved(lookup.trim());
          }}
        >
          <input
            className="pulse-control flex-1"
            aria-label="Git SHA or build label"
            placeholder="0.8.0+0123456789ab"
            maxLength={80}
            value={lookup}
            onChange={(e) => setLookup(e.target.value)}
            required
          />
          <Button type="submit">Resolve</Button>
        </form>
        {resolved && (
          <div className="mt-3">
            <Load query={resolve}>
              {(d) => (
                <>
                  <p className="text-xs font-medium">
                    {d.status.replaceAll("_", " ")}
                  </p>
                  <DataTable
                    rows={d.matches}
                    rowKey={(r) => r.git_sha}
                    columns={[
                      {
                        name: "Git SHA",
                        cell: (r) => <code>{r.git_sha}</code>,
                      },
                      { name: "Committed", cell: (r) => r.committed_at },
                    ]}
                  />
                </>
              )}
            </Load>
          </div>
        )}
      </Panel>
      <Panel title="Observed upstream commits">
        <Load query={registry}>
          {(d) => (
            <>
              <p className="mb-3 text-xs text-muted-foreground">
                {d.sync
                  ? "Last sync: " +
                    new Date(d.sync.last_success_at * 1000).toISOString()
                  : "No successful upstream sync yet."}
              </p>
              {d.attempt && (
                <p className="mb-3 text-xs text-muted-foreground">
                  Latest attempt: {d.attempt.day} UTC · {d.attempt.attempts}/3 ·{" "}
                  {d.attempt.status}
                  {d.attempt.error_code ? " · " + d.attempt.error_code : ""}
                </p>
              )}
              <DataTable
                rows={d.items}
                rowKey={(r) => r.git_sha}
                empty="No commits indexed yet."
                columns={[
                  { name: "Git SHA", cell: (r) => <code>{r.git_sha}</code> },
                  { name: "Committed", cell: (r) => r.committed_at },
                ]}
              />
              <Pager
                page={p.page}
                next={d.nextCursor}
                onPrevious={p.previous}
                onNext={() => d.nextCursor && p.next(d.nextCursor)}
              />
            </>
          )}
        </Load>
      </Panel>
    </>
  );
}
type EndpointDetail = Build &
  Cohort & {
    duplicateReports: number;
    resources: Record<string, { reports: number; median: number | null }>;
  };
function EndpointComparison({
  selected,
  date,
}: {
  selected: Dim;
  date: string;
}) {
  const [open, setOpen] = useState(false);
  const [baseDate, setBaseDate] = useState(() =>
    new Date(Date.parse(date + "T00:00:00Z") - 86400000)
      .toISOString()
      .slice(0, 10),
  );
  const [baseBuild, setBaseBuild] = useState("");
  const [params, setParams] = useState<Record<string, string>>({});
  const catalog = useApi<Cohort & { items: Dim[] }>(
    "/api/admin/endpoints",
    { date: baseDate },
    open && !!baseDate,
  );
  const result = useApi<Compare>(
    "/api/admin/compare",
    params,
    open && !!params.baseBuild,
  );
  const candidates =
    catalog.data?.items.filter(
      (r) =>
        r.source === selected.source &&
        r.trigger === selected.trigger &&
        r.routeKey === selected.routeKey,
    ) ?? [];
  return (
    <Panel
      title="Endpoint build comparison"
      description="Compare identical route dimensions using only matched claimed instance IDs."
      actions={
        <Button variant="outline" onClick={() => setOpen((v) => !v)}>
          {open ? "Hide comparison" : "Compare endpoint"}
        </Button>
      }
    >
      {open ? (
        <>
          <form
            className="grid gap-3 md:grid-cols-2"
            onSubmit={(e) => {
              e.preventDefault();
              setParams({
                baseDate,
                baseBuild,
                compareDate: date,
                compareBuild: selected.build,
                source: selected.source,
                trigger: selected.trigger,
                routeKey: selected.routeKey,
              });
            }}
          >
            <Field label="Endpoint baseline date">
              <input
                className="pulse-control"
                type="date"
                max={yesterday()}
                required
                value={baseDate}
                onChange={(e) => {
                  setBaseDate(e.target.value);
                  setBaseBuild("");
                  setParams({});
                }}
              />
            </Field>
            <Field label="Endpoint baseline build">
              <select
                className="pulse-control"
                required
                value={baseBuild}
                onChange={(e) => setBaseBuild(e.target.value)}
              >
                <option value="">Select build</option>
                {candidates.map((b) => (
                  <option key={b.build}>{b.build}</option>
                ))}
              </select>
            </Field>
            <p className="text-xs text-muted-foreground">
              {catalog.isError
                ? "Could not load baseline endpoints."
                : catalog.isPending
                  ? "Loading baseline endpoints…"
                  : !candidates.length
                    ? "No matching endpoint in the bounded baseline catalog."
                    : date + " · " + selected.build}
            </p>
            <Button type="submit" disabled={!baseBuild}>
              Run endpoint comparison
            </Button>
          </form>
          {params.baseBuild && (
            <div className="mt-4">
              <Load query={result}>
                {(d) => (
                  <>
                    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                      <Stat
                        label="Matched endpoint pairs"
                        value={num(d.matchedPairs, 0)}
                      />
                      <Stat
                        label="Baseline P95"
                        value={ms(d.medianBaseP95Ms)}
                      />
                      <Stat
                        label="Comparison P95"
                        value={ms(d.medianCompareP95Ms)}
                      />
                      <Stat
                        label="Median paired change"
                        value={
                          d.medianPairedDeltaPercent === null
                            ? "—"
                            : num(d.medianPairedDeltaPercent) + "%"
                        }
                        note={ms(d.medianPairedDeltaMs)}
                      />
                    </div>
                    <div className="mt-4">
                      <MetricBars
                        items={[
                          { label: "Baseline", value: d.medianBaseP95Ms },
                          { label: "Comparison", value: d.medianCompareP95Ms },
                        ]}
                      />
                    </div>
                    <p className="mt-3 text-xs text-muted-foreground">
                      {d.improved} improved · {d.regressed} regressed ·{" "}
                      {d.unchanged} unchanged · {d.rejectedPairs} rejected pairs
                    </p>
                    <Coverage data={d} />
                  </>
                )}
              </Load>
            </div>
          )}
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          Choose a baseline date and build to compare this route without mixing
          unrelated instances.
        </p>
      )}
    </Panel>
  );
}

export function Endpoints() {
  const { date } = useDate();
  const [selected, setSelected] = useState<Dim | null>(null);
  const [outliers, setOutliers] = useState(false);
  const [filter, setFilter] = useState("");
  const q = useApi<Cohort & { items: Dim[] }>("/api/admin/endpoints", { date });
  const detail = useApi<EndpointDetail>(
    "/api/admin/endpoints/detail",
    selected
      ? {
          date,
          source: selected.source,
          trigger: selected.trigger,
          routeKey: selected.routeKey,
          build: selected.build,
          includeOutliers: outliers ? "1" : undefined,
        }
      : {},
    !!selected,
  );
  return (
    <>
      <PageTitle
        title="Endpoints"
        description="Exact route, source, trigger and build dimensions. Resource medians use fully covered applicable invocations."
      />
      <Panel
        title="Endpoint catalog"
        actions={
          <input
            className="pulse-control"
            aria-label="Filter endpoints"
            placeholder="Filter routes or builds"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        }
      >
        <Load query={q}>
          {(d) => (
            <>
              <DataTable
                rows={d.items.filter((r) =>
                  key(r).toLowerCase().includes(filter.toLowerCase()),
                )}
                rowKey={key}
                columns={[
                  {
                    name: "Route",
                    cell: (r) => (
                      <Button
                        variant="link"
                        className="max-w-[350px] justify-start whitespace-normal text-left h-auto"
                        onClick={() => setSelected(r)}
                      >
                        {r.routeKey}
                      </Button>
                    ),
                  },
                  {
                    name: "Source / trigger",
                    cell: (r) => r.source + " / " + r.trigger,
                  },
                  { name: "Build", cell: (r) => <code>{r.build}</code> },
                  { name: "Reports", cell: (r) => num(r.reports, 0) },
                ]}
              />
              <Coverage data={d} />
            </>
          )}
        </Load>
      </Panel>
      {selected && (
        <Panel
          title={selected.routeKey}
          description={
            selected.source + " / " + selected.trigger + " · " + selected.build
          }
          actions={<OutlierToggle value={outliers} onChange={setOutliers} />}
        >
          <Load query={detail}>
            {(d) => (
              <>
                <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                  <Stat
                    label="Report median P50"
                    value={ms(d.medianReportP50Ms)}
                  />
                  <Stat
                    label="Report median P95"
                    value={ms(d.medianReportP95Ms)}
                  />
                  <Stat
                    label="Report median P99"
                    value={ms(d.medianReportP99Ms)}
                  />
                  <Stat
                    label="Median failure rate"
                    value={pct(d.medianReportFailureRate)}
                  />
                </div>
                <div className="mt-4">
                  <DataTable
                    rows={Object.entries(d.resources)}
                    rowKey={(r) => r[0]}
                    columns={[
                      {
                        name: "Resource",
                        cell: (r) => r[0].replace(/([A-Z])/g, " $1"),
                      },
                      { name: "Median", cell: (r) => num(r[1].median) },
                      {
                        name: "Eligible reports",
                        cell: (r) => num(r[1].reports, 0),
                      },
                    ]}
                  />
                </div>
                <p className="mt-3 text-xs text-muted-foreground">
                  {d.included} eligible latency samples ·{" "}
                  {d.statisticalOutliers} outliers · {d.duplicateReports}{" "}
                  duplicate reports excluded. Resource eligibility is
                  independent of latency outlier filtering.
                </p>
                <Coverage data={d} />
              </>
            )}
          </Load>
        </Panel>
      )}
      {selected && (
        <EndpointComparison
          key={key(selected)}
          selected={selected}
          date={date}
        />
      )}
    </>
  );
}
type Instance = {
  instance_id: string;
  firstReportDate: string;
  lastReportDate: string;
  reports: number;
};
type History = {
  report_date: string;
  git_sha: string | null;
  app_version: string;
  payload_bytes: number;
  doStatus: string;
  aeStatus: string;
  overview: Array<{ build: string; p95: number | null }>;
};
export function Instances() {
  const p = usePages();
  const [selected, setSelected] = useState("");
  const q = useApi<Page<Instance>>("/api/admin/instances", {
    cursor: p.cursor,
  });
  const history = useApi<{ items: History[] }>(
    "/api/admin/instances/" + encodeURIComponent(selected) + "/history",
    {},
    !!selected,
  );
  return (
    <>
      <PageTitle
        title="Instances"
        description="Claimed pseudonymous identities and their retained report history. An ID is not a verified installation."
      />
      <Panel title="Retained instances">
        <Load query={q}>
          {(d) => (
            <>
              <DataTable
                rows={d.items}
                rowKey={(r) => r.instance_id}
                columns={[
                  {
                    name: "Instance",
                    cell: (r) => (
                      <Button
                        variant="link"
                        onClick={() => setSelected(r.instance_id)}
                      >
                        <code>{r.instance_id}</code>
                      </Button>
                    ),
                  },
                  { name: "First report", cell: (r) => r.firstReportDate },
                  { name: "Last report", cell: (r) => r.lastReportDate },
                  { name: "Reports", cell: (r) => num(r.reports, 0) },
                ]}
              />
              <Pager
                page={p.page}
                next={d.nextCursor}
                onPrevious={p.previous}
                onNext={() => d.nextCursor && p.next(d.nextCursor)}
              />
            </>
          )}
        </Load>
      </Panel>
      {selected && (
        <Panel title="Instance history" description={selected}>
          <Load query={history}>
            {(d) => (
              <DataTable
                rows={d.items}
                rowKey={(r) => r.report_date}
                columns={[
                  { name: "Date (UTC)", cell: (r) => r.report_date },
                  {
                    name: "Current build",
                    cell: (r) => (
                      <code title={r.git_sha ?? undefined}>
                        {r.app_version} · {short(r.git_sha)}
                      </code>
                    ),
                  },
                  {
                    name: "Historical report P95",
                    cell: (r) => (
                      <div className="space-y-1">
                        {r.overview.length
                          ? r.overview.map((b, i) => (
                              <div key={b.build + i}>
                                <code>{b.build}</code> · {ms(b.p95)}
                              </div>
                            ))
                          : "—"}
                      </div>
                    ),
                  },
                  {
                    name: "AE / DO",
                    cell: (r) => r.aeStatus + " / " + r.doStatus,
                  },
                  { name: "Size", cell: (r) => bytes(r.payload_bytes) },
                ]}
              />
            )}
          </Load>
        </Panel>
      )}
    </>
  );
}
type ErrorRow = Dim & {
  code: string | null;
  operation: string | null;
  category: string | null;
  resultClass: string;
  estimatedInvocations: number;
  medianReportEstimatedInvocations: number;
};
type Fingerprint = Dim & {
  code: string;
  fingerprint: string;
  example: unknown;
};
export function Errors() {
  const { date } = useDate();
  const [sample, setSample] = useState<Fingerprint | null>(null);
  const q = useApi<
    Cohort & { aggregates: ErrorRow[]; fingerprints: Fingerprint[] }
  >("/api/admin/errors", { date });
  return (
    <>
      <PageTitle
        title="Errors"
        description="Aggregated estimates and retained diagnostic samples are intentionally separate."
      />
      <Notice>
        All counts are self-reported estimates. Fingerprint counts indicate
        reports containing a sample, not total error occurrences.
      </Notice>
      <Load query={q}>
        {(d) => (
          <>
            <Panel title="Error aggregates">
              <DataTable
                rows={d.aggregates}
                rowKey={(r, i) => key(r) + i}
                columns={[
                  { name: "Code", cell: (r) => <code>{r.code ?? "—"}</code> },
                  {
                    name: "Route / build",
                    cell: (r) => (
                      <div className="max-w-[350px] whitespace-normal break-all">
                        {r.routeKey}
                        <div className="text-muted-foreground">{r.build}</div>
                      </div>
                    ),
                  },
                  { name: "Reports", cell: (r) => num(r.reports, 0) },
                  {
                    name: "Estimated total",
                    cell: (r) => num(r.estimatedInvocations),
                  },
                  {
                    name: "Report median",
                    cell: (r) => num(r.medianReportEstimatedInvocations),
                  },
                ]}
              />
            </Panel>
            <Panel title="Error fingerprints">
              <DataTable
                rows={d.fingerprints}
                rowKey={(r, i) => key(r) + r.fingerprint + i}
                columns={[
                  {
                    name: "Fingerprint",
                    cell: (r) => (
                      <Button variant="link" onClick={() => setSample(r)}>
                        <code>{r.fingerprint}</code>
                      </Button>
                    ),
                  },
                  { name: "Code", cell: (r) => r.code },
                  { name: "Build", cell: (r) => r.build },
                  { name: "Reports", cell: (r) => num(r.reports, 0) },
                ]}
              />
              <Coverage data={d} />
            </Panel>
          </>
        )}
      </Load>
      {sample && (
        <Panel
          title={"Diagnostic " + sample.fingerprint}
          description={sample.routeKey + " · " + sample.build}
          actions={
            <Button variant="outline" onClick={() => setSample(null)}>
              Close
            </Button>
          }
        >
          <JsonView value={sample.example} />
        </Panel>
      )}
    </>
  );
}
type Hotspot = Dim & {
  kind: string;
  queryId: string;
  variant: string | null;
  granularity: string;
  reportedWeightedValue: number;
  medianReportWeightedValue: number;
  estimatedInvocations: number;
};
export function Queries() {
  const { date } = useDate();
  const [filter, setFilter] = useState("");
  const q = useApi<Cohort & { items: Hotspot[] }>("/api/admin/hotspots", {
    date,
  });
  return (
    <>
      <PageTitle
        title="SQL hotspots"
        description="Query IDs, variants and granularity. Weighted values are not interchangeable between hotspot kinds."
      />
      <Panel
        title="Hotspots"
        actions={
          <select
            className="pulse-control"
            aria-label="Hotspot kind"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="">All kinds</option>
            <option>api-hot</option>
            <option>sql-engine-fallback</option>
            <option>scan</option>
          </select>
        }
      >
        <Load query={q}>
          {(d) => (
            <>
              <DataTable
                rows={d.items.filter((r) => !filter || r.kind === filter)}
                rowKey={(r, i) => key(r) + i}
                columns={[
                  {
                    name: "Query",
                    cell: (r) => (
                      <div>
                        <code>{r.queryId}</code>
                        <div className="text-muted-foreground">
                          {r.variant ?? "—"} · {r.granularity}
                        </div>
                      </div>
                    ),
                  },
                  { name: "Kind", cell: (r) => r.kind },
                  { name: "Build", cell: (r) => r.build },
                  {
                    name: "Route",
                    cell: (r) => (
                      <span className="block max-w-[260px] whitespace-normal break-all">
                        {r.routeKey}
                      </span>
                    ),
                  },
                  { name: "Reports", cell: (r) => num(r.reports, 0) },
                  {
                    name: "Reported total",
                    cell: (r) => num(r.reportedWeightedValue),
                  },
                  {
                    name: "Report median",
                    cell: (r) => num(r.medianReportWeightedValue),
                  },
                ]}
              />
              <Coverage data={d} />
            </>
          )}
        </Load>
      </Panel>
    </>
  );
}
type DOData = Cohort & {
  metric: string;
  metrics: string[];
  reportSamples: number;
  eligibleReports: number;
  excludedReports: number;
  medianReportMaximum: number | null;
  medianReportMean: number | null;
  maximumObserved: number | null;
};
export function DurableObjects() {
  const { date } = useDate();
  const [metric, setMetric] = useState("cursorLag");
  const [metrics, setMetrics] = useState<string[]>([]);
  const q = useApi<DOData>("/api/admin/durable-objects", { date, metric });
  // Keep the options while another metric loads.
  if (q.data && q.data.metrics !== metrics) setMetrics(q.data.metrics);
  return (
    <>
      <PageTitle
        title="Durable Objects"
        description="Sampled DO diagnostic snapshots, not complete site inventories or daily cumulative totals."
        actions={
          <Field label="Metric">
            <select
              className="pulse-control"
              value={metric}
              onChange={(e) => setMetric(e.target.value)}
            >
              {[...new Set([metric, ...metrics])].sort().map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </Field>
        }
      />
      <Load query={q}>
        {(d) => (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
              <Stat label="Sampled reports" value={num(d.reportSamples, 0)} />
              <Stat
                label="Eligible reports"
                value={num(d.eligibleReports, 0)}
              />
              <Stat
                label="Excluded reports"
                value={num(d.excludedReports, 0)}
              />
              <Stat
                label="Median report mean"
                value={num(d.medianReportMean)}
              />
              <Stat
                label="Median report maximum"
                value={num(d.medianReportMaximum)}
              />
              <Stat label="Maximum observed" value={num(d.maximumObserved)} />
            </div>
            <Panel title="Coverage">
              <Coverage data={d} />
              <Notice>
                Missing or inconsistent metric coverage is excluded, never
                converted to zero. Compare only identical metric names.
              </Notice>
            </Panel>
          </>
        )}
      </Load>
    </>
  );
}
type ReportRow = {
  instance_id: string;
  report_date: string;
  app_version: string;
  git_sha: string | null;
  payload_bytes: number;
  received_at: number;
};
export function Reports() {
  const { date } = useDate();
  const p = usePages();
  const [selected, setSelected] = useState<ReportRow | null>(null);
  const q = useApi<Page<ReportRow>>("/api/admin/reports", {
    date,
    cursor: p.cursor,
  });
  const raw = useApi<unknown>(
    "/api/admin/reports/" +
      encodeURIComponent(selected?.instance_id ?? "") +
      "/" +
      encodeURIComponent(selected?.report_date ?? ""),
    {},
    !!selected,
  );
  return (
    <>
      <PageTitle
        title="Reports"
        description="Inspect the exact validated payload stored for a claimed instance and UTC report date."
      />
      <Panel title="Received reports">
        <Load query={q}>
          {(d) => (
            <>
              <DataTable
                rows={d.items}
                rowKey={(r) => r.instance_id}
                columns={[
                  {
                    name: "Instance",
                    cell: (r) => (
                      <Button variant="link" onClick={() => setSelected(r)}>
                        <code>{r.instance_id}</code>
                      </Button>
                    ),
                  },
                  {
                    name: "Build",
                    cell: (r) => (
                      <code title={r.git_sha ?? undefined}>
                        {r.app_version} · {short(r.git_sha)}
                      </code>
                    ),
                  },
                  { name: "Size", cell: (r) => bytes(r.payload_bytes) },
                  {
                    name: "Received (UTC)",
                    cell: (r) => new Date(r.received_at * 1000).toISOString(),
                  },
                ]}
              />
              <Pager
                page={p.page}
                next={d.nextCursor}
                onPrevious={p.previous}
                onNext={() => d.nextCursor && p.next(d.nextCursor)}
              />
            </>
          )}
        </Load>
      </Panel>
      {selected && (
        <Panel
          title="Report payload"
          description={selected.instance_id + " · " + selected.report_date}
          actions={
            <Button variant="outline" onClick={() => setSelected(null)}>
              Close
            </Button>
          }
        >
          <Load query={raw}>{(d) => <JsonView value={d} />}</Load>
        </Panel>
      )}
    </>
  );
}
type Status = {
  ingestEnabled: boolean;
  buildSyncEnabled: boolean;
  retentionDays: number;
  maxReportBytes: number;
  budget: { reports: number; new_instances: number; bytes: number } | null;
  limits: { reports: number; newInstances: number; bytes: number };
  day: string;
};
export function Ingestion() {
  const q = useApi<Status>("/api/admin/status");
  return (
    <>
      <PageTitle
        title="Ingestion"
        description="Receiver configuration and current UTC admission budget. Changes are managed through deployment configuration."
      />
      <Load query={q}>
        {(d) => (
          <>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat
                label="Public ingestion"
                value={d.ingestEnabled ? "Enabled" : "Disabled"}
              />
              <Stat
                label="Build sync"
                value={d.buildSyncEnabled ? "Enabled" : "Disabled"}
              />
              <Stat label="Raw retention" value={d.retentionDays + " days"} />
              <Stat label="Max body" value={bytes(d.maxReportBytes)} />
            </div>
            <Panel title={"Admission budget · " + d.day}>
              {[
                ["Reports", d.budget?.reports ?? 0, d.limits.reports, false],
                [
                  "New identities",
                  d.budget?.new_instances ?? 0,
                  d.limits.newInstances,
                  false,
                ],
                ["Bytes", d.budget?.bytes ?? 0, d.limits.bytes, true],
              ].map(([label, value, limit, isBytes]) => (
                <div className="mb-4" key={String(label)}>
                  <div className="flex justify-between text-xs">
                    <span>{String(label)}</span>
                    <span>
                      {isBytes ? bytes(value) : num(value, 0)} /{" "}
                      {isBytes ? bytes(limit) : num(limit, 0)}
                    </span>
                  </div>
                  <div className="mt-2 h-2 bg-muted">
                    <div
                      className="h-full bg-brand-solid"
                      style={{
                        width:
                          Math.min(100, (Number(value) / Number(limit)) * 100) +
                          "%",
                      }}
                    />
                  </div>
                </div>
              ))}
            </Panel>
            <Notice>
              Ingestion is intentionally unauthenticated. Admission limits
              protect accepted storage, not the truth of submitted metrics.
            </Notice>
          </>
        )}
      </Load>
    </>
  );
}
