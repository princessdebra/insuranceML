import pytest

import reserving_actuarial as act
import reserving_calc as calc
import reserving_db as rdb
import reserving_seed


@pytest.fixture(scope="module")
def seeded(tmp_path_factory):
    import sqlite3
    path = str(tmp_path_factory.mktemp("m") / "m.db")
    c = sqlite3.connect(path)
    c.executescript("CREATE TABLE claims (claim_id TEXT PRIMARY KEY, policy_id TEXT, line_of_business TEXT); "
                    "CREATE TABLE policies (policy_id TEXT, policy_type TEXT); CREATE TABLE analysts (analyst_id TEXT, name TEXT, active_status INTEGER)")
    c.commit(); c.close()
    rdb.set_db_path(path)
    with rdb.connect() as conn:
        rdb.init_ledger(conn)
        act.init_actuarial(conn)
        reserving_seed.seed_sample(conn, as_of="2026-10", months=24, seed=42)
        yield conn
    rdb.set_db_path(None)


def test_restater_uses_the_index_for_the_coverage(seeded):
    fn = act.build_restater(seeded, "OWN_DAMAGE", "2026-10")
    older = fn(1000.0, "2025-01")
    newer = fn(1000.0, "2026-09")
    assert older > newer > 999.0                       # older money is uplifted more
    # parts/labour (6%) and injury (4%) indices differ, so the same payment restates differently
    assert fn(1000.0, "2025-01") > act.build_restater(seeded, "BODILY_INJURY", "2026-10")(1000.0, "2025-01")


def test_restating_changes_the_triangle_but_not_the_shape(seeded):
    raw = act.triangle_view(seeded, "OWN_DAMAGE", "paid", "2026-10")
    adj = act.triangle_view(seeded, "OWN_DAMAGE", "paid", "2026-10", act.build_restater(seeded, "OWN_DAMAGE", "2026-10"))
    first = raw["origins"][0]
    assert adj["cumulative"][first][0] > raw["cumulative"][first][0]


def test_planted_drift_is_found_and_small_units_are_not_noise(seeded):
    mon = act.monitoring(seeded, "2026-10")
    assert mon["months"] and mon["segments"]
    assert "vehicle class: matatu_psv" in mon["flagged_segments"]          # the planted hot class
    for s in mon["segments"]:
        if s["claims"] < 8:
            assert s["flag"] is None                                        # credibility weighting protects tiny units
    assert mon["long_run_ratio"] > 0


def test_adequacy_backtest_compares_old_estimates_with_what_happened(seeded):
    ad = act.adequacy_backtest(seeded, "2026-10", lags=(3, 6))
    assert set(ad["tests"]) == set(rdb.COVERAGES)
    for tests in ad["tests"].values():
        assert [t["lag_months"] for t in tests] == [3, 6]
        for t in tests:
            assert t["estimated_reserve_minor"] >= 0 and t["verdict"] in ("ADEQUATE", "INADEQUATE", "REDUNDANT", None)


def test_snapshot_then_compare_later(seeded):
    n = act.take_snapshot(seeded, "ACT001", as_of="2026-07")
    assert n > 0
    comp = act.snapshot_comparison(seeded, "2026-10")
    assert {c["coverage"] for c in comp} == set(rdb.COVERAGES) and all(c["snapshot_as_of"] == "2026-07" for c in comp)


def test_index_edits_are_validated_and_audited(seeded):
    act.set_index(seeded, "PARTS_LABOUR", "2026-12", 140.0, "ACT001")
    assert act.index_table(seeded, "PARTS_LABOUR")["2026-12"] == 140.0
    with pytest.raises(ValueError):
        act.set_index(seeded, "FUEL", "2026-12", 1.0, "ACT001")
    with pytest.raises(ValueError):
        act.set_index(seeded, "PARTS_LABOUR", "2026-12", -5, "ACT001")
    assert seeded.execute("SELECT COUNT(*) FROM reserving_audit WHERE action = 'INFLATION_INDEX_SET'").fetchone()[0] >= 1
