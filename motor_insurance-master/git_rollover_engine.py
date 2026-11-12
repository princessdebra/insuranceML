"""
Goods-in-Transit overturning reconstruction.

Unlike Hull, GIT's carrying vehicles genuinely ARE the same physical domain
Motor already models -- a truck rolling over is real road-vehicle dynamics,
not a relabeled ship. Reusing vehicle_registry.py here (Isuzu NKR/FVR,
Mitsubishi Canter are already seeded as `heavy_commercial`) is correct
physics, not convenience.

What's new -- Motor's own physics_engine.py doesn't compute this today, a
real gap being closed here, not a copy:

- Static Stability Factor (SSF = trackwidth / (2 x CoG height)) -- the
  actual NHTSA rollover-propensity metric, computed straight from fields
  VehicleProfile already carries (width_mm as a trackwidth proxy,
  center_of_gravity_z).
- Critical rollover speed on a curve (v = sqrt(SSF * g * R)) when a curve
  radius can be estimated from an uploaded telematics track.
- A quasi-static approximation throughout (rollover begins near lateral
  acceleration ~= SSF * g) -- a standard simplified engineering estimate,
  not a full dynamic rollover simulation; documented as such the same way
  vehicle_registry.py documents its own precision limits.

Deliberately does not use the CV photo-severity signal for the same reason
marine_physics_engine.py doesn't -- it's a car-damage-class YOLO detector,
not trained on cargo/load damage.
"""

import logging
import math
from typing import Optional

from physics_engine import PhysicsResult, CrashReconstructionEngine, G
from vehicle_registry import get_vehicle_profile

logger = logging.getLogger(__name__)

# Lateral-g reading (from telematics) above this fraction of SSF*g near the
# claimed incident time is treated as consistent with an overturning event.
LATERAL_G_MARGIN = 0.85


def _score_and_verdict(inconsistencies: list) -> tuple[float, str, str]:
    weight = {"critical": 65, "high": 40, "medium": 20, "low": 8}
    score = min(100, sum(weight.get(i.get("severity", "low"), 8) for i in inconsistencies))
    if score < 20:
        return score, "CONSISTENT", "Reconstruction consistent with the reported account"
    if score < 45:
        return score, "SUSPICIOUS", "Minor inconsistencies detected -- recommend assessor review"
    return score, "INCONSISTENT", "Significant inconsistencies -- recommend SIU investigation"


def _unexpected_stop_check(claim_id: str, telematics_points: list, loss_type: str) -> Optional[dict]:
    """
    For a theft/hijacking claim specifically: a genuine hijacking stops the
    vehicle (the driver is forced to pull over, or the vehicle is abandoned)
    -- if telematics shows continuous normal-speed movement straight through
    the claimed incident, that's inconsistent with the account. Not a
    rollover check (SSF/lateral-g are irrelevant to a theft claim), a
    different, genuinely applicable signal for this specific loss type.
    """
    speeds = [float(p["speed_kmh"]) for p in telematics_points if p.get("speed_kmh") is not None]
    if not speeds:
        return None
    min_speed = min(speeds)
    if min_speed > 10.0:
        return {
            "type": "no_stop_event_for_hijacking", "severity": "high",
            "description": f"Telematics log's minimum recorded speed ({min_speed:.0f} km/h) never drops to a "
                            f"standstill or near-standstill -- not consistent with a hijacking/theft event, "
                            f"which requires the vehicle to have stopped at some point.",
            "confidence": 0.6,
        }
    return None


