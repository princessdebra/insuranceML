"""
Pure reserving calculations: no database, no I/O, no clocks. Everything takes plain numbers/dicts and returns plain
numbers/dicts so each function can be unit-tested against a worked example.

Money is passed around as integers (minor units) or floats where a ratio is involved; the callers convert at the edges.
"""
import math
from datetime import date
from typing import Dict, Iterable, List, Optional, Sequence, Tuple


# ── months ─────────────────────────────────────────────────────────────────
def month_index(ym: str) -> int:
    y, m = ym.split("-")
    return int(y) * 12 + int(m) - 1


def month_from_index(i: int) -> str:
    return f"{i // 12:04d}-{i % 12 + 1:02d}"


def add_months(ym: str, n: int) -> str:
    return month_from_index(month_index(ym) + n)


def months_between(start_ym: str, end_ym: str) -> int:
    return month_index(end_ym) - month_index(start_ym)


def month_range(start_ym: str, end_ym: str) -> List[str]:
    return [month_from_index(i) for i in range(month_index(start_ym), month_index(end_ym) + 1)]


# ── payout projection (step 2) ─────────────────────────────────────────────
def normalise_pattern(pattern: Sequence[float]) -> List[float]:
    total = float(sum(pattern))
    if total <= 0:
        return [0.0 for _ in pattern]
    return [p / total for p in pattern]


def project_payouts(outstanding: Dict[str, int], patterns: Dict[str, Sequence[float]], horizons: Sequence[int] = (1, 3, 6, 12)) -> Dict[str, Dict[int, int]]:
    """Expected payout within the next N months, per coverage = outstanding x cumulative payment pattern up to N.

    `patterns[coverage][i]` is the share of the outstanding paid in month i+1 from now (normalised so it sums to 1).
    Returns {coverage: {horizon: minor_units}} -- rounded to whole minor units.
    """
    out: Dict[str, Dict[int, int]] = {}
    for cov, amount in outstanding.items():
        pat = normalise_pattern(patterns.get(cov) or [])
        out[cov] = {}
        for h in horizons:
            share = sum(pat[:h])
            out[cov][h] = int(round(amount * share))
    return out


def pattern_from_development(incremental_shares: Sequence[float], age_months: int) -> List[float]:
    """The payment pattern for a claim already `age_months` old: the not-yet-paid tail of the development pattern,
    re-normalised so it describes how the *remaining* money is paid out over the following months."""
    tail = list(incremental_shares[age_months + 1:])
    return normalise_pattern(tail)


def learn_incremental_shares(paid_by_dev: Dict[int, float], min_total: float = 1.0) -> Optional[List[float]]:
    """Share of total paid in each development month (0,1,2,..) from historical paid amounts by development month.
    None when there isn't enough money to learn from."""
    if not paid_by_dev:
        return None
    total = sum(paid_by_dev.values())
    if total < min_total:
        return None
    last = max(paid_by_dev)
    return [paid_by_dev.get(k, 0.0) / total for k in range(last + 1)]


# ── inflation (step 6; pure so it is tested with the rest) ─────────────────
def restate_to_current(amount: float, index_at_payment: float, index_now: float) -> float:
    """Payment restated into today's money: amount x (index now / index when paid)."""
    if index_at_payment <= 0:
        raise ValueError("inflation index must be positive")
    return amount * index_now / index_at_payment


def project_inflated(amount: float, annual_rate: float, months_ahead: float) -> float:
    """A cost at today's prices projected `months_ahead` months forward at the assumed annual rate."""
    return amount * (1.0 + annual_rate) ** (months_ahead / 12.0)


