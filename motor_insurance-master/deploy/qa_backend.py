"""
QA backend for the frontend (Phase 2b): the REAL FastAPI app on a THROWAWAY database in a temp dir.

    python deploy/qa_backend.py [port]        (default 8765; run it from anywhere)

  * AUTH_ENFORCEMENT=enforce, accounts created by the repo's own seed_auth_users.py (shared password below)
  * a few members/assessors/shops/claims/assignments seeded so every portal has something to show
  * heavy ML libraries are stubbed (same trick as the test harness): auth, ownership, uploads, CORS etc. are all real;
    AI analysis of new claims is NOT (so don't judge fraud scores from this server)
  * short timers so QA is quick: 60 s access tokens, lock after 3 wrong passwords, 40/min sign-in bucket
Writes deploy/qa_state.json (ids the live/browser tests need). It never touches your real claims_database.db.

Special accounts:  ANLQA (analyst, temporary password Temp-Pass-0001 -> forced change), MEMLOCK (member, for lockout),
                   ANLKILL (analyst, for "admin ends a session").
Everyone else (MEM001.., ANL001, ASS00x, SIU001, ADMIN001, RS001.., ACT001..) uses the shared password.
"""
import io
import json
import os
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent          # deploy/
ROOT = HERE.parent                              # backend directory
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
QA_SHARED_PW = "Demo-Pass-1234"   # shared by every seeded account on a DISPOSABLE local database; never used anywhere real

tmp = Path(tempfile.mkdtemp(prefix="om_qa_"))
os.chdir(tmp)                                    # the app opens ./claims_database.db: this one is disposable
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "tests"))

os.environ.update({
    "AUTH_ENFORCEMENT": "enforce",
    "AUTH_JWT_SECRET": "qa-secret-qa-secret-qa-secret-qa-secret-0123456789",
    "AUTH_BCRYPT_ROUNDS": "4",
    "AUTH_ACCESS_TTL_MIN": "1",                  # real expiry after 60 s, for the token-expiry checks
    "AUTH_MAX_FAILED_ATTEMPTS": "3",             # quick lockout demo
    "AUTH_LOCKOUT_MIN": "15",
    "ALLOWED_HOSTS": "127.0.0.1,localhost",
    "CORS_ALLOW_ORIGINS": "http://127.0.0.1:4173,http://localhost:4173,http://127.0.0.1:5173,http://localhost:5173",
    "RATE_LIMIT_LOOKUP": "40/minute",            # the 429 check hammers /auth/login until it trips
    "RATE_LIMIT_DEFAULT": "2000/minute",
    "XEAI_GATEWAY_API_KEY": "qa-not-real",
})

import api_harness  # noqa: E402
api_harness._stub_missing()

import main  # noqa: E402  (creates the schema in the throwaway DB)
import migrate  # noqa: E402
from database import db_manager  # noqa: E402

conn = migrate.get_conn()
db_manager.create_lifecycle_tables(conn)         # the app's own DDL for assessor/assignment tables (migrate.py's copy is stale)
migrate.create_tables(conn)
for col in ("inspection_location TEXT", "return_reason TEXT"):   # columns production has from later ad-hoc migrations
    try:
        conn.execute(f"ALTER TABLE claim_assignments ADD COLUMN {col}")
    except Exception:
        pass
migrate.seed_members(conn)
migrate.seed_policies(conn)
migrate.seed_assessors(conn)
migrate.seed_repair_shops(conn)
# migrate.seed_claims is stale against the current schema (it inserts a column that no longer exists): seed claims directly.
mem_ids = [r[0] for r in conn.execute("SELECT member_id FROM members ORDER BY member_id")]
ass_ids = [r[0] for r in conn.execute("SELECT assessor_id FROM assessors ORDER BY assessor_id")]
n = 0
for mid in mem_ids:
    for _ in range(2):
        n += 1
        cid = f"CLM-QA-{n:03d}"
        conn.execute("INSERT INTO claims (claim_id, narrative, estimated_cost, location, accident_time, fraud_risk_score, risk_level, processing_time_ms, analysis_result, member_id) "
                     "VALUES (?,?,?,?,?,?,?,?,?,?)", (cid, "Rear-ended at Thika Road", 150000 + n, "Thika Road, Nairobi", "2026-10-01", 20, "low", 100, "{}", mid))
        conn.execute("INSERT INTO claim_assignments (assignment_id, claim_id, assessor_id, assigned_at, status) VALUES (?,?,?,?,?)",
                     (f"ASG-QA-{n:03d}", cid, ass_ids[n % len(ass_ids)], "2026-10-02", "pending"))
conn.commit()
conn.close()

import auth  # noqa: E402
import seed_auth_users  # noqa: E402

created = seed_auth_users.run(QA_SHARED_PW)
auth.create_user("analyst", "ANLQA", "Temp-Pass-0001", "QA Forced Change", must_change=True)
auth.create_user("member", "MEMLOCK", QA_SHARED_PW, "QA Lockout Target")
auth.create_user("analyst", "ANLKILL", QA_SHARED_PW, "QA Session Kill Target")

# real JPEGs as evidence: one on a claim owned by MEM001, one on someone else's claim
from PIL import Image  # noqa: E402
buf = io.BytesIO()
Image.new("RGB", (64, 48), (180, 40, 40)).save(buf, "JPEG")
with db_manager.get_connection() as c:
    rows = c.execute("SELECT claim_id, member_id FROM claims ORDER BY claim_id").fetchall()
    assign = {r["claim_id"]: r["assessor_id"] for r in c.execute("SELECT claim_id, assessor_id FROM claim_assignments")}
mine = next(r for r in rows if r["member_id"] == "MEM001")
other = next(r for r in rows if r["member_id"] != "MEM001")
pid = db_manager.store_photo_file(claim_id=mine["claim_id"], filename="front.jpg", party="member", file_data=buf.getvalue(), content_type="image/jpeg")
opid = db_manager.store_photo_file(claim_id=other["claim_id"], filename="other.jpg", party="member", file_data=buf.getvalue(), content_type="image/jpeg")
state = {
    "api": f"http://127.0.0.1:{PORT}", "password": QA_SHARED_PW, "tmp": str(tmp),
    "member": "MEM001", "other_member": other["member_id"],
    "my_claim": mine["claim_id"], "other_claim": other["claim_id"],
    "my_assessor": assign.get(mine["claim_id"]), "other_claim_assessor": assign.get(other["claim_id"]),
    "photo": {"id": pid, "public_id": db_manager.public_id_of("claim_photo_files", pid)},
    "other_photo": {"id": opid, "public_id": db_manager.public_id_of("claim_photo_files", opid)},
    "accounts": sorted({(r, i) for r, i, _, _ in created}),
}
(HERE / "qa_state.json").write_text(json.dumps(state, indent=2), encoding="utf-8")
print("QA backend ready", json.dumps({k: state[k] for k in ("api", "member", "my_claim", "my_assessor")}), flush=True)

import uvicorn  # noqa: E402
uvicorn.run(main.app, host="127.0.0.1", port=PORT, log_level="warning")
