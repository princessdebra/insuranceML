"""Phase 1 hardening tests: secrets, CORS/hosts, error leakage, uploads, injection, rate limits, SQLite, pagination."""
import asyncio
import io
import os
import re
import sqlite3
import sys
from pathlib import Path

import pytest
from starlette.testclient import TestClient

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import api_harness  # noqa: E402

BACKEND = Path(__file__).resolve().parent.parent
GOOD_ORIGIN = "https://motorinsurance.xeai.uk"


@pytest.fixture()
def make_client(tmp_path, monkeypatch):
    clients = []

    def _make(anon=False, role="admin", ref="ADMIN001", **env):
        mod = api_harness.load_app(tmp_path, monkeypatch, **env)
        c = TestClient(mod.app, raise_server_exceptions=False)
        if not anon:  # Phase 2 made every route authenticated; these tests are about other behaviour
            c.headers.update(api_harness.login_headers(role, ref))
        clients.append(c)
        return mod, c

    yield _make
    for c in clients:
        c.close()


# ── 1. secrets ────────────────────────────────────────────────────────────
def _source_files():
    for p in BACKEND.rglob("*.py"):
        parts = set(p.parts)
        if parts & {"venv", "__pycache__", "tests", "node_modules"} or "cv" in p.relative_to(BACKEND).parts[:1]:
            continue
        yield p


def test_no_hardcoded_credentials_in_source():
    pw = re.compile(r"""(PASSWORD|PASSWD|SECRET)\s*=\s*["'][^"']{4,}["']""")
    key = re.compile(r"""(API_KEY|APIKEY|TOKEN)\s*=\s*["'][0-9A-Za-z_\-]{20,}["']""")
    offenders = []
    for p in _source_files():
        text = p.read_text(encoding="utf-8", errors="ignore")
        for rx in (pw, key):
            for m in rx.finditer(text):
                offenders.append(f"{p.relative_to(BACKEND)}:{text[:m.start()].count(chr(10)) + 1}")
    assert not offenders, f"hardcoded credential-looking assignments: {offenders}"


def test_watchdog_fails_clearly_without_password(monkeypatch):
    monkeypatch.delenv("DEVSERVER_PASSWORD", raising=False)
    sys.modules.pop("devserver_watchdog", None)
    import devserver_watchdog
    with pytest.raises(RuntimeError, match="DEVSERVER_PASSWORD is not set"):
        devserver_watchdog._ensure_ollama_container_running()


def test_terrain_degrades_without_key_and_makes_no_request(monkeypatch):
    monkeypatch.delenv("OPENTOPO_API_KEY", raising=False)
    sys.modules.pop("terrain_service", None)
    import terrain_service

    def boom(*a, **k):
        raise AssertionError("must not call the network without a key")

    monkeypatch.setattr(terrain_service.requests, "get", boom)
    assert terrain_service._fetch_elevation_grid(-1.28, 36.82) is None


def test_env_example_has_placeholders_only():
    text = (BACKEND / ".env.example").read_text(encoding="utf-8")
    assert "CHANGE_ME" in text
    assert not re.search(r"Xe\.Devserver|[0-9a-f]{32}", text)


# ── 2. CORS / TrustedHost / docs ──────────────────────────────────────────
def test_cors_allows_listed_origin_only(make_client):
    _, c = make_client()
    ok = c.get("/health", headers={"Origin": GOOD_ORIGIN})
    assert ok.headers.get("access-control-allow-origin") == GOOD_ORIGIN
    assert ok.headers.get("access-control-allow-credentials") == "true"
    bad = c.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in bad.headers


def test_cors_exposes_retry_after_and_request_id_to_browsers(make_client):
    """Cross-origin JS can only read exposed response headers; the portals need both (lockout/429 wait time, support reference)."""
    _, c = make_client()
    r = c.get("/health", headers={"Origin": GOOD_ORIGIN})
    exposed = {h.strip().lower() for h in r.headers["access-control-expose-headers"].split(",")}
    assert {"retry-after", "x-request-id"} <= exposed