# ── development triangles (step 5) ─────────────────────────────────────────
def build_cumulative_triangle(events: Iterable[Tuple[str, str, float]], origin_months: Sequence[str], as_of: str,
                              max_dev: Optional[int] = None) -> Dict[str, List[Optional[float]]]:
    """events: (accident_month, event_month, amount). Returns {accident_month: [cum at dev 0, dev 1, ...]} where cells
    after the latest diagonal (accident_month + dev > as_of) are None."""
    origin_months = list(origin_months)
    if max_dev is None:
        max_dev = month_index(as_of) - month_index(origin_months[0]) if origin_months else 0
    inc: Dict[str, Dict[int, float]] = {o: {} for o in origin_months}
    for acc, ev, amt in events:
        if acc not in inc:
            continue
        d = months_between(acc, ev)
        if d < 0:
            d = 0
        inc[acc][d] = inc[acc].get(d, 0.0) + amt
    tri: Dict[str, List[Optional[float]]] = {}
    for o in origin_months:
        latest = months_between(o, as_of)
        row: List[Optional[float]] = []
        run = 0.0
        for d in range(max_dev + 1):
            if d > latest:
                row.append(None)
            else:
                run += inc[o].get(d, 0.0)
                row.append(run)
        tri[o] = row
    return tri


def age_to_age_factors(triangle: Dict[str, List[Optional[float]]]) -> List[Optional[float]]:
    """Volume-weighted age-to-age factors: f_j = sum of dev j+1 / sum of dev j over rows where j+1 is observed."""
    rows = list(triangle.values())
    n = max((len(r) for r in rows), default=0)
    factors: List[Optional[float]] = []
    for j in range(n - 1):
        num = den = 0.0
        for r in rows:
            if j + 1 < len(r) and r[j + 1] is not None and r[j] is not None:
                num += r[j + 1]
                den += r[j]
        factors.append(num / den if den > 0 else None)
    return factors


def cumulative_development_factors(factors: Sequence[Optional[float]], tail: float = 1.0) -> List[float]:
    """cdf[j] = product of f_j .. f_last x tail  (the factor taking development month j to ultimate).
    A missing factor is treated as 1.0 (nothing observed beyond that age)."""
    n = len(factors) + 1
    cdf = [1.0] * n
    run = tail
    cdf[n - 1] = tail
    for j in range(n - 2, -1, -1):
        f = factors[j] if factors[j] is not None else 1.0
        run *= f
        cdf[j] = run
    return cdf


def latest_diagonal(triangle: Dict[str, List[Optional[float]]]) -> Dict[str, Tuple[int, float]]:
    """{accident_month: (latest observed development month, cumulative amount there)}"""
    out = {}
    for o, row in triangle.items():
        idx = max((i for i, v in enumerate(row) if v is not None), default=None)
        if idx is not None:
            out[o] = (idx, row[idx])
    return out


def chain_ladder(triangle: Dict[str, List[Optional[float]]], tail: float = 1.0) -> Dict:
    """Ultimate = latest diagonal x cumulative development factor; reserve = ultimate - paid (latest)."""
    factors = age_to_age_factors(triangle)
    cdf = cumulative_development_factors(factors, tail)
    diag = latest_diagonal(triangle)
    rows = {}
    for o, (dev, latest) in diag.items():
        c = cdf[dev] if dev < len(cdf) else tail
        ult = latest * c
        rows[o] = {"dev": dev, "latest": latest, "cdf": c, "ultimate": ult, "reserve": ult - latest}
    return {"factors": factors, "cdf": cdf, "rows": rows}


# ── expected loss ratio and Bornhuetter-Ferguson ───────────────────────────
def elr_ultimate(earned_premium: float, elr: float) -> float:
    return earned_premium * elr


def bf_ultimate(paid: float, earned_premium: float, elr: float, cdf: float) -> float:
    """Bornhuetter-Ferguson: paid + expected ultimate x proportion still to emerge = paid + EP x ELR x (1 - 1/CDF)."""
    if cdf <= 0:
        raise ValueError("cdf must be positive")
    return paid + earned_premium * elr * (1.0 - 1.0 / cdf)


