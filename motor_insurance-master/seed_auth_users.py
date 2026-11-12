"""
Create login accounts for every existing member / staff / shop id. Safe to re-run: accounts that already
exist are never touched (use the admin reset endpoint to change a password).

    python seed_auth_users.py                    # random password per account, printed ONCE as CSV on stdout
    python seed_auth_users.py --out creds.csv    # same, written to a mode-600 file instead of the terminal
    SEED_PASSWORD='...' python seed_auth_users.py   # one shared password for everyone (DEMO ONLY)

Run it from the backend directory so it opens the same claims_database.db as the app. Passwords are stored
only as bcrypt hashes; this output is the only time the plaintext exists, so capture it.
Accounts seeded with a random password must change it at first login (must_change_password). A shared
SEED_PASSWORD demo password does not force a change; never use that in production.

Sources -> role:  members -> member, analysts -> analyst, assessors -> assessor, siu_team -> siu,
repair_shops -> repair_shop, reserving_users -> actuary, ADMIN_IDS env (default ADMIN001) -> admin.
"""
import argparse
import csv
import io
import os
import sqlite3
import sys
from typing import List, Tuple

import auth
from database import db_manager

SOURCES = [
    ("member", "SELECT member_id AS id, name FROM members"),
    ("analyst", "SELECT analyst_id AS id, name FROM analysts WHERE active_status = 1"),
    ("assessor", "SELECT assessor_id AS id, name FROM assessors"),
    ("siu", "SELECT member_id AS id, name FROM siu_team WHERE active = 1"),
    ("repair_shop", "SELECT shop_id AS id, name FROM repair_shops"),
    ("actuary", "SELECT user_id AS id, name FROM reserving_users WHERE active = 1"),
]


def collect() -> List[Tuple[str, str, str]]:
    people: List[Tuple[str, str, str]] = []
    with db_manager.get_connection() as conn:
        for role, sql in SOURCES:
            try:
                for r in conn.execute(sql):
                    if r["id"]:
                        people.append((role, str(r["id"]), r["name"] or ""))
            except sqlite3.OperationalError:
                continue  # that portal's table doesn't exist in this database
    for admin_id in os.environ.get("ADMIN_IDS", "ADMIN001").split(","):
        if admin_id.strip():
            people.append(("admin", admin_id.strip(), "Administrator"))
    return people


def run(shared_password: str = "") -> List[Tuple[str, str, str, str]]:
    """Create missing accounts. Returns (role, id, name, password) for the accounts created by THIS run."""
    auth.init_auth()
    created = []
    for role, ref, name in collect():
        pw = shared_password or auth.generate_password()
        try:
            auth.create_user(role, ref, pw, name, must_change=not shared_password)
        except auth.AuthError as e:
            if e.status_code == 409:
                continue  # already exists
            print(f"skipped {role}:{ref}: {e.public}", file=sys.stderr)
            continue
        created.append((role, ref.upper(), name, pw))
    return created


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", help="write credentials to this file (created mode 600) instead of stdout")
    args = ap.parse_args(argv)
    shared = os.environ.get("SEED_PASSWORD", "")
    if shared:
        print("WARNING: SEED_PASSWORD gives every account the same password. Demo use only.", file=sys.stderr)
    created = run(shared)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["role", "id", "name", "password"])
    w.writerows(created)
    if args.out:
        fd = os.open(args.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", newline="") as f:
            f.write(buf.getvalue())
        print(f"{len(created)} account(s) created; credentials written to {args.out}", file=sys.stderr)
    else:
        sys.stdout.write(buf.getvalue())
        print(f"{len(created)} account(s) created. This output is the only copy of the passwords.", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
