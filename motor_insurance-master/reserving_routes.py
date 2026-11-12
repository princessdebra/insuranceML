"""HTTP API for claims reserving: /api/reserving/..."""
import logging
from typing import Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

import http_hardening as hh
from access_control import current_principal
import reserving_db as rdb
import reserving_ledger as ledger
import reserving_lines
import reserving_motor  # noqa: F401  (registers the motor strategy)
from reserving_db import REASON_CODES, audit, connect, from_minor, to_minor

logger = logging.getLogger(__name__)
reserving_router = APIRouter(prefix="/api/reserving", tags=["Claims reserving"])


# ── identity / roles ───────────────────────────────────────────────────────
def role_of(conn, user_id: Optional[str]) -> Optional[str]:
    """'actuary' (reserving role), 'adjuster' (an active analyst) or None.

    When the request carries an authenticated principal (always, unless AUTH_ENFORCEMENT=report), the role comes
    from the verified token and the caller-supplied id must be the caller's own: a body field can no longer
    claim someone else's role. The database lookup below is only the fallback for code paths with no request.
    """
    if not user_id:
        return None
    principal = current_principal.get()
    if principal is not None:
        if str(user_id).strip().upper() != principal.ref_id.upper():
            return None
        return {"actuary": "actuary", "analyst": "adjuster"}.get(principal.role)
    if conn.execute("SELECT 1 FROM reserving_users WHERE user_id = ? AND active = 1", (user_id,)).fetchone():
        return "actuary"
    if conn.execute("SELECT 1 FROM analysts WHERE analyst_id = ? AND active_status = 1", (user_id,)).fetchone():
        return "adjuster"
    return None


def require_adjuster(conn, user_id: Optional[str]) -> str:
    r = role_of(conn, user_id)
    if r not in ("adjuster", "actuary"):
        raise HTTPException(status_code=403, detail="Only an adjuster or the reserving role can set case reserves")
    return r


def require_actuary(conn, user_id: Optional[str]) -> None:
    if role_of(conn, user_id) != "actuary":
        raise HTTPException(status_code=403, detail="Only the reserving/actuarial role can change this")


