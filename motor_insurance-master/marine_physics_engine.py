"""
Marine Hull reconstruction -- collision and grounding.

Reuses exactly one piece of Motor's physics_engine.py: momentum_analysis(),
because conservation of momentum is universal physics and that function is
already mass/velocity/angle-generic, nothing car-specific baked in. Every
other check here is worked out from what's actually true of a vessel in
water -- see vessel_registry.py's docstring for why the McHenry crumple-zone
model was NOT ported over.

Deliberately does not cross-check against the existing computer-vision photo
severity signal (_cv_severity_from_detections in service.py) -- that model
is a YOLO detector trained on car-damage classes only (car-part-crack,
windscreen-crack, side-mirror-crack, etc.). Using it to judge hull-breach
severity would be exactly the same category error the toyota_premio bug
already demonstrated once this session. Until a marine-damage-trained CV
signal exists, the evidentiary hierarchy here has two tiers, not three:
claimant's structured intake answer (weaker) vs. AIS track raw data
(stronger) -- both real, neither fabricated.

Output is physics_engine.PhysicsResult -- genuinely generic (score/verdict/
explanation/inconsistencies), not forcing any car-specific field to carry
meaning it doesn't have. A couple of fields are reused for their closest
honest meaning: `crush_energy_j` holds the reduced-mass impact energy (the
physics of "energy released at impact" is the same concept whether it then
crushes sheet metal or fractures fiberglass); `vehicle_1_key`/
`vehicle_2_key` hold the vessel class labels.
"""

import logging
import math
import re
from datetime import datetime
from typing import Optional

from physics_engine import PhysicsResult, momentum_analysis, velocity_fraud_severity
from vessel_registry import get_vessel_profile, match_other_vessel_from_text, get_seabed_profile, VesselProfile

logger = logging.getLogger(__name__)

KNOTS_TO_MS = 0.514444
MS_TO_KNOTS = 1 / KNOTS_TO_MS

_BEARING_DEG = {
    "north": 0, "north-east": 45, "east": 90, "south-east": 135,
    "south": 180, "south-west": 225, "west": 270, "north-west": 315,
}

# Config-driven-in-spirit thresholds (kept as module constants for now --
# same values business_rules.CONFIG_SCHEMA could expose later the way every
# other business-rule threshold in this codebase already is).
MAX_PLAUSIBLE_SPEED_BY_SEA_STATE_KNOTS = {
    "calm": 25, "slight": 20, "moderate": 15, "rough": 10, "very rough / storm": 6,
}
GROUNDING_DRAFT_MARGIN_M = 1.0  # water_depth_m beyond draft+margin is implausible for a grounding


_BEARING_ABBREV = {"n": 0, "nne": 22.5, "ne": 45, "ene": 67.5, "e": 90, "ese": 112.5, "se": 135, "sse": 157.5,
                   "s": 180, "ssw": 202.5, "sw": 225, "wsw": 247.5, "w": 270, "wnw": 292.5, "nw": 315, "nnw": 337.5}


def _bearing(heading_text: Optional[str]) -> Optional[float]:
    """Accepts compass words ("north-west"), abbreviations ("NW") or degrees ("320", "320°")."""
    if not heading_text:
        return None
    key = str(heading_text).strip().lower().replace("northwest", "north-west").replace("northeast", "north-east") \
        .replace("southwest", "south-west").replace("southeast", "south-east")
    if key in _BEARING_DEG:
        return float(_BEARING_DEG[key])
    if key in _BEARING_ABBREV:
        return float(_BEARING_ABBREV[key])
    m = re.search(r"(\d{1,3}(?:\.\d+)?)", key)
    if m and float(m.group(1)) <= 360:
        return float(m.group(1)) % 360
    return None


def _relative_bearing_deg(b1: float, b2: float) -> float:
    """Angle between two bearings, 0-180."""
    diff = abs(b1 - b2) % 360
    return diff if diff <= 180 else 360 - diff


def _expected_impact_zone(relative_bearing_deg: float) -> str:
    """Geometrically-expected impact zone given the angle between the two
    vessels' headings. Near-opposite headings close on a bow/stern line;
    near-perpendicular headings close on a beam (port/starboard) line."""
    if relative_bearing_deg >= 135:
        return "bow_or_stern"
    if relative_bearing_deg <= 45:
        return "bow_or_stern"  # same-direction overtaking also closes bow-on-stern
    return "port_or_starboard"


def _point_of_impact_matches(point_of_impact: Optional[str], expected_zone: str) -> Optional[bool]:
    if not point_of_impact:
        return None
    p = point_of_impact.strip().lower()
    if expected_zone == "bow_or_stern":
        return p in ("bow", "stern")
    if expected_zone == "port_or_starboard":
        return p in ("port side", "starboard side")
    return None


def _nearest_track_point(tracking_points: list, incident_dt: Optional[datetime]) -> Optional[dict]:
    if not tracking_points or not incident_dt:
        return None
    best, best_delta = None, None
    for p in tracking_points:
        ts = p.get("timestamp")
        if not ts:
            continue
        try:
            pt_dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00").replace("+00:00", ""))
        except ValueError:
            continue
        delta = abs((pt_dt - incident_dt).total_seconds())
        if best_delta is None or delta < best_delta:
            best, best_delta = p, delta
    return best


def _parse_incident_dt(incident_datetime: Optional[str]) -> Optional[datetime]:
    if not incident_datetime:
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(incident_datetime[:19], fmt)
        except ValueError:
            continue
    return None


def _build_ais_correlation(ais_point: Optional[dict], incident_dt: Optional[datetime], incident_datetime_raw: Optional[str]) -> Optional[dict]:
    """
    How far the AIS sample actually used sits from the claimed incident time
    (and, when available, its position) -- a reviewer needs this to judge
    whether the sample genuinely represents the moment of the incident or
    was just the nearest point in a sparse track. `representative` is a
    simple, stated threshold (<=10 minutes), not a claim of certainty.
    """
    if not ais_point:
        return None
    ts_raw = ais_point.get("timestamp")
    time_delta_minutes = None
    if ts_raw and incident_dt is not None:
        try:
            pt_dt = datetime.fromisoformat(str(ts_raw).replace("Z", "+00:00").replace("+00:00", ""))
            time_delta_minutes = round(abs((pt_dt - incident_dt).total_seconds()) / 60.0, 1)
        except ValueError:
            pass
    return {
        "ais_timestamp": ts_raw,
        "incident_datetime": incident_datetime_raw,
        "time_delta_minutes": time_delta_minutes,
        "ais_lat": ais_point.get("lat"),
        "ais_lon": ais_point.get("lon"),
        "representative": (time_delta_minutes is not None and time_delta_minutes <= 10),
    }


def _score_and_verdict(inconsistencies: list) -> tuple[float, str, str]:
    weight = {"critical": 65, "high": 40, "medium": 20, "low": 8}
    score = min(100, sum(weight.get(i.get("severity", "low"), 8) for i in inconsistencies))
    if score < 20:
        return score, "CONSISTENT", "Reconstruction consistent with the reported account"
    if score < 45:
        return score, "SUSPICIOUS", "Minor inconsistencies detected -- recommend assessor/surveyor review"
    return score, "INCONSISTENT", "Significant inconsistencies -- recommend SIU investigation"


def _explanation(heading_lines: list) -> str:
    return "\n".join(heading_lines)


