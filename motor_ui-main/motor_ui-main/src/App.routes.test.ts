import { describe, expect, it } from "vitest";
import appSource from "./App.tsx?raw";

/**
 * Structural guard: every portal route in App.tsx must sit inside a <RequireRole role="..."> block of the matching
 * portal. Adding a new page outside a guard fails this test instead of silently shipping an unguarded page.
 */
const src = appSource.split(/\r?\n/);

const PORTAL: Record<string, string> = {
  "/member": "member", "/analyst": "analyst", "/assessor": "assessor", "/siu": "siu",
  "/repair-shop": "repair_shop", "/actuary": "actuary", "/admin": "admin",
};
const PUBLIC = new Set(["/", "/change-password", "*"]);

function routes() {
  const out: { path: string; guard: string | null }[] = [];
  const stack: { indent: number; role: string }[] = [];
  for (const line of src) {
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (t.startsWith("</Route>")) {
      while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
      continue;
    }
    const guard = t.match(/^<Route element=\{<RequireRole role="([a-z_]+)" \/>\}>/);
    if (guard) { stack.push({ indent, role: guard[1] }); continue; }
    const r = t.match(/^<Route path="([^"]+)"/);
    if (r) out.push({ path: r[1], guard: stack.length ? stack[stack.length - 1].role : null });
  }
  return out;
}

describe("App route guards", () => {
  const all = routes();

  it("finds the routes (the parser isn't silently empty)", () => {
    expect(all.length).toBeGreaterThan(30);
    expect(all.some((r) => r.guard === "analyst")).toBe(true);
  });

  it("every portal page is guarded by its own portal's role", () => {
    const bad: string[] = [];
    for (const { path, guard } of all) {
      if (PUBLIC.has(path) || path.endsWith("/login")) continue;
      const prefix = Object.keys(PORTAL).find((p) => path === p || path.startsWith(p + "/"));
      if (!prefix) { bad.push(`${path}: not under a known portal`); continue; }
      if (guard !== PORTAL[prefix]) bad.push(`${path}: guard is ${guard ?? "NONE"}, expected ${PORTAL[prefix]}`);
    }
    expect(bad).toEqual([]);
  });

  it("only the sign-in pages, the landing page and 404 are public", () => {
    const open = all.filter((r) => r.guard === null).map((r) => r.path).sort();
    expect(open).toEqual(["*", "/", "/actuary/login", "/admin/login", "/analyst/login", "/assessor/login", "/change-password",
      "/member/login", "/repair-shop/login", "/siu/login"].sort());
  });

  it("each of the seven portals has a sign-in page", () => {
    for (const p of Object.keys(PORTAL)) expect(all.some((r) => r.path === `${p}/login`), p).toBe(true);
  });
});
