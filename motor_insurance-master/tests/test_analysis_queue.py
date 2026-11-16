"""Persistent analysis queue (analysis_queue.py): durability, retries, restart recovery, per-claim ordering,
concurrency cap, analyst visibility, and that submissions now enqueue instead of firing in-memory tasks."""
import asyncio
import io
import json
import time

import pytest
from fastapi.testclient import TestClient

import api_harness as H


@pytest.fixture()
def env(tmp_path, monkeypatch):
    mod = H.load_app(tmp_path, monkeypatch, ANALYSIS_MAX_ATTEMPTS=3)
    import analysis_queue as q
    c = TestClient(mod.app, raise_server_exceptions=False)   # no `with`: startup hooks (and the worker) don't run
    yield mod, q, c
    c.close()


def _claim(mod, claim_id, member="MEM-Q1", analysis="{}", created="2026-01-01 10:00:00", cost=1):
    with mod.db_manager.get_connection() as conn:
        conn.execute("INSERT INTO claims (claim_id, narrative, estimated_cost, location, accident_time, fraud_risk_score, "
                     "risk_level, processing_time_ms, analysis_result, member_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                     (claim_id, "n", cost, "Nairobi", "2026-01-01", 0, "low", 0, analysis, member, created))
        conn.commit()


def _job(q, job_id):
    with q.db_manager.get_connection() as conn:
        return dict(conn.execute("SELECT * FROM analysis_jobs WHERE id = ?", (job_id,)).fetchone())


def _run(coro):
    return asyncio.run(coro)


# ── storage ──────────────────────────────────────────────────────────────────────────────
def test_payload_round_trips_bytes_and_tuples(env):
    _, q, _ = env
    args = ("CLM-1", [(b"\xff\xd8\xffjpeg", "a.jpg"), (b"\x89PNG", "b.png")], 12.5, None, {"vessel_id": "V1"})
    kwargs = {"id_document": (b"\x00\x01", "id.jpg")}
    a, k = q.decode_payload(q.encode_payload(args, kwargs))
    assert tuple(a) == args and k == kwargs


def test_enqueued_job_is_persisted_and_runs_to_done(env):
    _, q, _ = env
    seen = []

    async def handler(claim_id, photos):
        seen.append((claim_id, photos))
    q.register("t_ok", handler)
    jid = q.enqueue("t_ok", "CLM-A", "CLM-A", [(b"bytes", "p.jpg")])
    assert _job(q, jid)["status"] == "queued"
    (job,) = q.claim_jobs(5, worker="h:1:a")
    assert job["status"] == "running" and job["attempts"] == 1
    assert _run(q.run_job(job, worker="h:1:a")) == "done"
    assert seen == [("CLM-A", [(b"bytes", "p.jpg")])]
    row = _job(q, jid)
    assert row["status"] == "done" and row["payload"] is None   # inputs (photos) dropped once done


# ── failures and retries ─────────────────────────────────────────────────────────────────
def test_failure_is_retried_with_backoff_then_marked_failed(env):
    _, q, _ = env
    calls = []

    async def boom(claim_id):
        calls.append(1)
        raise RuntimeError("gateway unreachable")
    q.register("t_fail", boom)
    jid = q.enqueue("t_fail", "CLM-F", "CLM-F")
    now = time.time()
    for attempt in (1, 2, 3):
        (job,) = q.claim_jobs(1, worker="h:1:a", now=now)
        status = _run(q.run_job(job, worker="h:1:a"))
        row = _job(q, jid)
        if attempt < 3:
            assert status == "queued" and row["next_run_at"] > time.time() + 30       # backed off, not hot-looping
            assert q.claim_jobs(1, worker="h:1:a", now=time.time()) == []             # not due yet
            now = row["next_run_at"] + 1
    assert status == "failed"
    row = _job(q, jid)
    assert row["status"] == "failed" and "gateway unreachable" in row["last_error"] and len(calls) == 3
    assert row["payload"] is not None    # kept, so an analyst can retry it


def test_member_analysis_that_stores_nothing_counts_as_a_failure(env):
    mod, q, _ = env
    _claim(mod, "CLM-SILENT")

    async def silently_does_nothing(*a, **k):
        return None
    q.register("member", silently_does_nothing)
    q.enqueue("member", "CLM-SILENT", "CLM-SILENT")
    (job,) = q.claim_jobs(1, worker="h:1:a")
    assert _run(q.run_job(job, worker="h:1:a")) == "queued"
    assert "without storing a result" in _job(q, job["id"])["last_error"]


def test_the_real_analysis_functions_now_raise_instead_of_swallowing_errors(env, monkeypatch):
    mod, q, _ = env
    import routes
    _claim(mod, "CLM-R")

    class Broken:
        async def analyze_multiparty_claim(self, **kw):
            raise RuntimeError("model crashed")
    monkeypatch.setattr(routes, "get_claim_orchestrator", lambda: Broken())
    jid = q.enqueue("reprocess", "CLM-R", "CLM-R")
    (job,) = q.claim_jobs(1, worker="h:1:a")
    assert _run(q.run_job(job, worker="h:1:a")) == "queued"
    assert "model crashed" in _job(q, jid)["last_error"]


# ── restarts ─────────────────────────────────────────────────────────────────────────────
def test_job_left_running_by_a_dead_process_is_resumed(env):
    _, q, _ = env
    done = []

    async def handler(claim_id):
        done.append(claim_id)
    q.register("t_ok", handler)
    jid = q.enqueue("t_ok", "CLM-D", "CLM-D")
    host = q.WORKER_ID.split(":")[0]
    (job,) = q.claim_jobs(1, worker=f"{host}:999999999:deadbeef")     # a process that no longer exists
    assert _job(q, jid)["status"] == "running"
    assert q.recover_stale() == 1
    row = _job(q, jid)
    assert row["status"] == "queued" and "restarted" in row["last_error"]
    (job,) = q.claim_jobs(1)
    assert _run(q.run_job(job)) == "done" and done == ["CLM-D"]


def test_running_job_of_a_live_process_is_left_alone_until_its_lease_expires(env):
    _, q, _ = env
    q.register("t_ok", lambda *a: asyncio.sleep(0))
    jid = q.enqueue("t_ok", "CLM-L", "CLM-L")
    q.claim_jobs(1, worker="otherhost:1:abc")
    assert q.recover_stale() == 0 and _job(q, jid)["status"] == "running"
    assert q.recover_stale(now=time.time() + q.LEASE_S + 1) == 1 and _job(q, jid)["status"] == "queued"


def test_shutdown_puts_the_running_job_back_without_spending_an_attempt(env):
    _, q, _ = env

    async def slow(claim_id):
        await asyncio.sleep(30)
    q.register("t_slow", slow)
    jid = q.enqueue("t_slow", "CLM-S", "CLM-S")

    async def go():
        (job,) = q.claim_jobs(1, worker="h:1:a")
        t = asyncio.create_task(q.run_job(job, worker="h:1:a"))
        await asyncio.sleep(0.05)
        t.cancel()
        await asyncio.gather(t, return_exceptions=True)
    _run(go())
    row = _job(q, jid)
    assert row["status"] == "queued" and row["attempts"] == 0


# ── ordering and concurrency ─────────────────────────────────────────────────────────────
def test_never_two_jobs_for_the_same_claim_at_once(env):
    _, q, _ = env
    q.register("t_ok", lambda *a: asyncio.sleep(0))
    a1 = q.enqueue("t_ok", "CLM-1", "CLM-1")
    a2 = q.enqueue("t_ok", "CLM-1", "CLM-1")
    b1 = q.enqueue("t_ok", "CLM-2", "CLM-2")
    first = q.claim_jobs(10, worker="h:1:a")
    assert sorted(j["id"] for j in first) == [a1, b1]            # the second CLM-1 job waits
    assert q.claim_jobs(10, worker="h:1:a") == []
    _run(q.run_job(first[0], worker="h:1:a"))
    assert [j["id"] for j in q.claim_jobs(10, worker="h:1:a")] == [a2]   # FIFO per claim


def test_coalesce_reuses_a_waiting_job(env):
    _, q, _ = env
    q.register("t_ok", lambda *a: asyncio.sleep(0))
    assert q.enqueue("t_ok", "CLM-C", "CLM-C", coalesce=True) == q.enqueue("t_ok", "CLM-C", "CLM-C", coalesce=True)


def test_worker_runs_every_job_and_respects_the_concurrency_cap(env):
    _, q, _ = env
    state = {"now": 0, "max": 0, "done": []}

    async def work(claim_id):
        state["now"] += 1
        state["max"] = max(state["max"], state["now"])
        await asyncio.sleep(0.2)
        state["now"] -= 1
        state["done"].append(claim_id)
    q.register("t_work", work)
    ids = [f"CLM-W{i}" for i in range(7)]

    async def go():
        w = q.Worker(concurrency=2, poll_s=0.05)
        w.start()
        for cid in ids:
            q.enqueue("t_work", cid, cid)
        for _ in range(200):
            if len(state["done"]) == len(ids):
                break
            await asyncio.sleep(0.05)
        await w.stop()
    _run(go())
    assert sorted(state["done"]) == sorted(ids) and state["max"] == 2


# ── analyst visibility + access ──────────────────────────────────────────────────────────
def test_analyst_sees_failed_jobs_and_unanalysed_claims_and_can_retry(env):
    mod, q, c = env
    _claim(mod, "CLM-OLD")                                            # submitted, never analysed, no job
    _claim(mod, "CLM-OK", analysis=json.dumps({"risk_level": "low"}))  # analysed: not listed
    _claim(mod, "CLM-DRAFT", cost=0)                                  # created but never submitted: not listed

    async def boom(claim_id):
        raise RuntimeError("x")
    q.register("t_fail", boom)
    jid = q.enqueue("t_fail", "CLM-F", "CLM-F")
    with q.db_manager.get_connection() as conn:
        conn.execute("UPDATE analysis_jobs SET status='failed', attempts=3, last_error='boom' WHERE id=?", (jid,))
        conn.commit()
    h = H.login_headers("analyst", "ANL-Q")
    r = c.get("/api/analysis/jobs/summary", headers=h)
    assert r.status_code == 200
    s = r.json()
    assert s["failed"] == 1 and s["failed_jobs"][0]["job_id"] == jid
    assert [x["claim_id"] for x in s["unanalysed_claims"]] == ["CLM-OLD"] and s["unanalysed_total"] == 1
    r = c.post(f"/api/analysis/jobs/{jid}/retry", headers=h)
    assert r.status_code == 200 and r.json()["job"]["status"] == "queued"
    assert c.post(f"/api/analysis/jobs/{jid}/retry", headers=h).status_code == 409   # not failed any more
    r = c.post("/api/analysis/claim/CLM-OLD/reanalyse", headers=h)
    assert r.status_code == 200
    assert c.get("/api/analysis/claim/CLM-OLD/analysis-status", headers=h).json()["state"] == "queued"
    assert "CLM-OLD" not in [x["claim_id"] for x in c.get("/api/analysis/jobs/summary", headers=h).json()["unanalysed_claims"]]


def test_members_cannot_see_or_drive_the_queue(env):
    """SECURITY: the queue shows every claim's errors and lets staff re-run analyses."""
    mod, q, c = env
    _claim(mod, "CLM-MINE", member="MEM-Q1")
    h = H.login_headers("member", "MEM-Q1")
    assert c.get("/api/analysis/jobs/summary", headers=h).status_code == 403
    assert c.get("/api/analysis/jobs", headers=h).status_code == 403
    assert c.post("/api/analysis/jobs/1/retry", headers=h).status_code == 403
    assert c.post("/api/analysis/claim/CLM-MINE/reanalyse", headers=h).status_code == 403
    assert c.get("/api/analysis/jobs/summary").status_code == 401


# ── submissions enqueue (no in-memory background task) ───────────────────────────────────
def test_member_submission_persists_an_analysis_job_with_its_photos(env, monkeypatch):
    mod, q, c = env
    import routes
    from PIL import Image
    _claim(mod, "CLM-2026-000901", member="MEM-Q1")
    fired = []
    monkeypatch.setattr("fastapi.BackgroundTasks.add_task", lambda self, *a, **k: fired.append(a))
    buf = io.BytesIO()
    Image.new("RGB", (32, 24), (200, 30, 30)).save(buf, "JPEG")
    h = H.login_headers("member", "MEM-Q1")
    r = c.post("/api/analysis/member", headers=h, data={
        "claim_id": "CLM-2026-000901", "member_id": "MEM-Q1", "narrative": "Rear-ended on Thika Road at 40 km/h.",
        "estimated_cost": "150000", "location": "Thika Road", "incident_date": "2026-11-01"},
        files=[("photos", ("front.jpg", buf.getvalue(), "image/jpeg"))])
    assert r.status_code == 200, r.text
    assert fired == []                                                      # nothing left only in memory
    jobs = q.list_jobs()
    assert [(j["claim_id"], j["kind"], j["status"]) for j in jobs] == [("CLM-2026-000901", "member", "queued")]
    with q.db_manager.get_connection() as conn:
        payload = conn.execute("SELECT payload FROM analysis_jobs").fetchone()[0]
    args, _ = q.decode_payload(payload)
    assert args[0] == "CLM-2026-000901" and args[2][0] == (buf.getvalue(), "front.jpg")