# ── Structured output for the report page and the rendered video ──────────
# `checks` and `key_figures` are the same findings the explanation lines
# describe, in a form the UI can lay out (status icons, figure cards)
# instead of re-parsing log text. Both are plain attributes on the result,
# like the other marine_* fields, since PhysicsResult is shared with Motor.
G = 9.81


def _check(check_id: str, label: str, status: str, detail: str, severity: Optional[str] = None) -> dict:
    """status: pass | flag | info | missing."""
    return {"id": check_id, "label": label, "status": status, "detail": detail, "severity": severity}


def _figure(fig_id: str, label: str, value: str, basis: str, sub: Optional[str] = None) -> dict:
    """basis: measured | stated | calculated | estimate | assumption -- tells
    the reviewer how much weight the number can bear."""
    return {"id": fig_id, "label": label, "value": value, "basis": basis, "sub": sub}


def _energy_band(profile: VesselProfile, energy_j: float) -> str:
    if energy_j < profile.hull_energy_threshold_low_j:
        return "cosmetic damage expected"
    if energy_j <= profile.hull_energy_threshold_high_j:
        return "moderate damage, no breach expected"
    return "structural breach plausible"


def _fmt_energy(energy_j: float) -> str:
    return f"{energy_j / 1000:,.1f} kJ" if energy_j >= 1000 else f"{energy_j:,.0f} J"


def _vessel_profile_dict(profile: VesselProfile) -> dict:
    return {
        "vessel_class": profile.vessel_class, "hull_material": profile.hull_material,
        "length_overall_m": profile.length_overall_m, "beam_m": profile.beam_m, "draft_m": profile.draft_m,
        "displacement_kg": profile.displacement_kg, "effective_mass_kg": round(profile.effective_mass_kg, 0),
        "energy_band_j": [profile.hull_energy_threshold_low_j, profile.hull_energy_threshold_high_j],
    }


def _speed_check(stated_kn: float, measured_kn: Optional[float], ais_point: Optional[dict]) -> dict:
    if measured_kn is None:
        return _check("speed_verification", "Speed independently verified", "missing",
                      f"No AIS track uploaded -- the stated {stated_kn:.1f} kn could not be checked against recorded data.")
    delta = abs(measured_kn - stated_kn)
    if delta > 3 and delta > stated_kn * 0.3:
        return _check("speed_verification", "Speed independently verified", "flag",
                      f"AIS shows {measured_kn:.1f} kn against a stated {stated_kn:.1f} kn ({delta:.1f} kn apart).",
                      "critical" if delta > 8 else "high")
    return _check("speed_verification", "Speed independently verified", "pass",
                  f"AIS shows {measured_kn:.1f} kn, consistent with the stated {stated_kn:.1f} kn.")


