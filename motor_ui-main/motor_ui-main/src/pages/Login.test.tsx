import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import { __resetSessionForTests, getSnapshot } from "@/lib/session";
import AdminLogin from "./AdminLogin";
import AnalystLogin from "./AnalystLogin";
import MemberLogin from "./MemberLogin";
import RepairShopLogin from "./RepairShopLogin";
import SiuLogin from "./SiuLogin";
import ActuaryLogin from "./ActuaryLogin";
import AssessorLogin from "./AssessorLogin";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const Landed = ({ name }: { name: string }) => {
  const loc = useLocation();
  return <div data-testid="landed">{name}|{loc.pathname}</div>;
};

function page(Login: React.ComponentType, loginPath: string, extra: Record<string, string> = {}, state?: unknown) {
  return render(
    <MemoryRouter initialEntries={[{ pathname: loginPath, state }]}>
      <Routes>
        <Route path={loginPath} element={<Login />} />
        <Route path="/change-password" element={<Landed name="change-password" />} />
        <Route path="/" element={<Landed name="landing" />} />
        {Object.entries(extra).map(([path, name]) => <Route key={path} path={path} element={<Landed name={name} />} />)}
      </Routes>
    </MemoryRouter>,
  );
}

/** The ID field is the first text-like input; the password field is the password-type one. */
const idInput = () => (document.querySelector("input:not([type=password]):not([type=checkbox])") as HTMLInputElement);
const pwInput = () => (document.querySelector("input[type=password]") as HTMLInputElement);

