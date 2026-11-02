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


# ══ step 6: inflation, monitoring, adequacy ════════════════════════════════
def index_table(conn: sqlite3.Connection, kind: str) -> Dict[str, float]:
    return {r["month"]: r["index_value"] for r in conn.execute("SELECT month, index_value FROM inflation_index WHERE kind = ? ORDER BY month", (kind,))}


def _index_at(table: Dict[str, float], month: str) -> Optional[float]:
    """The index for `month`, or the nearest earlier one (an index is a step function between publications)."""
    if month in table:
        return table[month]
    earlier = [m for m in table if m <= month]
    if earlier:
        return table[max(earlier)]
    return table[min(table)] if table else None


def build_restater(conn: sqlite3.Connection, coverage: str, as_of: Optional[str] = None):
    """Returns fn(amount, payment_month) that restates a historical amount into `as_of`'s money using the
    coverage's index (parts/labour for vehicle repairs, injury/medical for bodily injury); None if there is no index."""
    table = index_table(conn, COVERAGE_INFLATION_KIND[coverage])
    if not table:
        return None
    now_idx = _index_at(table, as_of or last_complete_month())

    def fn(amount: float, month: str) -> float:
        at = _index_at(table, month)
        if not at or not now_idx:
            return amount
        return calc.restate_to_current(amount, at, now_idx)
    return fn


def set_index(conn: sqlite3.Connection, kind: str, month: str, value: float, user_id: str) -> None:
    if kind not in ("PARTS_LABOUR", "INJURY_MEDICAL"):
        raise ValueError("kind must be PARTS_LABOUR or INJURY_MEDICAL")
    if value <= 0:
        raise ValueError("an index value must be positive")
    old = conn.execute("SELECT index_value FROM inflation_index WHERE kind = ? AND month = ?", (kind, month)).fetchone()
    conn.execute("INSERT INTO inflation_index (kind, month, index_value, set_by, is_sample) VALUES (?,?,?,?,0) "
                 "ON CONFLICT(kind, month) DO UPDATE SET index_value=excluded.index_value, set_by=excluded.set_by, is_sample=0", (kind, month, value, user_id))
    audit(conn, user_id, "INFLATION_INDEX_SET", f"{kind}/{month}", old["index_value"] if old else None, value)
    conn.commit()


def monitoring(conn: sqlite3.Connection, as_of: Optional[str] = None) -> Dict:
    """Loss ratios by accident month and by segment (vehicle class, region), with drift flags.

    Ratio shown = incurred / earned premium. Flags are raised on the *developed* ratio (incurred scaled to the selected
    ultimate for its accident month and coverage), because the latest months are immature and would otherwise always
    look better than they are. Credibility weighting stops small units from raising noisy alarms."""
    as_of = as_of or last_complete_month()
    n_full = float(rdb.get_config(conn, "drift_n_full") or 60)
    analyses = {cov: analyse_coverage(conn, cov, as_of, build_restater(conn, cov, as_of)) for cov in COVERAGES}
    dev_factor: Dict[Tuple[str, str], float] = {}
    for cov, a in analyses.items():
        for p in a["periods"]:
            dev_factor[(cov, p["accident_period"])] = (p["selected_ultimate_minor"] / p["incurred_minor"]) if p["incurred_minor"] > 0 else 1.0

    rows = conn.execute(
        """SELECT m.claim_id, m.accident_month AS acc, m.vehicle_class AS vc, m.region AS rg, e.coverage AS cov,
                  MAX(e.amount_minor, COALESCE((SELECT SUM(p.amount_minor) FROM claim_payment p WHERE p.claim_id = m.claim_id AND p.coverage = e.coverage), 0)) AS inc
           FROM claim_reserving_meta m
           JOIN reserve_event e ON e.claim_id = m.claim_id AND e.reserve_type = 'CASE'
                AND e.id = (SELECT MAX(id) FROM reserve_event x WHERE x.claim_id = e.claim_id AND x.coverage = e.coverage AND x.reserve_type = 'CASE')
           WHERE m.line_of_business = 'motor' AND m.accident_month <= ?""", (as_of,)).fetchall()
    by_month: Dict[str, Dict] = {}
    by_class: Dict[str, Dict] = {}
    by_region: Dict[str, Dict] = {}
    for r in rows:
        dev = dev_factor.get((r["cov"], r["acc"]), 1.0)
        for store, key in ((by_month, r["acc"]), (by_class, r["vc"]), (by_region, r["rg"])):
            u = store.setdefault(key, {"incurred": 0.0, "developed": 0.0, "claims": set()})
            u["incurred"] += r["inc"]
            u["developed"] += r["inc"] * dev
            u["claims"].add(r["claim_id"])
    premium_month = premium_by_month(conn)
    premium_class = {r["vehicle_class"]: r["s"] for r in conn.execute("SELECT vehicle_class, SUM(amount_minor) s FROM earned_premium WHERE vehicle_class != 'all' GROUP BY vehicle_class")}
    premium_region = {r["region"]: r["s"] for r in conn.execute("SELECT region, SUM(amount_minor) s FROM earned_premium WHERE region != 'all' GROUP BY region")}

    def build(store, premium, label_key, noise=None):
        units, rows_out = {}, []
        for key in sorted(store):
            ep = premium.get(key, 0)
            if not ep:
                continue
            u = store[key]
            n = len(u["claims"])
            units[key] = {"ratio": u["developed"] / ep, "n": n}
            rows_out.append({label_key: key, "earned_premium_minor": ep, "incurred_minor": int(u["incurred"]), "claims": n,
                             "incurred_loss_ratio": u["incurred"] / ep, "developed_loss_ratio": u["developed"] / ep})
        total_ep = sum(r["earned_premium_minor"] for r in rows_out)
        long_run = (sum(store[r[label_key]]["developed"] for r in rows_out) / total_ep) if total_ep else 0.0
        sigma = calc.std_dev([u["ratio"] for u in units.values()])
        n_typ = (sum(u["n"] for u in units.values()) / len(units)) if units else 1.0
        if noise:       # segments reuse the month-to-month noise level (known volume), scaled to each segment's own volume
            sigma, n_typ = noise
        flags = calc.loss_ratio_drift(units, long_run, sigma, n_typ, n_full)
        for r in rows_out:
            r.update({k: flags[r[label_key]][k] for k in ("z", "se", "weighted_deviation", "flag")})
        return rows_out, long_run, (sigma, n_typ)

    month_rows, long_run, month_noise = build(by_month, premium_month, "accident_month")
    class_rows, class_long, _ = build(by_class, premium_class, "segment", month_noise)
    region_rows, region_long, _ = build(by_region, premium_region, "segment", month_noise)
    for r in class_rows:
        r["dimension"] = "vehicle class"
    for r in region_rows:
        r["dimension"] = "region"
    segments = class_rows + region_rows
    return {"as_of": as_of, "n_full": n_full, "long_run_ratio": long_run, "months": month_rows, "segments": segments,
            "flagged_months": [r["accident_month"] for r in month_rows if r["flag"]],
            "flagged_segments": [f"{r['dimension']}: {r['segment']}" for r in segments if r["flag"]],
            "method_note": "Flags use the developed loss ratio; deviation is credibility-weighted (Z = sqrt(n / n_full)) and tested at +/-2 standard errors."}