def reconstruct_hull_collision(
    claim_id: str,
    vessel_use: Optional[str],
    structured_details: dict,
    tracking_points: Optional[list] = None,
) -> PhysicsResult:
    d = structured_details or {}
    tracking_points = tracking_points or []

    v1_profile, v1_method = get_vessel_profile(vessel_use)
    other_desc = d.get("other_vessel_details")
    v2_profile, v2_method = match_other_vessel_from_text(other_desc) if d.get("other_vessel_involved") == "Yes" else (None, "not_involved")

    result = PhysicsResult(claim_id=claim_id, pathway="marine_hull_collision_v1")
    result.vehicle_1_key = f"{v1_profile.vessel_class} ({v1_method})"
    result.vehicle_2_key = f"{v2_profile.vessel_class} ({v2_method})" if v2_profile else "No other vessel reported"
    result.confidence = round(v1_profile.confidence if not v2_profile else (v1_profile.confidence + v2_profile.confidence) / 2, 2)

    lines = [f"Marine Hull collision reconstruction for {claim_id}", ""]

    try:
        v1_stated_knots = float(d.get("vessel_speed_knots") or 0)
    except (TypeError, ValueError):
        v1_stated_knots = 0.0
    result.stated_speed_v1_kmh = round(v1_stated_knots * 1.852, 1)

    incident_dt = _parse_incident_dt(d.get("incident_datetime"))
    ais_point = _nearest_track_point(tracking_points, incident_dt)

    v1_effective_knots = v1_stated_knots
    inconsistencies = []
    v1_speed_source = "claimant_stated"

    if ais_point and ais_point.get("speed_knots") is not None:
        try:
            measured_speed = float(ais_point["speed_knots"])
        except (TypeError, ValueError):
            measured_speed = None
        if measured_speed is not None:
            delta = abs(measured_speed - v1_stated_knots)
            lines.append(f"AIS track nearest incident time: measured speed {measured_speed:.1f}kn vs stated {v1_stated_knots:.1f}kn")
            if delta > 3 and delta > v1_stated_knots * 0.3:
                severity = "critical" if delta > 8 else "high"
                inconsistencies.append({
                    "type": "ais_speed_mismatch", "severity": severity,
                    "description": f"AIS track shows {measured_speed:.1f} knots at the reported incident time, "
                                    f"differing from the stated {v1_stated_knots:.1f} knots by {delta:.1f} knots.",
                    "confidence": 0.85,
                })
            v1_effective_knots = measured_speed  # measured data overrides self-report
            v1_speed_source = "ais_measured"
            result.velocity_fraud_severity = velocity_fraud_severity(delta * 1.852)
            result.velocity_fraud_flag = result.velocity_fraud_severity in ("high", "critical")

    result.computed_speed_v1_kmh = round(v1_effective_knots * 1.852, 1)
    result.marine_ais_correlation = _build_ais_correlation(ais_point, incident_dt, d.get("incident_datetime"))
    result.marine_mass_breakdown = {
        "vessel_class": v1_profile.vessel_class, "hull_material": v1_profile.hull_material,
        "displacement_kg": v1_profile.displacement_kg, "added_mass_coefficient": v1_profile.added_mass_coefficient,
        "effective_mass_kg": round(v1_profile.effective_mass_kg, 0),
    }

    # ── Sea state vs. claimed speed plausibility ──────────────────────────
    sea_state = (d.get("sea_state") or "").strip().lower()
    max_plausible = MAX_PLAUSIBLE_SPEED_BY_SEA_STATE_KNOTS.get(sea_state)
    if max_plausible is not None and v1_stated_knots > max_plausible:
        inconsistencies.append({
            "type": "speed_vs_sea_state", "severity": "medium",
            "description": f"Stated speed {v1_stated_knots:.1f} knots is high for reported sea state "
                            f"'{d.get('sea_state')}' (typical plausible ceiling ~{max_plausible}kn).",
            "confidence": 0.55,
        })
        lines.append(f"Speed/sea-state check: {v1_stated_knots:.1f}kn stated vs ~{max_plausible}kn plausible ceiling for '{sea_state}' -- FLAGGED")
    else:
        lines.append(f"Speed/sea-state check: {v1_stated_knots:.1f}kn stated, plausible for reported sea state -- OK")

    # ── Momentum / impact-energy reconstruction (only when a second vessel is involved) ──
    impact_energy_j = 0.0
    if v2_profile is not None:
        try:
            v2_stated_knots = float(d.get("other_vessel_speed_knots") or 0)
        except (TypeError, ValueError):
            v2_stated_knots = 0.0

        b1 = _bearing(d.get("vessel_heading"))
        b2 = _bearing(d.get("other_vessel_heading"))
        angle_between = _relative_bearing_deg(b1, b2) if (b1 is not None and b2 is not None) else 90.0

        v1_ms = v1_effective_knots * KNOTS_TO_MS
        v2_ms = v2_stated_knots * KNOTS_TO_MS
        m1 = v1_profile.effective_mass_kg
        m2 = v2_profile.effective_mass_kg

        # Reuse physics_engine.momentum_analysis() directly -- it's the one
        # piece of Motor's engine that's genuinely universal physics
        # (mass/velocity/angle-generic, nothing car-specific in it).
        # Energy dissipated at impact = KE before minus KE after, using the
        # post-impact velocities momentum conservation (with restitution)
        # implies -- the standard inelastic-collision energy-loss relation,
        # not a car-specific formula.
        # V2's speed has no independent measurement source yet (no AIS
        # track for the other vessel) -- stated and "reconstructed" are
        # necessarily the same number here. Still set explicitly rather
        # than left at the dataclass default, so the UI shows the real
        # value instead of a blank dash.
        result.stated_speed_v2_kmh = round(v2_stated_knots * 1.852, 1)
        result.computed_speed_v2_kmh = round(v2_stated_knots * 1.852, 1)

        momentum = momentum_analysis(v1_ms, m1, v2_ms, m2, angle_deg=angle_between)
        v1_axial = v1_ms * math.cos(math.radians(180 - angle_between) / 2)
        v2_axial = v2_ms * math.cos(math.radians(180 - angle_between) / 2)
        ke_before = 0.5 * m1 * v1_axial**2 + 0.5 * m2 * v2_axial**2
        ke_after = 0.5 * m1 * momentum["v1_post_impact_ms"]**2 + 0.5 * m2 * momentum["v2_post_impact_ms"]**2
        impact_energy_j = round(max(0.0, ke_before - ke_after), 1)
        result.crush_energy_j = impact_energy_j  # closest-honest-meaning field reuse, see module docstring
        result.kinetic_energy_j = round(0.5 * m1 * v1_ms**2 + 0.5 * m2 * v2_ms**2, 1)
        result.delta_v_kmh = round(momentum["delta_v1_kmh"], 1)

        lines.append(f"Momentum analysis (angle {angle_between:.0f} deg): V1 delta-v {momentum['delta_v1_kmh']:.1f} km/h")
        lines.append(f"Energy dissipated at impact: {impact_energy_j:,.0f} J")

        low, high = v1_profile.hull_energy_threshold_low_j, v1_profile.hull_energy_threshold_high_j
        if impact_energy_j < low:
            implied = "cosmetic damage only"
        elif impact_energy_j <= high:
            implied = "moderate damage, no expected structural breach"
        else:
            implied = "structural breach / holing plausible"
        lines.append(f"Energy implies: {implied} (hull material: {v1_profile.hull_material}, band {low:,.0f}-{high:,.0f} J)")

        # ── Impact-geometry consistency ────────────────────────────────────
        if b1 is not None and b2 is not None:
            expected_zone = _expected_impact_zone(angle_between)
            matches = _point_of_impact_matches(d.get("point_of_impact"), expected_zone)
            zone_label = "bow or stern" if expected_zone == "bow_or_stern" else "port or starboard side"
            if matches is False:
                inconsistencies.append({
                    "type": "impact_geometry_mismatch", "severity": "high",
                    "description": f"Reported headings (relative bearing {angle_between:.0f}°) imply an impact "
                                    f"near the {zone_label}, but the claimed point of impact was "
                                    f"'{d.get('point_of_impact')}'.",
                    "confidence": 0.6,
                })
                lines.append(f"Impact geometry: expected {zone_label}, claimed '{d.get('point_of_impact')}' -- MISMATCH")
            elif matches is True:
                lines.append(f"Impact geometry: expected {zone_label}, claimed point of impact matches -- OK")
    else:
        lines.append("No other vessel reported -- momentum/impact-energy reconstruction not applicable.")

    # Delta-V/impact-force are two-body figures -- only genuinely computed
    # when a second vessel's speed and heading were available to run
    # momentum conservation against. Without that, they'd otherwise sit at
    # PhysicsResult's bare dataclass default (0.0), which reads as a
    # confidently-computed "no relative velocity change" rather than what
    # it actually is: never computed at all. Marked explicitly so the UI
    # can show "unavailable" instead of a falsely-precise number.
    if v2_profile is not None:
        result.marine_reconstruction_applicability = {
            "delta_v": {"available": True, "reason": None},
            # Genuinely obtainable -- if headings get provided later, this
            # becomes computable. Distinct from impact_force below, which is
            # not_applicable=True: no additional intake data would ever
            # make that one available (it's a modeling gap, not a missing fact).
            "impact_angle": {"available": b1 is not None and b2 is not None, "not_applicable": False,
                              "reason": None if (b1 is not None and b2 is not None) else "Vessel heading(s) not provided at intake."},
            "impact_force": {"available": False, "not_applicable": True,
                              "reason": "Impact-force estimation isn't modeled for vessel hulls yet -- see module docstring on why the car-crash impulse-momentum estimate wasn't ported over uncritically."},
            "contact_energy": {"available": True, "reason": None},
        }
    else:
        # No second vessel was ever reported for this claim -- these aren't
        # "missing evidence" a reviewer could go obtain, they're structurally
        # inapplicable (there's no V2 to ask about at all). not_applicable=True
        # so the reviewer checklist doesn't ask for "the other vessel's speed"
        # on a claim that never had another vessel.
        result.marine_reconstruction_applicability = {
            "delta_v": {"available": False, "not_applicable": True, "reason": "No second vessel reported -- delta-V requires both vessels' speed and heading to run momentum conservation."},
            "impact_angle": {"available": False, "not_applicable": True, "reason": "No second vessel reported to compute a relative bearing against."},
            "impact_force": {"available": False, "not_applicable": True, "reason": "Depends on delta-V, which isn't available."},
            "contact_energy": {"available": False, "not_applicable": True, "reason": "No second vessel reported."},
        }

    measured_kn = v1_effective_knots if v1_speed_source == "ais_measured" else None
    checks = [_speed_check(v1_stated_knots, measured_kn, ais_point)]
    if max_plausible is not None and v1_stated_knots > max_plausible:
        checks.append(_check("speed_vs_sea_state", "Speed plausible for sea state", "flag",
                             f"Stated {v1_stated_knots:.1f} kn is high for a '{d.get('sea_state')}' sea (typical ceiling about {max_plausible} kn).",
                             "medium"))
    elif sea_state:
        checks.append(_check("speed_vs_sea_state", "Speed plausible for sea state", "pass",
                             f"{v1_stated_knots:.1f} kn is plausible in a '{d.get('sea_state')}' sea."))
    figures = [
        _figure("approach_speed", "Own vessel speed", f"{v1_effective_knots:.1f} kn",
                "measured" if measured_kn is not None else "stated", f"{v1_effective_knots * 1.852:.1f} km/h"),
        _figure("effective_mass", "Effective mass", f"{v1_profile.effective_mass_kg:,.0f} kg", "assumption",
                f"{v1_profile.displacement_kg:,.0f} kg × {v1_profile.added_mass_coefficient} added mass"),
    ]
    other_vessel = None
    if v2_profile is not None:
        geometry = next((i for i in inconsistencies if i.get("type") == "impact_geometry_mismatch"), None)
        if b1 is None or b2 is None:
            checks.append(_check("impact_geometry", "Impact point fits the headings", "missing",
                                 "Both vessels' headings are needed to check where the impact should have landed."))
        elif geometry:
            checks.append(_check("impact_geometry", "Impact point fits the headings", "flag", geometry["description"], "high"))
        else:
            checks.append(_check("impact_geometry", "Impact point fits the headings", "pass",
                                 f"Headings {angle_between:.0f}° apart -- the reported point of impact is where it should be."))
        band = _energy_band(v1_profile, impact_energy_j)
        checks.append(_check("energy_vs_hull", "Impact energy vs hull strength", "info",
                             f"{_fmt_energy(impact_energy_j)} dissipated -- {band} for a {v1_profile.hull_material} hull. "
                             f"Compare with the surveyed damage."))
        figures += [
            _figure("other_speed", "Other vessel speed", f"{v2_stated_knots:.1f} kn", "stated", v2_profile.vessel_class),
            _figure("delta_v", "Change in speed (ΔV)", f"{result.delta_v_kmh:.1f} km/h", "calculated", "own vessel, at impact"),
            _figure("impact_energy", "Energy dissipated", _fmt_energy(impact_energy_j), "calculated", band),
        ]
        other_vessel = {"vessel_class": v2_profile.vessel_class, "length_overall_m": v2_profile.length_overall_m,
                        "beam_m": v2_profile.beam_m, "heading_deg": b2, "speed_kn": v2_stated_knots}
    else:
        checks.append(_check("loss_type_fit", "Loss type fits the account", "info",
                             "No other vessel was reported. If the vessel struck a quay, jetty or pier, "
                             "'Contact with fixed object' is the better loss type."))
    result.marine_checks = checks
    result.marine_key_figures = figures
    result.marine_vessel_profile = _vessel_profile_dict(v1_profile)
    result.marine_scene = {
        "kind": "collision" if v2_profile is not None else "none",
        "heading_deg": _bearing(d.get("vessel_heading")), "speed_kn": v1_effective_knots,
        "stated_speed_kn": v1_stated_knots, "speed_source": v1_speed_source,
        "point_of_impact": d.get("point_of_impact"), "damage_location": d.get("damage_location"),
        "energy_j": impact_energy_j, "other_vessel": other_vessel,
    }

    result.inconsistencies = inconsistencies
    result.impact_consistency_score = max(0.0, 100.0 - sum(
        {"critical": 40, "high": 25, "medium": 12, "low": 5}.get(i.get("severity", "low"), 5) for i in inconsistencies
    ))
    result.impact_consistent = result.impact_consistency_score >= 70.0

    score, verdict, reason = _score_and_verdict(inconsistencies)
    result.physics_fraud_score = score
    result.physics_verdict = verdict
    result.verdict_reason = reason
    result.simulation_method = "analytical"
    result.physics_explanation = _explanation(lines)

    # Not a PhysicsResult dataclass field (that dataclass is shared with
    # Motor's own reconstruction and deliberately not extended per-domain --
    # see module docstring) -- a plain attribute the caller (service.py)
    # reads directly, so the frontend can label V1's "physics-derived" speed
    # as AIS-MEASURED (an observation) rather than mislabeling it CALCULATED
    # (implying a formula derived it) when no independent measurement exists.
    result.marine_data_sources = {"v1_speed": v1_speed_source}

    logger.info(f"Marine hull collision reconstruction complete | {claim_id} | Score: {score}/100 | Verdict: {verdict}")
    return result


