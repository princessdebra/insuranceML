"""
Bodily-injury compensation journey for motor claims.

State machine:  REPORTED -> LIABILITY_DECISION -> MEDICAL_EVIDENCE -> TREATMENT_REHAB -> VALUATION -> OFFER ->
NEGOTIATION -> SETTLED_OR_COURT -> CLOSED, with LIABILITY_DECISION -> LIABILITY_DENIED -> CLOSED (no payment) as the
side branch. Every transition forces a reserve review: a new BODILY_INJURY reserve_event is written (with the stage
change as its reason), either at the amount the adjuster enters or at the current valuation.

Jurisdiction-specific rules (tariffs, caps) are read from reserving_config['injury_rules'] -- nothing is hard-coded.
"""
import sqlite3
from typing import Dict, List, Optional

import reserving_db as rdb
import reserving_ledger as ledger
from reserving_db import audit, now_iso

STATES = ["REPORTED", "LIABILITY_DECISION", "MEDICAL_EVIDENCE", "TREATMENT_REHAB", "VALUATION", "OFFER", "NEGOTIATION",
          "SETTLED_OR_COURT", "CLOSED"]
SIDE_STATES = ["LIABILITY_DENIED"]

TRANSITIONS: Dict[str, List[str]] = {
    "REPORTED": ["LIABILITY_DECISION"],
    "LIABILITY_DECISION": ["MEDICAL_EVIDENCE", "LIABILITY_DENIED"],
    "LIABILITY_DENIED": ["CLOSED"],
    "MEDICAL_EVIDENCE": ["TREATMENT_REHAB"],
    "TREATMENT_REHAB": ["VALUATION"],
    "VALUATION": ["OFFER"],
    "OFFER": ["NEGOTIATION", "SETTLED_OR_COURT"],
    "NEGOTIATION": ["OFFER", "SETTLED_OR_COURT"],
    "SETTLED_OR_COURT": ["CLOSED"],
    "CLOSED": [],
}

# interim payments make sense once liability is accepted and treatment is under way, until settlement
INTERIM_PAYMENT_STATES = {"MEDICAL_EVIDENCE", "TREATMENT_REHAB", "VALUATION", "OFFER", "NEGOTIATION"}

VALUATION_FIELDS = ["general_damages_minor", "special_medical_minor", "special_earnings_minor", "special_care_minor",
                    "future_loss_minor", "offer_minor"]


class InjuryError(ValueError):
    pass


def can_transition(from_state: str, to_state: str) -> bool:
    return to_state in TRANSITIONS.get(from_state, [])


def interim_allowed(state: str) -> bool:
    return state in INTERIM_PAYMENT_STATES


