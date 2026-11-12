"""
Claims reserving: storage layer.

Additive only -- every table here is new (CREATE TABLE IF NOT EXISTS) and the only change to an existing table is
one new nullable column, claims.line_of_business. Money is stored as INTEGER minor units (cents of the claim
currency), never floats. Ledger tables (reserve_event, claim_payment) are append-only: nothing in this package
updates or deletes a row in them.
"""
import json
import logging
import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Dict, Iterator, List, Optional

from database import db_manager, open_sqlite

logger = logging.getLogger(__name__)

CURRENCY = "KES"
MINOR = 100  # 1 KES = 100 cents

COVERAGES = ("OWN_DAMAGE", "THIRD_PARTY_PROPERTY", "BODILY_INJURY")
RESERVE_TYPES = ("CASE", "IBNR")

REASON_CODES = {
    "INITIAL_SUGGESTED": "Initial reserve suggested from similar closed claims",
    "INITIAL_ADJUSTER": "Initial reserve set by adjuster at registration",
    "NEW_INFORMATION": "New information received",
    "ASSESSOR_REPORT": "Assessor report received",
    "REPAIR_ESTIMATE": "Repair estimate updated",
    "TOTAL_LOSS": "Vehicle assessed as a total loss",
    "PAYMENT_MADE": "Reserve revised after a payment",
    "LIABILITY_CHANGE": "Liability position changed",
    "INJURY_STAGE_CHANGE": "Injury case moved to a new stage",
    "PERIODIC_REVIEW": "Periodic review",
    "SETTLEMENT": "Settlement agreed",
    "CLOSURE": "Claim closed",
    "CORRECTION": "Correction of an earlier entry",
}

# Defaults live in reserving_config so they can be edited (by the reserving role) without a deploy.
DEFAULT_CONFIG: Dict[str, Any] = {
    "default_initial_reserve_minor": {"OWN_DAMAGE": 150_000_00, "THIRD_PARTY_PROPERTY": 80_000_00, "BODILY_INJURY": 250_000_00},
    "bi_review_days": 90,
    "total_loss_threshold_pct": 70,
    "garage_rate_per_hour_minor": 2_500_00,
    "payment_pattern": {   # share of the reserve paid in each month after today (index 0 = next month); editable
        "OWN_DAMAGE": [0.45, 0.30, 0.15, 0.06, 0.03, 0.01],
        "THIRD_PARTY_PROPERTY": [0.20, 0.20, 0.18, 0.14, 0.10, 0.08, 0.05, 0.03, 0.02],
        "BODILY_INJURY": [0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.09, 0.09, 0.08, 0.08, 0.07, 0.07, 0.06],
    },
    "default_elr": {"OWN_DAMAGE": 0.46, "THIRD_PARTY_PROPERTY": 0.09, "BODILY_INJURY": 0.13},
    "assumed_inflation_annual": {"PARTS_LABOUR": 0.06, "INJURY_MEDICAL": 0.04},
    "drift_n_full": 60,
    "tail_factor": 1.0,
    "injury_rules": {   # jurisdiction rules -- configuration, not code. Empty caps mean "no cap configured".
        "general_damages_cap_minor": None,
        "tariff_note": "No statutory tariff configured. Enter jurisdiction tariffs here before relying on valuations.",
        "contributory_negligence_applies": True,
    },
}


_db_path_override: Optional[str] = None


def set_db_path(path: Optional[str]) -> None:
    """Tests point the reserving tables at a throwaway database."""
    global _db_path_override
    _db_path_override = path


@contextmanager
def connect() -> Iterator[sqlite3.Connection]:
    path = _db_path_override or db_manager.db_path
    conn = open_sqlite(path)
    conn.row_factory = sqlite3.Row
    try:
        yield conn
    finally:
        conn.close()


def now_iso() -> str:
    return datetime.utcnow().strftime("%Y-%m-%d %H:%M:%S")