def reconstruct_hull_grounding(
    claim_id: str,
    vessel_use: Optional[str],
    structured_details: dict,
    tracking_points: Optional[list] = None,
) -> PhysicsResult:
    d = structured_details or {}
    tracking_points = tracking_points or []

    v1_profile, v1_method = get_vessel_profile(vessel_use)
    seabed = get_seabed_profile()

    result = PhysicsResult(claim_id=claim_id, pathway="marine_hull_grounding_v1")
    result.vehicle_1_key = f"{v1_profile.vessel_class} ({v1_method})"
    result.vehicle_2_key = seabed.vessel_class
    result.confidence = v1_profile.confidence

    lines = [f"Marine Hull grounding reconstruction for {claim_id}", "",
             f"Vessel: {v1_profile.vessel_class}, draft {v1_profile.draft_m}m"]

    inconsistencies = []

    # ── Water depth vs. vessel draft: the direct physical requirement for a
    # grounding is that the water at the point of contact is shallower than
    # (or about equal to) the vessel's draft. This is the actual mechanism
    # of grounding, not a heuristic -- a vessel drawing 0.9m cannot run
    # aground in 8m of water regardless of tide.
    try:
        water_depth_m = float(d.get("water_depth_m")) if d.get("water_depth_m") not in (None, "", "unknown") else None
    except (TypeError, ValueError):
        water_depth_m = None

    if water_depth_m is not None:
        max_plausible_depth = v1_profile.draft_m + GROUNDING_DRAFT_MARGIN_M
        lines.append(f"Claimed water depth at contact: {water_depth_m}m (vessel draft {v1_profile.draft_m}m, plausible ceiling ~{max_plausible_depth}m)")
        if water_depth_m > max_plausible_depth:
            inconsistencies.append({
                "type": "grounding_depth_exceeds_draft", "severity": "high",
                "description": f"Claimed water depth ({water_depth_m}m) substantially exceeds this vessel's draft "
                                f"({v1_profile.draft_m}m) -- a grounding is not physically expected in water this deep.",
                "confidence": 0.7,
            })
            lines.append("Depth-vs-draft check: FLAGGED -- claimed depth too deep for a grounding on this vessel")
        else:
            lines.append("Depth-vs-draft check: OK")

        tide_state = (d.get("tide_state") or "").strip().lower()
        if tide_state in ("rising", "high") and water_depth_m > v1_profile.draft_m:
            inconsistencies.append({
                "type": "grounding_tide_inconsistency", "severity": "medium",
                "description": f"Tide reported as '{d.get('tide_state')}' with a claimed depth ({water_depth_m}m) "
                                f"already above the vessel's draft -- worth confirming against local tide tables "
                                f"for the reported time.",
                "confidence": 0.4,
            })
            lines.append(f"Tide-state check: '{d.get('tide_state')}' tide with depth above draft -- worth verifying, soft flag")
    else:
        lines.append("No water depth provided -- depth/draft check not applicable.")

    # ── Damage location must be physically consistent with contacting the
    # seabed, which happens below the waterline by definition. ────────────
    damage_location = (d.get("damage_location") or "").strip().lower()
    if damage_location == "above waterline":
        inconsistencies.append({
            "type": "grounding_damage_location_mismatch", "severity": "high",
            "description": "Damage reported as 'above waterline only', but a grounding contacts the seabed "
                            "below the waterline -- worth confirming the damage description.",
            "confidence": 0.65,
        })
        lines.append("Damage location check: 'above waterline only' claimed for a grounding -- MISMATCH")
    elif damage_location:
        lines.append(f"Damage location check: '{d.get('damage_location')}' -- consistent with seabed contact")

    # ── Single-body contact-energy estimate (seabed is immovable) ─────────
    try:
        v1_stated_knots = float(d.get("vessel_speed_knots") or 0)
    except (TypeError, ValueError):
        v1_stated_knots = 0.0
    result.stated_speed_v1_kmh = round(v1_stated_knots * 1.852, 1)

    incident_dt = _parse_incident_dt(d.get("incident_datetime"))
    ais_point = _nearest_track_point(tracking_points, incident_dt)
    v1_effective_knots = v1_stated_knots
    v1_speed_source = "claimant_stated"
    if ais_point and ais_point.get("speed_knots") is not None:
        try:
            v1_effective_knots = float(ais_point["speed_knots"])
            v1_speed_source = "ais_measured"
            lines.append(f"AIS track speed near incident time: {v1_effective_knots:.1f}kn (stated {v1_stated_knots:.1f}kn)")
            # Same "don't trust the narrative" check reconstruct_hull_collision
            # already applies -- a grounding claim can just as easily
            # understate speed (e.g. "dead slow" when AIS shows otherwise) as
            # a collision claim can. This was previously only checked for
            # collisions, silently letting a genuine speed mismatch on a
            # grounding claim through as CONSISTENT.
            speed_delta = abs(v1_effective_knots - v1_stated_knots)
            if speed_delta > 3 and speed_delta > v1_stated_knots * 0.3:
                severity = "critical" if speed_delta > 8 else "high"
                inconsistencies.append({
                    "type": "ais_speed_mismatch", "severity": severity,
                    "description": f"AIS track shows {v1_effective_knots:.1f} knots at the reported incident time, "
                                    f"differing from the stated {v1_stated_knots:.1f} knots by {speed_delta:.1f} knots.",
                    "confidence": 0.85,
                })
                lines.append(f"Speed check: AIS/stated mismatch ({speed_delta:.1f}kn) -- FLAGGED")
        except (TypeError, ValueError):
            pass
    result.computed_speed_v1_kmh = round(v1_effective_knots * 1.852, 1)

    # How far the AIS sample actually sits from the claimed incident time --
    # a claims reviewer needs this to judge whether the sample genuinely
    # represents the moment of grounding or was just the nearest point in a
    # sparse track. Surfaced explicitly rather than left implicit in "nearest
    # point" logic the UI has no visibility into.
    result.marine_ais_correlation = _build_ais_correlation(ais_point, incident_dt, d.get("incident_datetime"))

    v1_ms = v1_effective_knots * KNOTS_TO_MS
    contact_energy_j = round(0.5 * v1_profile.effective_mass_kg * v1_ms**2, 1)
    result.crush_energy_j = contact_energy_j
    result.kinetic_energy_j = contact_energy_j
    lines.append(f"Seabed-contact energy estimate: {contact_energy_j:,.0f} J")

    # Grounding is a single-body event (the seabed doesn't move) -- delta-V
    # and impact angle are two-vessel collision concepts with no meaning
    # here, not values that happened to compute to zero. Marked explicitly
    # so the UI shows "not applicable" rather than a bare, falsely-precise
    # "0.0 km/h".
    result.marine_reconstruction_applicability = {
        "delta_v": {"available": False, "not_applicable": True, "reason": "A grounding has no second vessel -- delta-V (relative velocity change between two bodies) doesn't apply to seabed contact."},
        "impact_angle": {"available": False, "not_applicable": True, "reason": "No second vessel or seabed heading to compute a relative angle against."},
        "impact_force": {"available": False, "not_applicable": True, "reason": "Impulse-momentum force estimation requires a delta-V, which isn't applicable here."},
        "contact_energy": {"available": True, "reason": None},
    }
    result.marine_mass_breakdown = {
        "vessel_class": v1_profile.vessel_class, "hull_material": v1_profile.hull_material,
        "displacement_kg": v1_profile.displacement_kg, "added_mass_coefficient": v1_profile.added_mass_coefficient,
        "effective_mass_kg": round(v1_profile.effective_mass_kg, 0),
    }

    flagged = {i["type"]: i for i in inconsistencies}
    measured_kn = v1_effective_knots if v1_speed_source == "ais_measured" else None
    checks = [_speed_check(v1_stated_knots, measured_kn, ais_point)]
    if water_depth_m is None:
        checks.append(_check("depth_vs_draft", "Water shallow enough to ground", "missing",
                             f"Water depth at the point of contact wasn't given -- needed to test against the vessel's "
                             f"{v1_profile.draft_m} m draft."))
    elif "grounding_depth_exceeds_draft" in flagged:
        checks.append(_check("depth_vs_draft", "Water shallow enough to ground", "flag",
                             flagged["grounding_depth_exceeds_draft"]["description"], "high"))
    else:
        checks.append(_check("depth_vs_draft", "Water shallow enough to ground", "pass",
                             f"{water_depth_m} m of water against a {v1_profile.draft_m} m draft."))
    if "grounding_tide_inconsistency" in flagged:
        checks.append(_check("tide", "Tide consistent with grounding", "flag",
                             flagged["grounding_tide_inconsistency"]["description"], "medium"))
    elif d.get("tide_state"):
        checks.append(_check("tide", "Tide consistent with grounding", "pass", f"'{d.get('tide_state')}' tide reported."))
    if "grounding_damage_location_mismatch" in flagged:
        checks.append(_check("damage_height", "Damage below the waterline", "flag",
                             "Damage is reported above the waterline only, but a grounding strikes the seabed below it. "
                             "If the vessel actually struck a quay, jetty or pier, the loss type should be "
                             "'Contact with fixed object'.", "high"))
    elif damage_location:
        checks.append(_check("damage_height", "Damage below the waterline", "pass",
                             f"'{d.get('damage_location')}' -- consistent with seabed contact."))
    else:
        checks.append(_check("damage_height", "Damage below the waterline", "missing",
                             "Damage location (above / at / below the waterline) wasn't given."))
    figures = [
        _figure("approach_speed", "Speed at grounding", f"{v1_effective_knots:.1f} kn",
                "measured" if measured_kn is not None else "stated", f"{v1_effective_knots * 1.852:.1f} km/h"),
        _figure("effective_mass", "Effective mass", f"{v1_profile.effective_mass_kg:,.0f} kg", "assumption",
                f"{v1_profile.displacement_kg:,.0f} kg × {v1_profile.added_mass_coefficient} added mass"),
        _figure("draft", "Vessel draft", f"{v1_profile.draft_m} m", "assumption", v1_profile.vessel_class),
    ]
    if contact_energy_j > 0:
        band = _energy_band(v1_profile, contact_energy_j)
        checks.append(_check("energy_vs_hull", "Contact energy vs hull strength", "info",
                             f"{_fmt_energy(contact_energy_j)} into a {v1_profile.hull_material} hull -- {band}. "
                             f"Compare with the surveyed damage."))
        figures += [
            _figure("impact_energy", "Contact energy", _fmt_energy(contact_energy_j), "calculated", band),
            _figure("drop_equivalent", "Equivalent drop height",
                    f"{contact_energy_j / (v1_profile.displacement_kg * G):.2f} m", "calculated",
                    "the vessel falling this far onto a hard surface"),
        ]
    result.marine_checks = checks
    result.marine_key_figures = figures
    result.marine_vessel_profile = _vessel_profile_dict(v1_profile)
    result.marine_scene = {
        "kind": "grounding", "heading_deg": _bearing(d.get("vessel_heading")), "speed_kn": v1_effective_knots,
        "stated_speed_kn": v1_stated_knots, "speed_source": v1_speed_source,
        "point_of_impact": d.get("point_of_impact"), "damage_location": d.get("damage_location"),
        "water_depth_m": water_depth_m, "energy_j": contact_energy_j,
    }

    result.inconsistencies = inconsistencies
    result.impact_consistency_score = max(0.0, 100.0 - sum(
        {"critical": 40, "high": 25, "medium": 12, "low": 5}.get(i.get("severity", "low"), 5) for i in inconsistencies
    ))
    result.impact_consistent = result.impact_consistency_score >= 70.0

    score, verdict, reason = _score_and_verdict(inconsistencies)
    result.physics_fraud_score = score
    result.physics_verdict = verdict
    result.verdict_reason = reason
    result.simulation_method = "analytical"
    result.physics_explanation = _explanation(lines)
    result.marine_data_sources = {"v1_speed": v1_speed_source}

    logger.info(f"Marine hull grounding reconstruction complete | {claim_id} | Score: {score}/100 | Verdict: {verdict}")
    return result


