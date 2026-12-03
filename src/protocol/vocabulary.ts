const NON_API_ROUTES = new Set([
  "api.other",
  "page.other",
  "page.dashboard.workspace",
  "page.dashboard.team",
  "page.dashboard.other",
  "page.dashboard.analytics.overview",
  "page.dashboard.analytics.pages",
  "page.dashboard.analytics.referrers",
  "page.dashboard.analytics.campaigns",
  "page.dashboard.analytics.browsers",
  "page.dashboard.analytics.devices",
  "page.dashboard.analytics.geo",
  "page.dashboard.analytics.performance",
  "page.dashboard.analytics.events",
  "page.dashboard.analytics.visitors",
  "page.dashboard.analytics.sessions",
  "server_function.handler",
  "server_function.dashboard.bootstrap",
  "do.ingest",
  "do.snapshot",
  "do.active",
  "do.diagnostic",
  "do.reconcile",
  "do.flush",
  "do.ws",
  "do.other",
  "do.alarm",
  "do.websocket",
  "scheduled.tasks",
]);
export function safeReportRoute(
  route: string,
  registered: ReadonlySet<string>,
) {
  if (NON_API_ROUTES.has(route) || registered.has(route)) return route;
  return "api.other";
}

export const DO_REPORT_METRICS = [
  "bufferedVisits",
  "dirtyVisits",
  "bufferedCustomEvents",
  "openStale",
  "openTimedOut",
  "openHardAged",
  "openFutureSkewed",
  "stuckDirtyVisits",
  "dirtyCustomEvents",
  "stuckDirtyCustomEvents",
  "flushAttempts",
  "v1MaxRowFlushAttempts",
  "cursorLag",
  "tailBytes",
  "headBytes",
  "checkpointBytes",
  "hotVisits",
  "coldVisits",
  "hotOverflow",
  "sessions",
  "dependencies",
  "quarantined",
  "walLinesRead",
  "walBlocksRead",
  "walBytesRead",
  "coldSegmentsRead",
  "coldBytesRead",
  "visitHeap",
  "sessionHeap",
  "idleHeap",
  "overflowIdleHeap",
  "detachedHeap",
  "alarmMissing",
  "alarmOverdueMs",
  "backoffMs",
] as const;

export function safeBuildVersion(value: unknown): string {
  return typeof value === "string" &&
    /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:alpha|beta|rc|dev|nightly)(?:[.-]\d{1,8})?)?(?:\+[0-9a-f]{7,12})?$/.test(
      value,
    )
    ? value
    : "unknown";
}
