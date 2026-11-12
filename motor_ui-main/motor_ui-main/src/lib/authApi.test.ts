import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import { __resetApiClientForTests, setAuthRedirect, setErrorNotifier } from "./apiClient";
import { changePassword, fetchWsTicket } from "./authApi";
import { __resetSessionForTests, getAccessToken, getSnapshot, login } from "./session";

async function signedIn(f: ReturnType<typeof mockFetch>, must = false) {
  f.on("POST /auth/login", () => json(sessionBody({ must, access: "OLD", refresh: "R1" })));
  vi.stubGlobal("fetch", f.fn);
  await login("analyst", "ANL001", "temp-password-1");
}

describe("authApi", () => {
  beforeEach(() => { __resetSessionForTests(); __resetApiClientForTests(); sessionStorage.clear(); setAuthRedirect(vi.fn()); setErrorNotifier(vi.fn()); });
  afterEach(() => vi.unstubAllGlobals());

  it("changePassword sends both passwords and adopts the fresh session the server returns", async () => {
    const f = mockFetch().on("POST /auth/change-password", () => json(sessionBody({ access: "NEW", refresh: "R2", must: false })));
    await signedIn(f, true);
    expect(getSnapshot().user?.must_change_password).toBe(true);
    await changePassword("temp-password-1", "a-much-better-pass");
    const sent = f.calls.find((c) => c.url.endsWith("/auth/change-password"))!;
    expect(JSON.parse(String(sent.body))).toEqual({ current_password: "temp-password-1", new_password: "a-much-better-pass" });
    expect(sent.headers.get("authorization")).toBe("Bearer OLD");
    expect(getAccessToken()).toBe("NEW");                           // old tokens were revoked server-side; the new ones are in use
    expect(sessionStorage.getItem("om.refresh")).toBe("R2");
    expect(getSnapshot().user?.must_change_password).toBe(false);
  });

  it("a wrong current password reads as one", async () => {
    const f = mockFetch().on("POST /auth/change-password", () => json({ detail: "Invalid credentials" }, { status: 401 }));
    await signedIn(f);
    await expect(changePassword("nope", "a-much-better-pass")).rejects.toThrow("Your current password is incorrect.");
    expect(f.count("POST /auth/refresh")).toBe(0);                    // not mistaken for an expired session
    expect(getSnapshot().status).toBe("authenticated");
  });

  it("a weak new password shows the backend reason (400)", async () => {
    const f = mockFetch().on("POST /auth/change-password", () => json({ detail: "Password must be at least 10 characters" }, { status: 400 }));
    await signedIn(f);
    await expect(changePassword("temp-password-1", "short")).rejects.toThrow("Password must be at least 10 characters");
  });

  it("fetchWsTicket returns the one-time ticket using the bearer token", async () => {
    const f = mockFetch().on("POST /auth/ws-ticket", () => json({ ticket: "TICKET-1", expires_in: 60 }));
    await signedIn(f);
    expect(await fetchWsTicket()).toBe("TICKET-1");
    expect(f.calls.at(-1)!.headers.get("authorization")).toBe("Bearer OLD");
  });

  it("fetchWsTicket fails with a readable error when refused", async () => {
    const f = mockFetch().on("POST /auth/ws-ticket", () => json({ detail: "x" }, { status: 429, headers: { "Retry-After": "12" } }));
    await signedIn(f);
    await expect(fetchWsTicket()).rejects.toThrow(/12 seconds/);
  });
});
