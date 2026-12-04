import type { ReactNode } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@insightflare/ui/card";
import { Button } from "@insightflare/ui/button";
import { RiRefreshLine, RiInformationLine } from "@remixicon/react";
export const num = (v: unknown, digits = 1) =>
  typeof v === "number" && Number.isFinite(v)
    ? v.toLocaleString("en-US", { maximumFractionDigits: digits })
    : "—";
export const ms = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? num(v) + " ms" : "—";
export const pct = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? num(v * 100) + "%" : "—";
export const bytes = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? num(v / 1024) + " KiB" : "—";
export const short = (v: string | null | undefined, n = 12) =>
  v ? v.slice(0, n) : "—";
export function PageTitle({
  title,
  description,
  actions,
}: {
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-1 text-xs text-muted-foreground max-w-3xl">
          {description}
        </p>
      </div>
      {actions}
    </div>
  );
}
export function Panel({
  title,
  description,
  children,
  actions,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <CardTitle>{title}</CardTitle>
            {description && <CardDescription>{description}</CardDescription>}
          </div>
          {actions}
        </div>
      </CardHeader>
      <CardContent>{children}</CardContent>
    </Card>
  );
}
export function Stat({
  label,
  value,
  note,
}: {
  label: string;
  value: ReactNode;
  note?: string;
}) {
  return (
    <Card size="sm">
      <CardContent>
        <div className="text-xs text-muted-foreground">{label}</div>
        <div className="mt-2 text-2xl font-semibold tabular-nums tracking-tight">
          {value}
        </div>
        {note && (
          <div className="mt-1 text-xs text-muted-foreground">{note}</div>
        )}
      </CardContent>
    </Card>
  );
}
export function Notice({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 border border-border bg-muted/35 p-3 text-xs leading-relaxed text-muted-foreground">
      <RiInformationLine className="size-4 shrink-0" />
      <div>{children}</div>
    </div>
  );
}
export function Empty({
  message = "No reports for the selected scope.",
}: {
  message?: string;
}) {
  return (
    <div className="py-12 text-center text-xs text-muted-foreground">
      {message}
    </div>
  );
}
export function Load<T>({
  query,
  children,
}: {
  query: UseQueryResult<T, Error>;
  children: (data: T) => ReactNode;
}) {
  if (query.isPending)
    return (
      <div className="space-y-3 py-4" aria-busy="true" aria-label="Loading">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-9 animate-pulse bg-muted" />
        ))}
      </div>
    );
  if (query.isError)
    return (
      <div role="alert" className="border border-border p-4 text-xs">
        <p className="font-medium text-danger-text">Could not load data</p>
        <p className="my-2 text-muted-foreground">{query.error.message}</p>
        <Button variant="outline" onClick={() => void query.refetch()}>
          <RiRefreshLine />
          Retry
        </Button>
      </div>
    );
  return <>{children(query.data)}</>;
}
export type Column<T> = { name: string; cell: (row: T) => ReactNode };
export function DataTable<T>({
  rows,
  columns,
  rowKey,
  empty,
}: {
  rows: T[];
  columns: Column<T>[];
  rowKey: (row: T, index: number) => string;
  empty?: string;
}) {
  if (!rows.length) return <Empty message={empty} />;
  return (
    <div className="overflow-x-auto">
      <table className="pulse-table">
        <thead>
          <tr>
            {columns.map((col) => (
              <th key={col.name} scope="col">
                {col.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={rowKey(row, i)}>
              {columns.map((col) => (
                <td key={col.name}>{col.cell(row)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function Coverage({
  data,
}: {
  data: {
    reportsScanned?: number;
    truncated?: boolean;
    catalogTruncated?: boolean;
  };
}) {
  return (
    <div className="mt-3 flex flex-wrap gap-2 text-xs text-muted-foreground">
      {data.reportsScanned !== undefined && (
        <span>{num(data.reportsScanned, 0)} reports scanned</span>
      )}
      {data.truncated && (
        <span className="text-warning-text">
          Cohort truncated — not global statistics.
        </span>
      )}
      {data.catalogTruncated && (
        <span className="text-warning-text">Catalog truncated.</span>
      )}
    </div>
  );
}
export function Field({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground">
      {label}
      {children}
    </label>
  );
}
export function JsonView({ value }: { value: unknown }) {
  return (
    <pre className="max-h-[480px] overflow-auto border border-border bg-muted/30 p-3 text-xs leading-relaxed whitespace-pre-wrap break-all">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

// Small, accessible bars using report-level values. No chart runtime or fake trend.
export function MetricBars({
  items,
}: {
  items: Array<{ label: string; value: number | null }>;
}) {
  const valid = items.filter(
    (row): row is { label: string; value: number } =>
      row.value !== null && Number.isFinite(row.value) && row.value >= 0,
  );
  if (!valid.length) return <Empty message="No eligible latency samples." />;
  const maximum = Math.max(1, ...valid.map((r) => r.value));
  return (
    <div
      className="space-y-3"
      role="img"
      aria-label="Report-level P95 latency comparison"
    >
      {valid.map((row) => (
        <div
          key={row.label}
          className="grid grid-cols-[minmax(90px,1fr)_minmax(70px,2fr)_auto] items-center gap-2 text-xs"
        >
          <span className="truncate font-mono" title={row.label}>
            {row.label}
          </span>
          <div className="h-3 bg-muted">
            <div
              className="h-full bg-brand-solid"
              style={{ width: (row.value / maximum) * 100 + "%" }}
            />
          </div>
          <span className="tabular-nums">{ms(row.value)}</span>
        </div>
      ))}
    </div>
  );
}

export function Pager({
  page,
  next,
  onPrevious,
  onNext,
}: {
  page: number;
  next: string | null | undefined;
  onPrevious: () => void;
  onNext: () => void;
}) {
  return (
    <div className="mt-3 flex items-center justify-end gap-2">
      <span className="text-xs text-muted-foreground">Page {page + 1}</span>
      <Button variant="outline" disabled={!page} onClick={onPrevious}>
        Previous
      </Button>
      <Button variant="outline" disabled={!next} onClick={onNext}>
        Next
      </Button>
    </div>
  );
}
