/**
 * Client-side session for the token-based backend (Phase 2).
 *
 * - The ACCESS token lives in memory only (module variable): it is never written to any storage.
 * - The REFRESH token is kept in sessionStorage (per tab, gone when the tab closes), as the auth contract specifies.
 *   It is single-use: every refresh returns a new one, and replaying an old one revokes the whole session.
 * - Who the user is (id / role / name) comes from the server's responses and lives in memory. Nothing in
 *   localStorage is trusted as identity or authority any more; legacy identity keys are purged on load.
 * - This module talks to /auth/* with plain fetch. Everything else goes through apiClient.apiFetch.
 */
import { BASE_URL } from "./config";
import type { Role } from "./roles";

export type SessionUser = { user_id: string; role: Role; id: string; name: string; must_change_password: boolean };
export type SessionStatus = "loading" | "authenticated" | "anonymous";
export type SessionState = { status: SessionStatus; user: SessionUser | null; reason: "expired" | "signed_out" | null };

const REFRESH_KEY = "om.refresh";
const EXPIRY_SKEW_MS = 20_000; // refresh a little before the token actually expires

/** Keys older versions stored in localStorage as identity. They carried no proof, so they are deleted, never read. */
export const LEGACY_IDENTITY_KEYS = [
  "memberId", "memberName", "memberData", "analystId", "analystName", "assessorId", "assessorName",
  "adminId", "siuId", "siuName", "repairShopId", "repairShopName", "actuaryId", "actuaryName",
];
/** Per-flow data that may contain a claimant's details: wiped on sign-out so the next person on the device doesn't see it. */
const FLOW_KEYS = ["coverageFormData", "coverageResult", "claimResult"];

let accessToken: string | null = null;
let accessExpiresAt = 0;
let lastRole: Role | null = null;
let refreshing: Promise<RefreshOutcome> | null = null;
const listeners = new Set<() => void>();

const storage = (): Storage | null => {
  try { return typeof sessionStorage !== "undefined" ? sessionStorage : null; } catch { return null; }
};
const readRefresh = (): string | null => { try { return storage()?.getItem(REFRESH_KEY) ?? null; } catch { return null; } };
const writeRefresh = (t: string | null) => {
  try { const s = storage(); if (!s) return; if (t) s.setItem(REFRESH_KEY, t); else s.removeItem(REFRESH_KEY); } catch { /* private mode: the session just won't survive a reload */ }
};

