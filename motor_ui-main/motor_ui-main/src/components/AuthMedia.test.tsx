import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { json, mockFetch, sessionBody } from "@/test/fetchMock";
import { setAuthRedirect, setErrorNotifier } from "@/lib/apiClient";
import { __resetSessionForTests, login } from "@/lib/session";
import { AuthImage, AuthVideo } from "./AuthMedia";
import { openProtectedFile } from "@/lib/protectedFiles";

const toastError = vi.fn();
vi.mock("sonner", () => ({ toast: { error: (...a: unknown[]) => toastError(...a) } }));

const PHOTO = "http://127.0.0.1:8010/api/analysis/photos/abc123/file";

async function signedIn(f: ReturnType<typeof mockFetch>) {
  f.on("POST /auth/login", () => json(sessionBody({ access: "TOK" })));
  vi.stubGlobal("fetch", f.fn);
  await login("analyst", "ANL001", "pw");
}

describe("authenticated media", () => {
  const created: string[] = [];
  const revoked: string[] = [];
  beforeEach(() => {
    __resetSessionForTests(); sessionStorage.clear(); localStorage.clear();
    toastError.mockReset(); created.length = 0; revoked.length = 0;
    setAuthRedirect(vi.fn()); setErrorNotifier(vi.fn());
    URL.createObjectURL = vi.fn(() => { const u = `blob:test/${created.length + 1}`; created.push(u); return u; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = vi.fn((u: string) => { revoked.push(u); }) as typeof URL.revokeObjectURL;
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("AuthImage fetches the file WITH the bearer token and renders it from an object URL", async () => {
    const f = mockFetch().on("GET /api/analysis/photos/abc123/file", () => new Response("IMGBYTES", { status: 200 }));
    await signedIn(f);
    render(<AuthImage path={PHOTO} alt="front damage" className="w-10" />);
    const img = await screen.findByAltText("front damage");
    expect(img.getAttribute("src")).toBe("blob:test/1");
    const call = f.calls.find((c) => c.url === PHOTO)!;
    expect(call.headers.get("authorization")).toBe("Bearer TOK");
    expect(img.getAttribute("src")).not.toContain("127.0.0.1");          // never a bare API url the browser would fetch without a token
  });

  it("shows a readable fallback when the file is refused, and never a broken <img>", async () => {
    const f = mockFetch().on("GET /api/analysis/photos/abc123/file", () => json({ detail: "Not found" }, { status: 404 }));
    await signedIn(f);
    render(<AuthImage path={PHOTO} alt="x" />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/load image/i);
    expect(document.querySelector("img")).toBeNull();
  });

  it("revokes the object URL when it unmounts", async () => {
    const f = mockFetch().on("GET /api/analysis/photos/abc123/file", () => new Response("IMG", { status: 200 }));
    await signedIn(f);
    const { unmount } = render(<AuthImage path={PHOTO} alt="x" />);
    await screen.findByAltText("x");
    unmount();
    expect(revoked).toEqual(["blob:test/1"]);
  });

  it("changing the path loads the new file and releases the old one", async () => {
    const f = mockFetch()
      .on("GET /api/analysis/photos/abc123/file", () => new Response("A", { status: 200 }))
      .on("GET /api/analysis/photos/zzz999/file", () => new Response("B", { status: 200 }));
    await signedIn(f);
    const { rerender } = render(<AuthImage path={PHOTO} alt="p" />);
    await screen.findByAltText("p");
    rerender(<AuthImage path="http://127.0.0.1:8010/api/analysis/photos/zzz999/file" alt="p" />);
    await waitFor(() => expect(screen.getByAltText("p").getAttribute("src")).toBe("blob:test/2"));
    expect(revoked).toContain("blob:test/1");
  });

  it("AuthVideo plays from a blob URL", async () => {
    const f = mockFetch().on("GET /api/analysis/claims/CLM-1/simulation-video", () => new Response("MP4", { status: 200 }));
    await signedIn(f);
    const { container } = render(<AuthVideo path="http://127.0.0.1:8010/api/analysis/claims/CLM-1/simulation-video" controls />);
    await waitFor(() => expect(container.querySelector("video")?.getAttribute("src")).toBe("blob:test/1"));
  });

  it("openProtectedFile opens the tab synchronously (popup-blocker safe), then points it at the blob", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = mockFetch().on("GET /api/analysis/photos/abc123/file", async () => { await gate; return new Response("IMG", { status: 200 }); });
    await signedIn(f);
    const fakeWin = { location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(fakeWin as unknown as Window);
    const done = openProtectedFile(PHOTO);
    expect(open).toHaveBeenCalledTimes(1);               // before the network call finished
    release();
    await done;
    expect(fakeWin.location.href).toBe("blob:test/1");
    expect(fakeWin.close).not.toHaveBeenCalled();
  });

  it("openProtectedFile closes the blank tab and explains when the file cannot be fetched", async () => {
    const f = mockFetch().on("GET /api/analysis/photos/abc123/file", () => json({ detail: "Forbidden", request_id: "r403" }, { status: 403 }));
    await signedIn(f);
    const fakeWin = { location: { href: "" }, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(fakeWin as unknown as Window);
    await openProtectedFile(PHOTO);
    expect(fakeWin.close).toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledWith(expect.stringContaining("permission"), expect.anything());
  });

  it("download mode saves the file under the given name without opening a tab", async () => {
    const f = mockFetch().on("GET /api/analysis/photos/abc123/file", () => new Response("IMG", { status: 200 }));
    await signedIn(f);
    const open = vi.spyOn(window, "open");
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    await openProtectedFile(PHOTO, { download: "front.jpg" });
    expect(open).not.toHaveBeenCalled();
    expect(click).toHaveBeenCalledTimes(1);
  });
});