def to_minor(amount) -> int:
    """KES (number or numeric text) -> integer cents, via Decimal so 0.1 + 0.2 style float noise never reaches the ledger."""
    from decimal import Decimal, ROUND_HALF_UP
    return int((Decimal(str(amount)) * MINOR).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def from_minor(minor: Optional[int]) -> float:
    return round((minor or 0) / MINOR, 2)


def month_of(date_text: Optional[str]) -> Optional[str]:
    m = re.match(r"(\d{4})-(\d{2})", date_text or "")
    return f"{m.group(1)}-{m.group(2)}" if m else None


# ── schema ─────────────────────────────────────────────────────────────────
def init_ledger(conn: sqlite3.Connection) -> None:
    c = conn.cursor()
    c.executescript("""
    CREATE TABLE IF NOT EXISTS reserve_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        claim_id TEXT NOT NULL,
        line_of_business TEXT NOT NULL DEFAULT 'motor',
        coverage TEXT NOT NULL,
        reserve_type TEXT NOT NULL DEFAULT 'CASE',
        amount_minor INTEGER NOT NULL,
        set_by TEXT NOT NULL,
        reason_code TEXT NOT NULL,
        note TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_reserve_event_claim ON reserve_event(claim_id, coverage, id);

    CREATE TABLE IF NOT EXISTS claim_payment (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        claim_id TEXT NOT NULL,
        line_of_business TEXT NOT NULL DEFAULT 'motor',
        coverage TEXT NOT NULL,
        amount_minor INTEGER NOT NULL,
        payee TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'PAYMENT',          -- PAYMENT | INTERIM | FINAL
        paid_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        recorded_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_claim_payment_claim ON claim_payment(claim_id, coverage);

    -- One row per reserved claim: what the reserving reports group by. Not a ledger (status can change).
    CREATE TABLE IF NOT EXISTS claim_reserving_meta (
        claim_id TEXT PRIMARY KEY,
        line_of_business TEXT NOT NULL DEFAULT 'motor',
        accident_month TEXT,
        vehicle_class TEXT,
        region TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN',           -- OPEN | CLOSED
        market_value_minor INTEGER,
        is_sample INTEGER NOT NULL DEFAULT 0,
        initial_confirmed_by TEXT,
        initial_confirmed_at TIMESTAMP,
        registered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reserving_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_by TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reserving_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        old_value TEXT,
        new_value TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS reserving_users (
        user_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'actuary',
        active INTEGER NOT NULL DEFAULT 1
    );
    """)
    # additive, nullable: domestic/marine rows simply keep whatever the back-fill assigns them
    try:
        c.execute("ALTER TABLE claims ADD COLUMN line_of_business TEXT")
    except sqlite3.OperationalError:
        pass
    for uid, name in (("ACT001", "Naomi Chebet"), ("ACT002", "Peter Mutiso")):
        c.execute("INSERT OR IGNORE INTO reserving_users (user_id, name, role) VALUES (?,?, 'actuary')", (uid, name))
    for key, value in DEFAULT_CONFIG.items():
        c.execute("INSERT OR IGNORE INTO reserving_config (key, value, updated_by) VALUES (?,?, 'system')", (key, json.dumps(value)))
    conn.commit()


def backfill_line_of_business(conn: sqlite3.Connection) -> int:
    """Derives claims.line_of_business from the claim's policy for rows that don't have it yet."""
    try:
        cur = conn.execute("""
            UPDATE claims SET line_of_business = COALESCE(
                (SELECT p.policy_type FROM policies p WHERE p.policy_id = claims.policy_id), 'motor')
            WHERE line_of_business IS NULL""")
        conn.commit()
        return cur.rowcount
    except sqlite3.OperationalError as e:
        logger.warning(f"line_of_business back-fill skipped: {e}")
        return 0


def get_config(conn: sqlite3.Connection, key: str) -> Any:
    row = conn.execute("SELECT value FROM reserving_config WHERE key = ?", (key,)).fetchone()
    if row:
        return json.loads(row["value"])
    return DEFAULT_CONFIG.get(key)


def set_config(conn: sqlite3.Connection, key: str, value: Any, user_id: str) -> None:
    old = get_config(conn, key)
    conn.execute(
        "INSERT INTO reserving_config (key, value, updated_by, updated_at) VALUES (?,?,?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at",
        (key, json.dumps(value), user_id, now_iso()),
    )
    audit(conn, user_id, "CONFIG_CHANGE", key, old, value)
    conn.commit()


def audit(conn: sqlite3.Connection, user_id: str, action: str, target: Optional[str], old: Any, new: Any) -> None:
    conn.execute(
        "INSERT INTO reserving_audit (user_id, action, target, old_value, new_value) VALUES (?,?,?,?,?)",
        (user_id, action, target, json.dumps(old, default=str), json.dumps(new, default=str)),
    )


def init_reserving() -> None:
    """Creates every reserving table. Safe to call on every start-up."""
    with connect() as conn:
        init_ledger(conn)
        try:
            import reserving_parts
            reserving_parts.init_parts(conn)
            reserving_parts.seed_reference_parts(conn)
        except ImportError:
            pass
        try:
            import reserving_injury
            reserving_injury.init_injury(conn)
        except ImportError:
            pass
        try:
            import reserving_actuarial
            reserving_actuarial.init_actuarial(conn)
        except ImportError:
            pass
        backfill_line_of_business(conn)
