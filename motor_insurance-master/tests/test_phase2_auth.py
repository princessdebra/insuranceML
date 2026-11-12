"""Phase 2 tests: authentication, default-deny route policy, role checks, ownership, evidence ids, WebSocket auth."""
import io
import os
import sqlite3
import sys
import time

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import api_harness as H  # noqa: E402

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64


@pytest.fixture()
def app(tmp_path, monkeypatch):
    """(module, anonymous client). Helpers below create users and authenticated clients."""
    made = []

    def _load(**env):
        mod = H.load_app(tmp_path, monkeypatch, **env)
        c = TestClient(mod.app, raise_server_exceptions=False)
        made.append(c)
        return mod, c

    yield _load
    for c in made:
        c.close()


def as_user(mod, role, ref):
    c = TestClient(mod.app, raise_server_exceptions=False)
    c.headers.update(H.login_headers(role, ref))
    return c


def add_claim(mod, claim_id, member_id):
    with mod.db_manager.get_connection() as conn:
        conn.execute(
            "INSERT INTO claims (claim_id, narrative, estimated_cost, location, accident_time, fraud_risk_score, risk_level, "
            "processing_time_ms, analysis_result, member_id) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (claim_id, "n", 1, "Nairobi", "2026-01-01", 0, "low", 0, "{}", member_id))
        conn.commit()


def core_tables(mod):
    """Tables a real database gets from migrate.py but a freshly initialised test database lacks."""
    with mod.db_manager.get_connection() as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS members (member_id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, created_at TEXT, bank_account TEXT)")
        conn.execute("CREATE TABLE IF NOT EXISTS assessors (assessor_id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, specialization TEXT, location TEXT, "
                     "active_status INTEGER DEFAULT 1, current_workload INTEGER DEFAULT 0, max_workload INTEGER DEFAULT 10, rating REAL DEFAULT 4)")
        conn.commit()


def add_assignment_table(mod):
    core_tables(mod)
    with mod.db_manager.get_connection() as conn:
        conn.execute("CREATE TABLE IF NOT EXISTS claim_assignments (assignment_id TEXT PRIMARY KEY, claim_id TEXT, "
                     "assessor_id TEXT, assigned_at TEXT, status TEXT, inspection_date TEXT, report_submitted_at TEXT, "
                     "notes TEXT, inspection_location TEXT, return_reason TEXT)")
        conn.commit()


def assign(mod, assignment_id, claim_id, assessor_id):
    add_assignment_table(mod)
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT INTO claim_assignments (assignment_id, claim_id, assessor_id, assigned_at, status) VALUES (?,?,?,?,?)",
                     (assignment_id, claim_id, assessor_id, "2026-01-01", "pending"))
        conn.commit()


# ═══ A. authentication core ═══════════════════════════════════════════════════════════
def test_passwords_are_hashed_never_stored_in_plaintext(app):
    mod, _ = app()
    H.make_user("analyst", "ANL1")
    with mod.db_manager.get_connection() as conn:
        h = conn.execute("SELECT password_hash FROM auth_users WHERE user_id='analyst:ANL1'").fetchone()[0]
    assert h.startswith("$2") and H.TEST_PASSWORD not in h


@pytest.mark.parametrize("pw,ok", [("short", False), ("x" * 73, False), ("ANL1ANL1ANL1"[:12], True), ("anl1", False)])
def test_password_strength_rules(app, pw, ok):
    import auth
    app()
    if ok:
        auth.validate_password_strength(pw, "OTHER")
    else:
        with pytest.raises(auth.AuthError):
            auth.validate_password_strength(pw, "anl1")


def test_wrong_password_unknown_user_and_bad_role_look_identical(app):
    import auth
    app()
    H.make_user("analyst", "ANL1")
    msgs = set()
    for role, ref, pw in [("analyst", "ANL1", "wrong-password-1"), ("analyst", "NOBODY", H.TEST_PASSWORD), ("hacker", "ANL1", H.TEST_PASSWORD)]:
        with pytest.raises(auth.AuthError) as e:
            auth.authenticate_password(role, ref, pw)
        assert e.value.status_code == 401
        msgs.add(e.value.public)
    assert msgs == {"Invalid credentials"}


def test_account_locks_after_repeated_failures_then_correct_password_is_refused(app, monkeypatch):
    import auth
    app()
    monkeypatch.setenv("AUTH_MAX_FAILED_ATTEMPTS", "3")
    H.make_user("analyst", "ANL1")
    for _ in range(3):
        with pytest.raises(auth.AuthError):
            auth.authenticate_password("analyst", "ANL1", "bad-password-xx")
    with pytest.raises(auth.AuthError) as e:
        auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD)  # correct, but locked
    assert e.value.retry_after and e.value.retry_after > 0


def test_lock_expires(app, monkeypatch):
    import auth
    mod, _ = app()
    monkeypatch.setenv("AUTH_MAX_FAILED_ATTEMPTS", "1")
    H.make_user("analyst", "ANL1")
    with pytest.raises(auth.AuthError):
        auth.authenticate_password("analyst", "ANL1", "bad-password-xx")
    with mod.db_manager.get_connection() as conn:
        conn.execute("UPDATE auth_users SET locked_until='2000-01-01 00:00:00'")
        conn.commit()
    assert auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD).ref_id == "ANL1"


