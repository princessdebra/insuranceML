import pytest

import reserving_db as rdb
import reserving_injury as inj
import reserving_ledger as ledger


@pytest.fixture()
def iconn(rdb_conn):
    inj.init_injury(rdb_conn)
    return rdb_conn


def test_state_machine_happy_path():
    path = ["REPORTED", "LIABILITY_DECISION", "MEDICAL_EVIDENCE", "TREATMENT_REHAB", "VALUATION", "OFFER", "NEGOTIATION", "SETTLED_OR_COURT", "CLOSED"]
    for a, b in zip(path, path[1:]):
        assert inj.can_transition(a, b), (a, b)


def test_liability_denied_side_branch_ends_closed_without_going_through_valuation():
    assert inj.can_transition("LIABILITY_DECISION", "LIABILITY_DENIED")
    assert inj.can_transition("LIABILITY_DENIED", "CLOSED")
    assert not inj.can_transition("LIABILITY_DENIED", "MEDICAL_EVIDENCE")
    assert not inj.can_transition("REPORTED", "VALUATION")           # no skipping stages
    assert not inj.can_transition("CLOSED", "REPORTED")
    assert inj.can_transition("NEGOTIATION", "OFFER")                  # a revised offer is allowed


def test_valuation_worked_example_with_contributory_negligence(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001", "J. Otieno", "Whiplash and fractured wrist")
    inj.update_valuation(iconn, "CLM-M1", "ANL001", {
        "general_damages_minor": 400_000_00, "special_medical_minor": 120_000_00, "special_earnings_minor": 80_000_00,
        "special_care_minor": 20_000_00, "future_loss_minor": 180_000_00, "fault_pct": 25.0})
    v = inj.case_view(iconn, "CLM-M1")["valuation"]
    assert v["gross_minor"] == 800_000_00                     # 400 + (120 + 80 + 20) + 180
    assert v["contributory_reduction_minor"] == 200_000_00    # 25% of 800,000
    assert v["net_minor"] == 600_000_00


def test_general_damages_cap_comes_from_configuration(iconn):
    rules = rdb.get_config(iconn, "injury_rules")
    rules["general_damages_cap_minor"] = 300_000_00
    rdb.set_config(iconn, "injury_rules", rules, "ACT001")
    inj.open_case(iconn, "CLM-M1", "ANL001")
    inj.update_valuation(iconn, "CLM-M1", "ANL001", {"general_damages_minor": 500_000_00})
    v = inj.case_view(iconn, "CLM-M1")["valuation"]
    assert v["general_damages_capped"] and v["gross_minor"] == 300_000_00


def _advance(conn, to, **kw):
    return inj.transition(conn, "CLM-M1", to, "ANL001", **kw)


def test_every_transition_writes_a_reserve_event(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001")
    n0 = iconn.execute("SELECT COUNT(*) FROM reserve_event").fetchone()[0]
    _advance(iconn, "LIABILITY_DECISION", reserve_amount_minor=250_000_00)
    _advance(iconn, "MEDICAL_EVIDENCE", note="liability accepted")
    rows = iconn.execute("SELECT * FROM reserve_event ORDER BY id").fetchall()
    assert len(rows) == n0 + 2
    assert all(r["reason_code"] == "INJURY_STAGE_CHANGE" and r["coverage"] == "BODILY_INJURY" for r in rows)
    assert rows[0]["amount_minor"] == 250_000_00 and "REPORTED -> LIABILITY_DECISION" in rows[0]["note"]
    assert rows[1]["amount_minor"] == 250_000_00                          # no valuation yet: the review confirms the existing figure
    tr = iconn.execute("SELECT reserve_event_id FROM injury_transition WHERE to_state='MEDICAL_EVIDENCE'").fetchone()[0]
    assert tr == rows[1]["id"]


def test_reserve_follows_the_valuation_once_one_exists(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001")
    _advance(iconn, "LIABILITY_DECISION")
    _advance(iconn, "MEDICAL_EVIDENCE")
    _advance(iconn, "TREATMENT_REHAB")
    inj.update_valuation(iconn, "CLM-M1", "ANL001", {"general_damages_minor": 200_000_00, "special_medical_minor": 100_000_00, "fault_pct": 10.0})
    _advance(iconn, "VALUATION")
    assert ledger.coverage_position(iconn, "CLM-M1", "BODILY_INJURY")["case_reserve_minor"] == 270_000_00     # 300,000 less 10%


def test_denied_liability_closes_with_no_further_payment(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001")
    _advance(iconn, "LIABILITY_DECISION", reserve_amount_minor=300_000_00)
    _advance(iconn, "LIABILITY_DENIED", note="insured not at fault")
    _advance(iconn, "CLOSED")
    pos = ledger.coverage_position(iconn, "CLM-M1", "BODILY_INJURY")
    assert pos["case_reserve_minor"] == 0 and pos["outstanding_minor"] == 0 and pos["paid_minor"] == 0


def test_illegal_transition_is_rejected_and_writes_nothing(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001")
    n = iconn.execute("SELECT COUNT(*) FROM reserve_event").fetchone()[0]
    with pytest.raises(inj.InjuryError):
        _advance(iconn, "OFFER")
    assert iconn.execute("SELECT COUNT(*) FROM reserve_event").fetchone()[0] == n
    assert inj.get_case(iconn, "CLM-M1")["state"] == "REPORTED"


def test_interim_payments_reduce_the_balance(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001")
    for s in ("LIABILITY_DECISION", "MEDICAL_EVIDENCE"):
        _advance(iconn, s)
    assert inj.interim_allowed("MEDICAL_EVIDENCE") and not inj.interim_allowed("REPORTED") and not inj.interim_allowed("SETTLED_OR_COURT")
    inj.update_valuation(iconn, "CLM-M1", "ANL001", {"general_damages_minor": 300_000_00})
    ledger.add_payment(iconn, claim_id="CLM-M1", coverage="BODILY_INJURY", amount_minor=50_000_00, payee="Hospital", recorded_by="ANL001", kind="INTERIM")
    v = inj.case_view(iconn, "CLM-M1")["valuation"]
    assert v["interim_paid_minor"] == 50_000_00 and v["balance_after_interim_minor"] == 250_000_00


def test_fault_percentage_must_be_a_percentage(iconn):
    inj.open_case(iconn, "CLM-M1", "ANL001")
    with pytest.raises(inj.InjuryError):
        inj.update_valuation(iconn, "CLM-M1", "ANL001", {"fault_pct": 140})
