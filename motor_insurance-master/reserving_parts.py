"""
Car parts catalogue, time-versioned prices, repair estimates and the total-loss rule.

Prices are versioned: each price row has valid_from / valid_to, so a repair line for a claim from March uses the price
that was valid in March even if the part has been repriced since. The catalogue is loaded from CSV today; the
PartsFeed interface is the seam for plugging in a licensed parts-data feed later.
"""
import csv
import io
import sqlite3
from typing import Dict, List, Optional, Protocol

import reserving_db as rdb
from reserving_db import audit, to_minor


def init_parts(conn: sqlite3.Connection) -> None:
    conn.executescript("""
    CREATE TABLE IF NOT EXISTS part_catalogue (
        part_id INTEGER PRIMARY KEY AUTOINCREMENT,
        part_number TEXT NOT NULL,
        name TEXT NOT NULL,
        category TEXT,
        make TEXT,
        model TEXT,
        year_from INTEGER,
        year_to INTEGER,
        oem INTEGER NOT NULL DEFAULT 1,               -- 1 = OEM, 0 = aftermarket
        source TEXT,
        UNIQUE (part_number, oem)
    );
    CREATE TABLE IF NOT EXISTS part_price (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        part_id INTEGER NOT NULL,
        supplier TEXT NOT NULL,
        price_minor INTEGER NOT NULL,
        valid_from TEXT NOT NULL,                    -- YYYY-MM-DD
        valid_to TEXT,                               -- NULL = still valid
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_part_price_part ON part_price(part_id, valid_from);
    CREATE TABLE IF NOT EXISTS repair_line (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        claim_id TEXT NOT NULL,
        part_id INTEGER,
        description TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        unit_price_minor INTEGER NOT NULL DEFAULT 0,
        price_as_of TEXT,                            -- the date the unit price was taken for
        labour_minutes INTEGER NOT NULL DEFAULT 0,
        labour_rate_minor INTEGER NOT NULL DEFAULT 0,  -- per hour
        garage TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        created_by TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_repair_line_claim ON repair_line(claim_id, active);
    """)
    conn.commit()


class PartsFeed(Protocol):
    """Seam for a licensed parts-data feed: anything that can yield catalogue rows in the CSV row shape below."""
    def rows(self) -> List[Dict[str, str]]: ...


CSV_COLUMNS = ["part_number", "name", "category", "make", "model", "year_from", "year_to", "oem", "supplier", "price", "valid_from", "valid_to"]


class CsvFeed:
    def __init__(self, text: str):
        self.text = text

    def rows(self) -> List[Dict[str, str]]:
        reader = csv.DictReader(io.StringIO(self.text.strip()))
        missing = [c for c in ("part_number", "name", "price", "valid_from") if c not in (reader.fieldnames or [])]
        if missing:
            raise ValueError(f"CSV is missing required column(s): {', '.join(missing)}")
        return [{k.strip(): (v or "").strip() for k, v in r.items() if k} for r in reader]


def _int_or_none(v: str) -> Optional[int]:
    v = (v or "").strip()
    return int(v) if v else None


def import_catalogue(conn: sqlite3.Connection, feed: PartsFeed, user_id: str, source: str = "csv") -> Dict:
    """Upserts parts and adds price versions. A new price for a part+supplier closes the previous open one the day
    before it takes effect, so there is never more than one valid price per part+supplier at a date."""
    created = updated = prices = 0
    for r in feed.rows():
        oem = 0 if (r.get("oem", "1").lower() in ("0", "false", "no", "aftermarket")) else 1
        row = conn.execute("SELECT part_id FROM part_catalogue WHERE part_number = ? AND oem = ?", (r["part_number"], oem)).fetchone()
        if row:
            part_id = row["part_id"]
            conn.execute("UPDATE part_catalogue SET name=?, category=?, make=?, model=?, year_from=?, year_to=? WHERE part_id=?",
                         (r["name"], r.get("category"), r.get("make"), r.get("model"), _int_or_none(r.get("year_from", "")), _int_or_none(r.get("year_to", "")), part_id))
            updated += 1
        else:
            cur = conn.execute("INSERT INTO part_catalogue (part_number, name, category, make, model, year_from, year_to, oem, source) VALUES (?,?,?,?,?,?,?,?,?)",
                               (r["part_number"], r["name"], r.get("category"), r.get("make"), r.get("model"),
                                _int_or_none(r.get("year_from", "")), _int_or_none(r.get("year_to", "")), oem, source))
            part_id = cur.lastrowid
            created += 1
        add_price(conn, part_id, r.get("supplier") or "Unspecified", to_minor(r["price"]), r["valid_from"], r.get("valid_to") or None)
        prices += 1
    audit(conn, user_id, "PARTS_CATALOGUE_IMPORT", source, None, {"created": created, "updated": updated, "prices": prices})
    conn.commit()
    return {"parts_created": created, "parts_updated": updated, "prices_added": prices}