def test_successful_login_resets_failure_counter(app, monkeypatch):
    import auth
    mod, _ = app()
    monkeypatch.setenv("AUTH_MAX_FAILED_ATTEMPTS", "3")
    H.make_user("analyst", "ANL1")
    for _ in range(2):
        with pytest.raises(auth.AuthError):
            auth.authenticate_password("analyst", "ANL1", "bad-password-xx")
    auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD)
    with mod.db_manager.get_connection() as conn:
        assert conn.execute("SELECT failed_attempts FROM auth_users").fetchone()[0] == 0


def test_access_token_rejects_tamper_expiry_wrong_audience_and_disabled_account(app, monkeypatch):
    import auth
    import jwt
    mod, _ = app()
    H.make_user("analyst", "ANL1")
    p = auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD)
    token, _ttl = auth.issue_access_token(p)
    assert auth.verify_access_token(token).ref_id == "ANL1"
    with pytest.raises(auth.AuthError):
        auth.verify_access_token(token[:-3] + "abc")                       # tampered signature
    forged = jwt.encode({"sub": "admin:ADMIN001", "role": "admin", "ref": "ADMIN001", "ver": 0, "iat": 1, "exp": 9999999999,
                         "iss": auth.ISSUER, "aud": auth.AUDIENCE, "typ": "access"}, "another-secret-another-secret-123456", algorithm="HS256")
    with pytest.raises(auth.AuthError):
        auth.verify_access_token(forged)                                     # signed with the wrong key
    none_alg = jwt.encode({"sub": "admin:ADMIN001", "role": "admin", "ref": "ADMIN001", "ver": 0, "iat": 1, "exp": 9999999999}, None, algorithm="none")
    with pytest.raises(auth.AuthError):
        auth.verify_access_token(none_alg)                                   # alg=none
    wrong_aud = jwt.encode({"sub": p.user_id, "role": "analyst", "ref": "ANL1", "ver": 0, "iat": 1, "exp": 9999999999,
                            "iss": auth.ISSUER, "aud": "someone-else", "typ": "access"}, auth._secret(), algorithm="HS256")
    with pytest.raises(auth.AuthError):
        auth.verify_access_token(wrong_aud)
    monkeypatch.setenv("AUTH_ACCESS_TTL_MIN", "-1")
    expired, _ = auth.issue_access_token(p)
    with pytest.raises(auth.AuthError) as e:
        auth.verify_access_token(expired)
    assert e.value.public == "Token expired"
    with mod.db_manager.get_connection() as conn:
        conn.execute("UPDATE auth_users SET active=0")
        conn.commit()
    with pytest.raises(auth.AuthError):
        auth.verify_access_token(token)                                      # disabled account kills live tokens


def test_short_jwt_secret_is_refused(app, monkeypatch):
    import auth
    app()
    monkeypatch.setenv("AUTH_JWT_SECRET", "too-short")
    with pytest.raises(RuntimeError):
        auth._secret()


def test_refresh_rotation_and_reuse_detection_revokes_the_family(app):
    import auth
    app()
    H.make_user("analyst", "ANL1")
    s1 = auth.issue_session(auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD))
    s2 = auth.rotate_refresh(s1["refresh_token"])
    assert s2["refresh_token"] != s1["refresh_token"]
    with pytest.raises(auth.AuthError):          # replaying the OLD token = theft signal
        auth.rotate_refresh(s1["refresh_token"])
    with pytest.raises(auth.AuthError):          # ...which also killed the new token in the same family
        auth.rotate_refresh(s2["refresh_token"])


def test_refresh_token_expiry_and_garbage(app, monkeypatch):
    import auth
    mod, _ = app()
    H.make_user("analyst", "ANL1")
    s = auth.issue_session(auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD))
    with mod.db_manager.get_connection() as conn:
        conn.execute("UPDATE auth_refresh_tokens SET expires_at='2000-01-01 00:00:00'")
        conn.commit()
    with pytest.raises(auth.AuthError) as e:
        auth.rotate_refresh(s["refresh_token"])
    assert e.value.public == "Refresh token expired"
    with pytest.raises(auth.AuthError):
        auth.rotate_refresh("not-a-token")


def test_refresh_tokens_are_stored_hashed(app):
    import auth
    mod, _ = app()
    H.make_user("analyst", "ANL1")
    s = auth.issue_session(auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD))
    with mod.db_manager.get_connection() as conn:
        stored = [r[0] for r in conn.execute("SELECT token_hash FROM auth_refresh_tokens")]
    assert s["refresh_token"] not in stored and len(stored[0]) == 64


def test_change_password_revokes_every_session_and_old_access_token(app):
    import auth
    app()
    H.make_user("analyst", "ANL1")
    p = auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD)
    old = auth.issue_session(p)
    new = auth.change_password(p, H.TEST_PASSWORD, "A-brand-new-pass-1")
    with pytest.raises(auth.AuthError):
        auth.verify_access_token(old["access_token"])
    with pytest.raises(auth.AuthError):
        auth.rotate_refresh(old["refresh_token"])
    assert auth.verify_access_token(new["access_token"]).ref_id == "ANL1"
    with pytest.raises(auth.AuthError):
        auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD)
    with pytest.raises(auth.AuthError):   # must differ and must know the current one
        auth.change_password(p, "wrong-current-pw", "Another-new-pass-2")


