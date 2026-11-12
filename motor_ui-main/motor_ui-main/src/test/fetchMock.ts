import { vi } from "vitest";

export const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string>) }, ...init });

export const sessionBody = (over: Partial<{ access: string; refresh: string; role: string; id: string; name: string; must: boolean; expires_in: number }> = {}) => ({
  access_token: over.access ?? "access-1",
  token_type: "bearer",
  expires_in: over.expires_in ?? 900,
  refresh_token: over.refresh ?? "refresh-1",
  user: { user_id: `${over.role ?? "analyst"}:${over.id ?? "ANL001"}`, role: over.role ?? "analyst", id: over.id ?? "ANL001", name: over.name ?? "Susan", must_change_password: over.must ?? false },
});

type Call = { url: string; method: string; headers: Headers; body: BodyInit | null | undefined };
type Handler = (call: Call) => Response | Promise<Response>;

/**
 * Scripted fetch. Register handlers per "METHOD /path" (matched against the URL's path); a handler can be a single
 * Response factory or an array used as a queue (the last entry repeats). `calls` records every request.
 */
export function mockFetch() {
  const handlers = new Map<string, Handler[]>();
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const path = new URL(url, "http://x").pathname;
    const method = (init.method || "GET").toUpperCase();
    const call: Call = { url, method, headers: new Headers(init.headers), body: init.body };
    calls.push(call);
    const q = handlers.get(`${method} ${path}`);
    if (!q || q.length === 0) throw new Error(`mockFetch: no handler for ${method} ${path}`);
    const h = q.length > 1 ? q.shift()! : q[0];
    return h(call);
  });
  return {
    fn,
    calls,
    on(route: string, ...hs: Handler[]) { handlers.set(route, hs); return this; },
    count(route: string) { const [m, p] = route.split(" "); return calls.filter((c) => c.method === m && new URL(c.url, "http://x").pathname === p).length; },
  };
}
