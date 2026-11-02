import os
import sqlite3
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


@pytest.fixture()
def rdb_conn(tmp_path):
    """A throwaway database with just the existing tables the reserving code reads, plus the reserving schema."""
    import reserving_db as rdb
    path = str(tmp_path / "t.db")
    c = sqlite3.connect(path)
    c.executescript("""
        CREATE TABLE claims (claim_id TEXT PRIMARY KEY, member_id TEXT, policy_id TEXT, narrative TEXT, estimated_cost REAL,
            location TEXT, accident_time TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
        CREATE TABLE policies (policy_id TEXT PRIMARY KEY, member_id TEXT, policy_type TEXT);
        CREATE TABLE motor_policy_details (policy_id TEXT, vehicle_make TEXT, vehicle_model TEXT);
        CREATE TABLE analysts (analyst_id TEXT PRIMARY KEY, name TEXT, active_status INTEGER DEFAULT 1);
        INSERT INTO analysts VALUES ('ANL001','Susan',1);
        INSERT INTO policies VALUES ('POL-M','MEM1','motor'), ('POL-D','MEM2','domestic');
        INSERT INTO motor_policy_details VALUES ('POL-M','Toyota','Corolla');
        INSERT INTO claims (claim_id, member_id, policy_id, narrative, location, accident_time) VALUES
            ('CLM-M1','MEM1','POL-M','x','Thika Road, Nairobi','2026-09-10'),
            ('CLM-D1','MEM2','POL-D','x','Nairobi','2026-09-10');
    """)
    c.commit()
    c.close()
    rdb.set_db_path(path)
    with rdb.connect() as conn:
        rdb.init_ledger(conn)
        yield conn
    rdb.set_db_path(None)
