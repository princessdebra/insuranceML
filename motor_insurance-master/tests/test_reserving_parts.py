import pytest

import reserving_db as rdb
import reserving_parts as parts


@pytest.fixture()
def pconn(rdb_conn):
    parts.init_parts(rdb_conn)
    return rdb_conn


CSV = """part_number,name,category,make,model,year_from,year_to,oem,supplier,price,valid_from,valid_to
B-1,Front bumper,Body,Toyota,Corolla,2018,2024,1,Toyota Kenya,40000,2026-01-01,
H-1,Headlamp (left),Lighting,Toyota,Corolla,2018,2024,1,Toyota Kenya,50000,2026-01-01,
"""


def test_csv_import_creates_parts_and_prices(pconn):
    res = parts.import_catalogue(pconn, parts.CsvFeed(CSV), "ANL001")
    assert res == {"parts_created": 2, "parts_updated": 0, "prices_added": 2}
    assert len(parts.search_parts(pconn, q="bumper")) == 1


def test_csv_missing_columns_is_rejected(pconn):
    with pytest.raises(ValueError):
        parts.CsvFeed("name,price\nx,1").rows()


def test_prices_are_versioned_by_date(pconn):
    parts.import_catalogue(pconn, parts.CsvFeed(CSV), "ANL001")
    pid = pconn.execute("SELECT part_id FROM part_catalogue WHERE part_number='B-1'").fetchone()[0]
    parts.add_price(pconn, pid, "Toyota Kenya", 46_000_00, "2026-07-01")          # repriced mid-year
    assert parts.price_at(pconn, pid, "2026-03-15")["price_minor"] == 40_000_00   # the March price is still the March price
    assert parts.price_at(pconn, pid, "2026-09-01")["price_minor"] == 46_000_00
    assert parts.price_at(pconn, pid, "2025-12-31") is None                       # before it was listed
    old = pconn.execute("SELECT valid_to FROM part_price WHERE part_id=? AND price_minor=?", (pid, 40_000_00)).fetchone()[0]
    assert old == "2026-06-30"                                                    # previous version closed the day before


def test_repair_line_uses_the_price_valid_on_the_accident_date(pconn):
    parts.import_catalogue(pconn, parts.CsvFeed(CSV), "ANL001")
    pid = pconn.execute("SELECT part_id FROM part_catalogue WHERE part_number='B-1'").fetchone()[0]
    parts.add_price(pconn, pid, "Toyota Kenya", 46_000_00, "2026-07-01")
    pconn.execute("UPDATE claims SET accident_time = '2026-03-10' WHERE claim_id = 'CLM-M1'")
    parts.add_repair_line(pconn, "CLM-M1", created_by="ANL001", part_id=pid)
    line = parts.repair_lines(pconn, "CLM-M1")[0]
    assert line["unit_price_minor"] == 40_000_00 and line["price_as_of"] == "2026-03-10"


def test_estimate_total_parts_plus_labour(pconn):
    parts.add_repair_line(pconn, "CLM-M1", created_by="ANL001", description="Bumper", quantity=2, unit_price_minor=10_000_00,
                          labour_hours=1.5, labour_rate_minor=2_000_00)
    parts.add_repair_line(pconn, "CLM-M1", created_by="ANL001", description="Paint", quantity=1, unit_price_minor=5_000_00,
                          labour_hours=0.25, labour_rate_minor=2_000_00)
    # (2 x 10,000 + 1.5h x 2,000) + (5,000 + 0.25h x 2,000) = 23,000 + 5,500
    assert parts.estimate_total_minor(pconn, "CLM-M1") == 28_500_00


def test_removed_lines_drop_out_of_the_estimate_but_stay_on_file(pconn):
    r = parts.add_repair_line(pconn, "CLM-M1", created_by="ANL001", description="Door", quantity=1, unit_price_minor=30_000_00)
    parts.remove_repair_line(pconn, r["id"])
    assert parts.estimate_total_minor(pconn, "CLM-M1") == 0
    assert pconn.execute("SELECT COUNT(*) FROM repair_line").fetchone()[0] == 1


def test_missing_price_is_an_error_not_a_zero(pconn):
    parts.import_catalogue(pconn, parts.CsvFeed(CSV), "ANL001")
    pid = pconn.execute("SELECT part_id FROM part_catalogue WHERE part_number='H-1'").fetchone()[0]
    pconn.execute("UPDATE claims SET accident_time = '2025-06-01' WHERE claim_id = 'CLM-M1'")
    with pytest.raises(ValueError):
        parts.add_repair_line(pconn, "CLM-M1", created_by="ANL001", part_id=pid)


def test_total_loss_rule_worked_example():
    # market value KES 1,000,000; threshold 70%; excess 25,000
    below = parts.assess_total_loss(600_000_00, 1_000_000_00, 25_000_00, 70)
    assert not below["total_loss"] and below["suggested_reserve_minor"] == 575_000_00     # estimate - excess
    over = parts.assess_total_loss(750_000_00, 1_000_000_00, 25_000_00, 70)
    assert over["total_loss"] and over["suggested_reserve_minor"] == 975_000_00           # market value - excess
    edge = parts.assess_total_loss(700_000_00, 1_000_000_00, 0, 70)
    assert not edge["total_loss"]                                                          # exactly 70% is not "exceeds"


def test_no_market_value_means_no_total_loss_call(pconn):
    a = parts.assess_total_loss(100, None, 0, 70)
    assert not a["total_loss"] and "No market value" in a["reason"]


def test_estimate_feeds_the_suggested_own_damage_reserve(pconn):
    import reserving_lines
    import reserving_motor  # noqa: F401
    parts.add_repair_line(pconn, "CLM-M1", created_by="ANL001", description="Bumper", quantity=1, unit_price_minor=90_000_00)
    s = reserving_lines.get_strategy("motor").suggest_initial_reserves(pconn, "CLM-M1", {"vehicle_class": "saloon"})
    assert s["OWN_DAMAGE"] == {"amount_minor": 90_000_00, "basis": "this claim's repair estimate"}
