"""
Persistent analysis job queue.

Every AI analysis used to run as a FastAPI BackgroundTask inside the web process: concurrent and uncapped, lost on
any restart, and failures only reached the log (the claim then sat "pending" forever). Now:

  * a submission inserts a row in `analysis_jobs` (with its inputs, photos included) in the same request, so a
    claim's analysis survives restarts;
  * a worker inside the API process runs at most ANALYSIS_MAX_CONCURRENT jobs at once (default 3), never two jobs
    for the same claim at the same time (so assessor / repair-shop / member re-analyses can't overwrite each other);
  * a job is claimed atomically under a lease that is renewed while it runs, so several processes can share the
    table safely; jobs left "running" by a dead process are picked up again;
  * a failure is retried with back-off (1, 2, 4 min ...) up to max_attempts (default 4), then marked "failed"
    with the reason, where analysts can see it and retry it.

Handlers are the existing analysis coroutines; routes.py registers them with register(kind, fn).
"""
import asyncio
import base64
import contextvars
import json
import logging
import os
import socket
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable, Dict, List, Optional

from database import db_manager

logger = logging.getLogger(__name__)

QUEUED, RUNNING, DONE, FAILED = "queued", "running", "done", "failed"
LEASE_S = 15 * 60          # a running job's lease; renewed every HEARTBEAT_S while it runs
HEARTBEAT_S = 60
BASE_BACKOFF_S = 60        # 1, 2, 4, 8 ... minutes between attempts
# kinds whose success means "the claim now has an analysis_result"
PRODUCES_ANALYSIS = {"member", "assessor", "repair_shop", "reprocess"}

_handlers: Dict[str, Callable[..., Awaitable[Any]]] = {}
_current_attempt: contextvars.ContextVar[int] = contextvars.ContextVar("analysis_job_attempt", default=1)
_PROCESS_TOKEN = uuid.uuid4().hex[:8]          # distinguishes this process from an earlier one that reused its pid
WORKER_ID = f"{socket.gethostname()}:{os.getpid()}:{_PROCESS_TOKEN}"

DDL = """
CREATE TABLE IF NOT EXISTS analysis_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    claim_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    payload TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 4,
    next_run_at REAL NOT NULL,
    lease_expires_at REAL,
    worker TEXT,
    last_error TEXT,
    enqueued_by TEXT,
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL
);
CREATE INDEX IF NOT EXISTS idx_analysis_jobs_status_next ON analysis_jobs(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_analysis_jobs_claim ON analysis_jobs(claim_id, status);
"""


def _max_concurrent() -> int:
    try:
        return max(1, int(os.environ.get("ANALYSIS_MAX_CONCURRENT", "3")))
    except ValueError:
        return 3


def _max_attempts() -> int:
    try:
        return max(1, int(os.environ.get("ANALYSIS_MAX_ATTEMPTS", "4")))
    except ValueError:
        return 4


def init() -> None:
    with db_manager.get_connection() as conn:
        conn.executescript(DDL)
        conn.commit()


def register(kind: str, fn: Callable[..., Awaitable[Any]]) -> None:
    _handlers[kind] = fn


def current_attempt() -> int:
    """Attempt number of the job the calling handler is running in (1 = first try)."""
    return _current_attempt.get()