export function purgeLegacyIdentity() {
  try { LEGACY_IDENTITY_KEYS.forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
}

let state: SessionState = { status: readRefresh() ? "loading" : "anonymous", user: null, reason: null };
const setState = (next: SessionState) => { state = next; listeners.forEach((l) => l()); };

export const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getSnapshot = (): SessionState => state;
export const getSession = (): SessionUser | null => state.user;
export const getAccessToken = (): string | null => accessToken;
export const getLastRole = (): Role | null => state.user?.role ?? lastRole;
/** The signed-in user's id for `role`, else null. Replaces localStorage.getItem("analystId") and friends. */
export const getSessionId = (role: Role): string | null => (state.user && state.user.role === role ? state.user.id : null);
export const getSessionName = (role: Role): string | null => (state.user && state.user.role === role ? state.user.name || state.user.id : null);

export type SessionResponse = { access_token: string; expires_in: number; refresh_token: string; user: SessionUser };

function applySession(data: SessionResponse) {
  accessToken = data.access_token;
  accessExpiresAt = Date.now() + data.expires_in * 1000;
  writeRefresh(data.refresh_token);
  lastRole = data.user.role;
  setState({ status: "authenticated", user: data.user, reason: null });
}

export function clearSession(reason: "expired" | "signed_out" | null = null) {
  if (state.user) lastRole = state.user.role;
  accessToken = null;
  accessExpiresAt = 0;
  writeRefresh(null);
  purgeLegacyIdentity();
  try { FLOW_KEYS.forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
  setState({ status: "anonymous", user: null, reason });
}

// ── login / logout ─────────────────────────────────────────────────────────────────
export class LoginError extends Error {
  status: number;
  retryAfter: number | null;
  constructor(message: string, status: number, retryAfter: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const waitText = (s: number) => (s >= 90 ? `${Math.ceil(s / 60)} minutes` : `${s} second${s === 1 ? "" : "s"}`);

export async function login(role: Role, id: string, password: string): Promise<SessionUser> {
  let res: Response;
  try {
    res = await fetch(`${BASE_URL}/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ role, user_id: id.trim(), password }),
    });
  } catch {
    throw new LoginError("Can't reach the server. Check your connection and try again.", 0);
  }
  if (res.ok) {
    const data: SessionResponse = await res.json();
    applySession(data);
    return data.user;
  }
  const retry = parseInt(res.headers.get("Retry-After") || "", 10);
  const retryAfter = Number.isFinite(retry) && retry > 0 ? retry : null;
  if (res.status === 429) throw new LoginError(`Too many attempts from this device. Try again in ${waitText(retryAfter ?? 60)}.`, 429, retryAfter);
  if (res.status === 401 && retryAfter) {
    throw new LoginError(`Too many failed attempts: this account is temporarily locked. Try again in ${waitText(retryAfter)}.`, 401, retryAfter);
  }
  if (res.status === 401) throw new LoginError("Invalid ID or password.", 401);
  const rid = res.headers.get("X-Request-ID");
  throw new LoginError(`Sign-in is unavailable right now${rid ? ` (ref ${rid})` : ""}. Please try again shortly.`, res.status);
}

export async function logout(): Promise<void> {
  const rt = readRefresh();
  const role = getLastRole();
  clearSession("signed_out");
  lastRole = role;
  if (rt) {
    try {
      await fetch(`${BASE_URL}/auth/logout`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: rt }) });
    } catch { /* offline: the token still expires on its own */ }
  }
}

// ── refresh (single flight) ─────────────────────────────────────────────────────
export type RefreshOutcome = "ok" | "rejected" | "unreachable";

/** Exchange the refresh token. Concurrent callers share ONE request (refresh tokens are single-use). */
export function refreshSession(): Promise<RefreshOutcome> {
  if (refreshing) return refreshing;
  const rt = readRefresh();
  if (!rt) return Promise.resolve("rejected");
  refreshing = (async (): Promise<RefreshOutcome> => {
    try {
      const res = await fetch(`${BASE_URL}/auth/refresh`, {
        method: "POST", headers: { "Content-Type": "application/json", accept: "application/json" }, body: JSON.stringify({ refresh_token: rt }),
      });
      if (res.ok) { applySession(await res.json()); return "ok"; }
      if (res.status === 401 || res.status === 400 || res.status === 403) return "rejected";
      return "unreachable"; // 429 / 5xx: the server is struggling, not telling us the session is dead
    } catch {
      return "unreachable";
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Resolve the session at start-up / after a reload: use the refresh token from sessionStorage if there is one. */
export async function bootstrapSession(): Promise<void> {
  if (state.status === "authenticated" && accessToken) return;
  if (!readRefresh()) {
    if (state.status !== "anonymous") setState({ status: "anonymous", user: null, reason: null });
    return;
  }
  const outcome = await refreshSession();
  if (outcome === "rejected") clearSession("expired");
  else if (outcome === "unreachable" && state.status === "loading") setState({ status: "anonymous", user: null, reason: null });
}

/** A usable access token, refreshing first if it is missing or about to expire. null if there is no session. */
export async function getValidAccessToken(): Promise<string | null> {
  if (accessToken && Date.now() < accessExpiresAt - EXPIRY_SKEW_MS) return accessToken;
  if (!readRefresh()) return accessToken;
  const outcome = await refreshSession();
  if (outcome === "ok") return accessToken;
  return accessToken && Date.now() < accessExpiresAt ? accessToken : null;
}

/** After POST /auth/change-password the server returns a fresh session; adopt it. */
export function adoptSession(data: SessionResponse) { applySession(data); }

/**
 * Test helper: forget everything in this module. With `{ asFreshPageLoad: true }` the refresh token already in
 * sessionStorage is kept and the state is derived from it, exactly as at the first import after a browser reload.
 */
export function __resetSessionForTests(opts: { asFreshPageLoad?: boolean } = {}) {
  accessToken = null; accessExpiresAt = 0; lastRole = null; refreshing = null;
  if (!opts.asFreshPageLoad) { try { sessionStorage.removeItem(REFRESH_KEY); } catch { /* ignore */ } }
  state = { status: readRefresh() ? "loading" : "anonymous", user: null, reason: null };
  listeners.clear();
}