def test_cors_wildcard_is_never_honoured(make_client):
    mod, c = make_client(CORS_ALLOW_ORIGINS="*")
    assert "*" not in mod.hh.cors_origins()
    r = c.get("/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in r.headers


def test_untrusted_host_header_rejected(make_client):
    _, c = make_client()
    assert c.get("/health", headers={"Host": "evil.example"}).status_code == 400
    assert c.get("/health", headers={"Host": "motorinsurance.xeai.uk"}).status_code == 200


def test_api_docs_disabled_by_default_and_enabled_by_flag(make_client):
    _, c = make_client()
    assert c.get("/docs").status_code == 404
    assert c.get("/redoc").status_code == 404
    assert c.get("/openapi.json").status_code == 404
    _, c2 = make_client(ENABLE_API_DOCS="true")
    assert c2.get("/docs").status_code == 200


def _allow(path, method="GET"):
    """Test-only routes need an access policy too (default deny)."""
    import access_control as ac
    ac.POLICY[(method, path)] = ac.rule(ac.ANY_ROLE)


# ── 3. error leakage ──────────────────────────────────────────────────────
SECRET_TEXT = "no such table: SECRET_TABLE at /srv/app/db.py"


def test_http_500_detail_is_replaced_and_request_id_returned(make_client):
    mod, c = make_client()
    from fastapi import HTTPException

    _allow("/__t_http500")
    @mod.app.get("/__t_http500")
    async def _boom():
        raise HTTPException(status_code=500, detail=SECRET_TEXT)

    r = c.get("/__t_http500")
    assert r.status_code == 500
    assert SECRET_TEXT not in r.text and "SECRET_TABLE" not in r.text
    body = r.json()
    assert body["request_id"] and r.headers["x-request-id"] == body["request_id"]


def test_http_4xx_detail_still_reaches_the_client(make_client):
    mod, c = make_client()
    from fastapi import HTTPException

    _allow("/__t_404")
    @mod.app.get("/__t_404")
    async def _nf():
        raise HTTPException(status_code=404, detail="Claim not found")

    r = c.get("/__t_404")
    assert r.status_code == 404 and r.json()["detail"] == "Claim not found"


def test_unhandled_exception_is_generic(make_client):
    mod, c = make_client()

    _allow("/__t_crash")
    @mod.app.get("/__t_crash")
    async def _crash():
        raise RuntimeError(SECRET_TEXT)

    r = c.get("/__t_crash")
    assert r.status_code == 500 and "SECRET_TABLE" not in r.text and r.json()["request_id"]


def test_legacy_success_false_endpoints_now_return_500_without_leaking(make_client, monkeypatch):
    mod, c = make_client(anon=True, AUTH_ENFORCEMENT="report")  # report-only: no token lookup, so the DB failure hits the handler

    def broken(*a, **k):
        raise RuntimeError(SECRET_TEXT)

    monkeypatch.setattr(mod.db_manager, "get_connection", broken)
    r = c.get("/api/member/MEM1/claims")
    assert r.status_code == 500  # was HTTP 200 with the exception text
    body = r.json()
    assert body["success"] is False and "SECRET_TABLE" not in r.text and body["request_id"]


def test_request_ids_are_unique(make_client):
    _, c = make_client()
    ids = {c.get("/health").headers["x-request-id"] for _ in range(5)}
    assert len(ids) == 5


# ── 4. uploads ────────────────────────────────────────────────────────────
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
PDF = b"%PDF-1.7\n" + b"\x00" * 64


class _Up:
    """Minimal UploadFile stand-in."""

    def __init__(self, data: bytes, filename="x.jpg"):
        self._b = io.BytesIO(data)
        self.filename = filename

    async def read(self, n=-1):
        return self._b.read(n)


def _read(up, **kw):
    import upload_security
    return asyncio.run(upload_security.read_upload(up, **kw))


def test_upload_accepts_real_images_and_pdf():
    assert _read(_Up(JPEG), kinds=("image",))[0] == JPEG
    assert _read(_Up(PNG, "a.png"), kinds=("image",))[0] == PNG
    assert _read(_Up(PDF, "a.pdf"), kinds=("image", "pdf"))[0] == PDF


def test_upload_rejects_disguised_files():
    from fastapi import HTTPException
    for payload in (b"<html><script>alert(1)</script></html>", b"MZ\x90\x00" + b"\x00" * 60, PDF):
        with pytest.raises(HTTPException) as e:
            _read(_Up(payload, "photo.jpg"), kinds=("image",))
        assert e.value.status_code == 415


def test_upload_rejects_empty_and_oversize():
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as e:
        _read(_Up(b""), kinds=("image",))
    assert e.value.status_code == 400
    with pytest.raises(HTTPException) as e:
        _read(_Up(JPEG + b"\x00" * (2 * 1024 * 1024)), kinds=("image",), max_mb=1)
    assert e.value.status_code == 413


def test_upload_size_limit_comes_from_env(monkeypatch):
    from fastapi import HTTPException
    monkeypatch.setenv("MAX_UPLOAD_MB", "1")
    with pytest.raises(HTTPException) as e:
        _read(_Up(JPEG + b"\x00" * (1024 * 1024 + 10)), kinds=("image",))
    assert e.value.status_code == 413


def test_upload_text_kind_accepts_csv_rejects_binary():
    from fastapi import HTTPException
    assert _read(_Up(b"timestamp,lat,lon\n1,2,3\n", "t.csv"), kinds=("text",))[1] == "t.csv"
    with pytest.raises(HTTPException):
        _read(_Up(JPEG, "t.csv"), kinds=("text",))
    with pytest.raises(HTTPException):
        _read(_Up(b"a,b\n\x00\x01\x02", "t.csv"), kinds=("text",))


def test_filename_sanitising_keeps_forensic_words_but_not_paths():
    from upload_security import sanitise_filename
    assert sanitise_filename("../../etc/passwd") == "passwd"
    assert sanitise_filename("C:\\Users\\x\\evil.jpg") == "evil.jpg"
    assert sanitise_filename("photo_edited copy.JPG") == "photo_edited copy.JPG"  # service.py flags these words
    assert sanitise_filename("a<script>.jpg") == "a_script_.jpg"
    assert sanitise_filename("") == "upload" and sanitise_filename(None) == "upload"
    assert len(sanitise_filename("a" * 500 + ".jpg")) <= 100


def test_endpoint_rejects_non_audio_and_oversize_audio(make_client):
    _, c = make_client()
    r = c.post("/api/analysis/speech-to-text", files={"audio": ("a.webm", b"<html>not audio</html>", "audio/webm")})
    assert r.status_code == 415
    big = b"\x1aE\xdf\xa3" + b"\x00" * (16 * 1024 * 1024)
    r = c.post("/api/analysis/speech-to-text", files={"audio": ("a.webm", big, "audio/webm")})
    assert r.status_code == 413


def test_endpoint_rejects_disguised_claim_form(make_client):
    _, c = make_client()
    r = c.post("/api/analysis/claim-form/extract", files=[("files", ("form.png", b"<html></html>", "image/png"))],
               data={"claim_type": "motor"})
    assert r.status_code in (415, 422)  # 422 if the route needs another field; never a 200/500 on disguised content


def test_request_body_over_limit_rejected_before_reading(make_client):
    _, c = make_client(MAX_REQUEST_MB="1")
    r = c.post("/api/analysis/speech-to-text", content=b"x" * (2 * 1024 * 1024),
               headers={"content-type": "application/octet-stream"})
    assert r.status_code == 413


# ── 5. injection hardening ────────────────────────────────────────────────
def test_cleanup_old_data_rejects_sql_in_days(make_client):
    mod, _ = make_client()
    dm = mod.db_manager
    with dm.get_connection() as conn:
        conn.execute("INSERT INTO claims (claim_id, narrative, estimated_cost, location, accident_time, fraud_risk_score, risk_level, processing_time_ms, analysis_result) VALUES ('CLM-X', 'n', 1, 'Nairobi', '2026-01-01', 0, 'low', 0, '{}')")
        conn.commit()
    dm.cleanup_old_data("1 days'); DROP TABLE claims; --")  # swallowed + logged; must not execute SQL
    with dm.get_connection() as conn:
        assert conn.execute("SELECT COUNT(*) FROM claims").fetchone()[0] == 1
    dm.cleanup_old_data(30)  # normal call still works


def test_injury_update_only_touches_whitelisted_columns():
    import reserving_injury as ri
    assert "general_damages_minor" in ri._SETTABLE_COLUMNS and "liability_note" in ri._SETTABLE_COLUMNS
    assert not any(" " in c or ";" in c for c in ri._SETTABLE_COLUMNS)


def test_injury_update_ignores_unknown_fields(rdb_conn):
    import reserving_injury as ri
    ri.init_injury(rdb_conn)
    ri.open_case(rdb_conn, "CLM-M1", "ANL001")
    with pytest.raises(ri.InjuryError):
        ri.update_valuation(rdb_conn, "CLM-M1", "ANL001", {"state = 'CLOSED', claim_id": 1})
    assert ri.get_case(rdb_conn, "CLM-M1")["state"] != "CLOSED"


def test_notification_read_caps_id_list(make_client):
    _, c = make_client(role="analyst", ref="A1")
    r = c.post("/api/hub/notifications/read", json={"role": "analyst", "user_id": "A1", "notif_ids": list(range(501))})
    assert r.status_code == 400


# ── 6. rate limiting ──────────────────────────────────────────────────────
def test_parse_limit():
    from http_hardening import parse_limit
    assert parse_limit("30/minute") == (30, 60) and parse_limit("5 / second") == (5, 1)
    with pytest.raises(ValueError):
        parse_limit("lots")


def test_lookup_bucket_throttles_and_sets_retry_after(make_client):
    _, c = make_client(RATE_LIMIT_ENABLED="true", RATE_LIMIT_LOOKUP="3/minute", RATE_LIMIT_DEFAULT="1000/minute")
    codes = [c.get("/api/members/search?q=ab").status_code for _ in range(5)]
    assert codes[:3] == [200, 200, 200] and codes[3:] == [429, 429]
    r = c.get("/api/members/search?q=ab")
    assert r.status_code == 429 and int(r.headers["retry-after"]) >= 1 and r.json()["detail"]


def test_llm_bucket_throttles(make_client):
    _, c = make_client(RATE_LIMIT_ENABLED="true", RATE_LIMIT_LLM="2/minute", RATE_LIMIT_DEFAULT="1000/minute")
    codes = [c.post("/api/analysis/speech-to-text", files={"audio": ("a.webm", b"x", "audio/webm")}).status_code for _ in range(4)]
    assert 429 in codes and codes.index(429) == 2


def test_default_limit_applies_but_health_is_exempt(make_client):
    _, c = make_client(RATE_LIMIT_ENABLED="true", RATE_LIMIT_DEFAULT="3/minute")
    assert [c.get("/api/analysts").status_code for _ in range(4)][3] == 429
    assert all(c.get("/health").status_code == 200 for _ in range(10))


def test_rate_limit_keyed_per_ip_via_trusted_proxy_header(make_client):
    _, c = make_client(RATE_LIMIT_ENABLED="true", RATE_LIMIT_LOOKUP="1/minute", RATE_LIMIT_DEFAULT="1000/minute",
                       TRUST_PROXY_HEADERS="true")
    a = {"X-Forwarded-For": "203.0.113.1"}
    b = {"X-Forwarded-For": "203.0.113.2"}
    assert c.get("/api/members/search?q=ab", headers=a).status_code == 200
    assert c.get("/api/members/search?q=ab", headers=a).status_code == 429
    assert c.get("/api/members/search?q=ab", headers=b).status_code == 200  # different client, own bucket


def test_xff_ignored_unless_proxy_trusted(make_client):
    _, c = make_client(RATE_LIMIT_ENABLED="true", RATE_LIMIT_LOOKUP="1/minute", RATE_LIMIT_DEFAULT="1000/minute")
    assert c.get("/api/members/search?q=ab", headers={"X-Forwarded-For": "1.1.1.1"}).status_code == 200
    assert c.get("/api/members/search?q=ab", headers={"X-Forwarded-For": "2.2.2.2"}).status_code == 429  # spoofing doesn't help


# ── 7. SQLite settings ────────────────────────────────────────────────────
def _pragmas(conn):
    return {
        "fk": conn.execute("PRAGMA foreign_keys").fetchone()[0],
        "busy": conn.execute("PRAGMA busy_timeout").fetchone()[0],
        "journal": conn.execute("PRAGMA journal_mode").fetchone()[0].lower(),
        "sync": conn.execute("PRAGMA synchronous").fetchone()[0],
    }


def test_every_connection_helper_applies_the_same_pragmas(make_client, tmp_path):
    mod, _ = make_client()
    expected = {"fk": 1, "busy": 30000, "journal": "wal", "sync": 1}
    with mod.db_manager.get_connection() as conn:
        assert _pragmas(conn) == expected
    import registry_adapter
    assert _pragmas(registry_adapter.RegistryAdapter()._conn()) == expected
    import reserving_db
    with reserving_db.connect() as conn:
        assert _pragmas(conn) == expected


# ── 8. pagination + indexes ───────────────────────────────────────────────
def _seed_claims(mod, n=5, member="MEM-P"):
    with mod.db_manager.get_connection() as conn:
        for i in range(n):
            conn.execute("INSERT INTO claims (claim_id, narrative, estimated_cost, location, accident_time, fraud_risk_score, risk_level, processing_time_ms, analysis_result, member_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                         (f"CLM-P{i}", "n", 1, "Nairobi", "2026-01-01", 0, "low", 0, "{}", member, f"2026-01-0{i + 1} 10:00:00"))
        conn.commit()


def test_member_claims_pagination(make_client):
    mod, c = make_client()
    _seed_claims(mod)
    body = c.get("/api/member/MEM-P/claims?limit=2").json()
    assert body["total"] == 5 and len(body["data"]) == 2 and body["limit"] == 2
    assert [d["claim_id"] for d in body["data"]] == ["CLM-P4", "CLM-P3"]  # newest first
    page2 = c.get("/api/member/MEM-P/claims?limit=2&offset=2").json()
    assert [d["claim_id"] for d in page2["data"]] == ["CLM-P2", "CLM-P1"]
    # backward compatible shape and default page size
    legacy = c.get("/api/member/MEM-P/claims").json()
    assert legacy["success"] is True and legacy["total"] == 5 and len(legacy["data"]) == 5


def test_pagination_bounds_validated(make_client):
    _, c = make_client()
    assert c.get("/api/member/MEM-P/claims?limit=0").status_code == 422
    assert c.get("/api/member/MEM-P/claims?limit=501").status_code == 422
    assert c.get("/api/member/MEM-P/claims?offset=-1").status_code == 422
    assert c.get("/analyst-claims?analyst_id=A&limit=2001").status_code == 422
    assert c.get("/my-claims?assessor_id=A&limit=0").status_code == 422
    assert c.get("/api/analysis/claims/list?limit=100000").status_code == 422


def test_hot_path_indexes_created_and_idempotent(make_client):
    mod, _ = make_client()
    import database
    with mod.db_manager.get_connection() as conn:
        have = {r[1] for r in conn.execute("PRAGMA index_list(claims)")}
        assert {"idx_claims_member_id", "idx_claims_created_at"} <= have
        # claim_assignments is created by migrate.py, not init_database(): absent here, present on a real server.
        conn.execute("CREATE TABLE claim_assignments (assignment_id TEXT, claim_id TEXT, assessor_id TEXT, assigned_at TEXT, status TEXT)")
        again = database.ensure_indexes(conn)  # idempotent, and picks up tables that appear later
        assert {"idx_claims_member_id", "idx_claim_assignments_assigned_at", "idx_claim_assignments_assessor_id_assigned_at"} <= set(again)
        assert database.ensure_indexes(conn) == again


def test_ensure_indexes_skips_missing_tables_and_rejects_unsafe_names():
    import database
    conn = sqlite3.connect(":memory:")
    conn.execute("CREATE TABLE t (a TEXT)")
    assert database.ensure_indexes(conn, [("nope", ("a",)), ("t", ("missing",)), ("t", ("a",))]) == ["idx_t_a"]
    with pytest.raises(ValueError):
        database.ensure_indexes(conn, [("t; DROP TABLE t", ("a",))])


# ── 9. deploy artefacts, requirements, model files ────────────────────────
import glob  # noqa: E402
import gzip  # noqa: E402
import shutil  # noqa: E402
import subprocess  # noqa: E402

_BASH = shutil.which("bash")


@pytest.mark.skipif(_BASH is None, reason="bash not available")
def test_backup_captures_wal_only_rows_and_restore_round_trips(tmp_path):
    live = tmp_path / "live.db"
    db = sqlite3.connect(live)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA wal_autocheckpoint=0")  # keep committed rows ONLY in the -wal file
    db.execute("CREATE TABLE claims (id INTEGER PRIMARY KEY, n TEXT)")
    db.executemany("INSERT INTO claims (n) VALUES (?)", [(f"r{i}",) for i in range(300)])
    db.commit()
    env = dict(os.environ, DB_PATH=str(live), BACKUP_DIR=str(tmp_path / "bk"), RETENTION_DAYS="14")
    run = subprocess.run([_BASH, str(BACKEND / "deploy" / "backup.sh")], env=env, capture_output=True, text=True)
    assert run.returncode == 0, run.stderr
    (gz,) = glob.glob(str(tmp_path / "bk" / "claims_*.db.gz"))
    assert os.path.exists(gz + ".sha256")
    restored = tmp_path / "restored.db"
    r = subprocess.run([_BASH, str(BACKEND / "deploy" / "restore.sh"), gz, str(restored)], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    assert sqlite3.connect(restored).execute("SELECT COUNT(*) FROM claims").fetchone()[0] == 300
    # refuses to overwrite without FORCE
    again = subprocess.run([_BASH, str(BACKEND / "deploy" / "restore.sh"), gz, str(restored)], capture_output=True, text=True)
    assert again.returncode != 0
    db.close()


@pytest.mark.skipif(_BASH is None, reason="bash not available")
def test_restore_rejects_a_damaged_backup(tmp_path):
    live = tmp_path / "live.db"
    c = sqlite3.connect(live)
    c.execute("CREATE TABLE t (n TEXT)")
    c.executemany("INSERT INTO t VALUES (?)", [(str(i),) for i in range(2000)])
    c.commit()
    c.close()
    subprocess.run([_BASH, str(BACKEND / "deploy" / "backup.sh")],
                   env=dict(os.environ, DB_PATH=str(live), BACKUP_DIR=str(tmp_path / "bk")), capture_output=True)
    (gz,) = glob.glob(str(tmp_path / "bk" / "claims_*.db.gz"))
    data = bytearray(Path(gz).read_bytes())
    data[len(data) // 2] ^= 0xFF
    Path(gz).write_bytes(bytes(data))
    target = tmp_path / "t.db"
    r = subprocess.run([_BASH, str(BACKEND / "deploy" / "restore.sh"), gz, str(target)], capture_output=True, text=True)
    assert r.returncode != 0 and not target.exists()


def test_gunicorn_config_defaults_to_one_worker_and_loopback(monkeypatch):
    monkeypatch.delenv("WEB_CONCURRENCY", raising=False)
    monkeypatch.delenv("API_HOST", raising=False)
    ns = {}
    exec((BACKEND / "deploy" / "gunicorn.conf.py").read_text(encoding="utf-8"), ns)
    assert ns["workers"] == 1 and ns["worker_class"] == "uvicorn.workers.UvicornWorker"
    assert ns["bind"].startswith("127.0.0.1:")


def test_main_entrypoint_no_longer_hardcodes_reload_or_all_interfaces():
    src = (BACKEND / "main.py").read_text(encoding="utf-8")
    assert "reload=True" not in src and 'host="0.0.0.0"' not in src


def test_requirements_are_pinned_and_free_of_removed_or_unused_packages():
    names = {}
    for line in (BACKEND / "requirements.txt").read_text(encoding="utf-8").splitlines():
        code = line.split("#")[0].strip()
        if not code:
            continue
        pkg = re.split(r"[=<>~!]", code)[0].strip().lower()
        names[pkg] = "==" in code
    unpinned = sorted(p for p, pinned in names.items() if not pinned)
    assert unpinned == ["pybullet", "ultralytics"], f"only the two documented server-only packages may be unpinned, got {unpinned}"
    for needed in ("pillow", "python-multipart", "numpy", "imagehash", "paramiko", "psutil", "starlette", "fastapi"):
        assert needed in names, f"{needed} is imported by the code but missing from requirements.txt"
    for gone in ("pyopenssl", "colorama", "wheel", "setuptools"):
        assert gone not in names
    # the web stack must not slide back to the versions with known advisories
    req = (BACKEND / "requirements.txt").read_text(encoding="utf-8")
    assert "starlette==0.35.1" not in req and "cryptography==41" not in req and "gunicorn==20" not in req


def test_model_weights_are_not_tracked_in_git():
    git = shutil.which("git")
    if git is None:
        pytest.skip("git not available")
    out = subprocess.run([git, "ls-files", "--", "*.pt"], cwd=BACKEND, capture_output=True, text=True)
    if out.returncode != 0:
        pytest.skip("not a git checkout")
    assert out.stdout.strip() == "", f"tracked weights: {out.stdout}"
    ignore = (BACKEND / ".gitignore").read_text(encoding="utf-8")
    assert "cv/models/**/*.pt" in ignore
    assert (BACKEND / "cv" / "models" / "README.md").exists()
