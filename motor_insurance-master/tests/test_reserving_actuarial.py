import pytest

import reserving_actuarial as act
import reserving_calc as calc
import reserving_db as rdb
import reserving_seed


@pytest.fixture()
def aconn(rdb_conn):
    act.init_actuarial(rdb_conn)
    return rdb_conn


def _pay(conn, cid, acc, cov, month, amount_minor):
    conn.execute("INSERT OR IGNORE INTO claim_reserving_meta (claim_id, line_of_business, accident_month, vehicle_class, region, status) VALUES (?, 'motor', ?, 'saloon', 'Nairobi', 'OPEN')", (cid, acc))
    conn.execute("INSERT INTO claim_payment (claim_id, line_of_business, coverage, amount_minor, payee, paid_at) VALUES (?, 'motor', ?, ?, 'x', ?)",
                 (cid, cov, amount_minor, f"{month}-15 10:00:00"))
    conn.commit()


def _worked_ledger(conn):
    """The 5 x 5 example from test_reserving_calc, in KES x 100, one claim per accident month."""
    tri = {"2026-01": [1000, 1500, 1800, 1890, 1927.8], "2026-02": [1100, 1650, 1980, 2079], "2026-03": [1200, 1800, 2160],
           "2026-04": [1300, 1950], "2026-05": [1400]}
    for i, (acc, row) in enumerate(tri.items()):
        prev = 0.0
        for dev, cum in enumerate(row):
            _pay(conn, f"C{i}", acc, "OWN_DAMAGE", calc.add_months(acc, dev), int(round((cum - prev) * 100)))
            prev = cum


def test_triangle_from_the_ledger_matches_the_worked_example(aconn):
    _worked_ledger(aconn)
    t = act.triangle_view(aconn, "OWN_DAMAGE", "paid", as_of="2026-05")
    assert t["origins"] == ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05"]
    assert t["cumulative"]["2026-03"] == [120000, 180000, 216000, None, None]
    assert t["factors"] == pytest.approx([1.5, 1.2, 1.05, 1.02])


def test_three_methods_side_by_side(aconn):
    _worked_ledger(aconn)
    for acc, ep in (("2026-01", 2500), ("2026-02", 2700), ("2026-03", 2900), ("2026-04", 3000), ("2026-05", 3000)):
        aconn.execute("INSERT INTO earned_premium (month, vehicle_class, region, amount_minor) VALUES (?, 'all', 'all', ?)", (acc, ep * 100))
    aconn.commit()
    act.set_elr(aconn, "2026-05", "OWN_DAMAGE", 0.8, "ACT001")
    res = act.analyse_coverage(aconn, "OWN_DAMAGE", as_of="2026-05")
    p = {x["accident_period"]: x for x in res["periods"]}["2026-05"]
    assert p["paid_minor"] == 140000
    assert p["chain_ladder_ultimate_minor"] == pytest.approx(int(round(1400 * 1.9278 * 100)), abs=2)       # 269,892
    assert p["elr_ultimate_minor"] == 3000 * 100 * 8 // 10                                                  # 240,000
    assert p["bf_ultimate_minor"] == pytest.approx(int(round((1400 + 3000 * 0.8 * (1 - 1 / 1.9278)) * 100)), abs=2)
    assert p["selection_is_default"] and p["selected_method"] == "BORNHUETTER_FERGUSON"          # a recent month defaults to BF
    assert p["selected_ultimate_minor"] == p["bf_ultimate_minor"]


def test_recent_defaults_to_bf_and_mature_to_chain_ladder(aconn):
    for i, acc in enumerate(calc.month_range("2025-01", "2026-05")):
        _pay(aconn, f"M{i}", acc, "OWN_DAMAGE", acc, 100_000)
        aconn.execute("INSERT INTO earned_premium (month, vehicle_class, region, amount_minor) VALUES (?, 'all', 'all', 500000)", (acc,))
    aconn.commit()
    by = {p["accident_period"]: p for p in act.analyse_coverage(aconn, "OWN_DAMAGE", as_of="2026-05")["periods"]}
    assert by["2025-01"]["selected_method"] == "CHAIN_LADDER"
    assert by["2026-05"]["selected_method"] == "BORNHUETTER_FERGUSON"


def test_selecting_a_method_records_who_and_when_and_is_audited(aconn):
    _worked_ledger(aconn)
    aconn.execute("INSERT INTO earned_premium (month, vehicle_class, region, amount_minor) VALUES ('2026-05','all','all', 300000)")
    aconn.commit()
    act.select_method(aconn, "2026-05", "OWN_DAMAGE", "CHAIN_LADDER", "ACT001")
    p = {x["accident_period"]: x for x in act.analyse_coverage(aconn, "OWN_DAMAGE", as_of="2026-05")["periods"]}["2026-05"]
    assert p["selected_method"] == "CHAIN_LADDER" and p["selected_by"] == "ACT001" and p["selected_at"] and not p["selection_is_default"]
    assert aconn.execute("SELECT COUNT(*) FROM reserving_audit WHERE action = 'METHOD_SELECTED' AND user_id = 'ACT001'").fetchone()[0] == 1
    with pytest.raises(ValueError):
        act.select_method(aconn, "2026-05", "OWN_DAMAGE", "GUESS", "ACT001")


def test_no_premium_falls_back_to_chain_ladder(aconn):
    _worked_ledger(aconn)
    p = {x["accident_period"]: x for x in act.analyse_coverage(aconn, "OWN_DAMAGE", as_of="2026-05")["periods"]}["2026-05"]
    assert p["selected_method"] == "CHAIN_LADDER"


def test_ibnr_is_selected_ultimate_minus_incurred(aconn):
    _worked_ledger(aconn)
    aconn.execute("INSERT INTO reserve_event (claim_id, line_of_business, coverage, reserve_type, amount_minor, set_by, reason_code, created_at) VALUES ('C4','motor','OWN_DAMAGE','CASE',200000,'x','INITIAL_ADJUSTER','2026-05-02 09:00:00')")
    aconn.commit()
    p = {x["accident_period"]: x for x in act.analyse_coverage(aconn, "OWN_DAMAGE", as_of="2026-05")["periods"]}["2026-05"]
    assert p["incurred_minor"] == 200000                                    # case reserve above paid 140000
    assert p["ibnr_minor"] == p["selected_ultimate_minor"] - 200000


def test_premium_csv_import(aconn):
    n = act.import_premium(aconn, "month,vehicle_class,region,earned_premium\n2026-01,saloon,Nairobi,1000000\n2026-01,,,250000", "ACT001")
    assert n == 2 and act.premium_by_month(aconn)["2026-01"] == 1_250_000_00
    with pytest.raises(ValueError):
        act.import_premium(aconn, "month,earned_premium\n2026/01,5", "ACT001")


def test_elr_must_be_a_ratio(aconn):
    with pytest.raises(ValueError):
        act.set_elr(aconn, "2026-01", "OWN_DAMAGE", 65, "ACT001")


def test_seeded_portfolio_produces_sensible_methods(aconn):
    reserving_seed.seed_sample(aconn, as_of="2026-10", months=24, seed=3, claims_per_month=(20, 30))
    for cov in rdb.COVERAGES:
        res = act.analyse_coverage(aconn, cov, as_of="2026-10")
        assert len(res["periods"]) == 24
        assert res["totals"]["paid_minor"] > 0
        assert all(f is None or f >= 1.0 or cov == "BODILY_INJURY" for f in res["paid_factors"][:3])
        recent = res["periods"][-1]
        assert recent["chain_ladder_ultimate_minor"] >= recent["paid_minor"]