def reconstruct_git_overturning(
    claim_id: str,
    structured_details: dict,
    telematics_points: Optional[list] = None,
) -> PhysicsResult:
    d = structured_details or {}
    telematics_points = telematics_points or []
    lt = (d.get("loss_type") or "").strip().lower()

    # Rollover mechanics (Static Stability Factor, critical curve speed,
    # telematics lateral-g) only apply when the claim is actually about an
    # overturning/collision event. Running that model against a Shortage,
    # Wet damage, Loading/unloading, or Temperature-damage claim would
    # produce a verdict that LOOKS like a real physics opinion but is
    # answering a question that claim was never asking -- worse than the
    # honest "not applicable" Hull's weather/mechanical claims already get.
    is_rollover_claim = lt == "collision or overturning" or d.get("other_vehicle_involved") == "Yes"
    if not is_rollover_claim:
        if lt == "theft or hijacking":
            result = PhysicsResult(claim_id=claim_id, pathway="git_theft_plausibility_v1")
            result.vehicle_1_key, result.vehicle_2_key = "N/A", "N/A"
            finding = _unexpected_stop_check(claim_id, telematics_points, lt)
            inconsistencies = [finding] if finding else []
            result.inconsistencies = inconsistencies
            if telematics_points:
                score, verdict, reason = _score_and_verdict(inconsistencies)
                result.physics_fraud_score, result.physics_verdict, result.verdict_reason = score, verdict, reason
                result.confidence = 0.5
            else:
                result.physics_verdict = "UNKNOWN"
                result.physics_fraud_score = 0.0
                result.confidence = 0.0
                result.verdict_reason = "No telematics data available to independently verify the theft/hijacking event."
            result.simulation_method = "analytical"
            result.physics_explanation = (
                f"GIT theft/hijacking plausibility check for {claim_id}\n\n"
                + (finding["description"] if finding else
                   ("Telematics shows a stop event consistent with the account -- OK" if telematics_points
                    else "No telematics uploaded -- cannot independently verify."))
            )
            logger.info(f"GIT theft plausibility check complete | {claim_id} | Score: {result.physics_fraud_score}/100 | Verdict: {result.physics_verdict}")
            return result

        # Shortage / Wet damage / Loading or unloading damage / Temperature
        # damage -- none of these are a road-vehicle-dynamics event; nothing
        # here for a rollover/collision model to reconstruct.
        result = PhysicsResult(claim_id=claim_id, pathway="git_not_applicable_v1")
        result.vehicle_1_key, result.vehicle_2_key = "N/A", "N/A"
        result.physics_verdict = "UNKNOWN"
        result.verdict_reason = f"No reconstruction model applies to loss type '{d.get('loss_type') or 'unspecified'}'."
        result.physics_explanation = result.verdict_reason
        logger.info(f"GIT reconstruction not applicable | {claim_id} | loss_type={d.get('loss_type')!r}")
        return result

    # GIT intake doesn't capture vehicle make/model, only registration --
    # resolve via the heavy_commercial fallback, which get_vehicle_profile's
    # own partial-match logic will land on one of the real seeded trucks
    # (e.g. "truck" matches "isuzu_fvr_truck") rather than a bare generic.
    profile, method = get_vehicle_profile("Unknown", "Truck", body_type="heavy_commercial")

    result = PhysicsResult(claim_id=claim_id, pathway="git_rollover_v1")
    result.vehicle_1_key = f"{profile.make} {profile.model} ({method})"
    result.vehicle_2_key = "N/A"
    result.confidence = profile.confidence

    lines = [f"GIT overturning reconstruction for {claim_id}", "",
             f"Vehicle profile: {profile.make} {profile.model}, width {profile.width_mm}mm, "
             f"CoG height {profile.center_of_gravity_z:.2f}m"]

    # ── Static Stability Factor -- real NHTSA rollover-propensity metric ──
    trackwidth_m = profile.width_mm / 1000
    ssf = trackwidth_m / (2 * profile.center_of_gravity_z) if profile.center_of_gravity_z > 0 else 0.0
    critical_lateral_g = ssf  # quasi-static approximation: critical lateral accel ~= SSF * g, expressed in g's
    lines.append(f"Static Stability Factor: {ssf:.2f} (quasi-static rollover threshold ~{critical_lateral_g:.2f}g lateral)")

    inconsistencies = []

    # ── Telematics lateral-g check -- the strongest available signal ──────
    max_lateral_g = None
    for p in telematics_points:
        try:
            g_val = abs(float(p.get("lateral_accel_g")))
        except (TypeError, ValueError):
            continue
        if max_lateral_g is None or g_val > max_lateral_g:
            max_lateral_g = g_val

    if max_lateral_g is not None:
        lines.append(f"Telematics: peak lateral acceleration in log = {max_lateral_g:.2f}g")
        if max_lateral_g < critical_lateral_g * LATERAL_G_MARGIN:
            inconsistencies.append({
                "type": "no_rollover_lateral_g_event", "severity": "high",
                "description": f"Telematics log's peak lateral acceleration ({max_lateral_g:.2f}g) never approaches "
                                f"this vehicle's estimated rollover threshold (~{critical_lateral_g:.2f}g) -- the "
                                f"log doesn't show an event consistent with overturning.",
                "confidence": 0.7,
            })
            lines.append("Telematics check: NO event consistent with overturning found -- FLAGGED")
        else:
            lines.append("Telematics check: peak lateral-g consistent with an overturning event -- OK")
    else:
        lines.append("No telematics uploaded -- falling back to speed/road-condition plausibility only.")

        # ── Soft plausibility fallback when there's no sensor data at all ──
        try:
            speed_kmh = float(d.get("vehicle_speed_kmh") or 0)
        except (TypeError, ValueError):
            speed_kmh = 0.0
        road = (d.get("road_conditions") or "").strip().lower()
        cause = (d.get("overturn_cause") or "").strip().lower()

        if cause == "lost control on a bend" and road == "dry" and speed_kmh < 40:
            inconsistencies.append({
                "type": "low_speed_dry_road_overturn", "severity": "medium",
                "description": f"Overturning attributed to losing control on a bend, on dry roads, at a "
                                f"claimed {speed_kmh:.0f} km/h -- a lower-speed, dry-road loss-of-control "
                                f"rollover is a weaker story without another contributing factor; worth "
                                f"asking for more detail.",
                "confidence": 0.35,
            })
            lines.append("Speed/road/cause plausibility: weak story (low speed, dry road, no other factor) -- soft flag")
        else:
            lines.append("Speed/road/cause plausibility: no obvious inconsistency -- OK (unverified, no sensor data)")

    # ── Critical curve speed, when a curve radius is estimable ────────────
    curve_radius_m = d.get("curve_radius_m")  # populated only if telematics parsing derived one
    if curve_radius_m:
        try:
            radius = float(curve_radius_m)
            v_critical_ms = math.sqrt(max(0.0, ssf * G * radius))
            v_critical_kmh = v_critical_ms * 3.6
            lines.append(f"Estimated curve radius {radius:.0f}m -> critical rollover speed ~{v_critical_kmh:.0f} km/h")
        except (TypeError, ValueError):
            pass

    # ── Collision-then-rollover: reuse Motor's own collision engine when a
    # second vehicle was reported, since that portion IS an ordinary
    # two-vehicle collision. ────────────────────────────────────────────
    collision_summary = None
    if d.get("other_vehicle_involved") == "Yes":
        try:
            engine = CrashReconstructionEngine()
            try:
                speed_kmh = float(d.get("vehicle_speed_kmh") or 0)
            except (TypeError, ValueError):
                speed_kmh = 0.0
            collision_result = engine.reconstruct(
                claim_id=claim_id,
                v1_make="Unknown", v1_model="Truck", v1_body_type="heavy_commercial", v1_stated_speed_kmh=speed_kmh,
                v2_make="Unknown", v2_model="Vehicle", v2_body_type="saloon", v2_stated_speed_kmh=0.0,
                approach_angle_deg=180.0,
            )
            collision_summary = collision_result.physics_verdict
            lines.append(f"Collision component (other vehicle involved): {collision_result.physics_verdict} "
                         f"({collision_result.physics_fraud_score}/100)")
            if collision_result.physics_fraud_score > result.physics_fraud_score:
                inconsistencies.extend(collision_result.inconsistencies)
        except Exception as e:
            logger.warning(f"GIT collision-component reconstruction failed for {claim_id}: {e}")

    result.inconsistencies = inconsistencies
    result.impact_consistency_score = max(0.0, 100.0 - sum(
        {"critical": 40, "high": 25, "medium": 12, "low": 5}.get(i.get("severity", "low"), 5) for i in inconsistencies
    ))
    result.impact_consistent = result.impact_consistency_score >= 70.0

    score, verdict, reason = _score_and_verdict(inconsistencies)
    if max_lateral_g is None and not inconsistencies:
        # No sensor data and nothing flagged -- genuinely inconclusive,
        # not a confident CONSISTENT.
        result.physics_verdict = "UNKNOWN"
        result.physics_fraud_score = 0.0
        result.verdict_reason = "No telematics data available to independently verify the overturning event."
    else:
        result.physics_fraud_score = score
        result.physics_verdict = verdict
        result.verdict_reason = reason

    result.simulation_method = "analytical"
    result.physics_explanation = "\n".join(lines)

    logger.info(f"GIT overturning reconstruction complete | {claim_id} | Score: {result.physics_fraud_score}/100 | Verdict: {result.physics_verdict}")
    return result