def test_ws_ticket_is_single_use_and_expires(app, monkeypatch):
    import auth
    mod, _ = app()
    H.make_user("analyst", "ANL1")
    p = auth.authenticate_password("analyst", "ANL1", H.TEST_PASSWORD)
    t, _ = auth.issue_ws_ticket(p)
    assert auth.consume_ws_ticket(t).ref_id == "ANL1"
    with pytest.raises(auth.AuthError):
        auth.consume_ws_ticket(t)                                            # replay
    t2, _ = auth.issue_ws_ticket(p)
    with mod.db_manager.get_connection() as conn:
        conn.execute("UPDATE auth_ws_tickets SET expires_at='2000-01-01 00:00:00'")
        conn.commit()
    with pytest.raises(auth.AuthError):
        auth.consume_ws_ticket(t2)
    with pytest.raises(auth.AuthError):
        auth.consume_ws_ticket("garbage")


def test_oidc_provider_is_a_clear_stub(app, monkeypatch):
    import auth
    app()
    monkeypatch.setenv("AUTH_PROVIDER", "oidc")
    with pytest.raises(NotImplementedError):
        auth.get_identity_provider().authenticate("analyst", "x", "y")


# ═══ B. default deny: the route table ═════════════════════════════════════════════════
def _api_routes(mod):
    """(METHOD, path-template) for every HTTP route, via the OpenAPI schema.

    Deliberately not `app.routes`: newer FastAPI wraps included routers in lazy `_IncludedRouter` objects, so walking
    `app.routes` silently finds nothing (the tests would pass vacuously). The schema is public API and version-stable.
    The app has no `include_in_schema=False` routes (a test below keeps it that way).
    """
    spec = mod.app.openapi()
    routes = [(m.upper(), path) for path, ops in spec["paths"].items() for m in ops
              if m.upper() in {"GET", "POST", "PUT", "PATCH", "DELETE"}]
    assert len(routes) >= 100, f"route enumeration looks broken ({len(routes)} routes found)"
    for must in [("GET", "/health"), ("POST", "/auth/login"), ("GET", "/api/member/{member_id}"), ("POST", "/api/reserving/elr")]:
        assert must in routes, f"{must} missing from the enumerated routes"
    return routes


def test_no_route_hides_from_the_schema():
    """If a route used include_in_schema=False the route-table walkers above could not see it."""
    from pathlib import Path
    root = Path(__file__).resolve().parent.parent
    offenders = [p.name for p in root.glob("*.py") if "include_in_schema=False" in p.read_text(encoding="utf-8", errors="ignore")]
    assert not offenders, offenders


def test_every_route_is_public_or_has_an_access_policy(app):
    import access_control as ac
    mod, _ = app()
    missing = sorted(k for k in _api_routes(mod) if k not in ac.PUBLIC_ROUTES and k not in ac.POLICY)
    assert not missing, f"routes with no auth policy (default deny would 403 them): {missing}"


def test_no_policy_entry_points_at_a_route_that_does_not_exist(app):
    import access_control as ac
    mod, _ = app()
    existing = set(_api_routes(mod))
    stale = sorted(k for k in ac.POLICY if k not in existing)
    assert not stale, f"stale policy entries: {stale}"


def test_public_allow_list_is_exactly_the_approved_short_list(app):
    import access_control as ac
    app()
    assert ac.PUBLIC_ROUTES == {("GET", "/health"), ("POST", "/auth/login"), ("POST", "/auth/refresh"), ("POST", "/auth/logout")}


def test_policy_roles_are_valid_and_admin_only_routes_stay_admin_only(app):
    import access_control as ac
    import auth
    app()
    for key, r in ac.POLICY.items():
        assert r.roles and set(r.roles) <= set(auth.ROLES), key
    for key in [("GET", "/api/system/logs"), ("POST", "/auth/admin/users"), ("POST", "/auth/admin/reset-password")]:
        assert ac.POLICY[key].roles == (ac.D,)


def test_unauthenticated_request_gets_401_on_every_protected_route(app):
    import access_control as ac
    mod, c = app()
    failures = []
    for method, path in _api_routes(mod):
        if (method, path) in ac.PUBLIC_ROUTES:
            continue
        url = path.replace("{", "").replace("}", "")
        r = c.request(method, url)
        if r.status_code != 401:
            failures.append((method, path, r.status_code))
    assert not failures, failures


def test_garbage_and_wrong_scheme_tokens_are_rejected(app):
    _, c = app()
    for h in ({"Authorization": "Bearer nonsense"}, {"Authorization": "Basic YWRtaW46YWRtaW4="}, {"Authorization": "Bearer"}, {"Authorization": ""}):
        assert c.get("/api/analysts", headers=h).status_code == 401
    assert c.get("/api/analysts").headers.get("www-authenticate") == "Bearer"


def test_health_and_login_are_reachable_without_a_token(app):
    _, c = app()
    assert c.get("/health").status_code == 200
    assert c.post("/auth/login", json={"role": "analyst", "user_id": "X", "password": "nope-nope-nope"}).status_code == 401


def test_report_only_mode_logs_but_does_not_block(app):
    _, c = app(AUTH_ENFORCEMENT="report")
    assert c.get("/api/analysts").status_code == 200


