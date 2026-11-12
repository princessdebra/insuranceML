/**
 * The one HTTP wrapper every API call goes through (api.ts, hub.ts, reserving.ts, evidence downloads).
 *
 *  - attaches `Authorization: Bearer <access token>` (refreshing first if it is about to expire);
 *  - on a 401 it calls /auth/refresh ONCE (single flight: parallel requests share one refresh), retries the
 *    original request, and if that fails clears the session and sends the user to their portal's login page;
 *  - turns 403 / 413 / 415 / 429 / 5xx into a clear message (server `detail`, `Retry-After`, request id) shown as a
 *    toast, unless the call passes `silent: true` because the page reports that error itself.
 *
 * It returns the Response exactly as fetch would (callers still do `res.json()`), so existing code keeps working.
 */
import { toast } from "sonner";
import { CHANGE_PASSWORD_PATH, ROLE_LOGIN, type Role } from "./roles";
import { clearSession, getAccessToken, getLastRole, getValidAccessToken, refreshSession } from "./session";

export type ApiInit = RequestInit & {
  /** Don't show the automatic error toast (the caller displays the error itself). */
  silent?: boolean;
  /** Send without credentials (default true = authenticated). */
  auth?: boolean;
};

export type DescribedError = { message: string; status: number; requestId: string | null; retryAfter: number | null; detail: string | null };

// ── hooks the React app registers (kept out of this module so it stays testable) ───────
type Redirect = (path: string, opts?: { reason?: string }) => void;
let redirect: Redirect = (path) => { if (typeof window !== "undefined") window.location.assign(path); };
let notifier: (message: string, key: string) => void = (message, key) => { toast.error(message, { id: key }); };
export const setAuthRedirect = (fn: Redirect) => { redirect = fn; };
export const setErrorNotifier = (fn: (message: string, key: string) => void) => { notifier = fn; };

const waitText = (s: number) => (s >= 90 ? `${Math.ceil(s / 60)} minutes` : `${s} second${s === 1 ? "" : "s"}`);

/** Turn an error response into something a person can read. Never throws; safe to call on a response you also read. */
export async function describeResponse(res: Response): Promise<DescribedError> {
  let body: { detail?: unknown; error?: unknown; request_id?: unknown } | null = null;
  try { body = await res.clone().json(); } catch { /* not JSON */ }
  const requestId: string | null = res.headers.get("X-Request-ID") || (typeof body?.request_id === "string" ? body.request_id : null);
  const ra = parseInt(res.headers.get("Retry-After") || "", 10);
  const retryAfter = Number.isFinite(ra) && ra > 0 ? ra : null;
  let detail: string | null = null;
  if (typeof body?.detail === "string") detail = body.detail;
  else if (Array.isArray(body?.detail)) detail = (body.detail as { msg?: string }[]).map((d) => d?.msg).filter(Boolean).join("; ") || null;
  else if (typeof body?.error === "string") detail = body.error;
  const ref = requestId ? ` (Ref: ${requestId})` : "";

  let message: string;
  switch (true) {
    case res.status === 401:
      message = "Your session has ended. Please sign in again.";
      break;
    case res.status === 403 && detail === "password_change_required":
      message = "You need to set a new password before continuing.";
      break;
    case res.status === 403:
      message = `You don't have permission to do that.${ref}`;
      break;
    case res.status === 413:
      message = `${detail || "That file is too large."}${ref}`;
      break;
    case res.status === 415:
      message = `${detail || "That file type isn't supported."}${ref}`;
      break;
    case res.status === 429:
      message = `Too many requests. Please wait ${waitText(retryAfter ?? 30)} and try again.${ref}`;
      break;
    case res.status >= 500:
      message = `Something went wrong on our side. Please try again; if it keeps happening quote${requestId ? ` reference ${requestId}` : " the time it happened"} to support.`;
      break;
    default:
      message = `${detail || `Request failed (${res.status})`}${ref}`;
  }
  return { message, status: res.status, requestId, retryAfter, detail };
}

// Statuses the wrapper reports on its own. 400/404/409/422 are normal "the form was wrong / nothing there" replies the page handles.
const AUTO_NOTIFY = new Set([403, 413, 415, 429]);
const lastShown = new Map<string, number>();

async function maybeNotify(res: Response) {
  if (res.ok || !(AUTO_NOTIFY.has(res.status) || res.status >= 500)) return;
  const d = await describeResponse(res);
  if (d.detail === "password_change_required") { redirect(CHANGE_PASSWORD_PATH, { reason: "password_change_required" }); return; }
  const key = `${res.status}:${d.message}`;
  const now = Date.now();
  if ((lastShown.get(key) ?? 0) + 3000 > now) return; // don't stack identical toasts
  lastShown.set(key, now);
  notifier(d.message, key);
}

function withAuth(headers: HeadersInit | undefined, token: string | null): Headers {
  const h = new Headers(headers);
  if (token) h.set("Authorization", `Bearer ${token}`);
  return h;
}

/** The backend answers a failed credential check with 401 "Invalid credentials"; token problems use other wording. */
async function isCredentialCheckFailure(res: Response): Promise<boolean> {
  try { return (await res.clone().json())?.detail === "Invalid credentials"; } catch { return false; }
}

let sessionLostAt = 0;
function sessionLost(role: Role | null) {
  // Several in-flight requests can all discover the dead session at once: react once.
  if (Date.now() - sessionLostAt < 1500) return;
  sessionLostAt = Date.now();
  clearSession("expired");
  notifier("Your session has ended. Please sign in again.", "session-expired");
  redirect(role ? ROLE_LOGIN[role] : "/", { reason: "expired" });
}

export async function apiFetch(input: string, init: ApiInit = {}): Promise<Response> {
  const { silent, auth = true, ...rest } = init;
  if (!auth) {
    const res = await fetch(input, rest);
    if (!silent) await maybeNotify(res);
    return res;
  }

  const send = (token: string | null) => fetch(input, { ...rest, headers: withAuth(rest.headers, token) });
  let res = await send(await getValidAccessToken());

  if (res.status === 401 && (await isCredentialCheckFailure(res))) {
    // e.g. change-password with a wrong current password: the user IS signed in, the credential they typed was wrong.
    // Not a dead session: don't refresh, don't redirect.
    return res;
  }
  if (res.status === 401) {
    const role = getLastRole();
    const outcome = await refreshSession(); // single flight: N parallel 401s trigger ONE refresh call
    if (outcome === "ok") res = await send(getAccessToken());
    if (outcome === "rejected" || (outcome === "ok" && res.status === 401)) {
      sessionLost(role);
      return res;
    }
    // "unreachable": the auth server is down/limiting; keep the session, hand the caller the 401 as is.
  }
  if (!silent) await maybeNotify(res);
  return res;
}

/** Fetch an authenticated file (photo, document, video) as a Blob. Throws a readable Error on failure. */
export async function fetchBlob(url: string, init: ApiInit = {}): Promise<Blob> {
  const res = await apiFetch(url, { ...init, silent: true });
  if (!res.ok) throw new Error((await describeResponse(res)).message);
  return res.blob();
}

/** Test helper. */
export function __resetApiClientForTests() {
  sessionLostAt = 0;
  lastShown.clear();
  redirect = (path) => { if (typeof window !== "undefined") window.location.assign(path); };
  notifier = (message, key) => { toast.error(message, { id: key }); };
}
