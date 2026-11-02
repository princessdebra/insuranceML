"""
Synthetic motor claims history so the reserving dashboard has something to show.

Everything written here carries is_sample = 1 and a claim id starting 'SMP-'. It never touches the `claims`
table, so it cannot show up in the analyst/assessor/member screens, and clear_sample() removes it again.
The data is generated with a fixed random seed so reruns are reproducible. Numbers are invented: a
deliberate loss-ratio drift is planted (bodily-injury severity rises in recent accident months; matatu/PSV in Mombasa
runs hot) so the monitoring flags have something real to find.
"""
import math
import random
from typing import Dict, List

import reserving_calc as calc
import reserving_db as rdb
import reserving_ledger as ledger
from reserving_db import MINOR

CLASSES = [("saloon", 0.50), ("suv", 0.20), ("pickup", 0.10), ("matatu_psv", 0.12), ("motorcycle", 0.08)]
REGIONS = [("Nairobi", 0.48), ("Mombasa", 0.16), ("Nakuru", 0.10), ("Kisumu", 0.10), ("Eldoret", 0.07), ("Thika", 0.09)]
CLASS_SEVERITY = {"saloon": 1.0, "suv": 1.35, "pickup": 1.15, "matatu_psv": 1.6, "motorcycle": 0.45}

# share of the final cost paid in each development month (0 = accident month), per coverage
DEV_SHARES = {
    "OWN_DAMAGE": [0.30, 0.42, 0.17, 0.07, 0.03, 0.01],
    "THIRD_PARTY_PROPERTY": [0.08, 0.17, 0.22, 0.19, 0.14, 0.10, 0.06, 0.04],
    "BODILY_INJURY": [0.01, 0.02, 0.04, 0.06, 0.08, 0.10, 0.11, 0.12, 0.11, 0.10, 0.08, 0.06, 0.05, 0.03, 0.02, 0.01],
}
MEAN_COST = {"OWN_DAMAGE": 135_000, "THIRD_PARTY_PROPERTY": 62_000, "BODILY_INJURY": 380_000}   # KES, at base prices
INCIDENCE = {"OWN_DAMAGE": 0.88, "THIRD_PARTY_PROPERTY": 0.30, "BODILY_INJURY": 0.11}
TARGET_LR = {"OWN_DAMAGE": 0.46, "THIRD_PARTY_PROPERTY": 0.09, "BODILY_INJURY": 0.13}


def _pick(rng: random.Random, options):
    r, acc = rng.random(), 0.0
    for name, w in options:
        acc += w
        if r <= acc:
            return name
    return options[-1][0]


def _inflation_factor(month_idx: int, base_idx: int, coverage: str) -> float:
    rate = 0.06 if coverage != "BODILY_INJURY" else 0.04
    return (1 + rate) ** ((month_idx - base_idx) / 12.0)


def clear_sample(conn) -> None:
    ids = [r[0] for r in conn.execute("SELECT claim_id FROM claim_reserving_meta WHERE is_sample = 1")]
    for table in ("reserve_event", "claim_payment"):
        conn.executemany(f"DELETE FROM {table} WHERE claim_id = ?", [(i,) for i in ids])
    conn.execute("DELETE FROM claim_reserving_meta WHERE is_sample = 1")
    for table in ("injury_case", "repair_line"):
        try:
            conn.executemany(f"DELETE FROM {table} WHERE claim_id = ?", [(i,) for i in ids])
        except Exception:  # noqa: BLE001  (table may not exist yet at this step)
            pass
    conn.commit()