# ═══ C. auth endpoints end to end ════════════════════════════════════════════════════
def test_login_me_refresh_logout_flow(app):
    mod, c = app()
    H.make_user("analyst", "ANL1", name="Susan")
    r = c.post("/auth/login", json={"role": "analyst", "user_id": "anl1", "password": H.TEST_PASSWORD})
    assert r.status_code == 200
    s = r.json()
    assert s["user"] == {"user_id": "analyst:ANL1", "role": "analyst", "id": "ANL1", "name": "Susan", "must_change_password": False}
    me = c.get("/auth/me", headers={"Authorization": "Bearer " + s["access_token"]})
    assert me.status_code == 200 and me.json()["id"] == "ANL1"
    r2 = c.post("/auth/refresh", json={"refresh_token": s["refresh_token"]})
    assert r2.status_code == 200 and r2.json()["refresh_token"] != s["refresh_token"]
    assert c.post("/auth/logout", json={"refresh_token": r2.json()["refresh_token"]}).json() == {"success": True}
    assert c.post("/auth/refresh", json={"refresh_token": r2.json()["refresh_token"]}).status_code == 401  # logged out
    assert c.post("/auth/logout", json={"refresh_token": "never-existed"}).status_code == 200              # idempotent


def test_failed_login_is_401_with_no_account_hints(app):
    _, c = app()
    H.make_user("member", "MEM1")
    bad_pw = c.post("/auth/login", json={"role": "member", "user_id": "MEM1", "password": "wrong-pass-123"})
    no_user = c.post("/auth/login", json={"role": "member", "user_id": "MEM404", "password": "wrong-pass-123"})
    assert bad_pw.status_code == no_user.status_code == 401 and bad_pw.json()["detail"] == no_user.json()["detail"]


def test_login_endpoint_is_rate_limited_per_ip(app):
    _, c = app(RATE_LIMIT_ENABLED="true", RATE_LIMIT_LOOKUP="3/minute", RATE_LIMIT_DEFAULT="1000/minute")
    codes = [c.post("/auth/login", json={"role": "member", "user_id": "M", "password": "wrong-pass-123"}).status_code for _ in range(5)]
    assert codes[:3] == [401, 401, 401] and codes[3:] == [429, 429]


def test_lockout_over_http_returns_retry_after(app, monkeypatch):
    _, c = app()
    monkeypatch.setenv("AUTH_MAX_FAILED_ATTEMPTS", "2")
    H.make_user("member", "MEM1")
    for _ in range(2):
        c.post("/auth/login", json={"role": "member", "user_id": "MEM1", "password": "wrong-pass-123"})
    r = c.post("/auth/login", json={"role": "member", "user_id": "MEM1", "password": H.TEST_PASSWORD})
    assert r.status_code == 401 and int(r.headers["retry-after"]) > 0


def test_change_password_endpoint_and_forced_change_flow(app):
    mod, c = app()
    H.make_user("analyst", "ANL1", must_change=True)
    s = c.post("/auth/login", json={"role": "analyst", "user_id": "ANL1", "password": H.TEST_PASSWORD}).json()
    assert s["user"]["must_change_password"] is True
    h = {"Authorization": "Bearer " + s["access_token"]}
    assert c.get("/api/analysts", headers=h).status_code == 403                      # blocked until changed
    assert c.get("/api/analysts", headers=h).json()["detail"] == "password_change_required"
    assert c.get("/auth/me", headers=h).status_code == 200
    r = c.post("/auth/change-password", headers=h, json={"current_password": H.TEST_PASSWORD, "new_password": "Fresh-secret-pass-9"})
    assert r.status_code == 200 and r.json()["user"]["must_change_password"] is False
    h2 = {"Authorization": "Bearer " + r.json()["access_token"]}
    assert c.get("/api/analysts", headers=h2).status_code == 200
    assert c.get("/api/analysts", headers=h).status_code == 401                      # old token revoked


def test_ws_ticket_endpoint_requires_auth(app):
    mod, c = app()
    assert c.post("/auth/ws-ticket").status_code == 401
    a = as_user(mod, "analyst", "ANL1")
    r = a.post("/auth/ws-ticket")
    assert r.status_code == 200 and r.json()["expires_in"] > 0 and len(r.json()["ticket"]) > 20


def test_only_admin_can_create_users_and_reset_passwords(app):
    mod, c = app()
    analyst = as_user(mod, "analyst", "ANL1")
    admin = as_user(mod, "admin", "ADMIN001")
    body = {"role": "member", "user_id": "MEM9", "display_name": "New Member"}
    assert analyst.post("/auth/admin/users", json=body).status_code == 403
    r = admin.post("/auth/admin/users", json=body)
    assert r.status_code == 200 and r.json()["temporary_password"]
    tmp = r.json()["temporary_password"]
    login = c.post("/auth/login", json={"role": "member", "user_id": "MEM9", "password": tmp})
    assert login.status_code == 200 and login.json()["user"]["must_change_password"] is True
    assert admin.post("/auth/admin/users", json=body).status_code == 409            # duplicate
    assert analyst.post("/auth/admin/reset-password", json={"role": "member", "user_id": "MEM9"}).status_code == 403
    reset = admin.post("/auth/admin/reset-password", json={"role": "member", "user_id": "MEM9"})
    assert reset.status_code == 200 and reset.json()["temporary_password"] != tmp
    assert c.post("/auth/login", json={"role": "member", "user_id": "MEM9", "password": tmp}).status_code == 401  # old pw dead
    assert admin.post("/auth/admin/reset-password", json={"role": "member", "user_id": "NOPE"}).status_code == 404


