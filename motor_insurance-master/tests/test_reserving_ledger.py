from datetime import datetime

import pytest

import reserving_db as rdb
import reserving_ledger as ledger
import reserving_lines
import reserving_motor  # noqa: F401


def test_to_minor_is_exact():
    assert rdb.to_minor(0.1 + 0.2) == 30          # no float noise reaches the ledger
    assert rdb.to_minor("185000") == 18_500_000
    assert rdb.to_minor(1234.565) == 123457       # half-up on the cent


def test_outstanding_and_incurred(rdb_conn):
    ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=100_000_00, set_by="ANL001", reason_code="INITIAL_ADJUSTER")
    ledger.add_payment(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=30_000_00, payee="Garage", recorded_by="ANL001")
    ledger.add_payment(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=20_000_00, payee="Garage", recorded_by="ANL001")
    p = ledger.coverage_position(rdb_conn, "CLM-M1", "OWN_DAMAGE")
    assert p["paid_minor"] == 50_000_00
    assert p["outstanding_minor"] == 50_000_00            # latest reserve - paid
    assert p["incurred_minor"] == 100_000_00              # paid + outstanding


def test_reserve_revision_is_a_new_row_never_an_update(rdb_conn):
    a = ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="BODILY_INJURY", amount_minor=200_000_00, set_by="ANL001", reason_code="INITIAL_ADJUSTER")
    b = ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="BODILY_INJURY", amount_minor=350_000_00, set_by="ANL001", reason_code="NEW_INFORMATION")
    assert b > a
    rows = rdb_conn.execute("SELECT amount_minor FROM reserve_event WHERE claim_id='CLM-M1' ORDER BY id").fetchall()
    assert [r[0] for r in rows] == [200_000_00, 350_000_00]          # both kept
    assert ledger.coverage_position(rdb_conn, "CLM-M1", "BODILY_INJURY")["case_reserve_minor"] == 350_000_00
    assert ledger.reserve_history(rdb_conn, "CLM-M1")[1]["previous_minor"] == 200_000_00


def test_reason_code_is_mandatory(rdb_conn):
    with pytest.raises(ledger.LedgerError):
        ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=1, set_by="ANL001", reason_code="")
    with pytest.raises(ledger.LedgerError):
        ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=1, set_by="ANL001", reason_code="WHIM")


def test_unknown_coverage_and_bad_amounts_rejected(rdb_conn):
    with pytest.raises(ledger.LedgerError):
        ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="FIRE", amount_minor=1, set_by="x", reason_code="NEW_INFORMATION")
    with pytest.raises(ledger.LedgerError):
        ledger.add_payment(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=0, payee="x", recorded_by="x")


def test_over_payment_is_flagged_not_negative(rdb_conn):
    ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=10_000_00, set_by="ANL001", reason_code="INITIAL_ADJUSTER")
    ledger.add_payment(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=12_000_00, payee="Garage", recorded_by="ANL001")
    p = ledger.coverage_position(rdb_conn, "CLM-M1", "OWN_DAMAGE")
    assert p["outstanding_minor"] == 0 and p["over_paid"] and p["incurred_minor"] == 12_000_00


def test_bodily_injury_review_prompt_after_90_days(rdb_conn):
    ledger.add_reserve(rdb_conn, claim_id="CLM-M1", coverage="BODILY_INJURY", amount_minor=1, set_by="ANL001",
                       reason_code="INITIAL_ADJUSTER", created_at="2026-06-01 09:00:00")
    due = ledger.review_due(rdb_conn, "CLM-M1", "BODILY_INJURY", 90, now=datetime(2026, 9, 1))
    assert due["due"] and due["days_since_review"] == 91
    assert not ledger.review_due(rdb_conn, "CLM-M1", "BODILY_INJURY", 90, now=datetime(2026, 7, 1))["due"]


def test_register_claim_suggests_reserves_adjuster_can_override(rdb_conn):
    st = reserving_lines.get_strategy("motor")
    st.register_claim(rdb_conn, "CLM-M1")
    pos = {c: ledger.coverage_position(rdb_conn, "CLM-M1", c) for c in st.coverages}
    assert all(p["has_reserve"] and p["last_set_by"] == "system" and p["last_reason"] == "INITIAL_SUGGESTED" for p in pos.values())
    assert pos["OWN_DAMAGE"]["case_reserve_minor"] == rdb.DEFAULT_CONFIG["default_initial_reserve_minor"]["OWN_DAMAGE"]
    meta = rdb_conn.execute("SELECT * FROM claim_reserving_meta WHERE claim_id='CLM-M1'").fetchone()
    assert meta["region"] == "Nairobi" and meta["accident_month"] == "2026-09" and meta["initial_confirmed_by"] is None


def test_suggestion_learns_from_closed_claims_of_same_class(rdb_conn):
    st = reserving_lines.get_strategy("motor")
    for i, final in enumerate((100_000_00, 200_000_00)):
        cid = f"OLD-{i}"
        rdb_conn.execute("INSERT INTO claim_reserving_meta (claim_id, vehicle_class, status, accident_month) VALUES (?, 'saloon', 'CLOSED', '2026-01')", (cid,))
        ledger.add_reserve(rdb_conn, claim_id=cid, coverage="OWN_DAMAGE", amount_minor=final, set_by="x", reason_code="CLOSURE")
    s = st.suggest_initial_reserves(rdb_conn, "CLM-M1", {"vehicle_class": "saloon"})
    assert s["OWN_DAMAGE"]["amount_minor"] == 150_000_00
    assert "average of 2 closed" in s["OWN_DAMAGE"]["basis"]


def test_closing_zeroes_outstanding_with_new_events(rdb_conn):
    st = reserving_lines.get_strategy("motor")
    st.register_claim(rdb_conn, "CLM-M1")
    ledger.add_payment(rdb_conn, claim_id="CLM-M1", coverage="OWN_DAMAGE", amount_minor=40_000_00, payee="Garage", recorded_by="ANL001")
    before = rdb_conn.execute("SELECT COUNT(*) FROM reserve_event").fetchone()[0]
    ledger.close_claim(rdb_conn, "CLM-M1", "ANL001")
    assert rdb_conn.execute("SELECT COUNT(*) FROM reserve_event").fetchone()[0] > before     # appended, not edited
    assert ledger.coverage_position(rdb_conn, "CLM-M1", "OWN_DAMAGE")["outstanding_minor"] == 0


def test_only_motor_is_enabled_and_lob_backfill_leaves_domestic_alone(rdb_conn):
    assert reserving_lines.enabled_lines() == ["motor"]
    assert reserving_lines.get_strategy("domestic") is None
    assert rdb.backfill_line_of_business(rdb_conn) == 2
    lobs = dict(rdb_conn.execute("SELECT claim_id, line_of_business FROM claims").fetchall())
    assert lobs == {"CLM-M1": "motor", "CLM-D1": "domestic"}
