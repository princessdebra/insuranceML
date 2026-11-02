"""Reserving reports built on the ledger (monthly payouts now; triangles/methods/monitoring are added in later steps)."""
from datetime import datetime
from typing import Dict, List, Optional

import reserving_calc as calc
import reserving_db as rdb
from reserving_db import COVERAGES

HORIZONS = (1, 3, 6, 12)


def current_month() -> str:
    return datetime.utcnow().strftime("%Y-%m")


def _open_positions(conn, line_of_business: str = "motor") -> List[Dict]:
    """Latest case reserve and paid per (claim, coverage) for OPEN claims of the line."""
    rows = conn.execute(
        """
        SELECT m.claim_id, m.accident_month, m.vehicle_class, m.region, e.coverage, e.amount_minor AS reserve_minor,
               COALESCE((SELECT SUM(p.amount_minor) FROM claim_payment p WHERE p.claim_id = m.claim_id AND p.coverage = e.coverage), 0) AS paid_minor
        FROM claim_reserving_meta m
        JOIN reserve_event e ON e.claim_id = m.claim_id AND e.reserve_type = 'CASE'
             AND e.id = (SELECT MAX(id) FROM reserve_event x WHERE x.claim_id = e.claim_id AND x.coverage = e.coverage AND x.reserve_type = 'CASE')
        WHERE m.status = 'OPEN' AND m.line_of_business = ?
        """,
        (line_of_business,),
    ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["outstanding_minor"] = max(0, d["reserve_minor"] - d["paid_minor"])
        out.append(d)
    return out


def learned_shares(conn, coverage: str, as_of: str, min_payments: int = 200, min_mature_months: int = 6) -> Optional[List[float]]:
    """Development-month payment shares learned from accident months old enough to have finished paying.
    None when there is not enough history -- the configured pattern is used instead."""
    default_len = len((rdb.DEFAULT_CONFIG["payment_pattern"].get(coverage) or [])) + 12
    cutoff = calc.add_months(as_of, -default_len)
    rows = conn.execute(
        "SELECT m.accident_month AS acc, substr(p.paid_at,1,7) AS pm, p.amount_minor AS amt FROM claim_payment p "
        "JOIN claim_reserving_meta m ON m.claim_id = p.claim_id WHERE p.coverage = ? AND m.accident_month IS NOT NULL AND m.accident_month <= ?",
        (coverage, cutoff),
    ).fetchall()
    if len(rows) < min_payments or len({r["acc"] for r in rows}) < min_mature_months:
        return None
    by_dev: Dict[int, float] = {}
    for r in rows:
        d = max(0, calc.months_between(r["acc"], r["pm"]))
        by_dev[d] = by_dev.get(d, 0.0) + r["amt"]
    return calc.learn_incremental_shares(by_dev)


def monthly_report(conn, month: Optional[str] = None, line_of_business: str = "motor") -> Dict:
    month = month or current_month()
    paid_rows = conn.execute(
        "SELECT coverage, COALESCE(SUM(amount_minor),0) s FROM claim_payment WHERE line_of_business = ? AND substr(paid_at,1,7) = ? GROUP BY coverage",
        (line_of_business, month),
    ).fetchall()
    paid_this_month = {c: 0 for c in COVERAGES}
    paid_this_month.update({r["coverage"]: r["s"] for r in paid_rows})

    positions = _open_positions(conn, line_of_business)
    outstanding = {c: 0 for c in COVERAGES}
    for p in positions:
        outstanding[p["coverage"]] += p["outstanding_minor"]

    patterns = rdb.get_config(conn, "payment_pattern") or {}
    assumed = rdb.get_config(conn, "assumed_inflation_annual") or {}
    kind_of = {"OWN_DAMAGE": "PARTS_LABOUR", "THIRD_PARTY_PROPERTY": "PARTS_LABOUR", "BODILY_INJURY": "INJURY_MEDICAL"}

    def rate_for(cov):
        return float(assumed.get(kind_of[cov], 0.0))

    expected: Dict[str, Dict[int, int]] = {c: {h: 0 for h in HORIZONS} for c in COVERAGES}
    sources: Dict[str, str] = {}
    for cov in COVERAGES:
        shares = learned_shares(conn, cov, month)
        if shares:
            sources[cov] = "learned from history"
            for p in positions:
                if p["coverage"] != cov or not p["accident_month"]:
                    continue
                age = max(0, calc.months_between(p["accident_month"], month))
                pat = calc.pattern_from_development(shares, age)
                if not pat:       # beyond the learned horizon: assume it clears in the next month
                    pat = [1.0]
                res = calc.project_payouts_inflated({cov: p["outstanding_minor"]}, {cov: pat}, {cov: rate_for(cov)}, HORIZONS)[cov]
                for h in HORIZONS:
                    expected[cov][h] += res[h]
        else:
            sources[cov] = "configured default pattern"
            expected[cov] = calc.project_payouts_inflated({cov: outstanding[cov]}, patterns, {cov: rate_for(cov)}, HORIZONS)[cov]

    acc_rows = conn.execute(
        """SELECT m.accident_month AS acc, p.coverage AS cov, COALESCE(SUM(p.amount_minor),0) AS s
           FROM claim_payment p JOIN claim_reserving_meta m ON m.claim_id = p.claim_id
           WHERE m.line_of_business = ? AND m.accident_month IS NOT NULL GROUP BY m.accident_month, p.coverage ORDER BY m.accident_month""",
        (line_of_business,),
    ).fetchall()
    by_accident: Dict[str, Dict[str, int]] = {}
    for r in acc_rows:
        by_accident.setdefault(r["acc"], {c: 0 for c in COVERAGES})[r["cov"]] = r["s"]

    return {
        "month": month,
        "currency": rdb.CURRENCY,
        "paid_this_month": paid_this_month,
        "paid_this_month_total": sum(paid_this_month.values()),
        "outstanding_case_reserves": outstanding,
        "outstanding_total": sum(outstanding.values()),
        "open_claims": len({p["claim_id"] for p in positions}),
        "expected_payout": {c: {str(h): v for h, v in expected[c].items()} for c in COVERAGES},
        "expected_payout_total": {str(h): sum(expected[c][h] for c in COVERAGES) for h in HORIZONS},
        "pattern_source": sources,
        "paid_by_accident_month": [{"accident_month": k, **v, "total": sum(v.values())} for k, v in sorted(by_accident.items())],
        "inflation_assumed_annual": assumed,
        "note": "Expected payouts include the assumed inflation on money paid in future months. Outstanding reserves are as at now; paid-this-month and accident-month figures are from the payment ledger.",
    }
