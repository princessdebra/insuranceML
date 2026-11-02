import pytest

import reserving_calc as calc
import reserving_db as rdb
import reserving_ledger as ledger
import reserving_reports as reports
import reserving_seed


# ── pure projection maths: a worked example ────────────────────────────────
def test_project_payouts_worked_example():
    # KES 1,000,000 outstanding own damage, paid 50% / 30% / 20% over the next three months.
    out = calc.project_payouts({"OWN_DAMAGE": 100_000_000}, {"OWN_DAMAGE": [0.5, 0.3, 0.2]}, horizons=(1, 3, 6, 12))
    assert out["OWN_DAMAGE"] == {1: 50_000_000, 3: 100_000_000, 6: 100_000_000, 12: 100_000_000}


def test_pattern_is_normalised_so_an_edited_pattern_cannot_over_pay():
    out = calc.project_payouts({"X": 1000}, {"X": [2, 2, 1]}, horizons=(1, 2, 3))   # sums to 5, not 1
    assert out["X"] == {1: 400, 2: 800, 3: 1000}


def test_unknown_pattern_projects_nothing_rather_than_guessing():
    assert calc.project_payouts({"X": 1000}, {}, horizons=(1,))["X"][1] == 0


def test_remaining_pattern_for_an_older_claim():
    shares = [0.5, 0.3, 0.15, 0.05]
    # a claim already at development month 1: the money still to come is 0.15 : 0.05 -> 75% / 25%
    assert calc.pattern_from_development(shares, 1) == pytest.approx([0.75, 0.25])
    assert calc.pattern_from_development(shares, 3) == []        # nothing left to emerge


def test_learn_incremental_shares():
    assert calc.learn_incremental_shares({0: 50.0, 1: 30.0, 3: 20.0}) == pytest.approx([0.5, 0.3, 0.0, 0.2])
    assert calc.learn_incremental_shares({}) is None
    assert calc.learn_incremental_shares({0: 0.2}) is None


def test_month_helpers():
    assert calc.add_months("2026-11", 3) == "2027-02"
    assert calc.months_between("2025-12", "2026-03") == 3
    assert calc.month_range("2026-01", "2026-03") == ["2026-01", "2026-02", "2026-03"]


# ── the report over a tiny hand-built ledger ───────────────────────────────
def _claim(conn, cid, acc, status="OPEN"):
    conn.execute("INSERT INTO claim_reserving_meta (claim_id, line_of_business, accident_month, vehicle_class, region, status) VALUES (?,?,?,?,?,?)",
                 (cid, "motor", acc, "saloon", "Nairobi", status))
    conn.commit()


def test_monthly_report_small_ledger(rdb_conn):
    _claim(rdb_conn, "A", "2026-09")
    _claim(rdb_conn, "B", "2026-10")
    ledger.add_reserve(rdb_conn, claim_id="A", coverage="OWN_DAMAGE", amount_minor=100_000_00, set_by="x", reason_code="INITIAL_ADJUSTER")
    ledger.add_reserve(rdb_conn, claim_id="B", coverage="OWN_DAMAGE", amount_minor=60_000_00, set_by="x", reason_code="INITIAL_ADJUSTER")
    ledger.add_reserve(rdb_conn, claim_id="B", coverage="BODILY_INJURY", amount_minor=500_000_00, set_by="x", reason_code="INITIAL_ADJUSTER")
    ledger.add_payment(rdb_conn, claim_id="A", coverage="OWN_DAMAGE", amount_minor=40_000_00, payee="G", recorded_by="x", paid_at="2026-10-05 10:00:00")
    ledger.add_payment(rdb_conn, claim_id="A", coverage="OWN_DAMAGE", amount_minor=10_000_00, payee="G", recorded_by="x", paid_at="2026-11-02 10:00:00")
    rep = reports.monthly_report(rdb_conn, "2026-11")
    assert rep["paid_this_month"]["OWN_DAMAGE"] == 10_000_00                     # only the November payment
    assert rep["outstanding_case_reserves"]["OWN_DAMAGE"] == (100_000_00 - 50_000_00) + 60_000_00
    assert rep["outstanding_case_reserves"]["BODILY_INJURY"] == 500_000_00
    own = rep["expected_payout"]["OWN_DAMAGE"]
    default = rdb.DEFAULT_CONFIG["payment_pattern"]["OWN_DAMAGE"]
    rate = rdb.DEFAULT_CONFIG["assumed_inflation_annual"]["PARTS_LABOUR"]
    # month-1 money is inflated one month at the assumed annual rate; the whole pattern clears within the 12-month horizon
    assert own["1"] == int(round(calc.project_inflated(110_000_00 * default[0] / sum(default), rate, 1)))
    assert 110_000_00 < own["12"] < 110_000_00 * (1 + rate)
    assert rep["pattern_source"]["OWN_DAMAGE"] == "configured default pattern"
    acc = {r["accident_month"]: r for r in rep["paid_by_accident_month"]}
    assert acc["2026-09"]["OWN_DAMAGE"] == 50_000_00


def test_closed_claims_carry_no_outstanding(rdb_conn):
    _claim(rdb_conn, "C", "2026-08", status="CLOSED")
    ledger.add_reserve(rdb_conn, claim_id="C", coverage="OWN_DAMAGE", amount_minor=90_000_00, set_by="x", reason_code="INITIAL_ADJUSTER")
    assert reports.monthly_report(rdb_conn, "2026-11")["outstanding_total"] == 0


def test_sample_data_is_reproducible_labelled_and_removable(rdb_conn):
    a = reserving_seed.seed_sample(rdb_conn, as_of="2026-10", months=12, seed=7, claims_per_month=(8, 10))
    b = reserving_seed.seed_sample(rdb_conn, as_of="2026-10", months=12, seed=7, claims_per_month=(8, 10))
    assert a["claims"] == b["claims"] and a["payments"] == b["payments"]          # same seed, same data (and reseed replaces)
    assert rdb_conn.execute("SELECT COUNT(*) FROM claim_reserving_meta WHERE is_sample = 0").fetchone()[0] == 0
    assert rdb_conn.execute("SELECT COUNT(*) FROM claim_reserving_meta").fetchone()[0] == a["claims"]
    assert rdb_conn.execute("SELECT COUNT(*) FROM claims WHERE claim_id LIKE 'SMP-%'").fetchone()[0] == 0   # never in the real claims table
    rep = reports.monthly_report(rdb_conn, "2026-11")
    assert rep["outstanding_total"] > 0 and rep["paid_by_accident_month"]
    reserving_seed.clear_sample(rdb_conn)
    assert rdb_conn.execute("SELECT COUNT(*) FROM reserve_event").fetchone()[0] == 0


def test_inflated_projection_worked_example():
    # KES 1,000 at today's prices, paid 50% next month and 50% the month after, 12% a year assumed
    out = calc.project_payouts_inflated({"X": 1000}, {"X": [0.5, 0.5]}, {"X": 0.12}, horizons=(1, 2))
    m1 = 500 * 1.12 ** (1 / 12)
    m2 = 500 * 1.12 ** (2 / 12)
    assert out["X"][1] == int(round(m1))
    assert out["X"][2] == int(round(m1 + m2))
    assert calc.project_payouts_inflated({"X": 1000}, {"X": [1.0]}, {"X": 0.0}, horizons=(1,))["X"][1] == 1000
