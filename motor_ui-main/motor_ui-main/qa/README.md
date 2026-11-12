# Phase 2b frontend QA

Two layers: **automated** (already run, repeatable with the commands below) and a **manual checklist** for the things only a
person in a real browser can judge (wording, layout, popup blockers, video playback, two people chatting).

## 1. Start a throwaway backend (enforce mode) and the built frontend

```bash
# terminal 1: real FastAPI app on a disposable DB, accounts made by seed_auth_users.py (shared password: Demo-Pass-1234)
cd motor_insurance-master && venv/Scripts/python.exe deploy/qa_backend.py 8765      # prints "QA backend ready ..."

# terminal 2: frontend built against that API, served on :4173
cd motor_ui-main/motor_ui-main
VITE_API_BASE_URL=http://127.0.0.1:8765 npx vite build --outDir /tmp/om_dist_qa --emptyOutDir
npx vite preview --outDir /tmp/om_dist_qa --host 127.0.0.1 --port 4173 --strictPort
```

Ids and accounts (all with password `Demo-Pass-1234` unless noted):

| Portal | Sign in with | Notes |
|---|---|---|
| Member | `MEM001` (Wanjiku-style seeded member James Mwangi) | owns `CLM-QA-001` (+ a photo); `MEM002` owns other claims |
| Analyst | `ANL001` | `ANLQA` / `Temp-Pass-0001` = temporary password (forced change); `ANLKILL` = for "session ended by admin" |
| Assessor | the id in `deploy/qa_state.json` → `my_assessor` | only sees claims assigned to them |
| SIU | `SIU001` | |
| Admin | `ADMIN001` | |
| Repair shop | `RS001` | |
| Actuary | `ACT001` | |
| Lockout | `MEMLOCK` | locks after 3 wrong passwords (QA setting) |

Access tokens last **60 s** on this server (production: 15 min) so expiry is quick to test.

## 2. Automated checks (all passing at hand-over)

```bash
cd motor_ui-main/motor_ui-main
npx vitest run                                   # 106 hermetic unit/component tests (the live test file skips itself)
npx tsc -p tsconfig.app.json --noEmit            # only the one pre-existing AdminAIIntelligence.tsx error remains
npx eslint .                                     # unchanged from baseline: 163 errors / 13 warnings, all pre-existing

# live: the real frontend session/api/WebSocket code against the QA backend (25 tests, ~65 s because it waits for a real expiry)
VITE_API_BASE_URL=http://127.0.0.1:8765 VITE_OM_LIVE_STATE="$(cat ../../motor_insurance-master/deploy/qa_state.json | tr -d '\n')" \
  npx vitest run src/test/live.integration.test.ts

# real Chromium driving every portal (20 checks; the full pass needs the sign-in rate limit to be fresh, so restart the QA backend first)
node qa/browser_qa.cjs                           # ONLY="token expiry" node qa/browser_qa.cjs  runs a single check
```

## 3. Manual checklist (tick per portal, in a real browser, ideally Chrome + Safari/Firefox)

Do each row once per portal. "Forbidden" means: try it and confirm you get a clear message or a redirect, **never a blank page,
a raw error, or someone else's data**.

| # | Check | Member | Analyst | Assessor | SIU | Admin | Repair shop | Actuary |
|---|---|---|---|---|---|---|---|---|
| 1 | **Login**: ID + password signs in and lands on the portal home | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 2 | **Wrong password**: shows "Invalid ID or password." and stays put; same text for an unknown ID | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 3 | **Lockout**: 3 wrong passwords, then the *right* one: message says the account is temporarily locked and for how many minutes (use `MEMLOCK`; for other roles lock a throwaway account) | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 4 | **Forced password change**: a temporary-password account cannot reach any page except `/change-password`; a wrong current password is explained; success lands on the portal home; the old password no longer works (use `ANLQA`; for other roles create a user with `POST /auth/admin/users` or reset one with `/auth/admin/reset-password`) | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 5 | **Allowed action** (see below) works and loads real data | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 6 | **Forbidden action** (see below) is refused clearly | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 7 | **Token expiry mid-session**: sign in, leave the tab idle > 70 s, then click around: it keeps working (silent refresh). Then, in another window as admin, reset that user's password (`POST /auth/admin/reset-password`): the next click shows "session has ended" and lands on **that portal's** login page | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |
| 8 | **Logout**: button works, lands on the portal login, and the browser Back button cannot reopen a protected page | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ | ☐ |

Allowed / forbidden examples per portal:

| Portal | Allowed (row 5) | Forbidden (row 6) |
|---|---|---|
| Member | open dashboard and your own claim `CLM-QA-001`; its photo shows | type `/analyst/dashboard` in the address bar (→ your own dashboard + notice); open `/member/claim/CLM-QA-003?member_id=MEM002` (claim of another member → "different member account" notice / not found) |
| Analyst | all-claims list, open a claim report, open Messages, open Reserving | `/admin/dashboard` and `/assessor/dashboard` (→ redirected) |
| Assessor | dashboard lists only assigned claims; open one | open a claim that is not assigned to you (not found); `/analyst/claims` (redirect) |
| SIU | Messages inbox; open an escalated claim report | `/analyst/dashboard` (redirect) |
| Admin | dashboard, AI intelligence, settings | `/member/dashboard` (redirect) |
| Repair shop | dashboard, Messages | `/analyst/claims` (redirect) |
| Actuary | reserving page loads | `/analyst/dashboard` (redirect) |

## 4. Things only a human can confirm (not covered above)

* **Deep link from a notification email**: `…/member/claim/CLM-…?member_id=MEM-…` while signed out → login → back on that claim; while signed in as a *different* member → the notice appears.
* **Open-in-new-tab links** (photos, documents, "Export video"): the tab opens (no popup-blocker message), shows the file, and *Download* saves a file with a sensible name. Check Safari especially.
* **Simulation video**: plays in the physics/marine reconstruction viewers (the whole clip is downloaded first, so a long clip shows "Loading video…").
* **Live chat between two browsers** (analyst ↔ repair shop; analyst ↔ SIU): messages, typing indicator and unread badges arrive in real time; turn the server off/on and confirm the chat reconnects by itself.
* **Duplicate tab**: duplicating a signed-in tab copies its session storage, so both tabs hold the same single-use refresh token; the first to refresh wins and the other may be signed out. Known limitation of per-tab storage (see report).
* **Mobile widths** for the login pages and the change-password screen.
* **Copy/wording** of every message you see (they are in `src/lib/session.ts`, `src/lib/apiClient.ts`, `src/pages/ChangePassword.tsx`).
* **Accessibility**: tab order and screen-reader labels on the new login/change-password forms.