def adequacy_backtest(conn: sqlite3.Connection, as_of: Optional[str] = None, lags=(3, 6, 12)) -> Dict:
    """Run-off test: re-estimate the reserve as it would have been `lag` months ago (using only data that existed then),
    and compare with what was actually paid since, plus what is still outstanding now."""
    as_of = as_of or last_complete_month()
    out: Dict[str, List[Dict]] = {}
    for cov in COVERAGES:
        out[cov] = []
        now = analyse_coverage(conn, cov, as_of, None)
        now_paid = {p["accident_period"]: p["paid_minor"] for p in now["periods"]}
        now_outstanding = {p["accident_period"]: p["case_outstanding_minor"] for p in now["periods"]}
        for lag in lags:
            past = calc.add_months(as_of, -lag)
            then = analyse_coverage(conn, cov, past, None)
            estimated = sum(p["reserve_minor"] for p in then["periods"])
            actual_paid = sum(now_paid.get(p["accident_period"], 0) - p["paid_minor"] for p in then["periods"])
            still_out = sum(now_outstanding.get(p["accident_period"], 0) for p in then["periods"])
            res = calc.runoff_test(float(estimated), float(actual_paid), float(still_out))
            out[cov].append({"lag_months": lag, "estimated_as_of": past, "estimated_reserve_minor": int(estimated),
                             "actual_paid_since_minor": int(actual_paid), "still_outstanding_minor": int(still_out),
                             "ratio": res["ratio"], "difference": res["difference"], "verdict": res["verdict"]})
    return {"as_of": as_of, "tests": out, "note": "ratio > 1 means the earlier estimate was too low; < 1 means it was higher than needed."}


def take_snapshot(conn: sqlite3.Connection, user_id: str, as_of: Optional[str] = None) -> int:
    """Freezes today's selected estimates so future run-off tests can compare against them."""
    as_of = as_of or last_complete_month()
    n = 0
    for cov in COVERAGES:
        for p in analyse_coverage(conn, cov, as_of, None)["periods"]:
            conn.execute("INSERT INTO reserve_snapshot (as_of, coverage, accident_period, method, paid_minor, incurred_minor, ultimate_minor, reserve_minor, ibnr_minor, taken_by) VALUES (?,?,?,?,?,?,?,?,?,?)",
                         (as_of, cov, p["accident_period"], p["selected_method"], p["paid_minor"], p["incurred_minor"], p["selected_ultimate_minor"], p["reserve_minor"], p["ibnr_minor"], user_id))
            n += 1
    audit(conn, user_id, "RESERVE_SNAPSHOT", as_of, None, {"rows": n})
    conn.commit()
    return n


def snapshot_comparison(conn: sqlite3.Connection, as_of: Optional[str] = None) -> List[Dict]:
    """For each frozen snapshot date: the estimated reserve then vs what actually developed since."""
    as_of = as_of or last_complete_month()
    out = []
    for cov in COVERAGES:
        now = {p["accident_period"]: p for p in analyse_coverage(conn, cov, as_of, None)["periods"]}
        dates = [r["as_of"] for r in conn.execute("SELECT DISTINCT as_of FROM reserve_snapshot WHERE coverage = ? AND as_of < ? ORDER BY as_of", (cov, as_of))]
        for d in dates:
            snaps = conn.execute("SELECT * FROM reserve_snapshot WHERE coverage = ? AND as_of = ?", (cov, d)).fetchall()
            est = sum(s["reserve_minor"] for s in snaps)
            paid_since = sum(now.get(s["accident_period"], {}).get("paid_minor", 0) - s["paid_minor"] for s in snaps)
            outstanding = sum(now.get(s["accident_period"], {}).get("case_outstanding_minor", 0) for s in snaps)
            res = calc.runoff_test(float(est), float(paid_since), float(outstanding))
            out.append({"coverage": cov, "snapshot_as_of": d, "estimated_reserve_minor": int(est), "paid_since_minor": int(paid_since),
                        "still_outstanding_minor": int(outstanding), "ratio": res["ratio"], "difference": res["difference"], "verdict": res["verdict"]})
    return out