def init_injury(conn: sqlite3.Connection) -> None:
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS injury_case (
        claim_id TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT 'REPORTED',
        claimant_name TEXT,
        injury_description TEXT,
        fault_pct REAL NOT NULL DEFAULT 0,              -- the injured person's own share of fault (contributory negligence)
        liability_note TEXT,
        general_damages_minor INTEGER NOT NULL DEFAULT 0,
        special_medical_minor INTEGER NOT NULL DEFAULT 0,
        special_earnings_minor INTEGER NOT NULL DEFAULT 0,
        special_care_minor INTEGER NOT NULL DEFAULT 0,
        future_loss_minor INTEGER NOT NULL DEFAULT 0,
        offer_minor INTEGER NOT NULL DEFAULT 0,
        opened_by TEXT,
        opened_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS injury_transition (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        claim_id TEXT NOT NULL,
        from_state TEXT,
        to_state TEXT NOT NULL,
        by_user TEXT NOT NULL,
        note TEXT,
        reserve_event_id INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_injury_transition_claim ON injury_transition(claim_id, id);
    """)
    conn.commit()


def valuation(conn: sqlite3.Connection, case: Dict) -> Dict:
    """Gross -> contributory-negligence reduction -> net, less interim payments already made."""
    rules = rdb.get_config(conn, "injury_rules") or {}
    cap = rules.get("general_damages_cap_minor")
    general = case["general_damages_minor"]
    capped = False
    if cap is not None and general > cap:
        general, capped = int(cap), True
    special = case["special_medical_minor"] + case["special_earnings_minor"] + case["special_care_minor"]
    gross = general + special + case["future_loss_minor"]
    fault = max(0.0, min(100.0, float(case["fault_pct"] or 0)))
    applies = rules.get("contributory_negligence_applies", True)
    reduction = int(round(gross * fault / 100.0)) if applies else 0
    net = gross - reduction
    if case["state"] == "LIABILITY_DENIED" or (case["state"] == "CLOSED" and (case.get("liability_note") or "").startswith("DENIED")):
        net = 0
    interim = conn.execute("SELECT COALESCE(SUM(amount_minor),0) s FROM claim_payment WHERE claim_id = ? AND coverage = 'BODILY_INJURY' AND kind = 'INTERIM'",
                           (case["claim_id"],)).fetchone()["s"]
    return {
        "general_damages_minor": general, "general_damages_capped": capped, "special_damages_minor": special,
        "future_loss_minor": case["future_loss_minor"], "gross_minor": gross, "fault_pct": fault,
        "contributory_reduction_minor": reduction, "net_minor": net, "interim_paid_minor": interim,
        "balance_after_interim_minor": max(0, net - interim), "tariff_note": rules.get("tariff_note"),
    }


def get_case(conn: sqlite3.Connection, claim_id: str) -> Optional[Dict]:
    row = conn.execute("SELECT * FROM injury_case WHERE claim_id = ?", (claim_id,)).fetchone()
    return dict(row) if row else None


def case_view(conn: sqlite3.Connection, claim_id: str) -> Optional[Dict]:
    case = get_case(conn, claim_id)
    if not case:
        return None
    transitions = [dict(r) for r in conn.execute("SELECT * FROM injury_transition WHERE claim_id = ? ORDER BY id", (claim_id,))]
    return {"case": case, "valuation": valuation(conn, case), "transitions": transitions,
            "allowed_next": TRANSITIONS.get(case["state"], []), "interim_allowed": interim_allowed(case["state"]),
            "states": STATES, "side_states": SIDE_STATES}


def open_case(conn: sqlite3.Connection, claim_id: str, user_id: str, claimant_name: str = "", description: str = "") -> Dict:
    if get_case(conn, claim_id):
        raise InjuryError("An injury case is already open for this claim")
    conn.execute("INSERT INTO injury_case (claim_id, state, claimant_name, injury_description, opened_by) VALUES (?, 'REPORTED', ?, ?, ?)",
                 (claim_id, claimant_name, description, user_id))
    conn.execute("INSERT INTO injury_transition (claim_id, from_state, to_state, by_user, note) VALUES (?, NULL, 'REPORTED', ?, 'Injury reported')",
                 (claim_id, user_id))
    audit(conn, user_id, "INJURY_CASE_OPENED", claim_id, None, {"claimant": claimant_name})
    conn.commit()
    return case_view(conn, claim_id)


_SETTABLE_COLUMNS = frozenset(VALUATION_FIELDS) | {"fault_pct", "liability_note", "claimant_name", "injury_description"}


def update_valuation(conn: sqlite3.Connection, claim_id: str, user_id: str, fields: Dict) -> Dict:
    case = get_case(conn, claim_id)
    if not case:
        raise InjuryError("No injury case on this claim")
    if case["state"] in ("CLOSED",):
        raise InjuryError("This injury case is closed")
    sets, args = [], []
    for k, v in fields.items():
        if k in VALUATION_FIELDS:
            if not isinstance(v, int) or v < 0:
                raise InjuryError(f"{k} must be a non-negative integer number of minor units")
            sets.append(f"{k} = ?")
            args.append(v)
        elif k == "fault_pct":
            if not (0 <= float(v) <= 100):
                raise InjuryError("fault_pct must be between 0 and 100")
            sets.append("fault_pct = ?")
            args.append(float(v))
        elif k in ("liability_note", "claimant_name", "injury_description"):
            sets.append(f"{k} = ?")
            args.append(str(v))
    if not sets:
        raise InjuryError("Nothing to update")
    # Defence in depth: only these fixed column names may ever be interpolated into the SET clause.
    if not all(c.split(" = ")[0] in _SETTABLE_COLUMNS for c in sets):
        raise InjuryError("Unsupported field")
    args += [now_iso(), claim_id]
    conn.execute(f"UPDATE injury_case SET {', '.join(sets)}, updated_at = ? WHERE claim_id = ?", args)
    audit(conn, user_id, "INJURY_VALUATION_UPDATED", claim_id, case, fields)
    conn.commit()
    return case_view(conn, claim_id)


def transition(conn: sqlite3.Connection, claim_id: str, to_state: str, user_id: str, note: str = "",
               reserve_amount_minor: Optional[int] = None, line_of_business: str = "motor", coverages=rdb.COVERAGES) -> Dict:
    """Moves the case and writes the mandatory reserve review. The reserve defaults to the current net valuation (or
    nil when liability is denied); the adjuster can override it with their own figure."""
    case = get_case(conn, claim_id)
    if not case:
        raise InjuryError("No injury case on this claim")
    frm = case["state"]
    if not can_transition(frm, to_state):
        raise InjuryError(f"Cannot move an injury case from {frm} to {to_state}")
    conn.execute("UPDATE injury_case SET state = ?, updated_at = ? WHERE claim_id = ?", (to_state, now_iso(), claim_id))
    if to_state == "LIABILITY_DENIED":
        conn.execute("UPDATE injury_case SET liability_note = ? WHERE claim_id = ?", (f"DENIED: {note}" if note else "DENIED", claim_id))
    conn.commit()
    updated = get_case(conn, claim_id)
    val = valuation(conn, updated)
    pos = ledger.coverage_position(conn, claim_id, "BODILY_INJURY")
    if reserve_amount_minor is not None:
        amount = reserve_amount_minor
    elif to_state in ("LIABILITY_DENIED",):
        amount = pos["paid_minor"]                       # nothing further will be paid
    elif to_state == "CLOSED":
        amount = pos["paid_minor"]
    elif val["gross_minor"] > 0:
        amount = val["net_minor"]
    else:
        amount = pos["case_reserve_minor"]               # no valuation yet: the review confirms the existing figure
    eid = ledger.add_reserve(conn, claim_id=claim_id, coverage="BODILY_INJURY", amount_minor=amount, set_by=user_id,
                             reason_code="INJURY_STAGE_CHANGE", note=f"{frm} -> {to_state}" + (f": {note}" if note else ""),
                             line_of_business=line_of_business, allowed_coverages=coverages)
    conn.execute("INSERT INTO injury_transition (claim_id, from_state, to_state, by_user, note, reserve_event_id) VALUES (?,?,?,?,?,?)",
                 (claim_id, frm, to_state, user_id, note, eid))
    audit(conn, user_id, "INJURY_TRANSITION", claim_id, frm, to_state)
    conn.commit()
    return case_view(conn, claim_id)