# ═══ D. role checks ═════════════════════════════════════════════════════════════════
@pytest.mark.parametrize("role,method,path", [
    ("member", "GET", "/api/analysis/admin/ai/overview"),
    ("member", "GET", "/api/analysis/claims/all"),
    ("member", "GET", "/api/analysts"),
    ("member", "GET", "/api/system/logs"),
    ("assessor", "GET", "/api/analysis/claim/CLM-1/full-report"),
    ("assessor", "GET", "/api/analysis/claim/CLM-1/ai-rol"),
    ("assessor", "POST", "/api/analysis/admin/business-rules-config"),
    ("repair_shop", "GET", "/api/member/MEM1"),
    ("repair_shop", "GET", "/api/analysis/claims/all"),
    ("analyst", "GET", "/api/system/logs"),
    ("analyst", "POST", "/api/reserving/seed-sample-data"),
    ("analyst", "PUT", "/api/reserving/config/x"),
    ("siu", "POST", "/api/analysis/admin/claim/CLM-1/send-message"),
    ("actuary", "GET", "/api/analysis/claims/all"),
    ("actuary", "POST", "/api/analysis/admin/business-rules-config"),
])
def test_wrong_role_is_forbidden(app, role, method, path):
    mod, _ = app()
    c = as_user(mod, role, "X1")
    assert c.request(method, path, json={} if method != "GET" else None).status_code == 403


def test_right_roles_get_through_the_gate(app):
    mod, _ = app()
    assert as_user(mod, "admin", "ADMIN001").get("/api/system/stats").status_code != 403
    assert as_user(mod, "analyst", "ANL1").get("/api/analysis/claims/list").status_code not in (401, 403)  # fresh DB lacks the members table, so the handler itself may 500
    assert as_user(mod, "actuary", "ACT1").get("/api/reserving/audit").status_code not in (401, 403)


# ═══ E. ownership (IDOR) ═══════════════════════════════════════════════════════════════
def test_member_cannot_read_another_members_data(app):
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    add_claim(mod, "CLM-B", "MEM-B")
    a = as_user(mod, "member", "MEM-A")
    assert a.get("/api/member/MEM-A/claims").status_code == 200
    for url in ("/api/member/MEM-B", "/api/member/MEM-B/claims", "/api/member/MEM-B/policies", "/api/member/MEM-B/stats"):
        assert a.get(url).status_code == 403, url
    assert a.get("/member-claim-details/CLM-B?member_id=MEM-B").status_code == 403
    assert a.get("/member-claim-details/CLM-B?member_id=MEM-A").status_code == 404   # claiming to be A doesn't help
    assert a.get("/claim-status/CLM-B").status_code == 404
    assert a.get("/api/analysis/claim/CLM-B/photos").status_code == 404
    assert a.get("/api/analysis/claim/CLM-B/summary").status_code == 404
    assert a.get("/api/analysis/status/CLM-B").status_code == 404
    assert a.get("/claim-status/CLM-A").status_code != 404


def test_missing_claim_and_someone_elses_claim_look_the_same_to_a_member(app):
    mod, _ = app()
    add_claim(mod, "CLM-B", "MEM-B")
    a = as_user(mod, "member", "MEM-A")
    assert a.get("/claim-status/CLM-B").json() == a.get("/claim-status/CLM-NOPE").json() or \
           a.get("/claim-status/CLM-B").status_code == a.get("/claim-status/CLM-NOPE").status_code == 404


def test_member_cannot_act_as_another_member_in_body_fields(app):
    mod, _ = app()
    a = as_user(mod, "member", "MEM-A")
    assert a.post("/check-coverage", data={"member_id": "MEM-B", "claim_type": "motor", "incident_date": "2026-01-01",
                                           "incident_location": "x", "brief_description": "y"}).status_code == 403
    assert a.post("/api/policy/ask", json={"member_id": "MEM-B", "claim_type": "motor", "question": "q"}).status_code in (403, 422)
    assert a.post("/create-claim", data={"coverage_check_id": "c", "member_id": "MEM-B", "policy_id": "p", "incident_date": "2026-01-01",
                                         "incident_location": "x", "brief_description": "y", "claim_type": "motor"}).status_code == 403


def test_analyst_can_file_on_behalf_of_a_member_but_not_as_another_analyst(app):
    mod, _ = app()
    an = as_user(mod, "analyst", "ANL1")
    r = an.post("/check-coverage", data={"member_id": "MEM-B", "claim_type": "motor", "incident_date": "2026-01-01",
                                         "incident_location": "x", "brief_description": "y"})
    assert r.status_code != 403                                                         # on behalf of a member is fine
    assert an.get("/analyst-claims?analyst_id=ANL2").status_code == 403                 # someone else's filed claims
    assert an.get("/analyst-claims?analyst_id=ANL1").status_code == 200
    assert an.get("/analyst-claims").status_code == 403                                 # identity param is required


def test_assessor_only_sees_assigned_claims(app):
    mod, _ = app()
    add_claim(mod, "CLM-1", "MEM-A")
    add_claim(mod, "CLM-2", "MEM-A")
    assign(mod, "ASG-1", "CLM-1", "ASS1")
    assign(mod, "ASG-2", "CLM-2", "ASS2")
    s = as_user(mod, "assessor", "ASS1")
    assert s.get("/claim-details/CLM-1?assessor_id=ASS1").status_code != 404
    assert s.get("/claim-details/CLM-2?assessor_id=ASS1").status_code == 404           # not assigned
    assert s.get("/claim-details/CLM-1?assessor_id=ASS2").status_code == 403            # can't impersonate
    assert s.get("/my-claims?assessor_id=ASS2").status_code == 403
    assert s.get("/my-claims?assessor_id=ASS1").status_code == 200
    assert s.get("/api/assessor/ASS2/dashboard-overview").status_code == 403
    assert s.post("/schedule-inspection", data={"assignment_id": "ASG-2", "inspection_date": "2026-01-01", "location": "x"}).status_code == 404
    assert s.post("/schedule-inspection", data={"assignment_id": "ASG-1", "inspection_date": "2026-01-01", "location": "x"}).status_code != 404


