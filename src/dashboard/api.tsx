import { createContext, useContext } from "react";
import { useQuery } from "@tanstack/react-query";
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}
export type Params = Record<string, string | undefined>;
export async function request<T>(
  token: string,
  path: string,
  params: Params = {},
  signal?: AbortSignal,
): Promise<T> {
  if (!path.startsWith("/api/admin/") || path.includes("://"))
    throw new Error("invalid_api_path");
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params))
    if (value !== undefined && value !== "") query.set(key, value);
  const response = await fetch(
    path + (query.size ? "?" + query.toString() : ""),
    {
      headers: { Authorization: "Bearer " + token, Accept: "application/json" },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal,
    },
  );
  if (!response.ok) {
    let code = "request_failed";
    try {
      const body = (await response.json()) as { error?: unknown };
      if (typeof body.error === "string" && /^[a-z_]+$/.test(body.error))
        code = body.error;
    } catch {}
    throw new ApiError(response.status, code);
  }
  return response.json() as Promise<T>;
}
export const SessionContext = createContext<{
  token: string;
  logout: () => void;
} | null>(null);
export function useSession() {
  const session = useContext(SessionContext);
  if (!session) throw new Error("missing_session");
  return session;
}
export const DateContext = createContext({
  date: "",
  setDate: (_value: string) => {},
});
export function useDate() {
  return useContext(DateContext);
}
export const yesterday = () =>
  new Date(Date.now() - 86400000).toISOString().slice(0, 10);
export function useApi<T>(path: string, params: Params = {}, enabled = true) {
  const { token, logout } = useSession();
  return useQuery({
    queryKey: [path, params],
    enabled,
    queryFn: async ({ signal }) => {
      try {
        return await request<T>(token, path, params, signal);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) logout();
        throw e;
      }
    },
    staleTime: 30000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
