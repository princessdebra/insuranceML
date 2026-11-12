import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import type { Role } from "./roles";
import { __resetApiClientForTests, apiFetch, describeResponse, fetchBlob, setAuthRedirect, setErrorNotifier } from "./apiClient";
import { __resetSessionForTests, getAccessToken, getSnapshot, login } from "./session";

const API = "http://127.0.0.1:8010";
const url = (p: string) => `${API}${p}`;

/** Sign in as `role` through the real login() so the session module is in a realistic state. */
async function signedIn(f: ReturnType<typeof mockFetch>, over: Parameters<typeof sessionBody>[0] = {}) {
  f.on("POST /auth/login", () => json(sessionBody(over)));
  vi.stubGlobal("fetch", f.fn);
  await login((over.role as Role | undefined) ?? "analyst", over.id ?? "ANL001", "pw-pw-pw-pw");
}

describe("apiFetch", () => {
  const redirect = vi.fn();
  const notify = vi.fn();
  beforeEach(() => {
    __resetSessionForTests(); __resetApiClientForTests(); localStorage.clear(); sessionStorage.clear();
    redirect.mockReset(); notify.mockReset();
    setAuthRedirect(redirect); setErrorNotifier(notify);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  describe("attaching the token", () => {
    it("sends Authorization: Bearer <access token>", async () => {
      const f = mockFetch().on("GET /api/thing", () => json({ ok: true }));
      await signedIn(f, { access: "TOKEN-1" });
      await apiFetch(url("/api/thing"));
      expect(f.calls.at(-1)!.headers.get("authorization")).toBe("Bearer TOKEN-1");
    });

    it("keeps caller headers and leaves multipart bodies alone", async () => {
      const f = mockFetch().on("POST /api/up", () => json({ ok: true }));
      await signedIn(f);
      const fd = new FormData(); fd.append("photos", new Blob(["x"]), "a.jpg");
      await apiFetch(url("/api/up"), { method: "POST", body: fd, headers: { accept: "application/json" } });
      const sent = f.calls.at(-1)!;
      expect(sent.headers.get("accept")).toBe("application/json");
      expect(sent.headers.get("content-type")).toBeNull();     // the browser adds the multipart boundary
      expect(sent.body).toBe(fd);
    });

    it("auth:false sends no credentials", async () => {
      const f = mockFetch().on("GET /public", () => json({}));
      await signedIn(f);
      await apiFetch(url("/public"), { auth: false });
      expect(f.calls.at(-1)!.headers.get("authorization")).toBeNull();
    });

    it("refreshes BEFORE sending when the access token is about to expire", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = mockFetch()
        .on("POST /auth/refresh", () => json(sessionBody({ access: "FRESH", refresh: "R2" })))
        .on("GET /api/thing", () => json({ ok: true }));
      await signedIn(f, { access: "SHORT", expires_in: 25 });
      vi.setSystemTime(Date.now() + 10_000);          // 15 s left: inside the 20 s skew
      await apiFetch(url("/api/thing"));
      expect(f.count("POST /auth/refresh")).toBe(1);
      expect(f.calls.at(-1)!.headers.get("authorization")).toBe("Bearer FRESH");
    });
  });

  describe("401 handling", () => {
    it("calls /auth/refresh once and retries the original request with the new token", async () => {
      const f = mockFetch()
        .on("GET /api/thing", (c) => (c.headers.get("authorization") === "Bearer NEW" ? json({ ok: true }) : json({ detail: "Token expired" }, { status: 401 })))
        .on("POST /auth/refresh", () => json(sessionBody({ access: "NEW", refresh: "R2" })));
      await signedIn(f, { access: "OLD" });
      const res = await apiFetch(url("/api/thing"));
      expect(res.status).toBe(200);
      expect(f.count("GET /api/thing")).toBe(2);
      expect(f.count("POST /auth/refresh")).toBe(1);
      expect(getAccessToken()).toBe("NEW");
      expect(redirect).not.toHaveBeenCalled();
    });

    it("parallel requests that all get a 401 share ONE refresh (refresh tokens are single use)", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const f = mockFetch()
        .on("GET /api/a", (c) => (c.headers.get("authorization") === "Bearer NEW" ? json({ n: "a" }) : json({}, { status: 401 })))
        .on("GET /api/b", (c) => (c.headers.get("authorization") === "Bearer NEW" ? json({ n: "b" }) : json({}, { status: 401 })))
        .on("GET /api/c", (c) => (c.headers.get("authorization") === "Bearer NEW" ? json({ n: "c" }) : json({}, { status: 401 })))
        .on("POST /auth/refresh", async () => { await gate; return json(sessionBody({ access: "NEW", refresh: "R2" })); });
      await signedIn(f, { access: "OLD" });
      const all = Promise.all([apiFetch(url("/api/a")), apiFetch(url("/api/b")), apiFetch(url("/api/c"))]);
      await vi.waitFor(() => expect(f.count("POST /auth/refresh")).toBe(1));   // all three are parked on the same refresh
      release();
      const results = await all;
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(f.count("POST /auth/refresh")).toBe(1);
      expect(redirect).not.toHaveBeenCalled();
    });

    it("retries a multipart upload with the same FormData after refreshing", async () => {
      const f = mockFetch()
        .on("POST /api/up", (c) => (c.headers.get("authorization") === "Bearer NEW" ? json({ ok: true }) : json({}, { status: 401 })))
        .on("POST /auth/refresh", () => json(sessionBody({ access: "NEW", refresh: "R2" })));
      await signedIn(f, { access: "OLD" });
      const fd = new FormData(); fd.append("photos", new Blob(["x"]), "a.jpg");
      const res = await apiFetch(url("/api/up"), { method: "POST", body: fd });
      expect(res.status).toBe(200);
      const ups = f.calls.filter((c) => c.url.endsWith("/api/up"));
      expect(ups).toHaveLength(2);
      expect(ups[0].body).toBe(fd); expect(ups[1].body).toBe(fd);
    });

    it("refresh rejected: clears the session and sends the user to THEIR portal's login page", async () => {
      const f = mockFetch()
        .on("GET /api/thing", () => json({ detail: "Token expired" }, { status: 401 }))
        .on("POST /auth/refresh", () => json({ detail: "Invalid refresh token" }, { status: 401 }));
      await signedIn(f, { role: "assessor", id: "ASS001" });
      const res = await apiFetch(url("/api/thing"));
      expect(res.status).toBe(401);
      expect(getSnapshot()).toMatchObject({ status: "anonymous", user: null, reason: "expired" });
      expect(sessionStorage.getItem("om.refresh")).toBeNull();
      expect(getAccessToken()).toBeNull();
      expect(redirect).toHaveBeenCalledTimes(1);
      expect(redirect).toHaveBeenCalledWith("/assessor/login", { reason: "expired" });
      expect(notify).toHaveBeenCalledWith(expect.stringMatching(/session has ended/i), "session-expired");
    });

    it.each([
      ["member", "/member/login"], ["analyst", "/analyst/login"], ["assessor", "/assessor/login"], ["siu", "/siu/login"],
      ["admin", "/admin/login"], ["repair_shop", "/repair-shop/login"], ["actuary", "/actuary/login"],
    ])("a dead %s session lands on %s", async (role, login_) => {
      const f = mockFetch()
        .on("GET /api/thing", () => json({}, { status: 401 }))
        .on("POST /auth/refresh", () => json({}, { status: 401 }));
      await signedIn(f, { role, id: "X1" });
      await apiFetch(url("/api/thing"));
      expect(redirect).toHaveBeenCalledWith(login_, { reason: "expired" });
    });

    it("still 401 after a successful refresh means the server refuses this user: sign out, don't loop", async () => {
      const f = mockFetch()
        .on("GET /api/thing", () => json({}, { status: 401 }))
        .on("POST /auth/refresh", () => json(sessionBody({ access: "NEW", refresh: "R2" })));
      await signedIn(f);
      const res = await apiFetch(url("/api/thing"));
      expect(res.status).toBe(401);
      expect(f.count("GET /api/thing")).toBe(2);        // original + exactly one retry
      expect(f.count("POST /auth/refresh")).toBe(1);
      expect(redirect).toHaveBeenCalledWith("/analyst/login", { reason: "expired" });
    });

    it("a 401 that is a failed credential check (wrong current password) is NOT treated as a dead session", async () => {
      const f = mockFetch().on("POST /auth/change-password", () => json({ detail: "Invalid credentials" }, { status: 401 }));
      await signedIn(f);
      const res = await apiFetch(url("/auth/change-password"), { method: "POST" });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ detail: "Invalid credentials" });   // caller can still read it
      expect(f.count("POST /auth/refresh")).toBe(0);
      expect(redirect).not.toHaveBeenCalled();
      expect(getSnapshot().status).toBe("authenticated");
    });

    it("several requests discovering the dead session at once redirect only once", async () => {
      const f = mockFetch()
        .on("GET /api/a", () => json({}, { status: 401 }))
        .on("GET /api/b", () => json({}, { status: 401 }))
        .on("POST /auth/refresh", () => json({}, { status: 401 }));
      await signedIn(f);
      await Promise.all([apiFetch(url("/api/a")), apiFetch(url("/api/b"))]);
      expect(redirect).toHaveBeenCalledTimes(1);
    });

    it("if the auth server is unreachable the session is kept (no redirect) and the caller sees the 401", async () => {
      const f = mockFetch()
        .on("GET /api/thing", () => json({}, { status: 401 }))
        .on("POST /auth/refresh", () => json({}, { status: 503 }));
      await signedIn(f);
      const res = await apiFetch(url("/api/thing"));
      expect(res.status).toBe(401);
      expect(redirect).not.toHaveBeenCalled();
      expect(getSnapshot().status).toBe("authenticated");
    });
  });

  describe("error messages shown to the user", () => {
    async function respond(status: number, body: unknown, headers: Record<string, string> = {}, opts: { silent?: boolean } = {}) {
      const f = mockFetch().on("POST /api/x", () => json(body, { status, headers }));
      await signedIn(f);
      const res = await apiFetch(url("/api/x"), { method: "POST", ...opts });
      return res;
    }

    it("429 tells the user how long to wait (Retry-After)", async () => {
      await respond(429, { detail: "Too many requests." }, { "Retry-After": "42", "X-Request-ID": "rid429" });
      expect(notify).toHaveBeenCalledTimes(1);
      const msg = notify.mock.calls[0][0] as string;
      expect(msg).toMatch(/wait 42 seconds/);
      expect(msg).toContain("rid429");
    });

    it("429 without a header still gives a sensible wait, and long waits read as minutes", async () => {
      await respond(429, {});
      expect(notify.mock.calls[0][0]).toMatch(/wait 30 seconds/);
      notify.mockReset(); __resetApiClientForTests(); setAuthRedirect(redirect); setErrorNotifier(notify);
      await respond(429, {}, { "Retry-After": "900" });
      expect(notify.mock.calls[0][0]).toMatch(/15 minutes/);
    });

    it("413 shows the server's own message (it names the limit)", async () => {
      await respond(413, { detail: "photo.jpg exceeds the 15MB limit", request_id: "r413" });
      expect(notify.mock.calls[0][0]).toContain("photo.jpg exceeds the 15MB limit");
      expect(notify.mock.calls[0][0]).toContain("r413");
    });

    it("415 shows the server's message about the file type", async () => {
      await respond(415, { detail: "scan.exe: unsupported file type (allowed: image)" });
      expect(notify.mock.calls[0][0]).toContain("unsupported file type");
    });

    it("403 is a permission message with the request id so it can be quoted to support", async () => {
      await respond(403, { detail: "Forbidden", request_id: "rid403" });
      const msg = notify.mock.calls[0][0] as string;
      expect(msg).toMatch(/don't have permission/);
      expect(msg).toContain("rid403");
    });

    it("5xx never shows server internals, only a reference to quote", async () => {
      await respond(500, { detail: "An internal error occurred.", request_id: "rid500" }, { "X-Request-ID": "rid500" });
      const msg = notify.mock.calls[0][0] as string;
      expect(msg).toMatch(/Something went wrong/);
      expect(msg).toContain("rid500");
      expect(msg).not.toMatch(/internal error occurred/);
    });

    it("the request id comes from the X-Request-ID header or the JSON body", async () => {
      const a = await describeResponse(json({ detail: "x" }, { status: 403, headers: { "X-Request-ID": "fromHeader" } }));
      const b = await describeResponse(json({ detail: "x", request_id: "fromBody" }, { status: 403 }));
      expect([a.requestId, b.requestId]).toEqual(["fromHeader", "fromBody"]);
    });

    it("FastAPI validation errors (a list) are flattened into text", async () => {
      const d = await describeResponse(json({ detail: [{ msg: "Field required" }, { msg: "Input should be a valid number" }] }, { status: 422 }));
      expect(d.message).toContain("Field required; Input should be a valid number");
    });

    it("silent:true suppresses the toast but returns the response untouched", async () => {
      const res = await respond(429, { detail: "slow down" }, { "Retry-After": "5" }, { silent: true });
      expect(notify).not.toHaveBeenCalled();
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ detail: "slow down" });   // body still readable by the caller
    });

    it("ordinary 400/404/409/422 are left to the page (no automatic toast)", async () => {
      for (const status of [400, 404, 409, 422]) await respond(status, { detail: "nope" });
      expect(notify).not.toHaveBeenCalled();
    });

    it("identical errors within a few seconds don't stack", async () => {
      const f = mockFetch().on("POST /api/x", () => json({ detail: "Forbidden" }, { status: 403 }));
      await signedIn(f);
      await apiFetch(url("/api/x"), { method: "POST" }); await apiFetch(url("/api/x"), { method: "POST" });
      expect(notify).toHaveBeenCalledTimes(1);
    });

    it("403 password_change_required goes to the change-password screen instead of a toast", async () => {
      await respond(403, { detail: "password_change_required" });
      expect(redirect).toHaveBeenCalledWith("/change-password", { reason: "password_change_required" });
      expect(notify).not.toHaveBeenCalled();
    });
  });

  describe("fetchBlob", () => {
    it("returns the file for the authenticated user", async () => {
      const f = mockFetch().on("GET /api/analysis/photos/abc/file", (c) => (c.headers.get("authorization") ? new Response("IMG", { status: 200 }) : json({}, { status: 401 })));
      await signedIn(f);
      const blob = await fetchBlob(url("/api/analysis/photos/abc/file"));
      expect(blob.size).toBe(3); // jsdom Blobs have no .text(); size proves the bytes arrived
    });

    it("throws a readable error (and no toast) when the file is refused", async () => {
      const f = mockFetch().on("GET /api/analysis/photos/zzz/file", () => json({ detail: "Not found", request_id: "r404" }, { status: 404 }));
      await signedIn(f);
      await expect(fetchBlob(url("/api/analysis/photos/zzz/file"))).rejects.toThrow(/Not found/);
      expect(notify).not.toHaveBeenCalled();
    });
  });
});