# Contact = striking a fixed or immovable structure (quay wall, jetty, pier,
# breakwater, piling) -- the standard hull-policy peril distinct from
# collision (another vessel) and grounding (the seabed). Without it, a
# berthing strike had to be filed as a grounding and was then flagged for
# damage "above the waterline", which is exactly where quays are hit.
CONTACT_LOSS_TYPE = "contact with fixed object (quay, jetty, pier)"
HARBOUR_SPEED_CEILING_KN = 6.0     # typical port speed limits are 5-6 kn
FINAL_BERTHING_SPEED_KN = 2.0      # final approach to a berth is normally well under this
# Distance over which the vessel is brought to rest at the contact (hull
# crush plus fender/structure give). Unknown for any specific claim, so the
# force is shown as a range across this band, never as one precise number.
CONTACT_STOPPING_DISTANCE_M = (0.15, 0.5)

_IMPACT_POINT_READING = {
    "bow": "consistent with approaching the berth bow-first",
    "stern": "consistent with going astern onto the berth",
    "port side": "consistent with coming alongside",
    "starboard side": "consistent with coming alongside",
}


def reconstruct_hull_contact(
    claim_id: str,
    vessel_use: Optional[str],
    structured_details: dict,
    tracking_points: Optional[list] = None,
) -> PhysicsResult:
    d = structured_details or {}
    tracking_points = tracking_points or []

    v1_profile, v1_method = get_vessel_profile(vessel_use)
    result = PhysicsResult(claim_id=claim_id, pathway="marine_hull_contact_v1")
    result.vehicle_1_key = f"{v1_profile.vessel_class} ({v1_method})"
    result.vehicle_2_key = "Fixed structure (quay, jetty or pier)"
    result.confidence = v1_profile.confidence

    lines = [f"Marine Hull contact reconstruction for {claim_id}", "",
             f"Vessel: {v1_profile.vessel_class}, LOA {v1_profile.length_overall_m}m, draft {v1_profile.draft_m}m"]
    inconsistencies, checks = [], []

    try:
        stated_kn = float(d.get("vessel_speed_knots") or 0)
    except (TypeError, ValueError):
        stated_kn = 0.0
    result.stated_speed_v1_kmh = round(stated_kn * 1.852, 1)

    incident_dt = _parse_incident_dt(d.get("incident_datetime"))
    ais_point = _nearest_track_point(tracking_points, incident_dt)
    measured_kn = None
    if ais_point and ais_point.get("speed_knots") is not None:
        try:
            measured_kn = float(ais_point["speed_knots"])
        except (TypeError, ValueError):
            measured_kn = None
    checks.append(_speed_check(stated_kn, measured_kn, ais_point))
    if checks[-1]["status"] == "flag":
        inconsistencies.append({"type": "ais_speed_mismatch", "severity": checks[-1]["severity"],
                                "description": checks[-1]["detail"], "confidence": 0.85})
    effective_kn = measured_kn if measured_kn is not None else stated_kn
    speed_source = "ais_measured" if measured_kn is not None else "claimant_stated"
    result.computed_speed_v1_kmh = round(effective_kn * 1.852, 1)
    result.marine_ais_correlation = _build_ais_correlation(ais_point, incident_dt, d.get("incident_datetime"))
    lines.append(f"Approach speed used: {effective_kn:.1f} kn ({'AIS measured' if measured_kn is not None else 'claimant stated'})")

    # ── Approach speed against what's normal alongside a structure ─────────
    if effective_kn <= 0:
        checks.append(_check("approach_speed", "Approach speed plausible for berthing", "missing",
                             "No approach speed was given, so the impact energy can't be estimated."))
    elif effective_kn > HARBOUR_SPEED_CEILING_KN:
        desc = (f"An approach at {effective_kn:.1f} kn is fast for manoeuvring next to a fixed structure -- port speed "
                f"limits are typically {HARBOUR_SPEED_CEILING_KN:.0f} kn or less and a final berthing approach is normally "
                f"under {FINAL_BERTHING_SPEED_KN:.0f} kn.")
        inconsistencies.append({"type": "contact_speed_high", "severity": "medium", "description": desc, "confidence": 0.55})
        checks.append(_check("approach_speed", "Approach speed plausible for berthing", "flag", desc, "medium"))
    elif effective_kn > FINAL_BERTHING_SPEED_KN:
        checks.append(_check("approach_speed", "Approach speed plausible for berthing", "info",
                             f"{effective_kn:.1f} kn is above a typical final berthing approach (under {FINAL_BERTHING_SPEED_KN:.0f} kn) "
                             f"but within usual harbour limits -- consistent with an approach that went wrong (wind, current, engine)."))
    else:
        checks.append(_check("approach_speed", "Approach speed plausible for berthing", "pass",
                             f"{effective_kn:.1f} kn is a normal berthing approach speed."))

    sea_state = (d.get("sea_state") or "").strip().lower()
    max_plausible = MAX_PLAUSIBLE_SPEED_BY_SEA_STATE_KNOTS.get(sea_state)
    if max_plausible is not None and stated_kn > max_plausible:
        desc = (f"Stated speed {stated_kn:.1f} kn is high for a '{d.get('sea_state')}' sea "
                f"(typical ceiling about {max_plausible} kn).")
        inconsistencies.append({"type": "speed_vs_sea_state", "severity": "medium", "description": desc, "confidence": 0.55})
        checks.append(_check("speed_vs_sea_state", "Speed plausible for sea state", "flag", desc, "medium"))
    elif sea_state:
        checks.append(_check("speed_vs_sea_state", "Speed plausible for sea state", "pass",
                             f"{stated_kn:.1f} kn is plausible in a '{d.get('sea_state')}' sea."))

    # ── Where on the hull the damage sits ──────────────────────────────────
    damage_location = (d.get("damage_location") or "").strip()
    if damage_location.lower() == "below waterline":
        desc = ("Damage is reported only below the waterline, but quay walls and jetties are normally struck at or above "
                "it -- possible if the structure has underwater fendering or rubble at its foot; confirm in the survey.")
        inconsistencies.append({"type": "contact_damage_location_unusual", "severity": "medium", "description": desc, "confidence": 0.5})
        checks.append(_check("damage_height", "Damage height fits a structure strike", "flag", desc, "medium"))
    elif damage_location:
        checks.append(_check("damage_height", "Damage height fits a structure strike", "pass",
                             f"'{damage_location}' -- quay walls and jetties are normally struck at or above the waterline."))
    else:
        checks.append(_check("damage_height", "Damage height fits a structure strike", "missing",
                             "Damage location (above / at / below the waterline) wasn't given."))

    point_of_impact = (d.get("point_of_impact") or "").strip()
    if point_of_impact:
        reading = _IMPACT_POINT_READING.get(point_of_impact.lower(), "plausible for contact with a fixed structure")
        checks.append(_check("impact_point", "Point of impact", "pass", f"{point_of_impact} -- {reading}."))
    else:
        checks.append(_check("impact_point", "Point of impact", "missing", "Point of impact on the hull wasn't given."))

    if (d.get("other_vessel_involved") or "").strip().lower() == "yes":
        checks.append(_check("loss_type_fit", "Loss type fits the account", "info",
                             "Another vessel was reported as involved -- if it was struck, 'Collision' is the better loss type."))

    # ── Energy delivered to the hull, and what it implies ──────────────────
    v_ms = effective_kn * KNOTS_TO_MS
    energy_j = round(0.5 * v1_profile.effective_mass_kg * v_ms ** 2, 1)
    result.crush_energy_j = energy_j
    result.kinetic_energy_j = energy_j
    figures = [
        _figure("approach_speed", "Approach speed", f"{effective_kn:.1f} kn",
                "measured" if measured_kn is not None else "stated", f"{effective_kn * 1.852:.1f} km/h"),
        _figure("effective_mass", "Effective mass", f"{v1_profile.effective_mass_kg:,.0f} kg", "assumption",
                f"{v1_profile.displacement_kg:,.0f} kg × {v1_profile.added_mass_coefficient} added mass"),
    ]
    if energy_j > 0:
        band = _energy_band(v1_profile, energy_j)
        drop_m = energy_j / (v1_profile.displacement_kg * G)
        f_low = energy_j / CONTACT_STOPPING_DISTANCE_M[1] / 1000
        f_high = energy_j / CONTACT_STOPPING_DISTANCE_M[0] / 1000
        lines.append(f"Impact energy: {energy_j:,.0f} J -- {band}")
        checks.append(_check("energy_vs_hull", "Impact energy vs hull strength", "info",
                             f"{_fmt_energy(energy_j)} into a {v1_profile.hull_material} hull -- {band} "
                             f"(class band {_fmt_energy(v1_profile.hull_energy_threshold_low_j)}–"
                             f"{_fmt_energy(v1_profile.hull_energy_threshold_high_j)}). Compare with the surveyed damage."))
        figures += [
            _figure("impact_energy", "Impact energy", _fmt_energy(energy_j), "calculated", band),
            _figure("drop_equivalent", "Equivalent drop height", f"{drop_m:.2f} m", "calculated",
                    "the vessel falling this far onto a hard surface"),
            _figure("impact_force", "Peak impact force", f"{f_low:,.0f}–{f_high:,.0f} kN", "estimate",
                    f"≈ {f_low / G:,.1f}–{f_high / G:,.1f} tonnes-force"),
        ]

    result.marine_reconstruction_applicability = {
        "delta_v": {"available": False, "not_applicable": True,
                    "reason": "A fixed structure doesn't move, so there's no second body for a delta-V."},
        "impact_angle": {"available": False, "not_applicable": True,
                         "reason": "No second vessel heading to compute a relative angle against."},
        "impact_force": {"available": energy_j > 0, "not_applicable": False,
                         "reason": None if energy_j > 0 else "Needs an approach speed."},
        "contact_energy": {"available": energy_j > 0, "reason": None if energy_j > 0 else "Needs an approach speed."},
    }
    result.marine_mass_breakdown = {
        "vessel_class": v1_profile.vessel_class, "hull_material": v1_profile.hull_material,
        "displacement_kg": v1_profile.displacement_kg, "added_mass_coefficient": v1_profile.added_mass_coefficient,
        "effective_mass_kg": round(v1_profile.effective_mass_kg, 0),
    }
    result.marine_checks = checks
    result.marine_key_figures = figures
    result.marine_vessel_profile = _vessel_profile_dict(v1_profile)
    result.marine_scene = {
        "kind": "contact", "heading_deg": _bearing(d.get("vessel_heading")), "speed_kn": effective_kn,
        "stated_speed_kn": stated_kn, "speed_source": speed_source, "point_of_impact": point_of_impact or None,
        "damage_location": damage_location or None, "energy_j": energy_j,
    }

    result.inconsistencies = inconsistencies
    score, verdict, reason = _score_and_verdict(inconsistencies)
    result.physics_fraud_score = score
    result.physics_verdict = verdict
    result.verdict_reason = reason
    result.simulation_method = "analytical"
    result.physics_explanation = _explanation(lines)
    result.marine_data_sources = {"v1_speed": speed_source}

    logger.info(f"Marine hull contact reconstruction complete | {claim_id} | Score: {score}/100 | Verdict: {verdict}")
    return result