def lob_of(conn, claim_id: str) -> str:
    row = conn.execute("SELECT line_of_business, policy_id FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
    if not row:
        meta = conn.execute("SELECT line_of_business FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone()
        if meta:
            return meta["line_of_business"]
        raise HTTPException(status_code=404, detail="Claim not found")
    if row["line_of_business"]:
        return row["line_of_business"]
    try:
        p = conn.execute("SELECT policy_type FROM policies WHERE policy_id = ?", (row["policy_id"],)).fetchone()
    except Exception:  # noqa: BLE001  (no policies table: treat as motor, the only enabled line)
        p = None
    return (p["policy_type"] if p and p["policy_type"] else "motor")


def strategy_for(conn, claim_id: str):
    lob = lob_of(conn, claim_id)
    st = reserving_lines.get_strategy(lob)
    if not st:
        raise HTTPException(status_code=400, detail=f"Reserving is not enabled for {lob} claims")
    return st


@reserving_router.get("/whoami", dependencies=[Depends(hh.rate_limit("lookup"))])
async def whoami(user_id: str):
    with connect() as conn:
        return {"user_id": user_id, "role": role_of(conn, user_id)}


@reserving_router.get("/reason-codes")
async def reason_codes():
    return {"reason_codes": [{"code": k, "label": v} for k, v in REASON_CODES.items()], "enabled_lines": reserving_lines.enabled_lines()}


# ── claim position ─────────────────────────────────────────────────────────
def claim_summary(conn, claim_id: str) -> Dict:
    st = strategy_for(conn, claim_id)
    meta = conn.execute("SELECT * FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone()
    if not meta:
        st.register_claim(conn, claim_id)
        meta = conn.execute("SELECT * FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone()
    positions = [ledger.coverage_position(conn, claim_id, cov) for cov in st.coverages]
    days = rdb.get_config(conn, "bi_review_days") or 90
    reviews = []
    for cov in st.coverages:
        if cov == "BODILY_INJURY":
            r = ledger.review_due(conn, claim_id, cov, int(days))
            if r:
                reviews.append(r)
    seg = {"vehicle_class": meta["vehicle_class"], "region": meta["region"]}
    suggestions = st.suggest_initial_reserves(conn, claim_id, seg)
    totals = {k: sum(p[k] for p in positions) for k in ("case_reserve_minor", "paid_minor", "outstanding_minor", "incurred_minor")}
    return {
        "claim_id": claim_id,
        "line_of_business": st.line_of_business,
        "status": meta["status"],
        "segment": seg,
        "accident_month": meta["accident_month"],
        "initial_confirmed": bool(meta["initial_confirmed_by"]),
        "initial_confirmed_by": meta["initial_confirmed_by"],
        "positions": positions,
        "totals": totals,
        "history": ledger.reserve_history(conn, claim_id),
        "payments": ledger.payments_for(conn, claim_id),
        "suggestions": suggestions,
        "reviews_due": [r for r in reviews if r["due"]],
        "currency": rdb.CURRENCY,
    }


@reserving_router.get("/claims/{claim_id}/summary")
async def get_claim_summary(claim_id: str):
    with connect() as conn:
        return {"success": True, **claim_summary(conn, claim_id)}


class ReserveBody(BaseModel):
    coverage: str
    amount: float
    reason_code: str
    set_by: str
    note: Optional[str] = None
    reserve_type: str = "CASE"


@reserving_router.post("/claims/{claim_id}/reserves")
async def set_reserve(claim_id: str, b: ReserveBody):
    with connect() as conn:
        st = strategy_for(conn, claim_id)
        if b.reserve_type == "IBNR":
            require_actuary(conn, b.set_by)
        else:
            require_adjuster(conn, b.set_by)
        meta = conn.execute("SELECT status FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone()
        if meta and meta["status"] == "CLOSED":
            raise HTTPException(status_code=409, detail="This claim is closed")
        try:
            eid = ledger.add_reserve(conn, claim_id=claim_id, coverage=b.coverage, amount_minor=to_minor(b.amount), set_by=b.set_by,
                                     reason_code=b.reason_code, note=b.note, reserve_type=b.reserve_type,
                                     line_of_business=st.line_of_business, allowed_coverages=st.coverages)
        except ledger.LedgerError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True, "event_id": eid, **claim_summary(conn, claim_id)}


class ConfirmBody(BaseModel):
    confirmed_by: str
    reserves: Dict[str, float]    # coverage -> KES (the adjuster's final figures, which may equal the suggestion)


@reserving_router.post("/claims/{claim_id}/confirm-initial")
async def confirm_initial(claim_id: str, b: ConfirmBody):
    """The adjuster's required initial reserve per coverage at registration (pre-filled, overridable)."""
    with connect() as conn:
        st = strategy_for(conn, claim_id)
        require_adjuster(conn, b.confirmed_by)
        if set(b.reserves) != set(st.coverages):
            raise HTTPException(status_code=400, detail=f"An initial reserve is required for every coverage: {', '.join(st.coverages)}")
        for cov, amount in b.reserves.items():
            try:
                ledger.add_reserve(conn, claim_id=claim_id, coverage=cov, amount_minor=to_minor(amount), set_by=b.confirmed_by,
                                   reason_code="INITIAL_ADJUSTER", note="Confirmed at registration",
                                   line_of_business=st.line_of_business, allowed_coverages=st.coverages)
            except ledger.LedgerError as e:
                raise HTTPException(status_code=400, detail=str(e))
        conn.execute("UPDATE claim_reserving_meta SET initial_confirmed_by = ?, initial_confirmed_at = ? WHERE claim_id = ?",
                     (b.confirmed_by, rdb.now_iso(), claim_id))
        conn.commit()
        return {"success": True, **claim_summary(conn, claim_id)}


class PaymentBody(BaseModel):
    coverage: str
    amount: float
    payee: str
    recorded_by: str
    kind: str = "PAYMENT"


@reserving_router.post("/claims/{claim_id}/payments")
async def record_payment(claim_id: str, b: PaymentBody):
    with connect() as conn:
        st = strategy_for(conn, claim_id)
        require_adjuster(conn, b.recorded_by)
        if b.coverage == "BODILY_INJURY":
            import reserving_injury
            case = reserving_injury.get_case(conn, claim_id)
            if not case:
                raise HTTPException(status_code=400, detail="Open an injury case before paying bodily injury")
            if b.kind == "INTERIM" and not reserving_injury.interim_allowed(case["state"]):
                raise HTTPException(status_code=400, detail=f"Interim payments are not allowed while the injury case is at {case['state']}")
            if case["state"] in ("LIABILITY_DENIED", "CLOSED"):
                raise HTTPException(status_code=400, detail=f"No bodily injury payment can be made: the case is {case['state']}")
        try:
            pid = ledger.add_payment(conn, claim_id=claim_id, coverage=b.coverage, amount_minor=to_minor(b.amount), payee=b.payee,
                                     recorded_by=b.recorded_by, kind=b.kind, line_of_business=st.line_of_business,
                                     allowed_coverages=st.coverages)
        except ledger.LedgerError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True, "payment_id": pid, **claim_summary(conn, claim_id)}


class CloseBody(BaseModel):
    closed_by: str


@reserving_router.post("/claims/{claim_id}/close")
async def close(claim_id: str, b: CloseBody):
    with connect() as conn:
        st = strategy_for(conn, claim_id)
        require_adjuster(conn, b.closed_by)
        ledger.close_claim(conn, claim_id, b.closed_by, st.line_of_business, st.coverages)
        return {"success": True, **claim_summary(conn, claim_id)}


# ── reports ────────────────────────────────────────────────────────────────
import reserving_reports  # noqa: E402
import reserving_seed  # noqa: E402


@reserving_router.get("/reports/monthly")
async def report_monthly(month: Optional[str] = None):
    with connect() as conn:
        return {"success": True, **reserving_reports.monthly_report(conn, month)}


class SeedBody(BaseModel):
    user_id: str
    months: int = 24
    as_of: Optional[str] = None


@reserving_router.post("/seed-sample-data")
async def seed_sample_data(b: SeedBody):
    """Loads (or reloads) clearly-labelled synthetic motor history so the dashboard has data. Reserving role only."""
    with connect() as conn:
        require_actuary(conn, b.user_id)
        import reserving_calc as calc
        as_of = b.as_of or calc.add_months(reserving_reports.current_month(), -1)      # last complete month
        res = reserving_seed.seed_sample(conn, as_of=as_of, months=b.months)
        audit(conn, b.user_id, "SEED_SAMPLE_DATA", None, None, res)
        conn.commit()
        return {"success": True, **res}


# ── parts catalogue and repair estimate ────────────────────────────────────
import reserving_parts  # noqa: E402


@reserving_router.get("/parts")
async def parts_search(q: str = "", make: str = "", model: str = "", year: Optional[int] = None):
    with connect() as conn:
        return {"success": True, "parts": reserving_parts.search_parts(conn, q, make, model, year)}


class CsvImportBody(BaseModel):
    csv: str
    user_id: str


@reserving_router.post("/parts/import")
async def parts_import(b: CsvImportBody):
    """CSV columns: part_number,name,category,make,model,year_from,year_to,oem,supplier,price,valid_from,valid_to"""
    with connect() as conn:
        require_adjuster(conn, b.user_id)
        try:
            return {"success": True, **reserving_parts.import_catalogue(conn, reserving_parts.CsvFeed(b.csv), b.user_id)}
        except (ValueError, KeyError) as e:
            raise HTTPException(status_code=400, detail=f"Could not import this CSV: {e}")


@reserving_router.get("/parts/{part_id}/prices")
async def part_prices(part_id: int):
    with connect() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM part_price WHERE part_id = ? ORDER BY valid_from DESC", (part_id,))]
        return {"success": True, "prices": rows}


class RepairLineBody(BaseModel):
    created_by: str
    part_id: Optional[int] = None
    description: Optional[str] = None
    quantity: int = 1
    unit_price: Optional[float] = None
    labour_hours: float = 0.0
    labour_rate: Optional[float] = None
    garage: Optional[str] = None


@reserving_router.get("/claims/{claim_id}/repair")
async def get_repair(claim_id: str):
    with connect() as conn:
        strategy_for(conn, claim_id)
        return {"success": True, **reserving_parts.repair_summary(conn, claim_id)}


@reserving_router.post("/claims/{claim_id}/repair-lines")
async def add_repair_line(claim_id: str, b: RepairLineBody):
    with connect() as conn:
        strategy_for(conn, claim_id)
        require_adjuster(conn, b.created_by)
        try:
            reserving_parts.add_repair_line(
                conn, claim_id, created_by=b.created_by, part_id=b.part_id, description=b.description, quantity=b.quantity,
                unit_price_minor=to_minor(b.unit_price) if b.unit_price is not None else None, labour_hours=b.labour_hours,
                labour_rate_minor=to_minor(b.labour_rate) if b.labour_rate is not None else None, garage=b.garage)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True, **reserving_parts.repair_summary(conn, claim_id)}


class RemoveLineBody(BaseModel):
    user_id: str


@reserving_router.post("/claims/{claim_id}/repair-lines/{line_id}/remove")
async def remove_repair_line(claim_id: str, line_id: int, b: RemoveLineBody):
    with connect() as conn:
        strategy_for(conn, claim_id)
        require_adjuster(conn, b.user_id)
        reserving_parts.remove_repair_line(conn, line_id)
        return {"success": True, **reserving_parts.repair_summary(conn, claim_id)}


class MarketValueBody(BaseModel):
    user_id: str
    market_value: float


@reserving_router.post("/claims/{claim_id}/market-value")
async def set_market_value(claim_id: str, b: MarketValueBody):
    with connect() as conn:
        strategy_for(conn, claim_id)
        require_adjuster(conn, b.user_id)
        conn.execute("UPDATE claim_reserving_meta SET market_value_minor = ? WHERE claim_id = ?", (to_minor(b.market_value), claim_id))
        audit(conn, b.user_id, "MARKET_VALUE_SET", claim_id, None, b.market_value)
        conn.commit()
        return {"success": True, **reserving_parts.repair_summary(conn, claim_id)}


class ApplyBody(BaseModel):
    user_id: str


@reserving_router.post("/claims/{claim_id}/repair/apply-reserve")
async def apply_repair_reserve(claim_id: str, b: ApplyBody):
    """Sets the own-damage case reserve from the estimate (or from the total-loss payout), as a normal reserve revision."""
    with connect() as conn:
        st = strategy_for(conn, claim_id)
        require_adjuster(conn, b.user_id)
        summary = reserving_parts.repair_summary(conn, claim_id)
        a = summary["assessment"]
        if not a:
            raise HTTPException(status_code=400, detail="Add repair lines first")
        ledger.add_reserve(conn, claim_id=claim_id, coverage="OWN_DAMAGE", amount_minor=a["suggested_reserve_minor"], set_by=b.user_id,
                           reason_code="TOTAL_LOSS" if a["total_loss"] else "REPAIR_ESTIMATE",
                           note=a.get("basis"), line_of_business=st.line_of_business, allowed_coverages=st.coverages)
        return {"success": True, **claim_summary(conn, claim_id)}


# ── bodily injury journey ──────────────────────────────────────────────────
import reserving_injury  # noqa: E402


@reserving_router.get("/claims/{claim_id}/injury")
async def get_injury(claim_id: str):
    with connect() as conn:
        strategy_for(conn, claim_id)
        view = reserving_injury.case_view(conn, claim_id)
        return {"success": True, "injury": view, "states": reserving_injury.STATES, "side_states": reserving_injury.SIDE_STATES}


class OpenInjuryBody(BaseModel):
    user_id: str
    claimant_name: str = ""
    description: str = ""


@reserving_router.post("/claims/{claim_id}/injury")
async def open_injury(claim_id: str, b: OpenInjuryBody):
    with connect() as conn:
        strategy_for(conn, claim_id)
        require_adjuster(conn, b.user_id)
        try:
            return {"success": True, "injury": reserving_injury.open_case(conn, claim_id, b.user_id, b.claimant_name, b.description)}
        except reserving_injury.InjuryError as e:
            raise HTTPException(status_code=400, detail=str(e))


class InjuryValuationBody(BaseModel):
    user_id: str
    fault_pct: Optional[float] = None
    general_damages: Optional[float] = None
    special_medical: Optional[float] = None
    special_earnings: Optional[float] = None
    special_care: Optional[float] = None
    future_loss: Optional[float] = None
    offer: Optional[float] = None
    liability_note: Optional[str] = None


@reserving_router.post("/claims/{claim_id}/injury/valuation")
async def injury_valuation(claim_id: str, b: InjuryValuationBody):
    with connect() as conn:
        strategy_for(conn, claim_id)
        require_adjuster(conn, b.user_id)
        fields = {}
        for api, col in (("general_damages", "general_damages_minor"), ("special_medical", "special_medical_minor"),
                         ("special_earnings", "special_earnings_minor"), ("special_care", "special_care_minor"),
                         ("future_loss", "future_loss_minor"), ("offer", "offer_minor")):
            v = getattr(b, api)
            if v is not None:
                fields[col] = to_minor(v)
        if b.fault_pct is not None:
            fields["fault_pct"] = b.fault_pct
        if b.liability_note is not None:
            fields["liability_note"] = b.liability_note
        try:
            return {"success": True, "injury": reserving_injury.update_valuation(conn, claim_id, b.user_id, fields)}
        except reserving_injury.InjuryError as e:
            raise HTTPException(status_code=400, detail=str(e))


class InjuryTransitionBody(BaseModel):
    user_id: str
    to_state: str
    note: str = ""
    reserve_amount: Optional[float] = None       # the reserve review figure; omit to use the current valuation


@reserving_router.post("/claims/{claim_id}/injury/transition")
async def injury_transition(claim_id: str, b: InjuryTransitionBody):
    with connect() as conn:
        st = strategy_for(conn, claim_id)
        require_adjuster(conn, b.user_id)
        try:
            view = reserving_injury.transition(conn, claim_id, b.to_state, b.user_id, b.note,
                                               to_minor(b.reserve_amount) if b.reserve_amount is not None else None,
                                               st.line_of_business, st.coverages)
        except (reserving_injury.InjuryError, ledger.LedgerError) as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True, "injury": view, "reserves": claim_summary(conn, claim_id)}


# ── actuarial: triangles, methods, selections, assumptions ─────────────────
import reserving_actuarial  # noqa: E402
import reserving_calc  # noqa: E402,F401


def _check_coverage(cov: str) -> None:
    if cov not in rdb.COVERAGES:
        raise HTTPException(status_code=400, detail=f"coverage must be one of {', '.join(rdb.COVERAGES)}")


@reserving_router.get("/reports/triangles")
async def report_triangles(coverage: str, kind: str = "paid", as_of: Optional[str] = None, restate: bool = False):
    _check_coverage(coverage)
    if kind not in ("paid", "incurred"):
        raise HTTPException(status_code=400, detail="kind must be paid or incurred")
    with connect() as conn:
        fn = reserving_actuarial.build_restater(conn, coverage, as_of) if restate and hasattr(reserving_actuarial, "build_restater") else None
        return {"success": True, "restated": bool(fn), **reserving_actuarial.triangle_view(conn, coverage, kind, as_of, fn)}


@reserving_router.get("/reports/methods")
async def report_methods(coverage: str, as_of: Optional[str] = None, restate: bool = False):
    _check_coverage(coverage)
    with connect() as conn:
        fn = reserving_actuarial.build_restater(conn, coverage, as_of) if restate and hasattr(reserving_actuarial, "build_restater") else None
        return {"success": True, "restated": bool(fn), **reserving_actuarial.analyse_coverage(conn, coverage, as_of, fn)}


class SelectionBody(BaseModel):
    user_id: str
    accident_period: str
    coverage: str
    method: str


@reserving_router.post("/selection")
async def set_selection(b: SelectionBody):
    with connect() as conn:
        require_actuary(conn, b.user_id)
        try:
            reserving_actuarial.select_method(conn, b.accident_period, b.coverage, b.method, b.user_id)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True}


