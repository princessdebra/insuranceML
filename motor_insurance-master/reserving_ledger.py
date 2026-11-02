"""
Line-of-business agnostic reserve + payment ledger operations.

Reserve semantics (as specified): a CASE reserve is the adjuster's current estimate of what the claim will cost in
total for that coverage, so   outstanding = max(0, latest case reserve - paid)   and   incurred = paid + outstanding.
Rows are only ever appended. A revision is a new reserve_event; nothing is updated or deleted.
"""
import sqlite3
from datetime import datetime, timedelta
from typing import Dict, List, Optional

import reserving_db as rdb
from reserving_db import COVERAGES, REASON_CODES, RESERVE_TYPES, audit, from_minor, now_iso


class LedgerError(ValueError):
    pass


def add_reserve(conn: sqlite3.Connection, *, claim_id: str, coverage: str, amount_minor: int, set_by: str,
                reason_code: str, note: Optional[str] = None, reserve_type: str = "CASE",
                line_of_business: str = "motor", allowed_coverages=COVERAGES, created_at: Optional[str] = None) -> int:
    if coverage not in allowed_coverages:
        raise LedgerError(f"Unknown coverage '{coverage}' for {line_of_business}")
    if reserve_type not in RESERVE_TYPES:
        raise LedgerError(f"Unknown reserve type '{reserve_type}'")
    if reason_code not in REASON_CODES:
        raise LedgerError(f"A valid reason code is required (got '{reason_code}')")
    if not isinstance(amount_minor, int) or amount_minor < 0:
        raise LedgerError("Reserve amount must be a non-negative integer number of minor units")
    cur = conn.execute(
        "INSERT INTO reserve_event (claim_id, line_of_business, coverage, reserve_type, amount_minor, set_by, reason_code, note, created_at) "
        "VALUES (?,?,?,?,?,?,?,?,?)",
        (claim_id, line_of_business, coverage, reserve_type, amount_minor, set_by, reason_code, note, created_at or now_iso()),
    )
    conn.commit()
    return cur.lastrowid


def add_payment(conn: sqlite3.Connection, *, claim_id: str, coverage: str, amount_minor: int, payee: str,
                recorded_by: str, kind: str = "PAYMENT", paid_at: Optional[str] = None,
                line_of_business: str = "motor", allowed_coverages=COVERAGES) -> int:
    if coverage not in allowed_coverages:
        raise LedgerError(f"Unknown coverage '{coverage}' for {line_of_business}")
    if not isinstance(amount_minor, int) or amount_minor <= 0:
        raise LedgerError("Payment amount must be a positive integer number of minor units")
    if not payee.strip():
        raise LedgerError("A payee is required")
    cur = conn.execute(
        "INSERT INTO claim_payment (claim_id, line_of_business, coverage, amount_minor, payee, kind, paid_at, recorded_by) VALUES (?,?,?,?,?,?,?,?)",
        (claim_id, line_of_business, coverage, amount_minor, payee.strip(), kind, paid_at or now_iso(), recorded_by),
    )
    conn.commit()
    return cur.lastrowid


def coverage_position(conn: sqlite3.Connection, claim_id: str, coverage: str) -> Dict:
    last = conn.execute(
        "SELECT * FROM reserve_event WHERE claim_id = ? AND coverage = ? AND reserve_type = 'CASE' ORDER BY id DESC LIMIT 1",
        (claim_id, coverage),
    ).fetchone()
    paid = conn.execute(
        "SELECT COALESCE(SUM(amount_minor), 0) s FROM claim_payment WHERE claim_id = ? AND coverage = ?", (claim_id, coverage)
    ).fetchone()["s"]
    reserve = last["amount_minor"] if last else 0
    outstanding = max(0, reserve - paid)
    return {
        "coverage": coverage,
        "case_reserve_minor": reserve,
        "paid_minor": paid,
        "outstanding_minor": outstanding,
        "incurred_minor": paid + outstanding,
        "over_paid": bool(last) and paid > reserve,
        "last_set_by": last["set_by"] if last else None,
        "last_reason": last["reason_code"] if last else None,
        "last_set_at": last["created_at"] if last else None,
        "has_reserve": last is not None,
    }


def reserve_history(conn: sqlite3.Connection, claim_id: str) -> List[Dict]:
    rows = conn.execute("SELECT * FROM reserve_event WHERE claim_id = ? ORDER BY id", (claim_id,)).fetchall()
    out, prev = [], {}
    for r in rows:
        d = dict(r)
        key = (r["coverage"], r["reserve_type"])
        d["previous_minor"] = prev.get(key)
        d["reason_text"] = REASON_CODES.get(r["reason_code"], r["reason_code"])
        prev[key] = r["amount_minor"]
        out.append(d)
    return out


def payments_for(conn: sqlite3.Connection, claim_id: str) -> List[Dict]:
    return [dict(r) for r in conn.execute("SELECT * FROM claim_payment WHERE claim_id = ? ORDER BY id", (claim_id,))]


def review_due(conn: sqlite3.Connection, claim_id: str, coverage: str, days: int, now: Optional[datetime] = None) -> Optional[Dict]:
    """True when an OPEN claim's reserve for `coverage` hasn't been revised for `days`."""
    meta = conn.execute("SELECT status FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone()
    if meta and meta["status"] == "CLOSED":
        return None
    last = conn.execute(
        "SELECT created_at FROM reserve_event WHERE claim_id = ? AND coverage = ? AND reserve_type = 'CASE' ORDER BY id DESC LIMIT 1",
        (claim_id, coverage),
    ).fetchone()
    if not last:
        return None
    when = datetime.strptime(last["created_at"][:19], "%Y-%m-%d %H:%M:%S")
    age = ((now or datetime.utcnow()) - when).days
    return {"coverage": coverage, "days_since_review": age, "due": age >= days}


def close_claim(conn: sqlite3.Connection, claim_id: str, set_by: str, line_of_business: str = "motor", allowed_coverages=COVERAGES) -> None:
    """Closing sets each coverage's case reserve to exactly what was paid (zero outstanding) -- as new events."""
    for cov in allowed_coverages:
        pos = coverage_position(conn, claim_id, cov)
        if pos["has_reserve"] and pos["case_reserve_minor"] != pos["paid_minor"]:
            add_reserve(conn, claim_id=claim_id, coverage=cov, amount_minor=pos["paid_minor"], set_by=set_by,
                        reason_code="CLOSURE", note="Claim closed", line_of_business=line_of_business, allowed_coverages=allowed_coverages)
    conn.execute("UPDATE claim_reserving_meta SET status = 'CLOSED' WHERE claim_id = ?", (claim_id,))
    conn.commit()