def seed_sample(conn, as_of: str = "2026-10", months: int = 24, seed: int = 42, claims_per_month=(24, 38)) -> Dict:
    """Generates `months` accident months ending at `as_of` (the last complete month)."""
    rng = random.Random(seed)
    clear_sample(conn)
    accident_months = calc.month_range(calc.add_months(as_of, -(months - 1)), as_of)
    base_idx = calc.month_index(accident_months[0])
    n_claims = n_pay = n_res = 0
    counts_by_cell: Dict = {}
    seq = 0

    for acc in accident_months:
        acc_idx = calc.month_index(acc)
        n = rng.randint(*claims_per_month)
        recent = acc_idx >= calc.month_index(as_of) - 5
        for _ in range(n):
            seq += 1
            cid = f"SMP-{seq:05d}"
            vclass, region = _pick(rng, CLASSES), _pick(rng, REGIONS)
            conn.execute(
                "INSERT INTO claim_reserving_meta (claim_id, line_of_business, accident_month, vehicle_class, region, status, market_value_minor, is_sample, initial_confirmed_by, initial_confirmed_at) "
                "VALUES (?,?,?,?,?,?,?,1,'ANL001', ?)",
                (cid, "motor", acc, vclass, region, "OPEN", int(rng.uniform(0.6, 4.5) * 1_000_000 * MINOR), f"{acc}-05 09:00:00"),
            )
            n_claims += 1
            counts_by_cell[(acc, vclass, region)] = counts_by_cell.get((acc, vclass, region), 0) + 1
            all_closed = True
            events: List[tuple] = []   # (when 'YYYY-MM-DD HH:MM:SS', kind, coverage, amount_minor, payee)
            for cov in rdb.COVERAGES:
                if rng.random() > INCIDENCE[cov]:
                    continue
                sev = MEAN_COST[cov] * CLASS_SEVERITY[vclass] * _inflation_factor(acc_idx, base_idx, cov)
                if cov == "BODILY_INJURY" and recent:
                    sev *= 1.55                              # planted drift: injury severity jumps in recent months
                if vclass == "matatu_psv":
                    sev *= 1.5                               # planted hot segment: PSV claims run well above the portfolio
                ult = max(5_000.0, rng.lognormvariate(math.log(sev), 0.55))
                shares = DEV_SHARES[cov]
                noisy = [max(0.0, s * rng.uniform(0.7, 1.3)) for s in shares]
                tot = sum(noisy)
                shares = [s / tot for s in noisy]
                registration = f"{acc}-{rng.randint(2, 9):02d} 10:00:00"
                first_guess = ult * rng.uniform(0.55, 1.6)
                events.append((registration, "RESERVE", cov, int(first_guess * MINOR), "INITIAL_ADJUSTER"))
                paid = 0.0
                for dev, share in enumerate(shares):
                    pay_month = calc.add_months(acc, dev)
                    if calc.month_index(pay_month) > calc.month_index(as_of):
                        all_closed = False
                        break
                    amount = ult * share
                    if amount < 50:
                        continue
                    when = f"{pay_month}-{rng.randint(3, 27):02d} 14:00:00"
                    events.append((when, "PAYMENT", cov, int(amount * MINOR), "Garage / claimant"))
                    paid += amount
                    remaining = max(0.0, ult - paid)
                    revised = paid + remaining * rng.uniform(0.85, 1.2)
                    events.append((f"{pay_month}-{rng.randint(3, 27):02d} 15:00:00", "RESERVE", cov, int(revised * MINOR), "PAYMENT_MADE"))
                else:
                    pass
            # settle: if every coverage has finished paying, close the claim at exactly what was paid
            if all_closed and events:
                conn.execute("UPDATE claim_reserving_meta SET status = 'CLOSED' WHERE claim_id = ?", (cid,))
            for when, kind, cov, minor, tag in sorted(events, key=lambda e: e[0]):
                if kind == "PAYMENT":
                    conn.execute("INSERT INTO claim_payment (claim_id, line_of_business, coverage, amount_minor, payee, kind, paid_at, recorded_by) VALUES (?,?,?,?,?,?,?,?)",
                                 (cid, "motor", cov, minor, tag, "PAYMENT", when, "ANL001"))
                    n_pay += 1
                else:
                    conn.execute("INSERT INTO reserve_event (claim_id, line_of_business, coverage, reserve_type, amount_minor, set_by, reason_code, created_at) VALUES (?,?,?,?,?,?,?,?)",
                                 (cid, "motor", cov, "CASE", minor, "ANL001", tag, when))
                    n_res += 1
            if all_closed:
                for cov in rdb.COVERAGES:
                    paid = conn.execute("SELECT COALESCE(SUM(amount_minor),0) FROM claim_payment WHERE claim_id=? AND coverage=?", (cid, cov)).fetchone()[0]
                    has = conn.execute("SELECT 1 FROM reserve_event WHERE claim_id=? AND coverage=? LIMIT 1", (cid, cov)).fetchone()
                    if has:
                        conn.execute("INSERT INTO reserve_event (claim_id, line_of_business, coverage, reserve_type, amount_minor, set_by, reason_code, created_at) VALUES (?,?,?,?,?,?,?,?)",
                                     (cid, "motor", cov, "CASE", paid, "ANL001", "CLOSURE", f"{as_of}-28 16:00:00"))
                        n_res += 1
    conn.commit()

    premium_rows = 0
    try:
        import reserving_actuarial
        premium_rows = reserving_actuarial.seed_premium_and_inflation(conn, counts_by_cell, accident_months, rng)
    except ImportError:
        pass
    return {"claims": n_claims, "payments": n_pay, "reserve_events": n_res, "premium_rows": premium_rows, "months": accident_months[0] + " to " + as_of}
