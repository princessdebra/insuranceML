// @vitest-environment node
/**
 * LIVE integration test: the real frontend session/apiClient/hub code against a real backend with AUTH_ENFORCEMENT=enforce.
 * Skipped unless VITE_OM_LIVE_STATE is set (a JSON blob written by the QA backend launcher), so `npm test` stays hermetic:
 *
 *   VITE_API_BASE_URL=http://127.0.0.1:8765 VITE_OM_LIVE_STATE="$(cat qa_state.json)" npx vitest run src/test/live.integration.test.ts
 *
 * The backend must run with AUTH_ACCESS_TTL_MIN=1 and AUTH_MAX_FAILED_ATTEMPTS=3 (see the QA launcher).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Node has no Web Storage: give the session module the same per-tab sessionStorage a browser would.
vi.hoisted(() => {
  class Mem {
    private m = new Map<string, string>();
    get length() { return this.m.size; }
    getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
    setItem(k: string, v: string) { this.m.set(k, String(v)); }
    removeItem(k: string) { this.m.delete(k); }
    clear() { this.m.clear(); }
    key(i: number) { return [...this.m.keys()][i] ?? null; }
  }
  const g = globalThis as unknown as Record<string, unknown>;
  g.sessionStorage = new Mem();
  g.localStorage = new Mem();
});

import { __resetApiClientForTests, apiFetch, fetchBlob, setAuthRedirect, setErrorNotifier } from "@/lib/apiClient";
import { changePassword, fetchWsTicket } from "@/lib/authApi";
import { BASE_URL, photoFilePath } from "@/lib/api";
import { hubWsUrl } from "@/lib/hub";
import { __resetSessionForTests, getSnapshot, login, LoginError, logout, getAccessToken } from "@/lib/session";

const raw = import.meta.env.VITE_OM_LIVE_STATE as string | undefined;
// When the env var is absent the whole suite is skipped, but describe bodies still run at collection time: give them an empty object.
const S = raw ? JSON.parse(raw) : ({} as Record<string, any>); // eslint-disable-line @typescript-eslint/no-explicit-any
const LIVE = !!raw;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const store = globalThis as unknown as { sessionStorage: Storage; localStorage: Storage };

describe.skipIf(!LIVE)("live backend (enforce mode)", () => {
  const redirects: string[] = [];
  const toasts: string[] = [];
  const realFetch = globalThis.fetch;
  const fetchLog: string[] = [];

  beforeEach(() => {
    __resetSessionForTests(); __resetApiClientForTests();
    store.sessionStorage.clear(); store.localStorage.clear();
    redirects.length = 0; toasts.length = 0; fetchLog.length = 0;
    setAuthRedirect((path) => { redirects.push(path); });
    setErrorNotifier((message) => { toasts.push(message); });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchLog.push(`${(init?.method || "GET").toUpperCase()} ${new URL(String(input)).pathname}`);
      return realFetch(input, init);
    }) as typeof fetch;
  });
  afterEach(() => { globalThis.fetch = realFetch; });

  const asMember = () => login("member", S.member, S.password);
  const url = (p: string) => `${BASE_URL}${p}`;

  it("targets the QA backend", () => {
    expect(BASE_URL).toBe(S.api);
  });

  describe("sign-in for every portal", () => {
    const people: [string, string][] = [
      ["member", S.member], ["analyst", "ANL001"], ["assessor", S.my_assessor], ["siu", "SIU001"],
      ["admin", "ADMIN001"], ["repair_shop", "RS001"], ["actuary", "ACT001"],
    ];
    it.each(people)("%s %s signs in and the server agrees who they are", async (role, id) => {
      const user = await login(role as never, id, S.password);
      expect(user).toMatchObject({ role, id: String(id).toUpperCase() });
      const me = await (await apiFetch(url("/auth/me"))).json();
      expect(me).toMatchObject({ role, id: String(id).toUpperCase() });
      expect(getAccessToken()).toBeTruthy();
      expect(store.localStorage.length).toBe(0);                       // identity never touches localStorage
      expect(Object.keys(JSON.parse(JSON.stringify(store.sessionStorage)))).toBeDefined();
    });
  });

  describe("wrong credentials and lockout", () => {
    it("wrong password and unknown id give the same message", async () => {
      const a = (await login("member", S.member, "definitely-wrong").catch((e) => e)) as LoginError;
      const b = (await login("member", "NOBODY999", "definitely-wrong").catch((e) => e)) as LoginError;
      expect(a.message).toBe("Invalid ID or password.");
      expect(b.message).toBe(a.message);
    });

    it("after repeated failures the account is locked, and even the right password is refused with a wait time", async () => {
      for (let i = 0; i < 3; i++) await login("member", "MEMLOCK", "wrong-wrong-wrong").catch(() => undefined);
      const err = (await login("member", "MEMLOCK", S.password).catch((e) => e)) as LoginError;
      expect(err).toBeInstanceOf(LoginError);
      expect(err.message).toMatch(/temporarily locked/i);
      expect(err.retryAfter).toBeGreaterThan(0);
      expect(err.message).toMatch(/\d+ minutes/);
    });
  });

  describe("forced password change", () => {
    it("a temporary-password account is blocked until it changes the password, then works", async () => {
      const user = await login("analyst", "ANLQA", "Temp-Pass-0001");
      expect(user.must_change_password).toBe(true);
      const blocked = await apiFetch(url("/api/analysts"));
      expect(blocked.status).toBe(403);
      expect(redirects).toContain("/change-password");                // the wrapper routed the user to the change screen
      expect(toasts).toHaveLength(0);                                  // and did not show a confusing error toast
      await expect(changePassword("wrong-current", "Brand-New-Pass-77")).rejects.toThrow(/current password is incorrect/i);
      await changePassword("Temp-Pass-0001", "Brand-New-Pass-77");
      expect(getSnapshot().user?.must_change_password).toBe(false);
      expect((await apiFetch(url("/api/analysts"))).status).toBe(200);
      await logout();
      await expect(login("analyst", "ANLQA", "Temp-Pass-0001")).rejects.toThrow(/Invalid ID or password/);   // old password is dead
      await expect(login("analyst", "ANLQA", "Brand-New-Pass-77")).resolves.toMatchObject({ must_change_password: false });
    });
  });

  describe("allowed vs forbidden actions", () => {
    it("a member reads their own claims", async () => {
      await asMember();
      const res = await apiFetch(url(`/api/member/${S.member}/claims`));
      expect(res.status).toBe(200);
      expect((await res.json()).total).toBeGreaterThan(0);
    });

    it("a member cannot read another member's data: 403 with a message the user can act on", async () => {
      await asMember();
      const res = await apiFetch(url(`/api/member/${S.other_member}/claims`));
      expect(res.status).toBe(403);
      expect(toasts[toasts.length - 1]).toMatch(/don't have permission/i);
      expect((await apiFetch(url(`/claim-status/${S.other_claim}`), { silent: true })).status).toBe(404);   // not even confirmed to exist
    });

    it("role gates: a member cannot reach staff screens, an analyst can", async () => {
      await asMember();
      expect((await apiFetch(url("/api/analysis/claims/all"))).status).toBe(403);
      await login("analyst", "ANL001", S.password);
      expect((await apiFetch(url("/api/analysis/claims/all"), { silent: true })).status).not.toBe(403);
    });

    it("an assessor sees only their own list and assigned claims", async () => {
      await login("assessor", S.my_assessor, S.password);
      expect((await apiFetch(url(`/my-claims?assessor_id=${S.my_assessor}`))).status).toBe(200);
      expect((await apiFetch(url(`/my-claims?assessor_id=${S.other_claim_assessor}`), { silent: true })).status).toBe(403);
      expect((await apiFetch(url(`/claim-details/${S.other_claim}?assessor_id=${S.my_assessor}`), { silent: true })).status).toBe(404);
    });
  });

  describe("evidence files (blob fetch, public_id)", () => {
    it("the owner can load a photo by public_id and by legacy id; someone else's photo is refused", async () => {
      await asMember();
      const a = await fetchBlob(photoFilePath(S.photo.public_id));
      const b = await fetchBlob(photoFilePath(S.photo.id));
      expect(a.size).toBeGreaterThan(100);
      expect(b.size).toBe(a.size);
      await expect(fetchBlob(photoFilePath(S.other_photo.public_id))).rejects.toThrow();
      await expect(fetchBlob(photoFilePath(S.other_photo.id))).rejects.toThrow();
    });

    it("a bare request without the token is refused (this is why <img src> cannot be used)", async () => {
      const res = await realFetch(photoFilePath(S.photo.public_id));
      expect(res.status).toBe(401);
    });
  });

  describe("upload errors are explained", () => {
    const fd = (blob: Blob, name: string) => {
      const f = new FormData();
      f.append("photos", blob, name);
      f.append("uploader_type", "member");
      f.append("uploader_id", S.member);
      return f;
    };
    it("415 for a file that is not an image", async () => {
      await asMember();
      const res = await apiFetch(url(`/api/analysis/claim/${S.my_claim}/photos`), { method: "POST", body: fd(new Blob(["<html>nope</html>"], { type: "image/jpeg" }), "photo.jpg") });
      expect(res.status).toBe(415);
      expect(toasts[toasts.length - 1]).toMatch(/unsupported file type/i);
    });
    it("413 for a file over the limit, naming the limit", async () => {
      await asMember();
      const big = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), new Uint8Array(11 * 1024 * 1024)], { type: "image/jpeg" });
      const res = await apiFetch(url(`/api/analysis/claim/${S.my_claim}/photos`), { method: "POST", body: fd(big, "huge.jpg") });
      expect(res.status).toBe(413);
      expect(toasts[toasts.length - 1]).toMatch(/exceeds the \d+MB limit/);
    });
    it("a valid photo is accepted and gets a public_id", async () => {
      await asMember();
      const jpg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(200).fill(7)])], { type: "image/jpeg" });
      const res = await apiFetch(url(`/api/analysis/claim/${S.my_claim}/photos`), { method: "POST", body: fd(jpg, "ok.jpg") });
      expect(res.status).toBe(200);
      expect((await res.json()).photos[0].public_id).toHaveLength(32);
    });
  });

  describe("sessions", () => {
    it("logout revokes the refresh token on the server", async () => {
      await asMember();
      const rt = store.sessionStorage.getItem("om.refresh")!;
      await logout();
      expect(store.sessionStorage.getItem("om.refresh")).toBeNull();
      const res = await realFetch(url("/auth/refresh"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: rt }) });
      expect(res.status).toBe(401);
    });

    it("when an administrator ends someone's session, their next request lands them on their login page", async () => {
      await login("analyst", "ANLKILL", S.password);
      expect((await apiFetch(url("/api/analysts"))).status).toBe(200);
      const killerSession = await realFetch(url("/auth/login"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role: "admin", user_id: "ADMIN001", password: S.password }) }).then((r) => r.json());
      const reset = await realFetch(url("/auth/admin/reset-password"), { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${killerSession.access_token}` }, body: JSON.stringify({ role: "analyst", user_id: "ANLKILL" }) });
      expect(reset.status).toBe(200);
      const res = await apiFetch(url("/api/analysts"));
      expect(res.status).toBe(401);
      expect(redirects).toEqual(["/analyst/login"]);
      expect(getSnapshot()).toMatchObject({ status: "anonymous", reason: "expired" });
      expect(store.sessionStorage.getItem("om.refresh")).toBeNull();
    });
  });

  describe("WebSocket", () => {
    function connect(u: string): Promise<{ ws: WebSocket; opened: boolean; closeCode: number | null }> {
      return new Promise((resolve) => {
        const ws = new WebSocket(u);
        const out = { ws, opened: false, closeCode: null as number | null };
        ws.onopen = () => { out.opened = true; resolve(out); };
        ws.onclose = (e) => { out.closeCode = e.code; resolve(out); };
        ws.onerror = () => undefined;
      });
    }
    const ping = (ws: WebSocket) => new Promise<string>((resolve) => { ws.onmessage = (e) => resolve(JSON.parse(String(e.data)).type); ws.send(JSON.stringify({ type: "ping" })); });

    it("connects with a one-time ticket, rejects a replay and a forged identity, and a fresh ticket works again", async () => {
      await login("analyst", "ANL001", S.password);
      const t1 = await fetchWsTicket();
      const good = await connect(hubWsUrl("analyst", "ANL001", t1));
      expect(good.opened).toBe(true);
      expect(await ping(good.ws)).toBe("pong");
      good.ws.close();

      const replay = await connect(hubWsUrl("analyst", "ANL001", t1));            // tickets work once
      expect(replay.opened).toBe(false);

      const t2 = await fetchWsTicket();
      const forged = await connect(hubWsUrl("repair_shop", "RS001", t2));          // analyst's ticket, someone else's identity
      expect(forged.opened).toBe(false);

      const none = await connect(hubWsUrl("analyst", "ANL001"));                    // no ticket at all
      expect(none.opened).toBe(false);

      const t3 = await fetchWsTicket();                                             // reconnect = brand-new ticket
      const again = await connect(hubWsUrl("analyst", "ANL001", t3));
      expect(again.opened).toBe(true);
      again.ws.close();
    });
  });

  // Real clock: the QA backend issues 60-second access tokens. Runs last (it waits).
  describe("token expiry in the middle of a session", () => {
    it("an expired access token is refreshed ONCE even when several requests fire together, and the session carries on", async () => {
      await sleep(0);
      await login("analyst", "ANL001", S.password);
      const before = getAccessToken();
      await sleep(61_000);                                                           // the access token is now genuinely expired
      fetchLog.length = 0;
      const results = await Promise.all([apiFetch(url("/api/analysts")), apiFetch(url("/api/analysis/claims/list"), { silent: true }), apiFetch(url("/auth/me"))]);
      expect(results.map((r) => r.status < 400 || r.status === 500)).toEqual([true, true, true]);
      expect(results[2].status).toBe(200);
      expect(fetchLog.filter((l) => l === "POST /auth/refresh")).toHaveLength(1);    // one refresh, shared by all three
      expect(getAccessToken()).not.toBe(before);
      expect(redirects).toEqual([]);
      expect((await apiFetch(url("/auth/me"))).status).toBe(200);                    // the rotated refresh token is valid; no reuse-detection logout
    }, 120_000);
  });

  describe("rate limiting", () => {
    it("hammering sign-in trips a 429 that tells the user how long to wait", async () => {
      let err: LoginError | null = null;
      for (let i = 0; i < 60 && !err; i++) {
        const e = (await login("member", "RATELIMIT-TARGET", "nope-nope-nope").catch((x) => x)) as LoginError;
        if (e.status === 429) err = e;
      }
      expect(err).not.toBeNull();
      expect(err!.message).toMatch(/Too many attempts from this device\. Try again in \d+ seconds?/);
      expect(err!.retryAfter).toBeGreaterThan(0);
    });
  });
});
