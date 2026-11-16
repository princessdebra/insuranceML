"""
Access control (Phase 2): one policy table, evaluated by one app-wide dependency, default DENY.

    * Every route must appear in PUBLIC_ROUTES or POLICY, or requests get 403 "no access policy".
      tests/test_phase2_auth.py walks the route table and fails if a route is in neither.
    * A rule lists the roles allowed, then optional constraints:
        own(param, where, roles)   the value of `param` must equal the caller's own id (for those roles)
        role_eq(param, where)      the value of `param` must equal the caller's role (hub messages)
        claim(param, where)        the caller must be allowed to touch that claim
        res(kind, param, where)    the caller must own that photo/document/assignment/appointment/thread/...
      `where` is "path", "query" or "body" (JSON or form field).
    * Staff roles (analyst, siu, admin, actuary) may touch any claim; members only their own claims, assessors
      only claims assigned to them, repair shops only claims they have a thread or appointment on.
    * AUTH_ENFORCEMENT=report logs would-be denials but lets the request through: ONLY for staging, while the
      frontend is being migrated. Default is "enforce".
"""
import contextvars
import logging
import os
import sqlite3
from dataclasses import dataclass
from typing import Callable, Dict, Optional, Tuple

from fastapi import HTTPException, Request, WebSocket

import auth
from auth import AuthError, Principal
from database import db_manager, legacy_evidence_ids_allowed

logger = logging.getLogger(__name__)

M, A, S, U, D, R, C = "member", "analyst", "assessor", "siu", "admin", "repair_shop", "actuary"
STAFF = (A, U, D, C)

current_principal: contextvars.ContextVar[Optional[Principal]] = contextvars.ContextVar("current_principal", default=None)


# ── rule DSL ────────────────────────────────────────────────────────────────────────────
@dataclass(frozen=True)
class Own:
    param: str
    where: str
    roles: Optional[tuple] = None
    required: bool = True


@dataclass(frozen=True)
class RoleEq:
    param: str
    where: str


@dataclass(frozen=True)
class ClaimRef:
    param: str
    where: str


@dataclass(frozen=True)
class Res:
    kind: str
    param: str
    where: str


@dataclass(frozen=True)
class Rule:
    roles: tuple
    checks: tuple = ()


def own(param, where, roles=None, required=True):
    return Own(param, where, tuple(roles) if roles else None, required)


def rule(roles, *checks):
    return Rule(tuple(roles), tuple(checks))


PUBLIC_ROUTES = {
    ("GET", "/health"),             # load-balancer / uptime probe, returns no data
    ("POST", "/auth/login"),
    ("POST", "/auth/refresh"),
    ("POST", "/auth/logout"),       # takes the refresh token; never reveals whether it existed
}

# Anyone signed in, whatever their role, but must not be in the forced-password-change state.
ANY_ROLE = (M, A, S, U, D, R, C)
PASSWORD_CHANGE_OK = {("POST", "/auth/change-password"), ("GET", "/auth/me"), ("POST", "/auth/logout")}