_STORM_LOSS_TYPES = {"storm damage", "heavy weather and contact damage"}
_MECHANICAL_LOSS_TYPES = {"machinery damage", "fire"}


def _safe_parse_ts(ts) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(str(ts).replace("Z", "+00:00").replace("+00:00", ""))
    except (ValueError, TypeError):
        return None


def reconstruct_hull_weather_or_mechanical(
    claim_id: str,
    loss_type: Optional[str],
    vessel_use: Optional[str],
    structured_details: dict,
    tracking_points: Optional[list] = None,
) -> PhysicsResult:
    """
    Storm/heavy-weather damage and machinery/fire claims have no collision or
    grounding kinematics to reconstruct -- there's no trajectory, no impact
    energy, no delta-V, and pretending otherwise would be exactly the kind
    of fabricated precision this engine avoids everywhere else. What IS
    genuinely checkable without inventing anything: whether AIS data (when
    available) actually corroborates the claimed circumstances -- a stated
    speed the AIS track contradicts, a claimed severe-weather event against
    a reported calm sea, or a vessel that kept cruising normally well after
    a claimed engine-failure/fire incident that should have stopped or
    substantially slowed it. None of this is a kinematic simulation (there's
    genuinely nothing to simulate for these loss types), so no video is
    rendered for this pathway -- same discipline Cargo's temperature-chart
    substitute already established for a domain with no motion to animate.
    """
    d = structured_details or {}
    tracking_points = tracking_points or []
    lt = (loss_type or "").strip().lower()

    v1_profile, v1_method = get_vessel_profile(vessel_use)
    result = PhysicsResult(claim_id=claim_id, pathway="marine_hull_weather_mechanical_v1")
    result.vehicle_1_key = f"{v1_profile.vessel_class} ({v1_method})"
    result.vehicle_2_key = "N/A"
    result.confidence = v1_profile.confidence

    lines = [f"Marine Hull weather/mechanical plausibility check for {claim_id}", "",
             f"Loss type: {loss_type or 'unspecified'}"]
    inconsistencies = []

    try:
        v1_stated_knots = float(d.get("vessel_speed_knots") or 0)
    except (TypeError, ValueError):
        v1_stated_knots = 0.0
    result.stated_speed_v1_kmh = round(v1_stated_knots * 1.852, 1)

    incident_dt = _parse_incident_dt(d.get("incident_datetime"))
    ais_point = _nearest_track_point(tracking_points, incident_dt)

    v1_effective_knots = v1_stated_knots
    v1_speed_source = "claimant_stated"
    if ais_point and ais_point.get("speed_knots") is not None:
        try:
            measured_speed = float(ais_point["speed_knots"])
        except (TypeError, ValueError):
            measured_speed = None
        if measured_speed is not None:
            delta = abs(measured_speed - v1_stated_knots)
            lines.append(f"AIS track nearest incident time: measured speed {measured_speed:.1f}kn vs stated {v1_stated_knots:.1f}kn")
            if delta > 3 and delta > v1_stated_knots * 0.3:
                severity = "critical" if delta > 8 else "high"
                inconsistencies.append({
                    "type": "ais_speed_mismatch", "severity": severity,
                    "description": f"AIS track shows {measured_speed:.1f} knots at the reported incident time, "
                                    f"differing from the stated {v1_stated_knots:.1f} knots by {delta:.1f} knots.",
                    "confidence": 0.85,
                })
            v1_effective_knots = measured_speed
            v1_speed_source = "ais_measured"
            result.velocity_fraud_severity = velocity_fraud_severity(delta * 1.852)
            result.velocity_fraud_flag = result.velocity_fraud_severity in ("high", "critical")

    result.computed_speed_v1_kmh = round(v1_effective_knots * 1.852, 1)
    result.marine_ais_correlation = _build_ais_correlation(ais_point, incident_dt, d.get("incident_datetime"))
    result.marine_mass_breakdown = {
        "vessel_class": v1_profile.vessel_class, "hull_material": v1_profile.hull_material,
        "displacement_kg": v1_profile.displacement_kg, "added_mass_coefficient": v1_profile.added_mass_coefficient,
        "effective_mass_kg": round(v1_profile.effective_mass_kg, 0),
    }

    sea_state = (d.get("sea_state") or "").strip().lower()
    max_plausible = MAX_PLAUSIBLE_SPEED_BY_SEA_STATE_KNOTS.get(sea_state)
    if max_plausible is not None and v1_stated_knots > max_plausible:
        inconsistencies.append({
            "type": "speed_vs_sea_state", "severity": "medium",
            "description": f"Stated speed {v1_stated_knots:.1f} knots is high for reported sea state "
                            f"'{d.get('sea_state')}' (typical plausible ceiling ~{max_plausible}kn).",
            "confidence": 0.55,
        })
        lines.append(f"Speed/sea-state check: {v1_stated_knots:.1f}kn stated vs ~{max_plausible}kn plausible ceiling for '{sea_state}' -- FLAGGED")
    else:
        lines.append(f"Speed/sea-state check: {v1_stated_knots:.1f}kn stated, plausible for reported sea state -- OK")

    if lt in _STORM_LOSS_TYPES:
        if sea_state in ("calm", "slight"):
            inconsistencies.append({
                "type": "weather_severity_mismatch", "severity": "high",
                "description": f"Claimed loss type '{loss_type}' implies severe weather, but the reported sea "
                                f"state was '{d.get('sea_state')}' -- not consistent with a storm/heavy-weather event.",
                "confidence": 0.6,
            })
            lines.append(f"Weather-severity check: loss type implies storm/heavy weather, sea state reported as '{sea_state}' -- FLAGGED")
        elif sea_state:
            lines.append(f"Weather-severity check: sea state '{sea_state}' consistent with claimed {lt} -- OK")
        else:
            lines.append("Weather-severity check: sea state not provided -- skipped")

    if lt in _MECHANICAL_LOSS_TYPES:
        speeds_after = [
            float(p["speed_knots"]) for p in tracking_points
            if incident_dt and p.get("speed_knots") is not None
            and (_safe_parse_ts(p.get("timestamp")) or datetime.min) > incident_dt
        ]
        if speeds_after:
            avg_after = sum(speeds_after) / len(speeds_after)
            if avg_after > max(3.0, v1_stated_knots * 0.5):
                inconsistencies.append({
                    "type": "post_incident_movement_mismatch", "severity": "high",
                    "description": f"AIS track shows the vessel continuing to move at ~{avg_after:.1f} knots average "
                                    f"after the reported {lt} incident time -- not consistent with a genuine loss of "
                                    f"propulsion/fire event, which would be expected to stop or substantially slow the vessel.",
                    "confidence": 0.65,
                })
                lines.append(f"Post-incident AIS check: average {avg_after:.1f}kn after claimed incident time -- FLAGGED")
            else:
                lines.append(f"Post-incident AIS check: average {avg_after:.1f}kn after claimed incident time, consistent with a stopped/slowed vessel -- OK")
        else:
            lines.append("Post-incident AIS check: no AIS samples after the claimed incident time -- skipped")

    flagged = {i["type"]: i for i in inconsistencies}
    measured_kn = v1_effective_knots if v1_speed_source == "ais_measured" else None
    checks = [_speed_check(v1_stated_knots, measured_kn, ais_point)]
    labels = {"speed_vs_sea_state": "Speed plausible for sea state",
              "weather_severity_mismatch": "Sea state fits a heavy-weather loss",
              "post_incident_movement_mismatch": "Vessel stopped after the incident"}
    for key, label in labels.items():
        if key in flagged:
            checks.append(_check(key, label, "flag", flagged[key]["description"], flagged[key]["severity"]))
        elif key == "speed_vs_sea_state" and sea_state:
            checks.append(_check(key, label, "pass", f"{v1_stated_knots:.1f} kn is plausible in a '{d.get('sea_state')}' sea."))
        elif key == "weather_severity_mismatch" and lt in _STORM_LOSS_TYPES and sea_state:
            checks.append(_check(key, label, "pass", f"'{d.get('sea_state')}' sea reported, consistent with heavy weather."))
    result.marine_checks = checks
    result.marine_key_figures = [
        _figure("approach_speed", "Speed at incident", f"{v1_effective_knots:.1f} kn",
                "measured" if measured_kn is not None else "stated", f"{v1_effective_knots * 1.852:.1f} km/h"),
    ] + ([_figure("sea_state", "Sea state", d.get("sea_state"), "stated")] if d.get("sea_state") else [])
    result.marine_vessel_profile = _vessel_profile_dict(v1_profile)
    result.marine_scene = {"kind": "none"}

    result.inconsistencies = inconsistencies
    result.marine_reconstruction_applicability = {
        "delta_v": {"available": False, "not_applicable": True, "reason": f"'{loss_type}' has no collision/grounding body to compute a delta-V against."},
        "impact_angle": {"available": False, "not_applicable": True, "reason": f"'{loss_type}' has no impact geometry to compute."},
        "impact_force": {"available": False, "not_applicable": True, "reason": f"'{loss_type}' has no impact event to estimate a force for."},
        "contact_energy": {"available": False, "not_applicable": True, "reason": f"'{loss_type}' has no contact event for a hull-material energy threshold to compare against."},
    }
    result.marine_data_sources = {"v1_speed": v1_speed_source}

    score, verdict, reason = _score_and_verdict(inconsistencies)
    result.physics_fraud_score = score
    result.physics_verdict = verdict
    result.verdict_reason = reason
    result.simulation_method = "analytical"
    result.physics_explanation = _explanation(lines)

    logger.info(f"Marine hull weather/mechanical plausibility check complete | {claim_id} | Score: {score}/100 | Verdict: {verdict}")
    return result