class ElrBody(BaseModel):
    user_id: str
    accident_period: str
    coverage: str
    elr: float


@reserving_router.post("/elr")
async def set_elr(b: ElrBody):
    with connect() as conn:
        require_actuary(conn, b.user_id)
        try:
            reserving_actuarial.set_elr(conn, b.accident_period, b.coverage, b.elr, b.user_id)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True}


class PremiumImportBody(BaseModel):
    user_id: str
    csv: str


@reserving_router.post("/premium/import")
async def premium_import(b: PremiumImportBody):
    """CSV columns: month,vehicle_class,region,earned_premium (KES). Reserving role only."""
    with connect() as conn:
        require_actuary(conn, b.user_id)
        try:
            return {"success": True, "rows": reserving_actuarial.import_premium(conn, b.csv, b.user_id)}
        except (ValueError, KeyError) as e:
            raise HTTPException(status_code=400, detail=f"Could not import premiums: {e}")


EDITABLE_CONFIG = {"payment_pattern", "default_elr", "tail_factor", "assumed_inflation_annual", "drift_n_full", "total_loss_threshold_pct",
                   "bi_review_days", "garage_rate_per_hour_minor", "default_initial_reserve_minor", "injury_rules"}


@reserving_router.get("/config")
async def get_all_config():
    with connect() as conn:
        rows = conn.execute("SELECT key, value, updated_by, updated_at FROM reserving_config ORDER BY key").fetchall()
        import json as _json
        return {"success": True, "config": {r["key"]: {"value": _json.loads(r["value"]), "updated_by": r["updated_by"], "updated_at": r["updated_at"]} for r in rows}}