def test_repair_shop_only_reaches_claims_it_has_a_thread_on(app):
    mod, _ = app()
    add_claim(mod, "CLM-1", "MEM-A")
    shop = as_user(mod, "repair_shop", "SHP1")
    r = shop.post("/api/analysis/repair-shop", data={"claim_id": "CLM-1", "shop_id": "SHP1", "repair_estimate": "x", "total_cost": "1", "estimate_date": "2026-01-01"},
                  files=[("photos", ("a.jpg", JPEG, "image/jpeg"))])
    assert r.status_code == 404                                                         # no thread/appointment on this claim
    assert shop.post("/api/analysis/repair-shop", data={"claim_id": "CLM-1", "shop_id": "SHP2"}).status_code == 403  # other shop's id
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT INTO chat_threads (thread_id, claim_id, shop_id, analyst_id) VALUES ('T1','CLM-1','SHP1','ANL1')")
        conn.commit()
    r = shop.post("/api/analysis/repair-shop", data={"claim_id": "CLM-1", "shop_id": "SHP1", "repair_estimate": "x", "total_cost": "1", "estimate_date": "2026-01-01"},
                  files=[("photos", ("a.jpg", JPEG, "image/jpeg"))])
    assert r.status_code != 404 and r.status_code != 403


# ═══ F. evidence endpoints (S4) ═══════════════════════════════════════════════════════
def _photo(mod, claim_id, name="a.jpg", party="member"):
    return mod.db_manager.store_photo_file(claim_id=claim_id, filename=name, party=party, file_data=JPEG)


def test_evidence_rows_get_an_opaque_public_id_for_every_insert_path(app):
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    pid = _photo(mod, "CLM-A")
    public = mod.db_manager.public_id_of("claim_photo_files", pid)
    assert public and len(public) == 32 and public != str(pid)
    did = mod.db_manager.store_document("CLM-A", "member", "police_abstract", "d.jpg", JPEG, {"raw_text": "", "parsed_fields": {}})
    assert len(mod.db_manager.public_id_of("claim_documents", did)) == 32
    tid = mod.db_manager.store_tracking_data("CLM-A", "member", "ais_gps", "t.csv", b"a,b\n1,2\n")
    assert len(mod.db_manager.public_id_of("claim_tracking_data", tid)) == 32


def test_public_id_backfill_for_existing_rows_is_idempotent(app):
    import database
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    pid = _photo(mod, "CLM-A")
    with mod.db_manager.get_connection() as conn:
        conn.execute("UPDATE claim_photo_files SET public_id = NULL")
        conn.commit()
        database.ensure_evidence_public_ids(conn)
        first = conn.execute("SELECT public_id FROM claim_photo_files WHERE id=?", (pid,)).fetchone()[0]
        database.ensure_evidence_public_ids(conn)
        assert conn.execute("SELECT public_id FROM claim_photo_files WHERE id=?", (pid,)).fetchone()[0] == first
    assert first and len(first) == 32


def test_photo_download_requires_ownership_and_accepts_both_id_forms(app):
    mod, _ = app()
    add_assignment_table(mod)
    add_claim(mod, "CLM-A", "MEM-A")
    add_claim(mod, "CLM-B", "MEM-B")
    pa, pb = _photo(mod, "CLM-A"), _photo(mod, "CLM-B")
    pub_a, pub_b = (mod.db_manager.public_id_of("claim_photo_files", i) for i in (pa, pb))
    a = as_user(mod, "member", "MEM-A")
    assert a.get(f"/api/analysis/photos/{pa}/file").status_code == 200          # own, legacy integer id
    assert a.get(f"/api/analysis/photos/{pub_a}/file").status_code == 200       # own, opaque id
    assert a.get(f"/api/analysis/photos/{pb}/file").status_code == 404          # someone else's, by sequential id
    assert a.get(f"/api/analysis/photos/{pub_b}/file").status_code == 404
    assert a.get("/api/analysis/photos/999999/file").status_code == 404         # nonexistent: same answer
    assert as_user(mod, "analyst", "ANL1").get(f"/api/analysis/photos/{pb}/file").status_code == 200   # staff
    assert as_user(mod, "assessor", "ASS9").get(f"/api/analysis/photos/{pa}/file").status_code == 404  # unassigned assessor


def test_document_and_tracking_downloads_are_protected_too(app):
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    did = mod.db_manager.store_document("CLM-A", "member", "id_document", "d.jpg", JPEG, {"raw_text": "", "parsed_fields": {}})
    tid = mod.db_manager.store_tracking_data("CLM-A", "member", "ais_gps", "t.csv", b"a,b\n1,2\n")
    b = as_user(mod, "member", "MEM-B")
    a = as_user(mod, "member", "MEM-A")
    assert b.get(f"/api/analysis/documents/{did}/file").status_code == 404
    assert b.get(f"/api/analysis/tracking-data/{tid}/file").status_code == 404
    assert a.get(f"/api/analysis/documents/{did}/file").status_code == 200
    assert a.get(f"/api/analysis/tracking-data/{tid}/file").status_code == 200
    assert b.post(f"/api/analysis/documents/{did}/correct", data={"corrected_fields": "{}", "corrected_by": "MEM-B"}).status_code == 404


