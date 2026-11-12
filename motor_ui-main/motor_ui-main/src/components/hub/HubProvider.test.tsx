import { act, render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import { __resetApiClientForTests, setAuthRedirect, setErrorNotifier } from "@/lib/apiClient";
import { __resetSessionForTests, login } from "@/lib/session";
import { HubProvider } from "./HubProvider";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

class FakeSocket {
  static instances: FakeSocket[] = [];
  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(url: string) { this.url = url; FakeSocket.instances.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  drop() { this.readyState = 3; this.onclose?.(); }
}

async function setup(ticketHandlers: Parameters<ReturnType<typeof mockFetch>["on"]>[1][]) {
  const f = mockFetch()
    .on("POST /auth/login", () => json(sessionBody({ role: "analyst", id: "ANL001" })))
    .on("POST /auth/ws-ticket", ...ticketHandlers)
    .on("GET /api/hub/notifications", () => json({ notifications: [], unread: 0 }));
  vi.stubGlobal("fetch", f.fn);
  vi.stubGlobal("WebSocket", FakeSocket);
  await login("analyst", "ANL001", "pw");
  render(<MemoryRouter><HubProvider role="analyst" userId="ANL001"><div>child</div></HubProvider></MemoryRouter>);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  return f;
}

describe("HubProvider WebSocket authentication", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    __resetSessionForTests(); __resetApiClientForTests(); sessionStorage.clear(); localStorage.clear();
    setAuthRedirect(vi.fn()); setErrorNotifier(vi.fn());
    FakeSocket.instances = [];
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it("gets a one-time ticket first and connects with ?ticket=... (identity is the ticket, not just the URL)", async () => {
    const f = await setup([() => json({ ticket: "T1", expires_in: 60 })]);
    expect(FakeSocket.instances).toHaveLength(1);
    const url = new URL(FakeSocket.instances[0].url);
    expect(url.pathname).toBe("/api/hub/ws/analyst/ANL001");
    expect(url.searchParams.get("ticket")).toBe("T1");
    expect(f.calls.find((c) => c.url.endsWith("/auth/ws-ticket"))!.headers.get("authorization")).toMatch(/^Bearer /);
  });

  it("after a drop it reconnects with a FRESH ticket (a ticket works once)", async () => {
    const f = await setup([() => json({ ticket: "T1", expires_in: 60 }), () => json({ ticket: "T2", expires_in: 60 })]);
    FakeSocket.instances[0].open();
    FakeSocket.instances[0].drop();
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(FakeSocket.instances).toHaveLength(2);
    expect(new URL(FakeSocket.instances[1].url).searchParams.get("ticket")).toBe("T2");
    expect(f.count("POST /auth/ws-ticket")).toBe(2);
  });

  it("if the ticket can't be fetched (rate limited) no socket is opened and it retries later with backoff", async () => {
    const f = await setup([() => json({ detail: "slow down" }, { status: 429, headers: { "Retry-After": "5" } }), () => json({ ticket: "T9", expires_in: 60 })]);
    expect(FakeSocket.instances).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2100); });
    expect(f.count("POST /auth/ws-ticket")).toBe(2);
    expect(FakeSocket.instances).toHaveLength(1);
    expect(new URL(FakeSocket.instances[0].url).searchParams.get("ticket")).toBe("T9");
  });

  it("does not open a socket at all without a user id", async () => {
    vi.stubGlobal("WebSocket", FakeSocket);
    const f = mockFetch().on("GET /api/hub/notifications", () => json({ notifications: [], unread: 0 }));
    vi.stubGlobal("fetch", f.fn);
    render(<MemoryRouter><HubProvider role="analyst" userId=""><div /></HubProvider></MemoryRouter>);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(FakeSocket.instances).toHaveLength(0);
    expect(f.calls).toHaveLength(0);
  });
});