class ConfigBody(BaseModel):
    user_id: str
    value: object


@reserving_router.put("/config/{key}")
async def put_config(key: str, b: ConfigBody):
    """Payment patterns, ELR defaults, tail factor, injury rules... Reserving role only; every change is audited."""
    if key not in EDITABLE_CONFIG:
        raise HTTPException(status_code=400, detail=f"'{key}' is not editable")
    with connect() as conn:
        require_actuary(conn, b.user_id)
        rdb.set_config(conn, key, b.value, b.user_id)
        return {"success": True}


@reserving_router.get("/audit")
async def get_audit(limit: int = 100):
    with connect() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM reserving_audit ORDER BY id DESC LIMIT ?", (limit,))]
        return {"success": True, "audit": rows}


# ── monitoring, adequacy, inflation ────────────────────────────────────────
@reserving_router.get("/reports/monitoring")
async def report_monitoring(as_of: Optional[str] = None):
    with connect() as conn:
        return {"success": True, **reserving_actuarial.monitoring(conn, as_of)}


@reserving_router.get("/reports/adequacy")
async def report_adequacy(as_of: Optional[str] = None):
    with connect() as conn:
        return {"success": True, **reserving_actuarial.adequacy_backtest(conn, as_of),
                "snapshots": reserving_actuarial.snapshot_comparison(conn, as_of)}


class SnapshotBody(BaseModel):
    user_id: str


@reserving_router.post("/snapshots")
async def take_snapshot(b: SnapshotBody):
    with connect() as conn:
        require_actuary(conn, b.user_id)
        return {"success": True, "rows": reserving_actuarial.take_snapshot(conn, b.user_id)}


@reserving_router.get("/inflation")
async def get_inflation():
    with connect() as conn:
        return {"success": True, "indices": {k: reserving_actuarial.index_table(conn, k) for k in ("PARTS_LABOUR", "INJURY_MEDICAL")},
                "assumed_annual": rdb.get_config(conn, "assumed_inflation_annual")}


class IndexBody(BaseModel):
    user_id: str
    kind: str
    month: str
    index_value: float


@reserving_router.post("/inflation")
async def set_inflation_index(b: IndexBody):
    with connect() as conn:
        require_actuary(conn, b.user_id)
        try:
            reserving_actuarial.set_index(conn, b.kind, b.month, b.index_value, b.user_id)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        return {"success": True}