def test_photo_upload_keeps_working_after_the_access_check_read_the_form(app):
    """The dependency reads form fields before the handler does; the handler must still get the files."""
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    a = as_user(mod, "member", "MEM-A")
    r = a.post("/api/analysis/claim/CLM-A/photos", data={"uploader_type": "member", "uploader_id": "MEM-A"},
               files=[("photos", ("front.jpg", JPEG, "image/jpeg"))])
    assert r.status_code == 200, r.text
    assert r.json()["photos"][0]["public_id"] and r.json()["photos"][0]["photo_id"]
    spoof = a.post("/api/analysis/claim/CLM-A/photos", data={"uploader_type": "member", "uploader_id": "MEM-B"},
                   files=[("photos", ("front2.jpg", JPEG, "image/jpeg"))])
    assert spoof.status_code == 403
    other = as_user(mod, "member", "MEM-B").post("/api/analysis/claim/CLM-A/photos", data={"uploader_type": "member", "uploader_id": "MEM-B"},
                                                 files=[("photos", ("x.jpg", JPEG, "image/jpeg"))])
    assert other.status_code == 404                                                     # not their claim


def test_listing_endpoints_expose_public_ids(app):
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    _photo(mod, "CLM-A")
    a = as_user(mod, "member", "MEM-A")
    body = a.get("/api/analysis/claim/CLM-A/photos").json()
    assert body["photos"][0]["public_id"] and len(body["photos"][0]["public_id"]) == 32


# ═══ G. identity spoofing on reserving routes ════════════════════════════════════════
def test_reserving_role_comes_from_the_token_not_the_request_body(app):
    import reserving_routes as rr
    from access_control import current_principal
    from auth import Principal
    mod, _ = app()
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT OR IGNORE INTO reserving_users (user_id, name, role, active) VALUES ('ANL1','Dual','actuary',1)")
        conn.commit()
        tok = current_principal.set(Principal("analyst:ANL1", "analyst", "ANL1", "x"))
        try:
            assert rr.role_of(conn, "ANL1") == "adjuster"       # logged in as analyst: NOT promoted by the DB row
            assert rr.role_of(conn, "ACT001") is None            # claiming someone else's id gets nothing
        finally:
            current_principal.reset(tok)
        tok = current_principal.set(Principal("actuary:ACT001", "actuary", "ACT001", "x"))
        try:
            assert rr.role_of(conn, "ACT001") == "actuary"
        finally:
            current_principal.reset(tok)


def test_analyst_cannot_set_reserves_under_an_actuarys_name(app):
    mod, _ = app()
    an = as_user(mod, "analyst", "ANL1")
    r = an.post("/api/reserving/claims/CLM-1/reserves", json={"coverage": "own_damage", "amount": 1, "reason_code": "x", "set_by": "ACT001"})
    assert r.status_code == 403
    r = an.post("/api/reserving/elr", json={"user_id": "ACT001", "accident_period": "2026-01", "coverage": "own_damage", "elr": 0.6})
    assert r.status_code == 403                                                          # actuary-only route


def test_actuary_only_routes_need_the_actuary_role_and_own_id(app):
    mod, _ = app()
    act = as_user(mod, "actuary", "ACT001")
    assert act.post("/api/reserving/elr", json={"user_id": "ACT002", "accident_period": "2026-01", "coverage": "own_damage", "elr": 0.6}).status_code == 403
    assert act.post("/api/reserving/elr", json={"user_id": "ACT001", "accident_period": "2026-01", "coverage": "own_damage", "elr": 0.6}).status_code != 403


# ═══ H. WebSocket authentication (S3) ═══════════════════════════════════════════════
def _ticket(mod, role, ref):
    c = as_user(mod, role, ref)
    return c.post("/auth/ws-ticket").json()["ticket"]


def test_websocket_without_ticket_is_refused(app):
    mod, c = app()
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect("/api/hub/ws/analyst/ANL1"):
            pass


def test_websocket_with_garbage_ticket_is_refused(app):
    mod, c = app()
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect("/api/hub/ws/analyst/ANL1?ticket=forged"):
            pass


def test_websocket_valid_ticket_connects_and_pings(app):
    mod, c = app()
    t = _ticket(mod, "analyst", "ANL1")
    with c.websocket_connect(f"/api/hub/ws/analyst/ANL1?ticket={t}") as ws:
        ws.send_json({"type": "ping"})
        assert ws.receive_json() == {"type": "pong"}


def test_websocket_ticket_cannot_be_replayed(app):
    mod, c = app()
    t = _ticket(mod, "analyst", "ANL1")
    with c.websocket_connect(f"/api/hub/ws/analyst/ANL1?ticket={t}"):
        pass
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect(f"/api/hub/ws/analyst/ANL1?ticket={t}"):
            pass


@pytest.mark.parametrize("url_role,url_id", [("repair_shop", "ANL1"), ("analyst", "ANL2"), ("siu", "ANL1"), ("assessor", "ANL1")])
def test_forged_role_or_user_id_in_the_url_is_rejected(app, url_role, url_id):
    mod, c = app()
    t = _ticket(mod, "analyst", "ANL1")              # a real analyst's ticket...
    with pytest.raises(WebSocketDisconnect):          # ...cannot be used to connect as someone/something else
        with c.websocket_connect(f"/api/hub/ws/{url_role}/{url_id}?ticket={t}"):
            pass


