"""
Actuarial reserving for motor: development triangles per coverage and three ultimate-loss methods side by side
(chain ladder, expected loss ratio, Bornhuetter-Ferguson), plus the selection of a method per accident period.

The arithmetic is in reserving_calc.py (pure, unit-tested). This module only gathers the data from the ledger and the
premium table, calls those functions, and records who selected what and when.
"""
import random
import sqlite3
from typing import Dict, List, Optional, Tuple

import reserving_calc as calc
import reserving_db as rdb
from reserving_db import COVERAGES, audit, now_iso

METHODS = ("CHAIN_LADDER", "EXPECTED_LOSS_RATIO", "BORNHUETTER_FERGUSON")
RECENT_DEV_MONTHS = 12      # periods younger than this default to BF; older ones to chain ladder
COVERAGE_INFLATION_KIND = {"OWN_DAMAGE": "PARTS_LABOUR", "THIRD_PARTY_PROPERTY": "PARTS_LABOUR", "BODILY_INJURY": "INJURY_MEDICAL"}


def init_actuarial(conn: sqlite3.Connection) -> None:
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS earned_premium (
        month TEXT NOT NULL,
        vehicle_class TEXT NOT NULL DEFAULT 'all',
        region TEXT NOT NULL DEFAULT 'all',
        amount_minor INTEGER NOT NULL,
        is_sample INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (month, vehicle_class, region)
    );
    CREATE TABLE IF NOT EXISTS elr_assumption (
        accident_period TEXT NOT NULL,
        coverage TEXT NOT NULL,
        elr REAL NOT NULL,
        set_by TEXT NOT NULL,
        set_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (accident_period, coverage)
    );
    CREATE TABLE IF NOT EXISTS method_selection (
        accident_period TEXT NOT NULL,
        coverage TEXT NOT NULL,
        method TEXT NOT NULL,
        selected_by TEXT NOT NULL,
        selected_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (accident_period, coverage)
    );
    CREATE TABLE IF NOT EXISTS inflation_index (
        kind TEXT NOT NULL,                  -- PARTS_LABOUR | INJURY_MEDICAL
        month TEXT NOT NULL,
        index_value REAL NOT NULL,
        set_by TEXT,
        is_sample INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (kind, month)
    );
    CREATE TABLE IF NOT EXISTS reserve_snapshot (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        as_of TEXT NOT NULL,
        coverage TEXT NOT NULL,
        accident_period TEXT NOT NULL,
        method TEXT NOT NULL,
        paid_minor INTEGER NOT NULL,
        incurred_minor INTEGER NOT NULL,
        ultimate_minor INTEGER NOT NULL,
        reserve_minor INTEGER NOT NULL,
        ibnr_minor INTEGER NOT NULL,
        taken_by TEXT,
        taken_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    """)
    conn.commit()


# ── data gathering ─────────────────────────────────────────────────────────
def last_complete_month() -> str:
    from reserving_reports import current_month
    return calc.add_months(current_month(), -1)


def accident_months(conn: sqlite3.Connection, as_of: str) -> List[str]:
    rows = conn.execute("SELECT DISTINCT accident_month FROM claim_reserving_meta WHERE line_of_business = 'motor' AND accident_month IS NOT NULL "
                        "AND accident_month <= ? ORDER BY accident_month", (as_of,)).fetchall()
    return [r[0] for r in rows]


def paid_events(conn: sqlite3.Connection, coverage: str, as_of: str, restate=None) -> List[Tuple[str, str, float]]:
    """(accident_month, payment_month, amount) with amounts in minor units, optionally restated to current money."""
    rows = conn.execute(
        "SELECT m.accident_month AS acc, substr(p.paid_at,1,7) AS pm, p.amount_minor AS amt FROM claim_payment p "
        "JOIN claim_reserving_meta m ON m.claim_id = p.claim_id WHERE p.coverage = ? AND m.line_of_business = 'motor' "
        "AND m.accident_month IS NOT NULL AND substr(p.paid_at,1,7) <= ?", (coverage, as_of)).fetchall()
    out = []
    for r in rows:
        amt = float(r["amt"])
        if restate:
            amt = restate(amt, r["pm"])
        out.append((r["acc"], r["pm"], amt))
    return out


def incurred_events(conn: sqlite3.Connection, coverage: str, as_of: str, restate=None) -> List[Tuple[str, str, float]]:
    """Monthly increments of incurred = max(case reserve, paid) at each month-end, per claim, so the cumulative sum over
    development months is the incurred triangle. Reserve changes and payments both move it."""
    metas = conn.execute("SELECT claim_id, accident_month FROM claim_reserving_meta WHERE line_of_business = 'motor' AND accident_month IS NOT NULL "
                         "AND accident_month <= ?", (as_of,)).fetchall()
    pays: Dict[str, List[Tuple[str, int]]] = {}
    for r in conn.execute("SELECT claim_id, substr(paid_at,1,7) pm, amount_minor FROM claim_payment WHERE coverage = ?", (coverage,)):
        pays.setdefault(r["claim_id"], []).append((r["pm"], r["amount_minor"]))
    resv: Dict[str, List[Tuple[str, int]]] = {}
    for r in conn.execute("SELECT claim_id, substr(created_at,1,7) cm, amount_minor FROM reserve_event WHERE coverage = ? AND reserve_type = 'CASE' ORDER BY id", (coverage,)):
        resv.setdefault(r["claim_id"], []).append((r["cm"], r["amount_minor"]))
    out: List[Tuple[str, str, float]] = []
    for m in metas:
        cid, acc = m["claim_id"], m["accident_month"]
        if cid not in resv and cid not in pays:
            continue
        prev = 0.0
        for month in calc.month_range(acc, as_of):
            paid = sum(a for pm, a in pays.get(cid, []) if pm <= month)
            reserve = None
            for cm, a in resv.get(cid, []):
                if cm <= month:
                    reserve = a
            inc = float(max(reserve, paid)) if reserve is not None else float(paid)
            if restate:
                inc = restate(inc, month)
            if inc != prev:
                out.append((acc, month, inc - prev))
            prev = inc
    return out


def premium_by_month(conn: sqlite3.Connection) -> Dict[str, int]:
    return {r["month"]: r["s"] for r in conn.execute("SELECT month, SUM(amount_minor) s FROM earned_premium GROUP BY month")}


# ── configuration lookups ──────────────────────────────────────────────────
def selections(conn: sqlite3.Connection, coverage: str) -> Dict[str, Dict]:
    return {r["accident_period"]: dict(r) for r in conn.execute("SELECT * FROM method_selection WHERE coverage = ?", (coverage,))}


def stored_elrs(conn: sqlite3.Connection, coverage: str) -> Dict[str, Dict]:
    return {r["accident_period"]: dict(r) for r in conn.execute("SELECT * FROM elr_assumption WHERE coverage = ?", (coverage,))}


# ── the analysis ───────────────────────────────────────────────────────────
def analyse_coverage(conn: sqlite3.Connection, coverage: str, as_of: Optional[str] = None, restate=None) -> Dict:
    """Side-by-side methods for every accident period of one coverage, as at `as_of` (the last complete month)."""
    as_of = as_of or last_complete_month()
    origins = accident_months(conn, as_of)
    if not origins:
        return {"coverage": coverage, "as_of": as_of, "periods": [], "paid_factors": [], "paid_cdf": [], "incurred_factors": []}
    max_dev = calc.months_between(origins[0], as_of)
    paid_tri = calc.build_cumulative_triangle(paid_events(conn, coverage, as_of, restate), origins, as_of, max_dev)
    inc_tri = calc.build_cumulative_triangle(incurred_events(conn, coverage, as_of, restate), origins, as_of, max_dev)
    tail = float(rdb.get_config(conn, "tail_factor") or 1.0)
    cl_paid = calc.chain_ladder(paid_tri, tail)
    cl_inc = calc.chain_ladder(inc_tri, tail)
    premiums = premium_by_month(conn)
    fallback_elr = float((rdb.get_config(conn, "default_elr") or {}).get(coverage, 0.0))
    elr_store = stored_elrs(conn, coverage)
    chosen = selections(conn, coverage)

    periods = []
    prior_lrs: List[float] = []
    for o in origins:
        paid_dev, paid = cl_paid["rows"].get(o, {}).get("dev", 0), cl_paid["rows"].get(o, {}).get("latest", 0.0)
        incurred = cl_inc["rows"].get(o, {}).get("latest", 0.0)
        cdf = cl_paid["rows"].get(o, {}).get("cdf", tail)
        ep = float(premiums.get(o, 0))
        cl_ult = cl_paid["rows"].get(o, {}).get("ultimate", paid)
        if o in elr_store:
            elr, elr_src = elr_store[o]["elr"], f"set by {elr_store[o]['set_by']}"
        else:
            elr, elr_src = calc.default_elr(prior_lrs, fallback_elr), ("average of prior ultimate loss ratios" if prior_lrs else "configured default")
        elr_ult = calc.elr_ultimate(ep, elr) if ep else 0.0
        bf_ult = calc.bf_ultimate(paid, ep, elr, cdf) if ep else cl_ult
        sel = chosen.get(o)
        age = calc.months_between(o, as_of)
        method = sel["method"] if sel else ("BORNHUETTER_FERGUSON" if age < RECENT_DEV_MONTHS else "CHAIN_LADDER")
        ult = {"CHAIN_LADDER": cl_ult, "EXPECTED_LOSS_RATIO": elr_ult, "BORNHUETTER_FERGUSON": bf_ult}[method]
        if method != "CHAIN_LADDER" and not ep:
            method, ult = "CHAIN_LADDER", cl_ult           # no premium to base an ELR/BF estimate on
        if ep:
            prior_lrs.append(ult / ep)
        periods.append({
            "accident_period": o, "age_months": age, "earned_premium_minor": int(ep), "paid_minor": int(round(paid)),
            "incurred_minor": int(round(incurred)), "case_outstanding_minor": int(round(max(0.0, incurred - paid))), "cdf": cdf, "elr": elr, "elr_source": elr_src,
            "chain_ladder_ultimate_minor": int(round(cl_ult)), "elr_ultimate_minor": int(round(elr_ult)), "bf_ultimate_minor": int(round(bf_ult)),
            "selected_method": method, "selection_is_default": sel is None, "selected_by": sel["selected_by"] if sel else None,
            "selected_at": sel["selected_at"] if sel else None, "selected_ultimate_minor": int(round(ult)),
            "reserve_minor": int(round(ult - paid)), "ibnr_minor": int(round(calc.ibnr(ult, incurred))),
            "ultimate_loss_ratio": (ult / ep) if ep else None,
        })
    return {"coverage": coverage, "as_of": as_of, "periods": periods, "paid_factors": cl_paid["factors"], "paid_cdf": cl_paid["cdf"],
            "incurred_factors": cl_inc["factors"], "tail_factor": tail,
            "totals": {k: sum(p[k] for p in periods) for k in ("paid_minor", "incurred_minor", "selected_ultimate_minor", "reserve_minor", "ibnr_minor")}}


def triangle_view(conn: sqlite3.Connection, coverage: str, kind: str = "paid", as_of: Optional[str] = None, restate=None) -> Dict:
    as_of = as_of or last_complete_month()
    origins = accident_months(conn, as_of)
    if not origins:
        return {"coverage": coverage, "kind": kind, "as_of": as_of, "origins": [], "cumulative": {}, "factors": [], "cdf": []}
    max_dev = calc.months_between(origins[0], as_of)
    events = paid_events(conn, coverage, as_of, restate) if kind == "paid" else incurred_events(conn, coverage, as_of, restate)
    tri = calc.build_cumulative_triangle(events, origins, as_of, max_dev)
    factors = calc.age_to_age_factors(tri)
    return {"coverage": coverage, "kind": kind, "as_of": as_of, "origins": origins, "max_dev": max_dev,
            "cumulative": {o: [None if v is None else int(round(v)) for v in row] for o, row in tri.items()},
            "factors": factors, "cdf": calc.cumulative_development_factors(factors, float(rdb.get_config(conn, "tail_factor") or 1.0))}


# ── recording choices (reserving role only -- the route enforces that) ─────
def select_method(conn: sqlite3.Connection, accident_period: str, coverage: str, method: str, user_id: str) -> None:
    if method not in METHODS:
        raise ValueError(f"method must be one of {', '.join(METHODS)}")
    if coverage not in COVERAGES:
        raise ValueError("unknown coverage")
    old = conn.execute("SELECT method FROM method_selection WHERE accident_period = ? AND coverage = ?", (accident_period, coverage)).fetchone()
    conn.execute("INSERT INTO method_selection (accident_period, coverage, method, selected_by, selected_at) VALUES (?,?,?,?,?) "
                 "ON CONFLICT(accident_period, coverage) DO UPDATE SET method=excluded.method, selected_by=excluded.selected_by, selected_at=excluded.selected_at",
                 (accident_period, coverage, method, user_id, now_iso()))
    audit(conn, user_id, "METHOD_SELECTED", f"{coverage}/{accident_period}", old["method"] if old else None, method)
    conn.commit()


def set_elr(conn: sqlite3.Connection, accident_period: str, coverage: str, elr: float, user_id: str) -> None:
    if not (0 < elr < 5):
        raise ValueError("ELR must be a ratio such as 0.65")
    old = conn.execute("SELECT elr FROM elr_assumption WHERE accident_period = ? AND coverage = ?", (accident_period, coverage)).fetchone()
    conn.execute("INSERT INTO elr_assumption (accident_period, coverage, elr, set_by, set_at) VALUES (?,?,?,?,?) "
                 "ON CONFLICT(accident_period, coverage) DO UPDATE SET elr=excluded.elr, set_by=excluded.set_by, set_at=excluded.set_at",
                 (accident_period, coverage, elr, user_id, now_iso()))
    audit(conn, user_id, "ELR_SET", f"{coverage}/{accident_period}", old["elr"] if old else None, elr)
    conn.commit()


def import_premium(conn: sqlite3.Connection, csv_text: str, user_id: str) -> int:
    """CSV columns: month,vehicle_class,region,earned_premium (KES). vehicle_class/region may be blank (= 'all')."""
    import csv
    import io
    n = 0
    for r in csv.DictReader(io.StringIO(csv_text.strip())):
        month = (r.get("month") or "").strip()
        if not __import__("re").fullmatch(r"\d{4}-\d{2}", month):
            raise ValueError(f"Bad month '{month}' (use YYYY-MM)")
        conn.execute("INSERT OR REPLACE INTO earned_premium (month, vehicle_class, region, amount_minor, is_sample) VALUES (?,?,?,?,0)",
                     (month, (r.get("vehicle_class") or "all").strip() or "all", (r.get("region") or "all").strip() or "all", rdb.to_minor(r["earned_premium"])))
        n += 1
    audit(conn, user_id, "PREMIUM_IMPORT", None, None, {"rows": n})
    conn.commit()
    return n


# ── sample premium + inflation (called by reserving_seed) ──────────────────
def seed_premium_and_inflation(conn: sqlite3.Connection, counts_by_cell: Dict, accident_months: List[str], rng: random.Random) -> int:
    init_actuarial(conn)
    conn.execute("DELETE FROM earned_premium WHERE is_sample = 1")
    conn.execute("DELETE FROM inflation_index WHERE is_sample = 1")
    import reserving_seed as seed
    exp_ult = sum(seed.INCIDENCE[c] * seed.MEAN_COST[c] for c in COVERAGES)                 # expected cost per claim at base prices
    total_target = sum(seed.TARGET_LR.values())
    base_idx = calc.month_index(accident_months[0])
    rows = 0
    for (acc, vclass, region), n in counts_by_cell.items():
        infl = (1.06) ** ((calc.month_index(acc) - base_idx) / 12.0)
        prem = n * exp_ult * seed.CLASS_SEVERITY[vclass] * infl / total_target * rng.uniform(0.95, 1.05)
        conn.execute("INSERT OR REPLACE INTO earned_premium (month, vehicle_class, region, amount_minor, is_sample) VALUES (?,?,?,?,1)",
                     (acc, vclass, region, int(prem * rdb.MINOR)))
        rows += 1
    last = calc.add_months(calc.month_from_index(calc.month_index(accident_months[-1])), 2)
    for kind, rate in (("PARTS_LABOUR", 0.06), ("INJURY_MEDICAL", 0.04)):
        for m in calc.month_range(accident_months[0], last):
            idx = 100.0 * (1 + rate) ** ((calc.month_index(m) - base_idx) / 12.0) * rng.uniform(0.997, 1.003)
            conn.execute("INSERT OR REPLACE INTO inflation_index (kind, month, index_value, set_by, is_sample) VALUES (?,?,?,?,1)", (kind, m, round(idx, 3), "system"))
    conn.commit()
    return rows