def ibnr(selected_ultimate: float, incurred: float) -> float:
    return selected_ultimate - incurred


def default_elr(prior_ultimate_loss_ratios: Sequence[float], fallback: float) -> float:
    """Average of the prior periods' ultimate loss ratios; the configured fallback when there is no history."""
    vals = [v for v in prior_ultimate_loss_ratios if v is not None]
    return sum(vals) / len(vals) if vals else fallback


# ── portfolio monitoring (step 6) ──────────────────────────────────────────
def credibility_z(n: float, n_full: float) -> float:
    """Square-root credibility: Z = min(1, sqrt(n / n_full))."""
    if n_full <= 0:
        return 1.0
    return min(1.0, math.sqrt(max(n, 0.0) / n_full))


def loss_ratio_drift(units: Dict[str, Dict[str, float]], long_run_ratio: float, sigma: float, n_typical: float,
                     n_full: float, k: float = 2.0) -> Dict[str, Dict]:
    """Flags units (months or segments) whose loss ratio sits more than k standard errors from the long-run ratio.

    units: {name: {"ratio": float, "n": claim count}}.   sigma: the unit-to-unit standard deviation of loss ratios
    observed at a typical volume `n_typical`; a unit with n claims has standard error sigma x sqrt(n_typical / n).
    The deviation is scaled by credibility Z = sqrt(n / n_full) so a small segment's noisy ratio is discounted
    instead of raising an alarm.
    """
    out = {}
    for name, u in units.items():
        n = max(float(u.get("n", 0)), 1e-9)
        z = credibility_z(n, n_full)
        se = sigma * math.sqrt(n_typical / n) if sigma > 0 else 0.0
        dev = (u["ratio"] - long_run_ratio) * z
        flagged = se > 0 and abs(dev) > k * se
        out[name] = {"ratio": u["ratio"], "n": u.get("n", 0), "z": z, "se": se, "weighted_deviation": dev,
                     "flag": ("HIGH" if dev > 0 else "LOW") if flagged else None}
    return out


def std_dev(values: Sequence[float]) -> float:
    vals = list(values)
    if len(vals) < 2:
        return 0.0
    m = sum(vals) / len(vals)
    return math.sqrt(sum((v - m) ** 2 for v in vals) / (len(vals) - 1))


# ── adequacy / run-off test (step 6) ───────────────────────────────────────
def runoff_test(estimated_reserve: float, actual_subsequent_paid: float, still_outstanding: float = 0.0) -> Dict:
    """Compares a prior reserve estimate with what actually emerged. ratio > 1 means the reserve was too low
    (actual development exceeded it); < 1 means redundancy."""
    actual = actual_subsequent_paid + still_outstanding
    ratio = actual / estimated_reserve if estimated_reserve > 0 else None
    return {"estimated": estimated_reserve, "actual": actual, "difference": estimated_reserve - actual, "ratio": ratio,
            "verdict": None if ratio is None else ("INADEQUATE" if ratio > 1.10 else "REDUNDANT" if ratio < 0.90 else "ADEQUATE")}


def project_payouts_inflated(outstanding: Dict[str, int], patterns: Dict[str, Sequence[float]], annual_rates: Dict[str, float],
                             horizons: Sequence[int] = (1, 3, 6, 12)) -> Dict[str, Dict[int, int]]:
    """Like project_payouts, but the reserve is at today's prices, so money paid i months from now costs
    (1 + annual rate)^(i/12) more. annual_rates is per coverage."""
    out: Dict[str, Dict[int, int]] = {}
    for cov, amount in outstanding.items():
        pat = normalise_pattern(patterns.get(cov) or [])
        rate = annual_rates.get(cov, 0.0)
        out[cov] = {}
        for h in horizons:
            total = 0.0
            for i, share in enumerate(pat[:h], start=1):
                total += project_inflated(amount * share, rate, i)
            out[cov][h] = int(round(total))
    return out
