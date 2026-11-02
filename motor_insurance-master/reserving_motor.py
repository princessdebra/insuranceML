"""Motor reserving strategy: coverages, segmentation and initial-reserve suggestions."""
import logging
import sqlite3
from typing import Dict, Optional

import reserving_db as rdb
import reserving_ledger as ledger
from reserving_db import COVERAGES, month_of
from reserving_lines import LineReserving, register

logger = logging.getLogger(__name__)


def _vehicle_class(conn: sqlite3.Connection, policy_id: Optional[str]) -> str:
    if not policy_id:
        return "saloon"
    row = conn.execute("SELECT vehicle_make, vehicle_model FROM motor_policy_details WHERE policy_id = ?", (policy_id,)).fetchone()
    if not row:
        return "saloon"
    try:
        from vehicle_registry import get_vehicle_profile
        profile, _ = get_vehicle_profile(row["vehicle_make"], row["vehicle_model"], None)
        return (profile.body_type or "saloon").lower()
    except Exception:  # noqa: BLE001
        return "saloon"


def _region(location: Optional[str]) -> str:
    try:
        import repair_shop_seed
        hit = repair_shop_seed.resolve_location(location or "")
        if hit:
            return hit["town"]
    except Exception:  # noqa: BLE001
        pass
    return "Unknown"


class MotorReserving(LineReserving):
    line_of_business = "motor"
    coverages = COVERAGES

    def segment_for_claim(self, conn, claim_id):
        row = conn.execute("SELECT policy_id, location, accident_time, created_at FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
        if not row:
            return {"vehicle_class": "saloon", "region": "Unknown", "accident_month": None}
        return {
            "vehicle_class": _vehicle_class(conn, row["policy_id"]),
            "region": _region(row["location"]),
            "accident_month": month_of(row["accident_time"]) or month_of(row["created_at"]),
        }

    def suggest_initial_reserves(self, conn, claim_id, segment) -> Dict[str, Dict]:
        """Average final cost of CLOSED claims with the same coverage and vehicle class; configured default if none."""
        defaults = rdb.get_config(conn, "default_initial_reserve_minor") or {}
        out = {}
        for cov in self.coverages:
            rows = conn.execute(
                """SELECT m.claim_id,
                          (SELECT amount_minor FROM reserve_event e WHERE e.claim_id = m.claim_id AND e.coverage = ? AND e.reserve_type = 'CASE' ORDER BY e.id DESC LIMIT 1) AS final_minor
                   FROM claim_reserving_meta m
                   WHERE m.status = 'CLOSED' AND m.line_of_business = 'motor' AND m.vehicle_class = ?""",
                (cov, segment.get("vehicle_class")),
            ).fetchall()
            finals = [r["final_minor"] for r in rows if r["final_minor"]]
            if finals:
                out[cov] = {"amount_minor": int(round(sum(finals) / len(finals))),
                            "basis": f"average of {len(finals)} closed {segment.get('vehicle_class')} claims"}
            else:
                out[cov] = {"amount_minor": int(defaults.get(cov, 0)), "basis": "configured default (no closed claims to learn from yet)"}
        # once a parts estimate exists it is a better basis for own damage than the portfolio average
        try:
            import reserving_parts
            est = reserving_parts.estimate_total_minor(conn, claim_id)
            if est:
                out["OWN_DAMAGE"] = {"amount_minor": est, "basis": "this claim's repair estimate"}
        except ImportError:
            pass
        return out

    def register_claim(self, conn, claim_id):
        """Called when a motor claim is created: records its segment and seeds SUGGESTED initial reserves that an
        adjuster must confirm (or override) -- the claim shows as 'initial reserves unconfirmed' until they do."""
        if conn.execute("SELECT 1 FROM claim_reserving_meta WHERE claim_id = ?", (claim_id,)).fetchone():
            return
        seg = self.segment_for_claim(conn, claim_id)
        conn.execute(
            "INSERT INTO claim_reserving_meta (claim_id, line_of_business, accident_month, vehicle_class, region) VALUES (?,?,?,?,?)",
            (claim_id, "motor", seg.get("accident_month"), seg.get("vehicle_class"), seg.get("region")),
        )
        conn.commit()
        for cov, s in self.suggest_initial_reserves(conn, claim_id, seg).items():
            ledger.add_reserve(conn, claim_id=claim_id, coverage=cov, amount_minor=s["amount_minor"], set_by="system",
                               reason_code="INITIAL_SUGGESTED", note=s["basis"])


register(MotorReserving())