def add_price(conn: sqlite3.Connection, part_id: int, supplier: str, price_minor: int, valid_from: str, valid_to: Optional[str] = None) -> int:
    open_row = conn.execute("SELECT id, valid_from FROM part_price WHERE part_id = ? AND supplier = ? AND valid_to IS NULL ORDER BY valid_from DESC LIMIT 1",
                            (part_id, supplier)).fetchone()
    if open_row and open_row["valid_from"] < valid_from:
        from datetime import date, timedelta
        y, m, d = map(int, valid_from.split("-"))
        prev_end = (date(y, m, d) - timedelta(days=1)).isoformat()
        conn.execute("UPDATE part_price SET valid_to = ? WHERE id = ?", (prev_end, open_row["id"]))
    cur = conn.execute("INSERT INTO part_price (part_id, supplier, price_minor, valid_from, valid_to) VALUES (?,?,?,?,?)",
                       (part_id, supplier, price_minor, valid_from, valid_to))
    conn.commit()
    return cur.lastrowid


def price_at(conn: sqlite3.Connection, part_id: int, on_date: str, supplier: Optional[str] = None) -> Optional[Dict]:
    """The price valid on `on_date` (lowest if several suppliers); None if the part had no price then."""
    sql = "SELECT * FROM part_price WHERE part_id = ? AND valid_from <= ? AND (valid_to IS NULL OR valid_to >= ?)"
    args = [part_id, on_date, on_date]
    if supplier:
        sql += " AND supplier = ?"
        args.append(supplier)
    row = conn.execute(sql + " ORDER BY price_minor ASC LIMIT 1", args).fetchone()
    return dict(row) if row else None


def search_parts(conn: sqlite3.Connection, q: str = "", make: str = "", model: str = "", year: Optional[int] = None, limit: int = 50) -> List[Dict]:
    sql = "SELECT * FROM part_catalogue WHERE 1=1"
    args: list = []
    if q:
        sql += " AND (name LIKE ? OR part_number LIKE ? OR category LIKE ?)"
        args += [f"%{q}%"] * 3
    if make:
        sql += " AND (make IS NULL OR lower(make) = lower(?))"
        args.append(make)
    if model:
        sql += " AND (model IS NULL OR lower(model) = lower(?))"
        args.append(model)
    if year:
        sql += " AND (year_from IS NULL OR year_from <= ?) AND (year_to IS NULL OR year_to >= ?)"
        args += [year, year]
    rows = conn.execute(sql + " ORDER BY name LIMIT ?", args + [limit]).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        p = price_at(conn, r["part_id"], rdb.now_iso()[:10])
        d["current_price_minor"] = p["price_minor"] if p else None
        d["supplier"] = p["supplier"] if p else None
        out.append(d)
    return out


