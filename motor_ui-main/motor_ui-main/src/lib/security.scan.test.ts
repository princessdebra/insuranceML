import { describe, expect, it } from "vitest";

/** Source-level guards for the Phase 2 frontend rules, so they cannot quietly regress. */
// Vite inlines every source file as text at test time (no Node typings needed); test files and test helpers are excluded.
const raw = import.meta.glob(["/src/**/*.{ts,tsx}", "!/src/**/*.test.{ts,tsx}", "!/src/test/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const SOURCES = Object.entries(raw).map(([path, text]) => ({ path: path.replace(/^\/src\//, ""), text }));
const grep = (re: RegExp, except: string[] = []) =>
  SOURCES.filter((s) => !except.includes(s.path)).flatMap((s) => s.text.split("\n").map((line, i) => ({ f: s.path, i: i + 1, line })).filter((x) => re.test(x.line)).map((x) => `${x.f}:${x.i}`));

describe("frontend security rules", () => {
  it("scans a meaningful number of source files", () => {
    expect(SOURCES.length).toBeGreaterThan(80);
  });

  it("no identity or authority is read from or written to localStorage", () => {
    const re = /localStorage\.(?:getItem|setItem|removeItem)\(\s*["'](?:memberId|memberName|memberData|analystId|analystName|assessorId|assessorName|adminId|siuId|siuName|repairShopId|repairShopName|actuaryId|actuaryName)["']/;
    expect(grep(re, ["lib/session.ts"])).toEqual([]);
  });

  it("the only localStorage use left is non-identity UI/flow state", () => {
    const allowed = new Set(["hubLang", "coverageResult", "coverageFormData", "claimResult"]);
    const bad: string[] = [];
    for (const s of SOURCES) {
      if (s.path === "lib/session.ts") continue;
      for (const m of s.text.matchAll(/localStorage\.(?:getItem|setItem|removeItem)\(\s*["']([A-Za-z]+)["']/g)) if (!allowed.has(m[1])) bad.push(`${s.path}: ${m[1]}`);
    }
    expect(bad).toEqual([]);
  });

  it("the access token is never written to any storage", () => {
    expect(grep(/(?:local|session)Storage\.setItem\([^)]*(?:access|accessToken)/i)).toEqual([]);
  });

  it("no hardcoded credentials", () => {
    expect(grep(/admin123|DUMMY_ADMIN/)).toEqual([]);
  });

  it("every API call goes through the wrapper (no bare fetch outside the auth/session layer)", () => {
    expect(grep(/(?<![A-Za-z_.])fetch\(/, ["lib/session.ts", "lib/apiClient.ts"])).toEqual([]);
  });

  it("protected evidence files are never bare <img src>/<video src>/<a href> API URLs", () => {
    expect(grep(/\$\{BASE_URL\}\/api\/analysis\/(?:photos|documents|tracking-data)\//, ["lib/api.ts"])).toEqual([]);
    expect(grep(/\$\{BASE_URL\}\/api\/analysis\/claims\/[^`]*simulation-video/, ["lib/api.ts"])).toEqual([]);
  });

  it("the old ?member_id= deep-link login is gone", () => {
    expect(grep(/localStorage\.setItem\(\s*["']memberId/)).toEqual([]);
  });
});