describe("login pages (all seven use id + password against /auth/login)", () => {
  beforeEach(() => { __resetSessionForTests(); sessionStorage.clear(); localStorage.clear(); });
  afterEach(() => vi.unstubAllGlobals());

  const portals: [string, React.ComponentType, string, string, string, string][] = [
    ["member", MemberLogin, "/member/login", "member", "MEM-D01", "/member/dashboard"],
    ["analyst", AnalystLogin, "/analyst/login", "analyst", "ANL001", "/analyst/dashboard"],
    ["assessor", AssessorLogin, "/assessor/login", "assessor", "ASS001", "/assessor/dashboard"],
    ["admin", AdminLogin, "/admin/login", "admin", "ADMIN001", "/admin/dashboard"],
    ["siu", SiuLogin, "/siu/login", "siu", "SIU001", "/siu/messages"],
    ["repair shop", RepairShopLogin, "/repair-shop/login", "repair_shop", "SHP001", "/repair-shop/dashboard"],
    ["actuary", ActuaryLogin, "/actuary/login", "actuary", "ACT001", "/actuary/reserving"],
  ];

  it.each(portals)("%s: signs in with id + password and lands on the portal home", async (_n, Login, path, role, id, home) => {
    const f = mockFetch().on("POST /auth/login", () => json(sessionBody({ role, id })));
    vi.stubGlobal("fetch", f.fn);
    page(Login, path, { [home]: "home" });
    fireEvent.change(idInput(), { target: { value: id.toLowerCase() } });
    fireEvent.change(pwInput(), { target: { value: "correct horse battery" } });
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(screen.getByTestId("landed").textContent).toBe(`home|${home}`));
    expect(JSON.parse(String(f.calls[0].body))).toEqual({ role, user_id: id.toLowerCase(), password: "correct horse battery" });
    expect(getSnapshot().user).toMatchObject({ role, id });
    expect(localStorage.length).toBe(0);                      // no identity written to localStorage
  });

  it.each(portals)("%s: a wrong password shows a clear message and keeps the user on the page", async (_n, Login, path) => {
    vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json({ detail: "Invalid credentials" }, { status: 401 })).fn);
    page(Login, path);
    fireEvent.change(idInput(), { target: { value: "SOMEONE1" } });
    fireEvent.change(pwInput(), { target: { value: "wrong-password" } });
    fireEvent.submit(document.querySelector("form")!);
    expect(await screen.findByText("Invalid ID or password.")).toBeInTheDocument();
    expect(getSnapshot().status).toBe("anonymous");
  });

  it("a locked account says how long to wait", async () => {
    vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json({ detail: "locked" }, { status: 401, headers: { "Retry-After": "600" } })).fn);
    page(AnalystLogin, "/analyst/login");
    fireEvent.change(idInput(), { target: { value: "ANL001" } });
    fireEvent.change(pwInput(), { target: { value: "whatever-whatever" } });
    fireEvent.submit(document.querySelector("form")!);
    expect(await screen.findByText(/temporarily locked.*10 minutes/i)).toBeInTheDocument();
  });

  it("an account with a temporary password goes straight to the change-password screen", async () => {
    vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json(sessionBody({ role: "member", id: "MEM-D01", must: true }))).fn);
    page(MemberLogin, "/member/login", { "/member/dashboard": "home" });
    fireEvent.change(idInput(), { target: { value: "MEM-D01" } });
    fireEvent.change(pwInput(), { target: { value: "temp-password-123" } });
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(screen.getByTestId("landed").textContent).toBe("change-password|/change-password"));
  });

  it("returns the user to the page they were heading for (e.g. an emailed claim link)", async () => {
    vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json(sessionBody({ role: "member", id: "MEM-D04" }))).fn);
    page(MemberLogin, "/member/login", { "/member/claim/CLM-1": "claim" }, { from: "/member/claim/CLM-1" });
    fireEvent.change(idInput(), { target: { value: "MEM-D04" } });
    fireEvent.change(pwInput(), { target: { value: "a-real-password" } });
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(screen.getByTestId("landed").textContent).toBe("claim|/member/claim/CLM-1"));
  });

  it("does not honour a redirect target from another portal", async () => {
    vi.stubGlobal("fetch", mockFetch().on("POST /auth/login", () => json(sessionBody({ role: "member", id: "MEM-D04" }))).fn);
    page(MemberLogin, "/member/login", { "/member/dashboard": "home", "/admin/dashboard": "admin" }, { from: "/admin/dashboard" });
    fireEvent.change(idInput(), { target: { value: "MEM-D04" } });
    fireEvent.change(pwInput(), { target: { value: "a-real-password" } });
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(screen.getByTestId("landed").textContent).toBe("home|/member/dashboard"));
  });

  it("an expired session is explained on the login page", () => {
    page(AnalystLogin, "/analyst/login", {}, { expired: true });
    expect(screen.getByText(/session ended/i)).toBeInTheDocument();
  });

  it("empty fields are caught before any request is made", async () => {
    const f = mockFetch();
    vi.stubGlobal("fetch", f.fn);
    page(SiuLogin, "/siu/login");
    fireEvent.change(idInput(), { target: { value: "SIU001" } });
    fireEvent.submit(document.querySelector("form")!);
    expect(await screen.findByText("Enter your ID and password.")).toBeInTheDocument();
    expect(f.calls).toHaveLength(0);
  });

  it("the admin page no longer contains a hardcoded browser-side credential", async () => {
    const f = mockFetch().on("POST /auth/login", () => json({ detail: "Invalid credentials" }, { status: 401 }));
    vi.stubGlobal("fetch", f.fn);
    page(AdminLogin, "/admin/login");
    // the old hint text "Use ADMIN001 / admin123" is gone, and the old credential is just another wrong password now
    expect(document.body.textContent).not.toMatch(/admin123/);
    fireEvent.change(idInput(), { target: { value: "ADMIN001" } });
    fireEvent.change(pwInput(), { target: { value: "admin123" } });
    fireEvent.submit(document.querySelector("form")!);
    expect(await screen.findByText("Invalid ID or password.")).toBeInTheDocument();
    expect(f.count("POST /auth/login")).toBe(1);          // the decision is the server's, not the page's
    expect(getSnapshot().status).toBe("anonymous");
  });

  it("an already signed-in user of this portal is sent on instead of seeing the form", async () => {
    const f = mockFetch().on("POST /auth/login", () => json(sessionBody({ role: "analyst", id: "ANL001" })));
    vi.stubGlobal("fetch", f.fn);
    const { login } = await import("@/lib/session");
    await login("analyst", "ANL001", "x");
    page(AnalystLogin, "/analyst/login", { "/analyst/dashboard": "home" });
    await waitFor(() => expect(screen.getByTestId("landed").textContent).toBe("home|/analyst/dashboard"));
  });
});