# ── repair estimate ────────────────────────────────────────────────────────
def accident_date_of(conn: sqlite3.Connection, claim_id: str) -> str:
    row = conn.execute("SELECT accident_time, created_at FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
    for v in (row["accident_time"] if row else None, row["created_at"] if row else None):
        if v and len(v) >= 10:
            return v[:10]
    return rdb.now_iso()[:10]


def add_repair_line(conn: sqlite3.Connection, claim_id: str, *, created_by: str, part_id: Optional[int] = None, description: Optional[str] = None,
                    quantity: int = 1, unit_price_minor: Optional[int] = None, labour_hours: float = 0.0,
                    labour_rate_minor: Optional[int] = None, garage: Optional[str] = None) -> Dict:
    """A repair line. With a catalogue part and no explicit price, the unit price is the one valid on the claim's
    accident date (not today's), so re-opening an old claim never reprices history."""
    if quantity < 1:
        raise ValueError("quantity must be at least 1")
    as_of = accident_date_of(conn, claim_id)
    name = description
    if part_id is not None:
        part = conn.execute("SELECT * FROM part_catalogue WHERE part_id = ?", (part_id,)).fetchone()
        if not part:
            raise ValueError("Unknown part")
        name = name or part["name"]
        if unit_price_minor is None:
            p = price_at(conn, part_id, as_of)
            if not p:
                raise ValueError(f"No price on file for {part['name']} on {as_of}; enter a price manually")
            unit_price_minor = p["price_minor"]
    if not name:
        raise ValueError("A description or a catalogue part is required")
    if labour_rate_minor is None:
        labour_rate_minor = int(rdb.get_config(conn, "garage_rate_per_hour_minor") or 0)
    cur = conn.execute(
        "INSERT INTO repair_line (claim_id, part_id, description, quantity, unit_price_minor, price_as_of, labour_minutes, labour_rate_minor, garage, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (claim_id, part_id, name, quantity, int(unit_price_minor or 0), as_of, int(round(labour_hours * 60)), labour_rate_minor, garage, created_by),
    )
    conn.commit()
    return {"id": cur.lastrowid, "unit_price_minor": int(unit_price_minor or 0), "price_as_of": as_of}


def line_total_minor(line) -> int:
    parts = line["quantity"] * line["unit_price_minor"]
    labour = (line["labour_minutes"] * line["labour_rate_minor"] + 30) // 60       # exact integer, rounded to the cent
    return parts + labour


def repair_lines(conn: sqlite3.Connection, claim_id: str) -> List[Dict]:
    out = []
    for r in conn.execute("SELECT * FROM repair_line WHERE claim_id = ? AND active = 1 ORDER BY id", (claim_id,)):
        d = dict(r)
        d["line_total_minor"] = line_total_minor(d)
        out.append(d)
    return out


def remove_repair_line(conn: sqlite3.Connection, line_id: int) -> None:
    conn.execute("UPDATE repair_line SET active = 0 WHERE id = ?", (line_id,))
    conn.commit()


def estimate_total_minor(conn: sqlite3.Connection, claim_id: str) -> int:
    try:
        return sum(l["line_total_minor"] for l in repair_lines(conn, claim_id))
    except sqlite3.OperationalError:      # parts tables not created yet
        return 0


def assess_total_loss(estimate_minor: int, market_value_minor: Optional[int], excess_minor: int, threshold_pct: float) -> Dict:
    """Total loss when the repair estimate exceeds threshold_pct of market value. Payout = market value - excess;
    otherwise the suggested own-damage reserve is the repair estimate less the excess (never below zero)."""
    excess_minor = max(0, int(excess_minor or 0))
    if not market_value_minor or market_value_minor <= 0:
        return {"total_loss": False, "reason": "No market value on file", "suggested_reserve_minor": max(0, estimate_minor - excess_minor)}
    ratio = estimate_minor / market_value_minor
    if ratio * 100 > threshold_pct:
        return {"total_loss": True, "ratio_pct": round(ratio * 100, 1), "threshold_pct": threshold_pct,
                "suggested_reserve_minor": max(0, market_value_minor - excess_minor), "basis": "market value less excess"}
    return {"total_loss": False, "ratio_pct": round(ratio * 100, 1), "threshold_pct": threshold_pct,
            "suggested_reserve_minor": max(0, estimate_minor - excess_minor), "basis": "repair estimate less excess"}


def claim_excess_minor(conn: sqlite3.Connection, claim_id: str) -> int:
    try:
        row = conn.execute("SELECT p.excess FROM claims c JOIN policies p ON p.policy_id = c.policy_id WHERE c.claim_id = ?", (claim_id,)).fetchone()
    except sqlite3.OperationalError:
        return 0
    return to_minor(row["excess"]) if row and row["excess"] is not None else 0


def repair_summary(conn: sqlite3.Connection, claim_id: str) -> Dict:
    lines = repair_lines(conn, claim_id)
    total = sum(l["line_total_minor"] for l in lines)
    meta = conn.execute("SELECT market_value_minor FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone()
    threshold = float(rdb.get_config(conn, "total_loss_threshold_pct") or 70)
    assess = assess_total_loss(total, meta["market_value_minor"] if meta else None, claim_excess_minor(conn, claim_id), threshold) if lines else None
    return {"claim_id": claim_id, "lines": lines, "estimate_minor": total, "market_value_minor": meta["market_value_minor"] if meta else None,
            "excess_minor": claim_excess_minor(conn, claim_id), "assessment": assess}


# Reference data so the picker has something to show. Marked source='sample'; replace via CSV import or a feed.
SAMPLE_CSV = """part_number,name,category,make,model,year_from,year_to,oem,supplier,price,valid_from,valid_to
TY-COR-BMP-F,Front bumper cover,Body,Toyota,Corolla,2018,2024,1,Toyota Kenya,38500,2025-01-01,2025-12-31
TY-COR-BMP-F,Front bumper cover,Body,Toyota,Corolla,2018,2024,1,Toyota Kenya,41500,2026-01-01,
TY-COR-HLP-L,Headlamp assembly (left),Lighting,Toyota,Corolla,2018,2024,1,Toyota Kenya,52000,2026-01-01,
TY-COR-TLP-L,Tail lamp (left),Lighting,Toyota,Corolla,2018,2024,1,Toyota Kenya,24500,2026-01-01,
TY-COR-BON,Bonnet panel,Body,Toyota,Corolla,2018,2024,1,Toyota Kenya,68000,2026-01-01,
TY-COR-GRL,Front grille,Body,Toyota,Corolla,2018,2024,1,Toyota Kenya,17500,2026-01-01,
TY-COR-RBMP,Rear bumper cover,Body,Toyota,Corolla,2018,2024,1,Toyota Kenya,36000,2026-01-01,
TY-COR-RBMP,Rear bumper cover,Body,Toyota,Corolla,2018,2024,0,Autoparts Ltd,19500,2026-01-01,
TY-PRO-BMP-F,Front bumper cover,Body,Toyota,Probox,2014,2022,1,Toyota Kenya,27500,2026-01-01,
TY-PRO-RAD,Radiator,Cooling,Toyota,Probox,2014,2022,1,Toyota Kenya,31500,2026-01-01,
TY-PRO-WSC,Windscreen,Glass,Toyota,Probox,2014,2022,1,Toyota Kenya,29000,2026-01-01,
TY-HIA-RBMP,Rear bumper,Body,Toyota,Hiace,2012,2022,1,Toyota Kenya,43000,2026-01-01,
TY-HIA-RWS,Rear windscreen,Glass,Toyota,Hiace,2012,2022,1,Toyota Kenya,36500,2026-01-01,
NS-XTR-BON,Bonnet panel,Body,Nissan,X-Trail,2014,2021,1,Nissan Kenya,92000,2026-01-01,
NS-XTR-BMP-F,Front bumper assembly,Body,Nissan,X-Trail,2014,2021,1,Nissan Kenya,64500,2026-01-01,
NS-XTR-HLP-R,Headlamp assembly (right),Lighting,Nissan,X-Trail,2014,2021,1,Nissan Kenya,88000,2026-01-01,
NS-XTR-RAD,Radiator,Cooling,Nissan,X-Trail,2014,2021,1,Nissan Kenya,56000,2026-01-01,
MZ-DEM-DOOR-R,Rear door shell (right),Body,Mazda,Demio,2015,2022,1,Mazda Kenya,58000,2026-01-01,
MZ-DEM-DOOR-R,Rear door shell (right),Body,Mazda,Demio,2015,2022,0,Autoparts Ltd,31000,2026-01-01,
"""


def seed_reference_parts(conn: sqlite3.Connection) -> None:
    if conn.execute("SELECT COUNT(*) c FROM part_catalogue").fetchone()["c"] == 0:
        import_catalogue(conn, CsvFeed(SAMPLE_CSV), "system", source="sample")
