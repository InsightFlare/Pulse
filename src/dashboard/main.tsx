import { useEffect, useState, useMemo, useCallback } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRoute,
  createRouter,
  createHashHistory,
  RouterProvider,
  Outlet,
  Link,
} from "@tanstack/react-router";
import { Button } from "@insightflare/ui/button";
import { Input } from "@insightflare/ui/input";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
} from "@insightflare/ui/card";
import {
  RiPulseLine,
  RiDashboardLine,
  RiGitCommitLine,
  RiServerLine,
  RiRouteLine,
  RiErrorWarningLine,
  RiDatabase2Line,
  RiFileList3Line,
  RiSettings3Line,
  RiLogoutBoxRLine,
  RiSunLine,
  RiMoonLine,
  RiCodeSSlashLine,
} from "@remixicon/react";
import {
  DateContext,
  SessionContext,
  useDate,
  useSession,
  request,
  yesterday,
} from "./api";
import {
  Overview,
  Builds,
  Endpoints,
  Instances,
  Errors,
  Queries,
  DurableObjects,
  Reports,
  Ingestion,
} from "./pages";
import "./styles.css";

const nav = [
  { path: "/", name: "Overview", icon: RiDashboardLine, component: Overview },
  { path: "/builds", name: "Builds", icon: RiGitCommitLine, component: Builds },
  {
    path: "/endpoints",
    name: "Endpoints",
    icon: RiRouteLine,
    component: Endpoints,
  },
  {
    path: "/queries",
    name: "SQL hotspots",
    icon: RiCodeSSlashLine,
    component: Queries,
  },
  {
    path: "/errors",
    name: "Errors",
    icon: RiErrorWarningLine,
    component: Errors,
  },
  {
    path: "/durable-objects",
    name: "Durable Objects",
    icon: RiDatabase2Line,
    component: DurableObjects,
  },
  {
    path: "/instances",
    name: "Instances",
    icon: RiServerLine,
    component: Instances,
  },
  {
    path: "/reports",
    name: "Reports",
    icon: RiFileList3Line,
    component: Reports,
  },
  {
    path: "/ingestion",
    name: "Ingestion",
    icon: RiSettings3Line,
    component: Ingestion,
  },
] as const;
function Brand() {
  return (
    <div className="flex items-center gap-2">
      <RiPulseLine className="size-7 text-brand-text" />
      <div>
        <div className="text-sm font-semibold leading-tight">
          InsightFlare Pulse
        </div>
        <div className="text-[10px] text-muted-foreground">
          Performance intelligence
        </div>
      </div>
    </div>
  );
}
function ThemeButton() {
  const [dark, setDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={dark ? "Light theme" : "Dark theme"}
      onClick={() => setDark((v) => !v)}
    >
      {dark ? <RiSunLine /> : <RiMoonLine />}
    </Button>
  );
}
function Shell() {
  const { logout } = useSession();
  const { date, setDate } = useDate();
  return (
    <div className="min-h-screen md:grid md:grid-cols-[220px_minmax(0,1fr)]">
      <aside className="border-b border-border bg-card md:sticky md:top-0 md:h-screen md:border-b-0 md:border-r">
        <div className="flex h-16 items-center border-b border-border px-4">
          <Brand />
        </div>
        <nav
          aria-label="Pulse navigation"
          className="flex overflow-x-auto md:flex-col md:gap-1 md:p-3"
        >
          {nav.map(({ path, name, icon: Icon }) => (
            <Link
              key={path}
              to={path}
              activeOptions={{ exact: true }}
              className="pulse-nav"
            >
              <Icon className="size-4 shrink-0" />
              {name}
            </Link>
          ))}
        </nav>
        <div className="hidden px-4 py-4 text-xs text-muted-foreground md:block">
          Private diagnostics
          <br />
          Report identity is unverified.
        </div>
      </aside>
      <main className="min-w-0">
        <header className="sticky top-0 z-20 flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-border bg-background px-4 py-2 md:px-6">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>UTC date</span>
            <input
              className="pulse-control"
              aria-label="Report date (UTC)"
              type="date"
              max={yesterday()}
              value={date}
              onChange={(e) => {
                if (
                  /^\d{4}-\d{2}-\d{2}$/.test(e.target.value) &&
                  e.target.value <= yesterday()
                )
                  setDate(e.target.value);
              }}
            />
          </div>
          <div className="flex items-center gap-2">
            <ThemeButton />
            <Button variant="outline" onClick={logout}>
              <RiLogoutBoxRLine />
              Sign out
            </Button>
          </div>
        </header>
        <div className="mx-auto flex max-w-[1500px] flex-col gap-4 p-4 md:p-6">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
const rootRoute = createRootRoute({ component: Shell });
const routes = nav.map(({ path, component: Component }) =>
  createRoute({
    getParentRoute: () => rootRoute,
    path,
    component: () => {
      const { date } = useDate();
      return <Component key={date} />;
    },
  }),
);
const router = createRouter({
  routeTree: rootRoute.addChildren(routes),
  history: createHashHistory(),
  defaultNotFoundComponent: () => (
    <div className="p-4">
      <h1 className="text-lg">Page not found</h1>
      <Link to="/">Back to overview</Link>
    </div>
  ),
});
declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
function Login({ onLogin }: { onLogin: (token: string) => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <div className="grid min-h-screen place-items-center p-4">
      <div className="w-full max-w-[400px] space-y-5">
        <div className="flex justify-between">
          <Brand />
          <ThemeButton />
        </div>
        <Card>
          <CardHeader>
            <CardTitle>Administrator access</CardTitle>
            <CardDescription>
              Enter the configured administrator token to view private
              diagnostics. It is kept only in memory for this session.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                if (busy) return;
                setBusy(true);
                setError("");
                try {
                  await request<{ ok: boolean }>(token, "/api/admin/session");
                  onLogin(token);
                  setToken("");
                } catch {
                  setError(
                    "Access denied or service unavailable. Check the token and receiver configuration.",
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              <label className="flex flex-col gap-2 text-xs">
                Administrator token
                <Input
                  type="password"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  required
                  maxLength={4096}
                />
              </label>
              {error && (
                <p role="alert" className="text-xs text-danger-text">
                  {error}
                </p>
              )}
              <Button
                type="submit"
                className="w-full"
                disabled={busy || token.length < 32}
              >
                {busy ? "Checking…" : "Sign in"}
              </Button>
            </form>
          </CardContent>
        </Card>
        <p className="text-center text-xs text-muted-foreground">
          No report data is loaded before authentication.
        </p>
      </div>
    </div>
  );
}
function App() {
  const [token, setToken] = useState("");
  const [date, setDate] = useState(yesterday);
  const client = useMemo(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
    [token],
  );
  const logout = useCallback(() => {
    void client.cancelQueries();
    client.clear();
    setToken("");
  }, [client]);
  useEffect(() => {
    if (window.matchMedia("(prefers-color-scheme: dark)").matches)
      document.documentElement.classList.add("dark");
  }, []);
  if (!token) return <Login onLogin={setToken} />;
  return (
    <SessionContext.Provider value={{ token, logout }}>
      <QueryClientProvider client={client}>
        <DateContext.Provider value={{ date, setDate }}>
          <RouterProvider router={router} />
        </DateContext.Provider>
      </QueryClientProvider>
    </SessionContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