def reconstruct_hull(claim_id: str, loss_type: Optional[str], vessel_use: Optional[str],
                      structured_details: dict, tracking_points: Optional[list] = None) -> PhysicsResult:
    """Dispatch by loss_type -- the one entry point service.py needs."""
    lt = (loss_type or "").strip().lower()
    if lt == "grounding or stranding":
        return reconstruct_hull_grounding(claim_id, vessel_use, structured_details, tracking_points)
    if lt == "collision":
        return reconstruct_hull_collision(claim_id, vessel_use, structured_details, tracking_points)
    if lt == CONTACT_LOSS_TYPE:
        return reconstruct_hull_contact(claim_id, vessel_use, structured_details, tracking_points)
    if lt in _STORM_LOSS_TYPES or lt in _MECHANICAL_LOSS_TYPES:
        return reconstruct_hull_weather_or_mechanical(claim_id, loss_type, vessel_use, structured_details, tracking_points)
    # Any other/unrecognized loss type -- nothing to reconstruct (not a
    # fabricated CONSISTENT -- genuinely inapplicable).
    result = PhysicsResult(claim_id=claim_id, pathway="marine_hull_not_applicable")
    result.physics_verdict = "UNKNOWN"
    result.verdict_reason = f"No reconstruction model applies to loss type '{loss_type}'."
    result.physics_explanation = result.verdict_reason
    return result