POLICY: Dict[Tuple[str, str], Rule] = {
    # ── auth (self-service) ────────────────────────────────────────────────────────────
    ("GET", "/auth/me"): rule(ANY_ROLE),
    ("POST", "/auth/change-password"): rule(ANY_ROLE),
    ("POST", "/auth/ws-ticket"): rule(ANY_ROLE),
    ("POST", "/auth/admin/users"): rule((D,)),
    ("POST", "/auth/admin/reset-password"): rule((D,)),

    # ── main.py ────────────────────────────────────────────────────────────────────────
    ("GET", "/"): rule((A, U, D)),
    ("GET", "/analyst-claims"): rule((A, D), own("analyst_id", "query", (A,))),
    ("POST", "/assign"): rule((A, D)),
    ("GET", "/api/analysts"): rule((A, U, D)),
    ("GET", "/api/assessor/{assessor_id}/dashboard-overview"): rule((S, D), own("assessor_id", "path", (S,))),
    ("POST", "/api/assessors/assignment/{assignment_id}/return-for-review"): rule((A, D), own("returned_by", "body", required=False)),
    ("GET", "/claim-details/{claim_id}"): rule((S, A, U, D), own("assessor_id", "query", (S,)), ClaimRef("claim_id", "path")),
    ("GET", "/claim-status/{claim_id}"): rule((M, A, S, U, D), ClaimRef("claim_id", "path")),
    ("GET", "/member-claim-details/{claim_id}"): rule((M, A, D), own("member_id", "query", (M,)), ClaimRef("claim_id", "path")),
    ("POST", "/create-claim"): rule((M, A), own("member_id", "body", (M,)), own("filed_by_analyst_id", "body", (A,), required=False)),
    ("POST", "/check-coverage"): rule((M, A), own("member_id", "body", (M,))),
    ("POST", "/api/policy/ask"): rule((M, A), own("member_id", "body", (M,))),
    ("GET", "/my-claims"): rule((S, D), own("assessor_id", "query", (S,))),
    ("POST", "/schedule-inspection"): rule((S, A, D), Res("assignment", "assignment_id", "body")),
    ("GET", "/api/member/{member_id}"): rule((M, A, D), own("member_id", "path", (M,))),
    ("GET", "/api/member/{member_id}/claims"): rule((M, A, D), own("member_id", "path", (M,))),
    ("GET", "/api/member/{member_id}/policies"): rule((M, A, D), own("member_id", "path", (M,))),
    ("GET", "/api/member/{member_id}/stats"): rule((M, A, D), own("member_id", "path", (M,))),
    ("POST", "/api/members/create"): rule((A, D)),
    ("POST", "/api/policies/create"): rule((A, D)),
    ("GET", "/api/members/search"): rule((A, D)),

    # ── routes.py: /api/analysis ───────────────────────────────────────────────────────
    ("GET", "/api/analysis/admin/ai/comparison"): rule((A, D)),
    ("GET", "/api/analysis/admin/ai/overview"): rule((A, D)),
    ("GET", "/api/analysis/admin/ai/risk-queue"): rule((A, D)),
    ("GET", "/api/analysis/admin/analytics/overview"): rule((A, D)),
    ("GET", "/api/analysis/admin/live-operations"): rule((A, D)),
    ("GET", "/api/analysis/admin/ai/decision-trace/{claim_id}"): rule((A, U, D)),
    ("GET", "/api/analysis/admin/assessor-capacity"): rule((A, D)),
    ("POST", "/api/analysis/admin/assessor-capacity"): rule((A, D), own("admin_id", "body", required=False)),
    ("GET", "/api/analysis/admin/business-rules-config"): rule((A, D)),
    ("POST", "/api/analysis/admin/business-rules-config"): rule((A, D), own("admin_id", "body", required=False)),
    ("POST", "/api/analysis/admin/claim/{claim_id}/ai-draft-message"): rule((A, U, D)),
    ("GET", "/api/analysis/admin/claim/{claim_id}/details"): rule((A, U, D)),
    ("POST", "/api/analysis/admin/claim/{claim_id}/explain-risk-score"): rule((A, U, D)),
    ("GET", "/api/analysis/admin/claim/{claim_id}/recipients"): rule((A, U, D)),
    ("POST", "/api/analysis/admin/claim/{claim_id}/send-message"): rule((A, D)),
    ("POST", "/api/analysis/assessor"): rule((S,), own("assessor_id", "body"), ClaimRef("claim_id", "body")),
    ("POST", "/api/analysis/claim-form/extract"): rule((A, D), own("analyst_id", "body", (A,), required=False)),
    ("GET", "/api/analysis/claim/{claim_id}/ai-rol"): rule((A, U, D)),
    ("POST", "/api/analysis/claim/{claim_id}/ai-rol/action"): rule((A, U, D), own("handler_id", "body", required=False)),
    ("GET", "/api/analysis/claim/{claim_id}/damage-decisions"): rule((S, A, U, D), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/claim/{claim_id}/decision"): rule((A, U, D)),
    ("POST", "/api/analysis/claim/{claim_id}/decision"): rule((A, U, D), own("decided_by", "body", required=False)),
    ("GET", "/api/analysis/claim/{claim_id}/full-report"): rule((A, U, D)),
    ("GET", "/api/analysis/claim/{claim_id}/lookup"): rule((A, S, U, D), ClaimRef("claim_id", "path")),
    ("POST", "/api/analysis/claim/{claim_id}/member-update-fields"): rule((M, A), own("member_id", "body", (M,)), ClaimRef("claim_id", "path")),
    ("POST", "/api/analysis/claim/{claim_id}/notify-member"): rule((A, D), own("requested_by", "body", required=False)),
    ("GET", "/api/analysis/claim/{claim_id}/photos"): rule((M, A, S, U, D), ClaimRef("claim_id", "path")),
    ("POST", "/api/analysis/claim/{claim_id}/photos"): rule((M, A, S, D), own("uploader_id", "body", (M, S)), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/claim/{claim_id}/summary"): rule((M, A, S, U, D), ClaimRef("claim_id", "path")),
    ("POST", "/api/analysis/claim/{claim_id}/tracking-data"): rule((M, A, S, D), own("uploader_id", "body", (M, S), required=False), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/claim/{claim_id}/tracking-data"): rule((M, A, S, U, D), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/claims/all"): rule((A, U, D)),
    ("GET", "/api/analysis/claims/list"): rule((A, U, D)),
    # analysis queue (analysis_queue.py): staff can see it; analysts/admins can retry or re-run
    ("GET", "/api/analysis/jobs/summary"): rule((A, U, D)),
    ("GET", "/api/analysis/jobs"): rule((A, U, D)),
    ("POST", "/api/analysis/jobs/{job_id}/retry"): rule((A, D)),
    ("GET", "/api/analysis/claim/{claim_id}/analysis-status"): rule((A, U, D), ClaimRef("claim_id", "path")),
    ("POST", "/api/analysis/claim/{claim_id}/reanalyse"): rule((A, D), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/claims/{claim_id}/simulation-status"): rule((A, S, U, D), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/claims/{claim_id}/simulation-video"): rule((A, S, U, D), ClaimRef("claim_id", "path")),
    ("POST", "/api/analysis/documents/upload"): rule((M, A, S, D), own("uploader_id", "body", (M, S)), ClaimRef("claim_id", "body")),
    ("POST", "/api/analysis/documents/{document_id}/correct"): rule((M, A, S, D), Res("document", "document_id", "path"), own("corrected_by", "body", (M, S), required=False)),
    ("GET", "/api/analysis/documents/{document_id}/file"): rule((M, A, S, U, D), Res("document", "document_id", "path")),
    ("POST", "/api/analysis/intake/assess-narrative"): rule((M, A, S, D)),
    ("POST", "/api/analysis/member"): rule((M, A), own("member_id", "body", (M,)), ClaimRef("claim_id", "body")),
    ("POST", "/api/analysis/photos/damage-decision"): rule((S, A, D), own("assessor_id", "body", (S,)), ClaimRef("claim_id", "body")),
    ("GET", "/api/analysis/photos/{photo_id}/file"): rule((M, A, S, U, D), Res("photo", "photo_id", "path")),
    ("POST", "/api/analysis/repair-shop"): rule((R,), own("shop_id", "body"), ClaimRef("claim_id", "body")),
    ("POST", "/api/analysis/speech-to-text"): rule((M, A, S, U, D)),
    ("GET", "/api/analysis/status/{claim_id}"): rule((M, A, S, U, D), ClaimRef("claim_id", "path")),
    ("GET", "/api/analysis/tracking-data/{tracking_id}/file"): rule((M, A, S, U, D), Res("tracking", "tracking_id", "path")),

    # ── repair_shop_hub.py: /api/hub ───────────────────────────────────────────────────
    ("POST", "/api/hub/appointments"): rule((A,), own("analyst_id", "body")),
    ("GET", "/api/hub/appointments"): rule((A, R), own("analyst_id", "query", (A,)), own("shop_id", "query", (R,))),
    ("POST", "/api/hub/appointments/{appt_id}/negotiate"): rule((A, R), Res("appointment", "appt_id", "path"), own("by_id", "body")),
    ("POST", "/api/hub/appointments/{appt_id}/schedule"): rule((A, R), Res("appointment", "appt_id", "path"), own("by_id", "body"), RoleEq("by_role", "body")),
    ("GET", "/api/hub/notifications"): rule((A, S, U, R), own("user_id", "query"), RoleEq("role", "query")),
    ("POST", "/api/hub/notifications/read"): rule((A, S, U, R), own("user_id", "body"), RoleEq("role", "body")),
    ("GET", "/api/hub/shops"): rule((A, R, U, D)),
    ("GET", "/api/hub/shops/{shop_id}"): rule((A, R, U, D)),
    ("PATCH", "/api/hub/shops/{shop_id}/availability"): rule((R, D), own("shop_id", "path", (R,))),
    ("POST", "/api/hub/siu/escalate"): rule((A,), own("analyst_id", "body")),
    ("GET", "/api/hub/siu/team"): rule((A, U, D)),
    ("GET", "/api/hub/threads"): rule((A, R, U), own("user_id", "query"), RoleEq("role", "query")),
    ("POST", "/api/hub/threads/callback"): rule((R,), own("shop_id", "body")),
    ("POST", "/api/hub/threads/open"): rule((A, R), own("analyst_id", "body", (A,)), own("shop_id", "body", (R,))),
    ("POST", "/api/hub/threads/{thread_id}/messages"): rule((A, R, U), Res("thread", "thread_id", "path"), own("user_id", "body"), RoleEq("role", "body")),
    ("GET", "/api/hub/threads/{thread_id}/messages"): rule((A, R, U), Res("thread", "thread_id", "path"), own("user_id", "query"), RoleEq("role", "query")),
    ("POST", "/api/hub/threads/{thread_id}/proposal"): rule((A, R), Res("thread", "thread_id", "path"), own("by_id", "body"), RoleEq("by_role", "body")),

    # ── reconstruction_routes.py ───────────────────────────────────────────────────────
    # NOTE: /telemetry was designed for a mobile app signing payloads with an HMAC (no such client exists in
    # this repo), so it is NOT public; it needs a signed-in member/analyst/admin. Revisit if that app ships.
    ("GET", "/api/reconstruction/health"): rule((A, S, U, D)),
    ("POST", "/api/reconstruction/manual"): rule((A, D), ClaimRef("claim_id", "body")),
    ("POST", "/api/reconstruction/telemetry"): rule((M, A, D)),
    ("GET", "/api/reconstruction/vehicle-lookup"): rule((A, S, U, D)),
    ("GET", "/api/reconstruction/vehicle-registry"): rule((A, S, U, D)),
    ("GET", "/api/reconstruction/verdict/{claim_id}"): rule((A, S, U, D), ClaimRef("claim_id", "path")),

    # ── reserving_routes.py ────────────────────────────────────────────────────────────
    ("GET", "/api/reserving/audit"): rule((C, D)),
    ("GET", "/api/reserving/config"): rule((A, C, D)),
    ("PUT", "/api/reserving/config/{key}"): rule((C,), own("user_id", "body")),
    ("GET", "/api/reserving/inflation"): rule((A, C, D)),
    ("POST", "/api/reserving/inflation"): rule((C,), own("user_id", "body")),
    ("POST", "/api/reserving/elr"): rule((C,), own("user_id", "body")),
    ("GET", "/api/reserving/parts"): rule((A, C, D)),
    ("POST", "/api/reserving/parts/import"): rule((C,), own("user_id", "body")),
    ("GET", "/api/reserving/parts/{part_id}/prices"): rule((A, C, D)),
    ("POST", "/api/reserving/premium/import"): rule((C,), own("user_id", "body")),
    ("GET", "/api/reserving/reason-codes"): rule((A, C, D)),
    ("GET", "/api/reserving/reports/adequacy"): rule((A, C, D)),
    ("GET", "/api/reserving/reports/methods"): rule((A, C, D)),
    ("GET", "/api/reserving/reports/monitoring"): rule((A, C, D)),
    ("GET", "/api/reserving/reports/monthly"): rule((A, C, D)),
    ("GET", "/api/reserving/reports/triangles"): rule((A, C, D)),
    ("POST", "/api/reserving/seed-sample-data"): rule((C,), own("user_id", "body")),
    ("POST", "/api/reserving/selection"): rule((C,), own("user_id", "body")),
    ("POST", "/api/reserving/snapshots"): rule((C,), own("user_id", "body")),
    ("GET", "/api/reserving/whoami"): rule((A, C, D), own("user_id", "query", (A, C))),
    ("POST", "/api/reserving/claims/{claim_id}/close"): rule((A, C), own("closed_by", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/confirm-initial"): rule((A, C), own("confirmed_by", "body")),
    ("GET", "/api/reserving/claims/{claim_id}/injury"): rule((A, C, D)),
    ("POST", "/api/reserving/claims/{claim_id}/injury"): rule((A, C), own("user_id", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/injury/transition"): rule((A, C), own("user_id", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/injury/valuation"): rule((A, C), own("user_id", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/market-value"): rule((A, C), own("user_id", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/payments"): rule((A, C), own("recorded_by", "body")),
    ("GET", "/api/reserving/claims/{claim_id}/repair"): rule((A, C, D)),
    ("POST", "/api/reserving/claims/{claim_id}/repair-lines"): rule((A, C), own("created_by", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/repair-lines/{line_id}/remove"): rule((A, C), own("user_id", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/repair/apply-reserve"): rule((A, C), own("user_id", "body")),
    ("POST", "/api/reserving/claims/{claim_id}/reserves"): rule((A, C), own("set_by", "body")),
    ("GET", "/api/reserving/claims/{claim_id}/summary"): rule((A, C, D)),

    # ── system ─────────────────────────────────────────────────────────────────────────
    ("GET", "/api/system/database/status"): rule((D,)),
    ("POST", "/api/system/ensure-ollama-ready"): rule((M, A, S, D)),  # TODO(phase-3/O3): remove the SSH-backed watchdog from the API
    ("GET", "/api/system/health"): rule((D,)),
    ("GET", "/api/system/logs"): rule((D,)),
    ("GET", "/api/system/metrics/detailed"): rule((D,)),
    ("GET", "/api/system/stats"): rule((D,)),
}


# ── helpers ─────────────────────────────────────────────────────────────────────────────
def enforcement_mode() -> str:
    return "report" if os.environ.get("AUTH_ENFORCEMENT", "enforce").lower() == "report" else "enforce"


def _bearer(request: Request) -> Optional[str]:
    h = request.headers.get("authorization", "")
    parts = h.split(None, 1)
    return parts[1].strip() if len(parts) == 2 and parts[0].lower() == "bearer" else None


def _unauth(detail: str = "Not authenticated") -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


async def _body_fields(request: Request) -> dict:
    """Form fields or JSON object of this request. Relies on Starlette caching the parsed body so the route
    handler still receives it; covered by tests/test_phase2_auth.py."""
    ctype = request.headers.get("content-type", "")
    try:
        if ctype.startswith(("multipart/form-data", "application/x-www-form-urlencoded")):
            form = await request.form()
            return {k: v for k, v in form.items() if isinstance(v, str)}
        if "json" in ctype:
            data = await request.json()
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}
    return {}


async def _value(request: Request, where: str, param: str, cache: dict):
    if where == "path":
        return request.path_params.get(param)
    if where == "query":
        return request.query_params.get(param)
    if "body" not in cache:
        cache["body"] = await _body_fields(request)
    v = cache["body"].get(param)
    return None if v is None else (v if isinstance(v, str) else str(v))


def _norm(v) -> str:
    return str(v).strip().upper()


def can_access_claim(p: Principal, claim_id: str) -> Optional[bool]:
    """True/False for a claim that exists; None if the claim doesn't exist. A missing support table means no access."""
    try:
        return _can_access_claim(p, claim_id)
    except sqlite3.OperationalError as e:
        logger.error("auth: claim access lookup failed (%s); denying", e)
        return False


def _can_access_claim(p: Principal, claim_id: str) -> Optional[bool]:
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT member_id FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if row is None:
            return None
        if p.role in STAFF:
            return True
        if p.role == M:
            return _norm(row["member_id"] or "") == _norm(p.ref_id)
        if p.role == S:
            return conn.execute("SELECT 1 FROM claim_assignments WHERE claim_id = ? AND UPPER(assessor_id) = ?",
                                (claim_id, _norm(p.ref_id))).fetchone() is not None
        if p.role == R:
            for sql in ("SELECT 1 FROM chat_threads WHERE claim_id = ? AND UPPER(shop_id) = ?",
                        "SELECT 1 FROM repair_shop_appointments WHERE claim_id = ? AND UPPER(shop_id) = ?"):
                try:
                    if conn.execute(sql, (claim_id, _norm(p.ref_id))).fetchone():
                        return True
                except Exception:
                    continue
            return False
    return False


_EVIDENCE_TABLES = {"photo": "claim_photo_files", "document": "claim_documents", "tracking": "claim_tracking_data"}


def claim_of_evidence(kind: str, ident: str) -> Optional[str]:
    table = _EVIDENCE_TABLES[kind]
    with db_manager.get_connection() as conn:
        sqls = [f"SELECT claim_id FROM {table} WHERE public_id = ?"]
        if legacy_evidence_ids_allowed():
            sqls.append(f"SELECT claim_id FROM {table} WHERE id = ?")
        for sql in sqls:
            try:
                row = conn.execute(sql, (ident,)).fetchone()
            except Exception:  # public_id column not present yet on an old database
                continue
            if row:
                return row["claim_id"]
    return None


def _owns_resource(p: Principal, kind: str, ident: str) -> Optional[bool]:
    try:
        return _owns_resource_unsafe(p, kind, ident)
    except sqlite3.OperationalError as e:
        logger.error("auth: resource lookup failed (%s); denying", e)
        return False


def _owns_resource_unsafe(p: Principal, kind: str, ident: str) -> Optional[bool]:
    if kind in _EVIDENCE_TABLES:
        claim_id = claim_of_evidence(kind, ident)
        return None if claim_id is None else can_access_claim(p, claim_id)
    with db_manager.get_connection() as conn:
        if kind == "assignment":
            row = conn.execute("SELECT assessor_id FROM claim_assignments WHERE assignment_id = ?", (ident,)).fetchone()
            if row is None:
                return None
            return True if p.role != S else _norm(row["assessor_id"]) == _norm(p.ref_id)
        if kind == "appointment":
            row = conn.execute("SELECT shop_id, analyst_id FROM repair_shop_appointments WHERE appt_id = ?", (ident,)).fetchone()
            if row is None:
                return None
            if p.role == A:
                return _norm(row["analyst_id"]) == _norm(p.ref_id)
            if p.role == R:
                return _norm(row["shop_id"]) == _norm(p.ref_id)
            return False
        if kind == "thread":
            import repair_shop_hub as hub
            t = hub._participants(conn, ident)
            if t is None:
                return None
            return hub._is_member(t, p.role, p.ref_id)
    return False


def authenticate_request(request: Request) -> Principal:
    token = _bearer(request)
    if not token:
        raise _unauth()
    try:
        return auth.verify_access_token(token)
    except AuthError as e:
        raise _unauth(e.public)


async def _check(request: Request, p: Principal, rule_: Rule) -> Optional[Tuple[int, str]]:
    """Return (status, detail) if the request must be refused, else None."""
    if p.role not in rule_.roles:
        return 403, "Forbidden"
    cache: dict = {}
    for chk in rule_.checks:
        if isinstance(chk, Own):
            if chk.roles and p.role not in chk.roles:
                continue
            v = await _value(request, chk.where, chk.param, cache)
            if v in (None, ""):
                if chk.required:
                    return 403, "Forbidden"
                continue
            if _norm(v) != _norm(p.ref_id):
                return 403, "Forbidden"
        elif isinstance(chk, RoleEq):
            v = await _value(request, chk.where, chk.param, cache)
            if v is None or str(v).strip().lower() != p.role:
                return 403, "Forbidden"
        elif isinstance(chk, ClaimRef):
            v = await _value(request, chk.where, chk.param, cache)
            if v in (None, ""):
                continue  # the handler's own validation reports the missing field
            ok = can_access_claim(p, v)
            if ok is None:
                if p.role in STAFF:
                    continue  # let the handler return its normal 404
                return 404, "Claim not found"  # same answer for "missing" and "not yours": no enumeration
            if not ok:
                return 404, "Claim not found"
        elif isinstance(chk, Res):
            v = await _value(request, chk.where, chk.param, cache)
            if v in (None, ""):
                continue
            ok = _owns_resource(p, chk.kind, str(v))
            if ok is None:
                if p.role in STAFF:
                    continue
                return 404, "Not found"
            if not ok:
                return 404, "Not found"
    return None


async def enforce_access(request: Request = None, websocket: WebSocket = None) -> None:
    """App-wide dependency. WebSockets authenticate themselves with a one-time ticket (see repair_shop_hub)."""
    if request is None:
        return
    route = request.scope.get("route")
    if route is None or request.method == "OPTIONS":
        return
    key = (request.method, route.path)
    if key in PUBLIC_ROUTES:
        return
    report_only = enforcement_mode() == "report"

    try:
        principal = authenticate_request(request)
    except HTTPException:
        if report_only:
            logger.warning("auth[report-only]: unauthenticated %s %s", *key)
            return
        raise
    current_principal.set(principal)
    request.state.principal = principal

    rule_ = POLICY.get(key)
    if rule_ is None:
        logger.error("auth: no access policy for %s %s -> denied (default deny)", *key)
        if report_only:
            return
        raise HTTPException(status_code=403, detail="Forbidden")
    if principal.must_change_password and key not in PASSWORD_CHANGE_OK:
        if report_only:
            return
        raise HTTPException(status_code=403, detail="password_change_required")
    refusal = await _check(request, principal, rule_)
    if refusal:
        logger.warning("auth: %s denied %s %s (%s)", principal.user_id, key[0], key[1], refusal[1])
        if report_only:
            return
        raise HTTPException(status_code=refusal[0], detail=refusal[1])
