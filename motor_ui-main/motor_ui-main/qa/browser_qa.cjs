/* Real-browser QA. Usage: see qa/README.md */
/* Real-browser QA of the Phase 2b frontend against the QA backend (enforce mode). Plain Node + Playwright (Chromium). */
const { createRequire } = require("module");
const fs = require("fs");
const path = require("path");
const req = createRequire(path.join(__dirname, "..", "package.json"));
const { chromium } = req("playwright");

const STATE = process.env.QA_STATE || path.join(__dirname, "..", "..", "..", "motor_insurance-master", "deploy", "qa_state.json");
const S = JSON.parse(fs.readFileSync(STATE, "utf8"));
const APP = process.env.QA_APP || "http://127.0.0.1:4173";
const API = S.api;
const PW = S.password;
const results = [];
const apiProblems = [];
const consoleErrors = [];
let step = "";

const ok = (name, pass, detail = "") => { results.push({ name, pass: !!pass, detail: String(detail) }); console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  -> " + detail : ""}`); };
async function check(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { const r = await fn(); if (r !== undefined) ok(name, r === true, r === true ? "" : r); } catch (e) { ok(name, false, e.message.split("\n")[0]); } }

function watch(page) {
  page.on("response", (r) => {
    const u = r.url();
    if (u.startsWith(API) && r.status() >= 400) apiProblems.push({ step, status: r.status(), method: r.request().method(), path: new URL(u).pathname + new URL(u).search.slice(0, 60) });
  });
  page.on("console", (m) => { if (m.type() === "error") consoleErrors.push({ step, text: m.text().slice(0, 160) }); });
  page.on("pageerror", (e) => consoleErrors.push({ step, text: "pageerror: " + e.message.slice(0, 160) }));
}

async function signIn(page, loginPath, id, pw) {
  await page.goto(APP + loginPath);
  await page.locator("input:not([type=password]):not([type=checkbox])").first().fill(id);
  await page.locator("input[type=password]").first().fill(pw);
  await page.locator("form").first().evaluate((f) => f.requestSubmit());
}
const storageDump = (page) => page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));

