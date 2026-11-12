import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import { __resetSessionForTests, bootstrapSession, clearSession, login } from "@/lib/session";
import type { Role } from "@/lib/roles";
import RequireRole from "./RequireRole";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const Where = ({ label }: { label: string }) => {
  const loc = useLocation();
  return <div data-testid="where">{label}|{loc.pathname}|{JSON.stringify(loc.state ?? null)}</div>;
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/" element={<Where label="landing" />} />
        <Route path="/change-password" element={<Where label="change-password" />} />
        <Route path="/analyst/login" element={<Where label="analyst-login" />} />
        <Route path="/member/login" element={<Where label="member-login" />} />
        <Route path="/member/dashboard" element={<Where label="member-home" />} />
        <Route path="/analyst/dashboard" element={<Where label="analyst-home" />} />
        <Route element={<RequireRole role="analyst" />}>
          <Route path="/analyst/secret" element={<div>ANALYST SECRET</div>} />
        </Route>
        <Route element={<RequireRole role="member" />}>
          <Route path="/member/claim/:id" element={<div>MEMBER CLAIM</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

async function signIn(role: Role, id = "X1", must = false) {
  const f = mockFetch().on("POST /auth/login", () => json(sessionBody({ role, id, must })));
  vi.stubGlobal("fetch", f.fn);
  await login(role, id, "pw-pw-pw-pw");
}

describe("RequireRole", () => {
  beforeEach(() => { __resetSessionForTests(); sessionStorage.clear(); localStorage.clear(); });
  afterEach(() => vi.unstubAllGlobals());

  it("signed out: goes to that portal's login page, remembering where the user was heading", async () => {
    renderAt("/analyst/secret");
    const where = await screen.findByTestId("where");
    expect(where.textContent).toContain("analyst-login|/analyst/login");
    expect(where.textContent).toContain('"from":"/analyst/secret"');
    expect(screen.queryByText("ANALYST SECRET")).toBeNull();
  });

  it("an email deep link with a query string survives the trip through login", async () => {
    renderAt("/member/claim/CLM-1?member_id=MEM-D04");
    const where = await screen.findByTestId("where");
    expect(where.textContent).toContain("member-login");
    expect(where.textContent).toContain("/member/claim/CLM-1?member_id=MEM-D04");
  });

  it("the right role sees the page", async () => {
    await signIn("analyst", "ANL001");
    renderAt("/analyst/secret");
    expect(await screen.findByText("ANALYST SECRET")).toBeInTheDocument();
  });

  it("the wrong role is sent to their OWN home, never shown the page, never a blank screen", async () => {
    await signIn("member", "MEM-D01");
    renderAt("/analyst/secret");
    const where = await screen.findByTestId("where");
    expect(where.textContent).toContain("member-home|/member/dashboard");
    expect(screen.queryByText("ANALYST SECRET")).toBeNull();
  });

  it("an account that must change its password is held at the change-password screen", async () => {
    await signIn("analyst", "ANL001", true);
    renderAt("/analyst/secret");
    const where = await screen.findByTestId("where");
    expect(where.textContent).toContain("change-password|/change-password");
    expect(screen.queryByText("ANALYST SECRET")).toBeNull();
  });

  it("while the session is being restored after a reload it shows a spinner, not the wrong page", async () => {
    sessionStorage.setItem("om.refresh", "RRR");
    __resetSessionForTests({ asFreshPageLoad: true });     // module state as it is right after a browser reload
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", mockFetch().on("POST /auth/refresh", async () => { await gate; return json(sessionBody({ role: "analyst", id: "ANL001" })); }).fn);
    const boot = bootstrapSession();
    renderAt("/analyst/secret");
    expect(screen.getByRole("status", { name: /restoring your session/i })).toBeInTheDocument();   // spinner
    expect(screen.queryByText("ANALYST SECRET")).toBeNull();
    expect(screen.queryByTestId("where")).toBeNull();                                               // and no redirect yet
    release();
    await act(async () => { await boot; });
    expect(await screen.findByText("ANALYST SECRET")).toBeInTheDocument();
  });

  it("a session that ends while the page is open sends the user to the login page", async () => {
    await signIn("analyst", "ANL001");
    renderAt("/analyst/secret");
    expect(await screen.findByText("ANALYST SECRET")).toBeInTheDocument();
    act(() => clearSession("expired"));
    await waitFor(() => expect(screen.getByTestId("where").textContent).toContain("analyst-login"));
    expect(screen.getByTestId("where").textContent).toContain('"expired":true');
  });
});
