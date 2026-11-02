"""
Worked example used throughout: a 5 x 5 cumulative paid triangle (accident months 2026-01 .. 2026-05, valued at 2026-05)
built so every accident month develops by exactly the same age-to-age factors 1.50, 1.20, 1.05, 1.02. That makes the
volume-weighted factors exactly those numbers, so each expected value below can be checked by hand:

    CDF(dev 0) = 1.50 x 1.20 x 1.05 x 1.02 = 1.9278     CDF(dev 1) = 1.2852     CDF(dev 2) = 1.071
    CDF(dev 3) = 1.02                                    CDF(dev 4) = 1.00
"""
import pytest

import reserving_calc as calc

ORIGINS = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05"]
AS_OF = "2026-05"

# cumulative paid, KES (None = not yet observed)
TRI = {
    "2026-01": [1000.0, 1500.0, 1800.0, 1890.0, 1927.8],
    "2026-02": [1100.0, 1650.0, 1980.0, 2079.0, None],
    "2026-03": [1200.0, 1800.0, 2160.0, None, None],
    "2026-04": [1300.0, 1950.0, None, None, None],
    "2026-05": [1400.0, None, None, None, None],
}


def test_age_to_age_factors_are_volume_weighted():
    f = calc.age_to_age_factors(TRI)
    assert f == pytest.approx([1.5, 1.2, 1.05, 1.02])
    # volume-weighted, not a simple average: change one row's ratio and the heavy rows dominate
    tri = {"a": [100.0, 200.0], "b": [1000.0, 1100.0]}
    assert calc.age_to_age_factors(tri)[0] == pytest.approx((200 + 1100) / (100 + 1000))     # 1.1818..., not (2.0 + 1.1) / 2


def test_cumulative_development_factors():
    cdf = calc.cumulative_development_factors(calc.age_to_age_factors(TRI))
    assert cdf == pytest.approx([1.9278, 1.2852, 1.071, 1.02, 1.0])


def test_chain_ladder_ultimates_and_reserves():
    cl = calc.chain_ladder(TRI)
    expect_ult = {"2026-01": 1927.8, "2026-02": 2120.58, "2026-03": 2313.36, "2026-04": 2506.14, "2026-05": 2698.92}
    for o, ult in expect_ult.items():
        assert cl["rows"][o]["ultimate"] == pytest.approx(ult)
    assert cl["rows"]["2026-05"]["reserve"] == pytest.approx(2698.92 - 1400.0)
    assert cl["rows"]["2026-01"]["reserve"] == pytest.approx(0.0)           # fully developed


def test_tail_factor_scales_everything():
    cl = calc.chain_ladder(TRI, tail=1.10)
    assert cl["rows"]["2026-01"]["ultimate"] == pytest.approx(1927.8 * 1.10)


def test_triangle_is_built_from_events():
    events = [("2026-01", "2026-01", 600.0), ("2026-01", "2026-01", 400.0), ("2026-01", "2026-02", 500.0), ("2026-02", "2026-02", 1100.0)]
    tri = calc.build_cumulative_triangle(events, ["2026-01", "2026-02"], "2026-02")
    assert tri == {"2026-01": [1000.0, 1500.0], "2026-02": [1100.0, None]}


def test_expected_loss_ratio_method():
    assert calc.elr_ultimate(3000.0, 0.8) == pytest.approx(2400.0)


def test_bornhuetter_ferguson_worked_example():
    # newest month: paid 1400, premium 3000, ELR 0.8, CDF 1.9278
    #   unreported share = 1 - 1/1.9278 = 0.481273...; expected unpaid = 3000 x 0.8 x 0.481273 = 1155.06
    ult = calc.bf_ultimate(1400.0, 3000.0, 0.8, 1.9278)
    assert ult == pytest.approx(1400.0 + 2400.0 * (1 - 1 / 1.9278))
    assert ult == pytest.approx(2555.06, abs=0.01)
    # a fully developed month: CDF 1 -> BF collapses to paid, ignoring the premium assumption entirely
    assert calc.bf_ultimate(1927.8, 99999.0, 5.0, 1.0) == pytest.approx(1927.8)


def test_bf_sits_between_chain_ladder_and_elr_when_they_disagree():
    paid, cdf, ep, elr = 1400.0, 1.9278, 3000.0, 0.8
    cl = paid * cdf                     # 2698.92
    elr_u = ep * elr                    # 2400
    bf = calc.bf_ultimate(paid, ep, elr, cdf)
    assert min(cl, elr_u) < bf < max(cl, elr_u) or bf == pytest.approx(cl) or bf == pytest.approx(elr_u)


def test_ibnr_is_selected_ultimate_less_incurred():
    assert calc.ibnr(2698.92, 2000.0) == pytest.approx(698.92)
    assert calc.ibnr(1900.0, 2000.0) == pytest.approx(-100.0)        # a redundancy shows up as negative IBNR, not hidden


def test_default_elr_averages_prior_ultimate_loss_ratios():
    assert calc.default_elr([0.6, 0.7, 0.8], 0.5) == pytest.approx(0.7)
    assert calc.default_elr([], 0.5) == 0.5


# ── inflation ──────────────────────────────────────────────────────────────
def test_restate_to_current_money():
    # paid 100 when the index was 110; today it is 121 -> 110 in today's money
    assert calc.restate_to_current(100.0, 110.0, 121.0) == pytest.approx(110.0)
    with pytest.raises(ValueError):
        calc.restate_to_current(1.0, 0.0, 100.0)


def test_project_inflated_compounds_annually():
    assert calc.project_inflated(1000.0, 0.06, 12) == pytest.approx(1060.0)
    assert calc.project_inflated(1000.0, 0.06, 24) == pytest.approx(1123.6)
    assert calc.project_inflated(1000.0, 0.06, 0) == pytest.approx(1000.0)


# ── monitoring ─────────────────────────────────────────────────────────────
def test_credibility_square_root_rule():
    assert calc.credibility_z(25, 100) == pytest.approx(0.5)
    assert calc.credibility_z(400, 100) == 1.0                    # capped at full credibility
    assert calc.credibility_z(0, 100) == 0.0


def test_drift_flags_respect_credibility_and_two_standard_errors():
    units = {
        "big_bad_month": {"ratio": 0.95, "n": 100},     # far above, high volume -> flag
        "tiny_bad_segment": {"ratio": 0.95, "n": 4},    # same ratio on 4 claims -> noise, discounted, no flag
        "normal": {"ratio": 0.66, "n": 100},
    }
    out = calc.loss_ratio_drift(units, long_run_ratio=0.65, sigma=0.05, n_typical=100, n_full=100)
    assert out["big_bad_month"]["flag"] == "HIGH"
    assert out["tiny_bad_segment"]["flag"] is None
    assert out["tiny_bad_segment"]["z"] == pytest.approx(0.2)
    assert out["normal"]["flag"] is None
    low = calc.loss_ratio_drift({"x": {"ratio": 0.30, "n": 100}}, 0.65, 0.05, 100, 100)
    assert low["x"]["flag"] == "LOW"


# ── run-off test ───────────────────────────────────────────────────────────
def test_runoff_adequacy_verdicts():
    assert calc.runoff_test(1000.0, 1300.0)["verdict"] == "INADEQUATE"
    assert calc.runoff_test(1000.0, 1000.0)["verdict"] == "ADEQUATE"
    r = calc.runoff_test(1000.0, 600.0, still_outstanding=100.0)
    assert r["verdict"] == "REDUNDANT" and r["difference"] == pytest.approx(300.0)
