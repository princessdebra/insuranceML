> Implemented on branch `hardening/phase-2b` (frontend). Manual QA steps: `motor_ui-main/qa/README.md`.

# Frontend changes required by Phase 2 (authentication)

The backend now rejects every request that has no valid token (HTTP 401) and enforces roles and ownership
(403/404). **The current portals will stop working against this branch until the changes below are made.**
Staging can run the new backend with `AUTH_ENFORCEMENT=report` (logs would-be denials, blocks nothing) while the
frontend is migrated. Never use `report` in production.

## 1. Login (all 7 portals)

`POST /auth/login`, JSON body `{ "role": "member|analyst|assessor|siu|admin|repair_shop|actuary", "user_id": "...", "password": "..." }`

Response `200`:
```json
{ "access_token": "...", "token_type": "bearer", "expires_in": 900, "refresh_token": "...",
  "user": { "user_id": "analyst:ANL001", "role": "analyst", "id": "ANL001", "name": "Susan", "must_change_password": false } }
```
Failure `401 {"detail": "Invalid credentials"}` (same text for wrong password, unknown id and locked accounts; a locked
account adds a `Retry-After` header). `429` means too many attempts from this IP.

| Portal | Today | Change |
|---|---|---|
| Admin | `AdminLogin.tsx` compares against a hardcoded `ADMIN001 / admin123` **in the browser** | delete that, call `/auth/login` with `role: "admin"` |
| Analyst / Assessor | store the typed id in localStorage, no check | add a password field, call `/auth/login` |
| Member | `getMemberDetails(id)` as "login" | add a password field, call `/auth/login`, then load details |
| SIU / Repair shop | choose from a public list (`/api/hub/siu/team`, `/api/hub/shops`) | those lists now need a token: replace the picker with id + password |
| Actuary | `whoami(userId)` as "login" | call `/auth/login` with `role: "actuary"` |

Store the tokens in memory plus `sessionStorage` (or an httpOnly cookie if you later put the API behind the same origin).
The ids in `localStorage` (`memberId`, `analystId`, ...) are display state only: the server no longer trusts them.

## 2. Send the token on every request

```ts
// lib/http.ts (one wrapper for api.ts, hub.ts, reserving.ts)
export async function authFetch(url: string, init: RequestInit = {}) {
  const h = new Headers(init.headers); h.set("Authorization", `Bearer ${getAccessToken()}`);
  let res = await fetch(url, { ...init, headers: h });
  if (res.status === 401 && await refreshTokens()) {           // POST /auth/refresh {refresh_token}; rotate BOTH tokens
    h.set("Authorization", `Bearer ${getAccessToken()}`);
    res = await fetch(url, { ...init, headers: h });
  }
  if (res.status === 401) { clearSession(); navigate("/"); }    // refresh failed: back to login
  return res;
}
```
* Access tokens last 15 minutes; refresh tokens 7 days and are **single use** (every refresh returns a new one; replaying an
  old one revokes the whole session).
* Do not set `Content-Type` for `FormData` requests (the browser adds the multipart boundary); the wrapper above doesn't.
* `403 {"detail":"password_change_required"}` means the account must call `POST /auth/change-password`
  (`{current_password, new_password}`) first. It returns a fresh session.

## 3. Logout

`POST /auth/logout` with `{ "refresh_token": "..." }`, then clear stored tokens. (The analyst/assessor "Logout" buttons currently
just remove localStorage keys.)

## 4. WebSocket (chat/notifications)

Browsers cannot send an `Authorization` header on a WebSocket. Before connecting:
```ts
const { ticket } = await (await authFetch(`${BASE_URL}/auth/ws-ticket`, { method: "POST" })).json();   // valid 60 s, single use
const ws = new WebSocket(`${hubWsUrl(role, id)}?ticket=${encodeURIComponent(ticket)}`);                 // path unchanged
```
The role/id in the path must match the signed-in user, or the socket is closed with code 4401. Get a **new ticket for every
reconnect**. An `{"type":"error"}` frame is returned if you focus/read/send on a thread you are not part of.

## 5. Identity parameters must be your own

Where an endpoint takes an id of the acting user it must equal the signed-in user's id, otherwise 403:
`analyst_id` (`/analyst-claims`, hub appointments, SIU escalation), `assessor_id` (`/my-claims`, `/claim-details`, dashboard,
damage decisions, assessor report), `member_id` (member self-service calls), `shop_id`, `uploader_id`, reserving
`user_id` / `set_by` / `recorded_by` / ..., hub `role` + `user_id` (query or body). The portals already send these from
localStorage, so mostly nothing changes beyond the login. Analysts filing **on behalf of** a member keep sending the member's id.
`GET /api/hub/appointments` now requires `analyst_id` (analyst) or `shop_id` (repair shop).

## 6. Evidence ids (photos, documents, tracking files)

List responses now include `public_id` (random 128-bit hex) next to the legacy integer `id`/`photo_id`/`document_id`.
Both work in `/api/analysis/photos/{id}/file`, `/documents/{id}/file`, `/documents/{id}/correct`, `/tracking-data/{id}/file`.
**Migration plan:** (1) deploy with `ALLOW_LEGACY_EVIDENCE_IDS=true`; (2) switch the UI to `public_id`;
(3) set `ALLOW_LEGACY_EVIDENCE_IDS=false`, after which integer ids return 404. Either way the caller must own the claim.

## 7. Other behaviour changes

* Endpoints that used to be open lists are now role-gated (e.g. member search is analyst/admin only; `/api/analysts` is staff only).
* `404 "Claim not found"` is returned both for a missing claim and for someone else's claim (members, assessors, shops).
* A rejected upload gives `413` (too big) or `415` (wrong type) with a `detail` message (Phase 1).
* Staff accounts are created with `python seed_auth_users.py` (see deploy/README or the script's docstring); members and others can be
  created by an admin with `POST /auth/admin/users`, and reset with `POST /auth/admin/reset-password`.
