import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import {
  __resetSessionForTests, bootstrapSession, clearSession, getAccessToken, getSessionId, getSessionName, getSnapshot,
  LEGACY_IDENTITY_KEYS, login, LoginError, logout, refreshSession,
} from "./session";

const API = "http://127.0.0.1:8010";

describe("session", () => {
  beforeEach(() => { __resetSessionForTests(); localStorage.clear(); sessionStorage.clear(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  describe("login", () => {
    it("keeps the access token in memory only and the refresh token in sessionStorage", async () => {
      const f = mockFetch().on("POST /auth/login", () => json(sessionBody({ access: "AAA", refresh: "RRR" })));
      vi.stubGlobal("fetch", f.fn);
      const user = await login("analyst", " ANL001 ", "pw-pw-pw-pw");
      expect(user).toMatchObject({ role: "analyst", id: "ANL001" });
      expect(getAccessToken()).toBe("AAA");
      expect(sessionStorage.getItem("om.refresh")).toBe("RRR");
      // the access token is NOT written to any storage, and nothing identity-like lands in localStorage
      const everything = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
      expect(everything).not.toContain("AAA");
      expect(localStorage.length).toBe(0);
      // the id is trimmed and the role is sent
      expect(JSON.parse(String(f.calls[0].body))).toEqual({ role: "analyst", user_id: "ANL001", password: "pw-pw-pw-pw" });
      expect(getSnapshot().status).toBe("authenticated");
      expect(getSessionId("analyst")).toBe("ANL001");
      expect(getSessionId("admin")).toBeNull();            // a session for one role never answers for another
      expect(getSessionName("analyst")).toBe("Susan");
    });

    it("wrong password gives a plain message", async () => {
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json({ detail: "Invalid credentials" }, { status: 401 })).fn);
      await expect(login("member", "MEM1", "bad")).rejects.toMatchObject({ message: "Invalid ID or password.", status: 401 });
      expect(getSnapshot().status).toBe("anonymous");
    });

    it("a locked account (401 + Retry-After) says so and how long to wait", async () => {
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json({ detail: "Invalid credentials or account temporarily locked" }, { status: 401, headers: { "Retry-After": "840" } })).fn);
      const err = (await login("member", "MEM1", "x").catch((e) => e)) as LoginError;
      expect(err.message).toMatch(/temporarily locked/);
      expect(err.message).toMatch(/14 minutes/);
      expect(err.retryAfter).toBe(840);
    });

    it("429 from the rate limiter reads differently from a lockout", async () => {
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json({ detail: "Too many requests" }, { status: 429, headers: { "Retry-After": "30" } })).fn);
      const err = (await login("member", "MEM1", "x").catch((e) => e)) as LoginError;
      expect(err.message).toMatch(/Too many attempts from this device/);
      expect(err.message).toMatch(/30 seconds/);
      expect(err.status).toBe(429);
    });

    it("an unreachable server and a 500 are reported without leaking details", async () => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      await expect(login("member", "MEM1", "x")).rejects.toMatchObject({ status: 0 });
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json({ detail: "boom" }, { status: 500, headers: { "X-Request-ID": "abc123" } })).fn);
      const err = (await login("member", "MEM1", "x").catch((e) => e)) as LoginError;
      expect(err.message).toContain("ref abc123");
      expect(err.message).not.toContain("boom");
    });
  });

  describe("logout", () => {
    it("revokes the refresh token on the server and wipes everything local", async () => {
      const f = mockFetch().on("POST /auth/login", () => json(sessionBody({ refresh: "RRR" }))).on("POST /auth/logout", () => json({ success: true }));
      vi.stubGlobal("fetch", f.fn);
      await login("analyst", "ANL001", "pw");
      localStorage.setItem("coverageFormData", "{\"claimant\":\"x\"}");
      localStorage.setItem("analystId", "ANL001");     // stale legacy identity
      await logout();
      const out = f.calls.find((c) => c.url.endsWith("/auth/logout"))!;
      expect(JSON.parse(String(out.body))).toEqual({ refresh_token: "RRR" });
      expect(getAccessToken()).toBeNull();
      expect(sessionStorage.getItem("om.refresh")).toBeNull();
      expect(localStorage.getItem("coverageFormData")).toBeNull();
      expect(localStorage.getItem("analystId")).toBeNull();
      expect(getSnapshot()).toMatchObject({ status: "anonymous", user: null, reason: "signed_out" });
    });

    it("still signs out locally when the server is unreachable", async () => {
      const f = mockFetch().on("POST /auth/login", () => json(sessionBody()));
      vi.stubGlobal("fetch", f.fn);
      await login("analyst", "ANL001", "pw");
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
      await expect(logout()).resolves.toBeUndefined();
      expect(getSnapshot().status).toBe("anonymous");
    });
  });

  describe("refresh (single flight)", () => {
    it("concurrent callers share ONE /auth/refresh request", async () => {
      sessionStorage.setItem("om.refresh", "RRR");
      let release!: (r: Response) => void;
      const gate = new Promise<Response>((res) => { release = res; });
      const f = mockFetch().on("POST /auth/refresh", () => gate);
      vi.stubGlobal("fetch", f.fn);
      const calls = [refreshSession(), refreshSession(), refreshSession()];
      release(json(sessionBody({ access: "A2", refresh: "R2" })));
      expect(await Promise.all(calls)).toEqual(["ok", "ok", "ok"]);
      expect(f.count("POST /auth/refresh")).toBe(1);
      expect(sessionStorage.getItem("om.refresh")).toBe("R2");   // rotated, single-use token replaced
    });

    it("401 means rejected; 429/5xx/network mean unreachable (the session is NOT thrown away)", async () => {
      sessionStorage.setItem("om.refresh", "RRR");
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/refresh", () => json({ detail: "x" }, { status: 401 })).fn);
      expect(await refreshSession()).toBe("rejected");
      for (const status of [429, 500, 503]) {
        vi.stubGlobal("fetch", mockFetch().on("POST /auth/refresh", () => json({}, { status })).fn);
        expect(await refreshSession()).toBe("unreachable");
      }
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
      expect(await refreshSession()).toBe("unreachable");
      expect(sessionStorage.getItem("om.refresh")).toBe("RRR");
    });

    it("with no refresh token there is nothing to refresh", async () => {
      vi.stubGlobal("fetch", vi.fn());
      expect(await refreshSession()).toBe("rejected");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("bootstrap after a page reload", () => {
    it("restores the user from the refresh token", async () => {
      sessionStorage.setItem("om.refresh", "RRR");
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/refresh", () => json(sessionBody({ role: "member", id: "MEM-D01", name: "Wanjiku" }))).fn);
      await bootstrapSession();
      expect(getSnapshot()).toMatchObject({ status: "authenticated", user: { role: "member", id: "MEM-D01" } });
    });

    it("a rejected refresh token ends the session (expired)", async () => {
      sessionStorage.setItem("om.refresh", "dead");
      vi.stubGlobal("fetch", mockFetch().on("POST /auth/refresh", () => json({ detail: "Invalid refresh token" }, { status: 401 })).fn);
      await bootstrapSession();
      expect(getSnapshot()).toMatchObject({ status: "anonymous", reason: "expired" });
      expect(sessionStorage.getItem("om.refresh")).toBeNull();
    });

    it("no refresh token: anonymous without any network call", async () => {
      vi.stubGlobal("fetch", vi.fn());
      await bootstrapSession();
      expect(getSnapshot().status).toBe("anonymous");
      expect(fetch).not.toHaveBeenCalled();
    });

    it("an unreachable server does not log the user out of their stored session", async () => {
      sessionStorage.setItem("om.refresh", "RRR");
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
      await bootstrapSession();
      expect(sessionStorage.getItem("om.refresh")).toBe("RRR");
    });
  });

  it("legacy localStorage identity keys are deleted on sign-out and never trusted", () => {
    LEGACY_IDENTITY_KEYS.forEach((k) => localStorage.setItem(k, "ADMIN001"));
    expect(getSessionId("admin")).toBeNull();            // a leftover "adminId" proves nothing
    clearSession();
    LEGACY_IDENTITY_KEYS.forEach((k) => expect(localStorage.getItem(k)).toBeNull());
  });
});