# ── payload encoding (bytes and tuples survive the JSON round trip) ───────────────────────
def _enc(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return {"__b64__": base64.b64encode(bytes(v)).decode("ascii")}
    if isinstance(v, tuple):
        return {"__tuple__": [_enc(x) for x in v]}
    if isinstance(v, list):
        return [_enc(x) for x in v]
    if isinstance(v, dict):
        return {str(k): _enc(x) for k, x in v.items()}
    return v


def _dec(v):
    if isinstance(v, dict):
        if set(v) == {"__b64__"}:
            return base64.b64decode(v["__b64__"])
        if set(v) == {"__tuple__"}:
            return tuple(_dec(x) for x in v["__tuple__"])
        return {k: _dec(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_dec(x) for x in v]
    return v


def encode_payload(args: tuple, kwargs: dict) -> str:
    return json.dumps({"args": _enc(list(args)), "kwargs": _enc(kwargs)})


def decode_payload(payload: Optional[str]):
    d = json.loads(payload or '{"args": [], "kwargs": {}}')
    return list(_dec(d.get("args") or [])), dict(_dec(d.get("kwargs") or {}))


# ── enqueue ───────────────────────────────────────────────────────────────────────────────
_wakeup: Optional[asyncio.Event] = None


def enqueue(kind: str, claim_id: str, *args, coalesce: bool = False, enqueued_by: Optional[str] = None,
            **kwargs) -> int:
    """Persist a job; returns its id. coalesce=True reuses an identical job that is still waiting."""
    if kind not in _handlers:
        raise ValueError(f"unknown analysis job kind: {kind}")
    now = time.time()
    with db_manager.get_connection() as conn:
        if coalesce:
            row = conn.execute("SELECT id FROM analysis_jobs WHERE claim_id = ? AND kind = ? AND status = ? "
                               "ORDER BY id LIMIT 1", (claim_id, kind, QUEUED)).fetchone()
            if row:
                return row[0]
        cur = conn.execute(
            "INSERT INTO analysis_jobs (claim_id, kind, status, payload, attempts, max_attempts, next_run_at, "
            "enqueued_by, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)",
            (claim_id, kind, QUEUED, encode_payload(args, kwargs), _max_attempts(), now, enqueued_by, now))
        conn.commit()
        job_id = cur.lastrowid
    logger.info(f"analysis job {job_id} queued: {kind} for {claim_id}")
    _wake()
    return job_id


def _wake():
    ev = _wakeup
    if ev is not None:
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if loop is not None:
            ev.set()


# ── claiming / finishing ──────────────────────────────────────────────────────────────────
def claim_jobs(limit: int, worker: str = None, now: float = None) -> List[dict]:
    """Atomically move up to `limit` due jobs to running. Never two running jobs for one claim."""
    worker = worker or WORKER_ID
    now = time.time() if now is None else now
    claimed: List[dict] = []
    if limit <= 0:
        return claimed
    with db_manager.get_connection() as conn:
        candidates = conn.execute(
            "SELECT id FROM analysis_jobs j WHERE status = ? AND next_run_at <= ? AND NOT EXISTS "
            "(SELECT 1 FROM analysis_jobs r WHERE r.claim_id = j.claim_id AND r.status = ?) ORDER BY id LIMIT ?",
            (QUEUED, now, RUNNING, limit * 4)).fetchall()
        for (job_id,) in candidates:
            if len(claimed) >= limit:
                break
            cur = conn.execute(
                "UPDATE analysis_jobs SET status = ?, attempts = attempts + 1, worker = ?, lease_expires_at = ?, "
                "started_at = ? WHERE id = ? AND status = ? AND NOT EXISTS (SELECT 1 FROM analysis_jobs r "
                "WHERE r.claim_id = analysis_jobs.claim_id AND r.status = ?)",
                (RUNNING, worker, now + LEASE_S, now, job_id, QUEUED, RUNNING))
            conn.commit()
            if cur.rowcount == 1:
                row = conn.execute("SELECT * FROM analysis_jobs WHERE id = ?", (job_id,)).fetchone()
                claimed.append(dict(row))
    return claimed


def _finish(job_id: int, worker: str) -> None:
    with db_manager.get_connection() as conn:
        conn.execute("UPDATE analysis_jobs SET status = ?, payload = NULL, finished_at = ?, lease_expires_at = NULL, "
                     "last_error = NULL WHERE id = ? AND worker = ?", (DONE, time.time(), job_id, worker))
        conn.commit()


def _fail(job: dict, error: str, worker: str, now: float = None) -> str:
    """Schedule a retry, or mark failed when out of attempts. Returns the new status."""
    now = time.time() if now is None else now
    error = (error or "unknown error")[:600]
    if job["attempts"] >= job["max_attempts"]:
        status, nxt = FAILED, job["next_run_at"]
    else:
        status, nxt = QUEUED, now + BASE_BACKOFF_S * (2 ** (job["attempts"] - 1))
    with db_manager.get_connection() as conn:
        conn.execute("UPDATE analysis_jobs SET status = ?, next_run_at = ?, last_error = ?, lease_expires_at = NULL, "
                     "finished_at = CASE WHEN ? = 'failed' THEN ? ELSE finished_at END WHERE id = ? AND worker = ?",
                     (status, nxt, error, status, now, job["id"], worker))
        conn.commit()
    return status


def _heartbeat(job_id: int, worker: str) -> None:
    with db_manager.get_connection() as conn:
        conn.execute("UPDATE analysis_jobs SET lease_expires_at = ? WHERE id = ? AND worker = ? AND status = ?",
                     (time.time() + LEASE_S, job_id, worker, RUNNING))
        conn.commit()


def _pid_alive(pid: int) -> bool:
    try:
        import psutil
        return psutil.pid_exists(pid)
    except Exception:
        return True  # unknown: rely on the lease expiring instead


def recover_stale(worker: str = None, now: float = None) -> int:
    """Re-queue jobs left running by a process that is gone (same host, different process) or whose lease ran out."""
    worker = worker or WORKER_ID
    now = time.time() if now is None else now
    host, pid, token = (worker.split(":") + ["", "", ""])[:3]
    recovered = 0
    with db_manager.get_connection() as conn:
        rows = conn.execute("SELECT * FROM analysis_jobs WHERE status = ?", (RUNNING,)).fetchall()
        for r in rows:
            r = dict(r)
            w_host, w_pid, w_token = ((r.get("worker") or "").split(":") + ["", "", ""])[:3]
            same_host_dead = (w_host == host and w_token != token and
                              (not w_pid.isdigit() or int(w_pid) == int(pid) or not _pid_alive(int(w_pid))))
            expired = (r.get("lease_expires_at") or 0) < now
            if not (same_host_dead or expired):
                continue
            out_of_attempts = r["attempts"] >= r["max_attempts"]
            conn.execute(
                "UPDATE analysis_jobs SET status = ?, next_run_at = ?, lease_expires_at = NULL, last_error = ?, "
                "finished_at = CASE WHEN ? = 'failed' THEN ? ELSE finished_at END WHERE id = ? AND status = ?",
                (FAILED if out_of_attempts else QUEUED, now,
                 "interrupted: the server restarted while this analysis was running", FAILED if out_of_attempts else QUEUED,
                 now, r["id"], RUNNING))
            recovered += 1
        conn.commit()
    if recovered:
        logger.warning(f"analysis queue: recovered {recovered} job(s) interrupted by a restart")
    return recovered


def _claim_has_analysis(claim_id: str) -> bool:
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT analysis_result FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
    if not row:
        return False
    try:
        return bool(json.loads(row[0] or "{}"))
    except (TypeError, ValueError):
        return False


async def run_job(job: dict, worker: str = None) -> str:
    """Run one claimed job to completion. Returns the job's new status."""
    worker = worker or WORKER_ID
    handler = _handlers.get(job["kind"])
    token = _current_attempt.set(int(job["attempts"]))
    hb = None
    try:
        if handler is None:
            raise RuntimeError(f"no handler registered for job kind {job['kind']!r}")
        args, kwargs = decode_payload(job.get("payload"))

        async def _beat():
            while True:
                await asyncio.sleep(HEARTBEAT_S)
                await asyncio.to_thread(_heartbeat, job["id"], worker)
        hb = asyncio.create_task(_beat())
        await handler(*args, **kwargs)
        if job["kind"] in PRODUCES_ANALYSIS and not await asyncio.to_thread(_claim_has_analysis, job["claim_id"]):
            raise RuntimeError("the analysis finished without storing a result for this claim")
        await asyncio.to_thread(_finish, job["id"], worker)
        logger.info(f"analysis job {job['id']} done: {job['kind']} for {job['claim_id']} (attempt {job['attempts']})")
        return DONE
    except asyncio.CancelledError:
        # shutting down: put it back without spending an attempt
        with db_manager.get_connection() as conn:
            conn.execute("UPDATE analysis_jobs SET status = ?, attempts = MAX(attempts - 1, 0), next_run_at = ?, "
                         "lease_expires_at = NULL, last_error = ? WHERE id = ? AND worker = ? AND status = ?",
                         (QUEUED, time.time(), "interrupted: the server was shut down; will resume", job["id"], worker,
                          RUNNING))
            conn.commit()
        raise
    except Exception as e:
        status = await asyncio.to_thread(_fail, job, f"{type(e).__name__}: {e}", worker)
        log = logger.error if status == FAILED else logger.warning
        log(f"analysis job {job['id']} ({job['kind']} for {job['claim_id']}) attempt {job['attempts']}/"
            f"{job['max_attempts']} failed -> {status}: {type(e).__name__}: {e}")
        return status
    finally:
        if hb:
            hb.cancel()
        _current_attempt.reset(token)


# ── worker loop ───────────────────────────────────────────────────────────────────────────
class Worker:
    def __init__(self, concurrency: int = None, poll_s: float = 5.0):
        self.concurrency = concurrency or _max_concurrent()
        self.poll_s = poll_s
        self.active: Dict[int, asyncio.Task] = {}
        self._main: Optional[asyncio.Task] = None
        self._stopping = False

    async def _loop(self):
        global _wakeup
        _wakeup = asyncio.Event()
        await asyncio.to_thread(recover_stale)
        last_recover = time.time()
        while not self._stopping:
            try:
                free = self.concurrency - len(self.active)
                if free > 0:
                    for job in await asyncio.to_thread(claim_jobs, free):
                        t = asyncio.create_task(run_job(job))
                        self.active[job["id"]] = t
                        t.add_done_callback(lambda _t, i=job["id"]: (self.active.pop(i, None), _wake()))
                if time.time() - last_recover > 60:
                    await asyncio.to_thread(recover_stale)
                    last_recover = time.time()
            except Exception as e:  # never let the loop die
                logger.error(f"analysis queue loop error: {type(e).__name__}: {e}")
            try:
                await asyncio.wait_for(_wakeup.wait(), timeout=self.poll_s)
            except asyncio.TimeoutError:
                pass
            _wakeup.clear()

    def start(self):
        if self._main is None:
            self._main = asyncio.create_task(self._loop())
            logger.info(f"analysis queue worker started ({self.concurrency} at a time, id {WORKER_ID})")

    async def stop(self):
        self._stopping = True
        _wake()
        tasks = list(self.active.values())
        for t in tasks:
            t.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        if self._main:
            self._main.cancel()
            await asyncio.gather(self._main, return_exceptions=True)


_worker: Optional[Worker] = None


def start_worker():
    global _worker
    if os.environ.get("ANALYSIS_WORKER_ENABLED", "true").lower() in ("0", "false", "no"):
        logger.info("analysis queue worker disabled (ANALYSIS_WORKER_ENABLED=false)")
        return
    _worker = Worker()
    _worker.start()


async def stop_worker():
    if _worker:
        await _worker.stop()


# ── read side for analysts ────────────────────────────────────────────────────────────────
def _iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat() if ts else None


def _public(r: dict) -> dict:
    return {
        "job_id": r["id"], "claim_id": r["claim_id"], "kind": r["kind"], "status": r["status"],
        "attempts": r["attempts"], "max_attempts": r["max_attempts"], "last_error": r.get("last_error"),
        "created_at": _iso(r.get("created_at")), "started_at": _iso(r.get("started_at")),
        "finished_at": _iso(r.get("finished_at")),
        "next_attempt_at": _iso(r.get("next_run_at")) if r["status"] == QUEUED else None,
    }


def list_jobs(status: Optional[str] = None, limit: int = 100) -> List[dict]:
    q, args = "SELECT * FROM analysis_jobs", []
    if status:
        q += " WHERE status = ?"
        args.append(status)
    q += " ORDER BY id DESC LIMIT ?"
    args.append(limit)
    with db_manager.get_connection() as conn:
        return [_public(dict(r)) for r in conn.execute(q, args).fetchall()]


def _unanalysed_where(conn) -> str:
    """Submitted claims (they have photos or a cost -- a claim created but never submitted has neither) with no
    analysis result, not deliberately deferred, older than the grace period, and no job waiting or running."""
    cols = {r[1] for r in conn.execute("PRAGMA table_info(claims)")}
    deferred = "AND COALESCE(c.analysis_deferred, 0) = 0" if "analysis_deferred" in cols else ""
    return (f"(c.analysis_result IS NULL OR c.analysis_result IN ('', '{{}}')) {deferred} "
            f"AND (COALESCE(c.estimated_cost, 0) > 0 OR EXISTS (SELECT 1 FROM claim_photo_files p "
            f"WHERE p.claim_id = c.claim_id AND p.party = 'member')) "
            f"AND c.created_at < ? AND NOT EXISTS (SELECT 1 FROM analysis_jobs j WHERE j.claim_id = c.claim_id "
            f"AND j.status IN ('queued', 'running'))")


def _cutoff(older_than_s: int) -> str:
    return datetime.utcfromtimestamp(time.time() - older_than_s).strftime("%Y-%m-%d %H:%M:%S")


def unanalysed_claims(older_than_s: int = 15 * 60, limit: int = 100) -> List[dict]:
    with db_manager.get_connection() as conn:
        rows = conn.execute(f"SELECT c.claim_id, c.member_id, c.created_at FROM claims c WHERE {_unanalysed_where(conn)} "
                            f"ORDER BY c.created_at DESC LIMIT ?", (_cutoff(older_than_s), limit)).fetchall()
    return [dict(r) for r in rows]


def unanalysed_count(older_than_s: int = 15 * 60) -> int:
    with db_manager.get_connection() as conn:
        return conn.execute(f"SELECT COUNT(*) FROM claims c WHERE {_unanalysed_where(conn)}",
                            (_cutoff(older_than_s),)).fetchone()[0]


def summary() -> dict:
    with db_manager.get_connection() as conn:
        counts = {r[0]: r[1] for r in conn.execute("SELECT status, COUNT(*) FROM analysis_jobs GROUP BY status")}
        oldest = conn.execute("SELECT MIN(created_at) FROM analysis_jobs WHERE status = ?", (QUEUED,)).fetchone()[0]
    return {
        "queued": counts.get(QUEUED, 0), "running": counts.get(RUNNING, 0), "failed": counts.get(FAILED, 0),
        "done": counts.get(DONE, 0), "oldest_queued_at": _iso(oldest),
        "failed_jobs": list_jobs(FAILED, 50),
        "unanalysed_claims": unanalysed_claims(),
        "unanalysed_total": unanalysed_count(),
        "max_concurrent": _worker.concurrency if _worker else _max_concurrent(),
    }


def claim_status(claim_id: str) -> dict:
    with db_manager.get_connection() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM analysis_jobs WHERE claim_id = ? ORDER BY id DESC LIMIT 10",
                                              (claim_id,)).fetchall()]
    active = next((r for r in rows if r["status"] in (QUEUED, RUNNING)), None)
    latest = rows[0] if rows else None
    state = (active or latest or {}).get("status") or ("done" if _claim_has_analysis(claim_id) else "none")
    return {"claim_id": claim_id, "state": state, "jobs": [_public(r) for r in rows]}


def retry(job_id: int, by: Optional[str] = None) -> dict:
    """Put a failed job back in the queue with a fresh set of attempts."""
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT * FROM analysis_jobs WHERE id = ?", (job_id,)).fetchone()
        if not row:
            raise LookupError("job not found")
        if row["status"] != FAILED:
            raise ValueError(f"only failed jobs can be retried (this one is {row['status']})")
        conn.execute("UPDATE analysis_jobs SET status = ?, attempts = 0, next_run_at = ?, enqueued_by = ? "
                     "WHERE id = ? AND status = ?", (QUEUED, time.time(), by, job_id, FAILED))
        conn.commit()
    _wake()
    return _public(_job_row(job_id))


def _job_row(job_id: int) -> dict:
    with db_manager.get_connection() as conn:
        return dict(conn.execute("SELECT * FROM analysis_jobs WHERE id = ?", (job_id,)).fetchone())