def test_websocket_membership_is_checked_before_focus_and_read(app):
    mod, c = app()
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT INTO chat_threads (thread_id, claim_id, shop_id, analyst_id) VALUES ('T1','CLM-1','SHP1','ANL9')")
        conn.commit()
    t = _ticket(mod, "analyst", "ANL1")               # ANL1 is not a participant of T1
    with c.websocket_connect(f"/api/hub/ws/analyst/ANL1?ticket={t}") as ws:
        ws.send_json({"type": "focus", "thread_id": "T1"})
        assert ws.receive_json()["type"] == "error"
        ws.send_json({"type": "read", "thread_id": "T1"})
        assert ws.receive_json()["type"] == "error"
        ws.send_json({"type": "send", "thread_id": "T1", "body": "hi", "client_id": "c1"})
        msg = ws.receive_json()
        assert msg["type"] == "error" and msg["client_id"] == "c1"


# ═══ I. hub REST identity ═════════════════════════════════════════════════════════════
def test_hub_rest_identity_must_match_the_token(app):
    mod, _ = app()
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT INTO chat_threads (thread_id, claim_id, shop_id, analyst_id) VALUES ('T1','CLM-1','SHP1','ANL9')")
        conn.commit()
    an = as_user(mod, "analyst", "ANL1")
    assert an.get("/api/hub/threads?role=analyst&user_id=ANL9").status_code == 403           # other analyst's inbox
    assert an.get("/api/hub/threads?role=repair_shop&user_id=ANL1").status_code == 403        # role spoof
    assert an.get("/api/hub/threads?role=analyst&user_id=ANL1").status_code == 200
    assert an.get("/api/hub/threads/T1/messages?role=analyst&user_id=ANL1").status_code == 404   # not their thread
    assert an.post("/api/hub/threads/T1/messages", json={"role": "analyst", "user_id": "ANL1", "body": "x"}).status_code == 404
    owner = as_user(mod, "analyst", "ANL9")
    assert owner.get("/api/hub/threads/T1/messages?role=analyst&user_id=ANL9").status_code == 200
    shop = as_user(mod, "repair_shop", "SHP1")
    assert shop.get("/api/hub/threads/T1/messages?role=repair_shop&user_id=SHP1").status_code == 200
    assert as_user(mod, "repair_shop", "SHP2").get("/api/hub/threads/T1/messages?role=repair_shop&user_id=SHP2").status_code == 404
    assert shop.get("/api/hub/appointments").status_code == 403                                # filter param is mandatory
    assert shop.get("/api/hub/appointments?shop_id=SHP2").status_code == 403
    assert shop.get("/api/hub/appointments?shop_id=SHP1").status_code == 200
    assert shop.patch("/api/hub/shops/SHP2/availability", json={"availability": "busy"}).status_code == 403
    assert an.get("/api/hub/notifications?role=analyst&user_id=ANL9").status_code == 403


# ═══ J. seed script ═══════════════════════════════════════════════════════════════════
def test_seed_script_creates_accounts_once_and_never_stores_plaintext(app):
    import auth
    import seed_auth_users as seed
    mod, _ = app()
    core_tables(mod)
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT INTO members (member_id, name, email, phone) VALUES ('MEM-D01','Wanjiku','w@example.com','1')")
        conn.execute("INSERT OR IGNORE INTO analysts (analyst_id, name, email, phone, active_status) VALUES ('ANL001','Susan','s@example.com','1',1)")
        conn.commit()
    created = seed.run()
    roles = {(r, i) for r, i, _, _ in created}
    assert ("member", "MEM-D01") in roles and ("analyst", "ANL001") in roles and ("admin", "ADMIN001") in roles
    assert ("siu", "SIU001") in roles and ("actuary", "ACT001") in roles                  # seeded by the app's own init
    assert all(len(pw) >= 16 for *_, pw in created)
    assert seed.run() == []                                                                 # re-run is a no-op
    pw = next(pw for r, i, _, pw in created if i == "ANL001")
    p = auth.authenticate_password("analyst", "ANL001", pw)
    assert p.must_change_password is True                                                   # random seeds force a change
    with mod.db_manager.get_connection() as conn:
        dump = " ".join(str(v) for row in conn.execute("SELECT * FROM auth_users") for v in row)
    assert pw not in dump


def test_seed_script_shared_demo_password_does_not_force_change(app, monkeypatch):
    import auth
    import seed_auth_users as seed
    app()
    created = seed.run("Demo-Shared-Pass-1")
    assert created and all(pw == "Demo-Shared-Pass-1" for *_, pw in created)
    assert auth.authenticate_password("admin", "ADMIN001", "Demo-Shared-Pass-1").must_change_password is False


# ═══ K. migration switch for legacy evidence ids ═══════════════════════════════════════
def test_legacy_integer_evidence_ids_can_be_switched_off(app, monkeypatch):
    mod, _ = app()
    add_claim(mod, "CLM-A", "MEM-A")
    pid = _photo(mod, "CLM-A")
    public = mod.db_manager.public_id_of("claim_photo_files", pid)
    a = as_user(mod, "member", "MEM-A")
    assert a.get(f"/api/analysis/photos/{pid}/file").status_code == 200
    monkeypatch.setenv("ALLOW_LEGACY_EVIDENCE_IDS", "false")
    assert a.get(f"/api/analysis/photos/{pid}/file").status_code == 404
    assert a.get(f"/api/analysis/photos/{public}/file").status_code == 200


def test_nginx_template_throttles_the_login_endpoints():
    from pathlib import Path
    conf = (Path(__file__).resolve().parent.parent / "deploy" / "nginx-oldmutual.conf").read_text(encoding="utf-8")
    assert "auth/(login|refresh)" in conf and "ticket" in conf