(async () => {
  const browser = await chromium.launch();
  const newPage = async () => { const ctx = await browser.newContext(); const p = await ctx.newPage(); watch(p); return p; };

  // 1. guards
  step = "guards";
  await check("signed-out visits to every portal are sent to that portal's login", async () => {
    const p = await newPage();
    const bad = [];
    for (const [path, want] of [["/analyst/dashboard", "/analyst/login"], ["/assessor/dashboard", "/assessor/login"], ["/admin/dashboard", "/admin/login"], ["/member/dashboard", "/member/login"],
      ["/siu/messages", "/siu/login"], ["/repair-shop/dashboard", "/repair-shop/login"], ["/actuary/reserving", "/actuary/login"], [`/member/claim/${S.my_claim}?member_id=MEM001`, "/member/login"]]) {
      await p.goto(APP + path); await p.waitForURL("**" + want, { timeout: 8000 }).catch(() => undefined);
      if (!new URL(p.url()).pathname.endsWith(want)) bad.push(`${path} -> ${new URL(p.url()).pathname}`);
    }
    await p.context().close();
    return bad.length ? bad.join("; ") : true;
  });

  // 2. admin page
  step = "admin-login";
  await check("admin login page has no hardcoded credential and the old one is just a wrong password", async () => {
    const p = await newPage();
    await signIn(p, "/admin/login", "ADMIN001", "admin123");
    await p.getByText("Invalid ID or password.").waitFor({ timeout: 8000 });
    const html = await p.content();
    await p.context().close();
    return !/admin123/.test(html.replace(/value="admin123"/g, "")) ? true : "page text still mentions admin123";
  });

  // 3. member: login, storage, reload, wrong role, logout
  step = "member";
  const member = await newPage();
  await check("member signs in with id + password and lands on the dashboard", async () => {
    await signIn(member, "/member/login", S.member, PW);
    await member.waitForURL("**/member/dashboard", { timeout: 10000 });
    return true;
  });
  await check("nothing identity-like or secret is in localStorage; only the refresh token is in sessionStorage", async () => {
    const d = await storageDump(member);
    const secrets = JSON.stringify(d);
    const jwtLike = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(secrets);
    const legacy = Object.keys(d.local).filter((k) => /Id$|Name$|memberData/.test(k));
    return !jwtLike && legacy.length === 0 && Object.keys(d.session).join() === "om.refresh" ? true : `local=${Object.keys(d.local)} session=${Object.keys(d.session)} jwtInStorage=${jwtLike}`;
  });
  await check("a page reload keeps the member signed in (session restored from the refresh token)", async () => {
    await member.reload();
    await member.waitForLoadState("networkidle");
    return new URL(member.url()).pathname === "/member/dashboard" ? true : `ended on ${member.url()}`;
  });
  await check("the dashboard shows the member's own data (the API calls carry the token)", async () => {
    await member.getByText(/Loading/).waitFor({ state: "detached", timeout: 8000 }).catch(() => undefined);
    const body = await member.locator("body").innerText();
    return /Failed to load data/.test(body) ? "dashboard says: Failed to load data" : true;
  });
  await check("wrong role: a member opening an analyst URL is sent back to their own home", async () => {
    await member.goto(APP + "/analyst/dashboard");
    await member.waitForURL("**/member/dashboard", { timeout: 8000 });
    return true;
  });
  await check("logout from the UI signs out, clears the session and the back button cannot reopen the page", async () => {
    await member.getByText("Logout").first().click();
    await member.waitForURL("**/member/login", { timeout: 8000 });
    const d = await storageDump(member);
    await member.goBack();
    await member.waitForTimeout(800);
    const back = new URL(member.url()).pathname;
    return Object.keys(d.session).length === 0 && /\/member\/login/.test(back) ? true : `session=${JSON.stringify(Object.keys(d.session))} back=${back}`;
  });
  await member.context().close();

  // 4. lockout
  step = "lockout";
  await check("three wrong passwords lock the account and the page says so, with a wait time", async () => {
    const p = await newPage();
    for (let i = 0; i < 3; i++) { await signIn(p, "/member/login", "MEMLOCK", "wrong-wrong-" + i); await p.getByText("Invalid ID or password.").waitFor({ timeout: 6000 }); }
    await signIn(p, "/member/login", "MEMLOCK", PW);
    await p.getByText(/temporarily locked/).waitFor({ timeout: 6000 });
    const t = await p.getByText(/temporarily locked/).innerText();
    await p.context().close();
    return /minutes/.test(t) ? true : t;
  });

  // 5. forced password change
  step = "forced-change";
  await check("temporary-password account is held at the change screen, then continues after changing it", async () => {
    const p = await newPage();
    await signIn(p, "/analyst/login", "ANLQA", "Temp-Pass-0001");
    await p.waitForURL("**/change-password", { timeout: 10000 });
    await p.goto(APP + "/analyst/dashboard");
    await p.waitForURL("**/change-password", { timeout: 8000 });                       // cannot skip it
    await p.fill("#cp-current", "not-the-temp-password");
    await p.fill("#cp-new", "Brand-New-Pass-77");
    await p.fill("#cp-confirm", "Brand-New-Pass-77");
    await p.locator("form").evaluate((f) => f.requestSubmit());
    await p.getByText("Your current password is incorrect.").waitFor({ timeout: 6000 });
    const stillThere = new URL(p.url()).pathname === "/change-password";
    await p.fill("#cp-current", "Temp-Pass-0001");
    await p.locator("form").evaluate((f) => f.requestSubmit());
    await p.waitForURL("**/analyst/dashboard", { timeout: 10000 });
    await p.context().close();
    return stillThere ? true : "left the change screen after a wrong current password";
  });

  // 6. every portal: sign in, land, no unexpected API failures
  const portals = [
    ["analyst", "/analyst/login", "ANL001", "/analyst/dashboard", ["/analyst/messages", "/analyst/claims", "/analyst/reserving", "/analyst/settings"]],
    ["assessor", "/assessor/login", S.my_assessor, "/assessor/dashboard", []],
    ["admin", "/admin/login", "ADMIN001", "/admin/dashboard", ["/admin/settings"]],
    ["siu", "/siu/login", "SIU001", "/siu/messages", []],
    ["repair shop", "/repair-shop/login", "RS001", "/repair-shop/dashboard", ["/repair-shop/messages"]],
    ["actuary", "/actuary/login", "ACT001", "/actuary/reserving", []],
  ];
  for (const [name, loginPath, id, home, extra] of portals) {
    step = `portal:${name}`;
    await check(`${name}: signs in and each page opens without a blank screen`, async () => {
      const p = await newPage();
      await signIn(p, loginPath, id, PW);
      await p.waitForURL("**" + home, { timeout: 12000 });
      await p.waitForLoadState("networkidle").catch(() => undefined);
      const problems = [];
      for (const path of [home, ...extra]) {
        await p.goto(APP + path); await p.waitForLoadState("networkidle").catch(() => undefined);
        const txt = (await p.locator("body").innerText()).trim();
        if (txt.length < 20) problems.push(`${path}: blank`);
        if (!new URL(p.url()).pathname.startsWith(path)) problems.push(`${path}: redirected to ${new URL(p.url()).pathname}`);
      }
      await p.context().close();
      return problems.length ? problems.join("; ") : true;
    });
  }

  // 7. websocket + token expiry + evidence in the analyst portal
  step = "analyst-live";
  await check("analyst: WebSocket connects with a one-time ticket in the URL", async () => {
    const p = await newPage();
    const sockets = [];
    p.on("websocket", (ws) => sockets.push(ws.url()));
    await signIn(p, "/analyst/login", "ANL001", PW);
    await p.waitForURL("**/analyst/dashboard", { timeout: 12000 });
    await p.waitForTimeout(2500);
    await p.context().close();
    const u = sockets[0] ? new URL(sockets[0]) : null;
    return u && u.pathname === "/api/hub/ws/analyst/ANL001" && u.searchParams.get("ticket") ? true : `sockets=${JSON.stringify(sockets)}`;
  });

  step = "evidence";
  async function evidenceCheck(role, loginPath, id, pagePath, expectPublic, home) {
    const p = await newPage();
    const photoReqs = [];
    p.on("request", (r) => { if (/\/api\/analysis\/photos\/.+\/file/.test(r.url())) photoReqs.push({ url: r.url(), auth: r.headers()["authorization"] }); });
    await signIn(p, loginPath, id, PW);
    await p.waitForURL("**" + home, { timeout: 12000 });
    await p.goto(APP + pagePath);
    await p.waitForLoadState("networkidle").catch(() => undefined);
    await p.waitForTimeout(1200);
    const imgSrcs = await p.$$eval("img", (els) => els.map((e) => e.getAttribute("src") || ""));
    await p.context().close();
    if (imgSrcs.some((x) => /\/api\/analysis\/photos\//.test(x))) return "an <img> points straight at the API (would not carry a token)";
    if (photoReqs.length === 0) return `no photo request was made (imgs: ${imgSrcs.length})`;
    const blobImg = imgSrcs.some((x) => x.startsWith("blob:"));
    const withAuth = photoReqs.every((r) => /^Bearer /.test(r.auth || ""));
    const usesPublic = photoReqs.some((r) => r.url.includes(S.photo.public_id));
    if (!blobImg || !withAuth) return `blobImg=${blobImg} bearerOnEveryRequest=${withAuth}`;
    if (expectPublic && !usesPublic) return "loaded via blob + bearer, but the integer id was used (this endpoint returned no public_id)";
    return true;
  }
  await check("evidence (analyst photos page): <img> shows a blob URL, request carries the bearer token and uses the public_id", () => evidenceCheck("analyst", "/analyst/login", "ANL001", `/analyst/claim/${S.my_claim}/photos`, true, "/analyst/dashboard"));
  await check("evidence (member claim page): blob URL + bearer token (public_id only if the endpoint supplies one)", () => evidenceCheck("member", "/member/login", S.member, `/member/claim/${S.my_claim}`, false, "/member/dashboard"));

  step = "expiry";
  await check("token expiry in the middle of a session: the page keeps working after the 60 s access token has expired", async () => {
    const p = await newPage();
    const refreshes = [];
    p.on("request", (r) => { if (r.url().endsWith("/auth/refresh")) refreshes.push(Date.now()); });
    await signIn(p, "/analyst/login", "ANL001", PW);
    await p.waitForURL("**/analyst/dashboard", { timeout: 12000 });
    await p.waitForTimeout(66000);                                                   // the access token is now expired
    await p.goto(APP + "/analyst/claims");                                            // full reload: bootstraps from the refresh token
    await p.waitForLoadState("networkidle").catch(() => undefined);
    const stayed = new URL(p.url()).pathname === "/analyst/claims";
    await p.getByText("Logout").first().click().catch(() => undefined);
    await p.context().close();
    return stayed && refreshes.length >= 1 ? true : `stayed=${stayed} refreshCalls=${refreshes.length} url=${p.url()}`;
  });

  await browser.close();

  console.log("\n=== API responses >= 400 seen while using the UI (excluding the deliberate wrong-password / lockout steps) ===");
  const interesting = apiProblems.filter((x) => !(["admin-login", "lockout", "forced-change", "guards"].includes(x.step) && /\/auth\//.test(x.path)));
  const grouped = {};
  for (const x of interesting) { const k = `${x.step} | ${x.status} ${x.method} ${x.path}`; grouped[k] = (grouped[k] || 0) + 1; }
  console.log(Object.keys(grouped).length ? Object.entries(grouped).map(([k, n]) => `${n}x ${k}`).join("\n") : "(none)");
  console.log("\n=== console errors (distinct) ===");
  const ce = {}; for (const x of consoleErrors) { const k = `${x.step} | ${x.text}`; ce[k] = (ce[k] || 0) + 1; }
  console.log(Object.keys(ce).length ? Object.entries(ce).slice(0, 25).map(([k, n]) => `${n}x ${k}`).join("\n") : "(none)");
  const failed = results.filter((r) => !r.pass);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} browser checks passed`);
  fs.writeFileSync(path.join(__dirname, "browser_qa_result.json"), JSON.stringify({ results, apiProblems: grouped, consoleErrors: ce }, null, 2));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("harness error:", e); process.exit(2); });
