"""
Scene script for the Marine Hull reconstruction viewer: what the setting
looked like and how the incident most plausibly unfolded, built from the
claimant's narrative, the structured intake answers, and a description of
the uploaded photo.

The physics (speed, vessel size, impact energy, point of impact) comes from
marine_physics_engine.py and is never changed here. This only decides how
the moments are staged -- e.g. that a gust pushed the bow off its line
before contact. Every element carries a basis: "stated" (the claimant said
it), "photo" (visible in the uploaded photo) or "inferred" (a plausible
reconstruction the viewer should treat as such).

Every value is checked against a fixed vocabulary, so the viewer only ever
receives things it knows how to draw; anything else falls back to the
deterministic script built from the intake answers alone.
"""

import asyncio
import json
import logging
from typing import Any, Dict, List, Optional

logger = logging.getLogger(__name__)

SETTINGS = {"harbour_berth", "jetty", "channel", "open_water", "reef_or_shoal", "anchorage", "river"}
STRUCTURES = {"quay_wall", "jetty", "pier", "breakwater", "piling", "pontoon", "buoy", "none"}
MATERIALS = {"stone", "concrete", "timber", "steel", "unknown"}
VESSEL_TYPES = {"catamaran", "monohull_motor", "sailing_monohull", "dhow", "ferry", "cargo", "unknown"}
MANEUVERS = {"berthing", "departing", "transiting", "anchoring", "manoeuvring"}
FACTOR_TYPES = {"wind_gust", "steady_wind", "current", "swell", "engine_failure", "steering_failure",
                "throttle_error", "human_error", "poor_visibility", "shallow_water"}
SIDES = {"port", "starboard", "ahead", "astern"}
STRENGTHS = {"light", "moderate", "strong"}
PHASES = {"approach", "cause", "contact", "aftermath"}
BASES = {"stated", "photo", "inferred"}
TIMES = {"day", "dusk", "night"}
VISIBILITY = {"good", "reduced", "poor"}
SEAS = {"calm", "slight", "moderate", "rough"}
DAMAGE_HEIGHTS = {"above_waterline", "at_waterline", "below_waterline"}

_PHOTO_PROMPT = """This photo was submitted with a marine hull insurance claim. Describe only what is actually visible.
Respond with JSON only:
{"vessel_type": "catamaran" | "monohull_motor" | "sailing_monohull" | "dhow" | "ferry" | "cargo" | "unknown",
 "structure_type": "quay_wall" | "jetty" | "pier" | "breakwater" | "piling" | "pontoon" | "buoy" | "none",
 "structure_material": "stone" | "concrete" | "timber" | "steel" | "unknown",
 "damage_area": "bow" | "stern" | "port side" | "starboard side" | "keel" | "unknown",
 "damage_height": "above_waterline" | "at_waterline" | "below_waterline" | "unknown",
 "conditions": "one short phrase on visible weather, light and water state",
 "summary": "one factual sentence"}"""

_SCRIPT_PROMPT = """You are reconstructing how a marine hull incident unfolded, to drive an animated top-down reconstruction for an insurance claims reviewer.

Claimant's account:
\"\"\"{narrative}\"\"\"

Structured intake answers: {intake}
Physics reconstruction (fixed -- do not contradict): incident type {kind}; approach speed {speed_kn} kn; vessel {vessel_class}, {loa} m long.
Uploaded photo, as described by a vision model: {photo}

Build the scene script. Rules:
- Use only these values for enumerated fields: setting {settings}; structure.type {structures}; structure.material {materials}; vessel.type {vessel_types}; approach.maneuver {maneuvers}; factor type {factor_types}; factor side {sides}; strength {strengths}; phase {phases}; time_of_day {times}; visibility {visibility}; sea {seas}; damage.height {heights}.
- basis is "stated" if the account or intake says it, "photo" if the photo shows it, otherwise "inferred". Only infer what is physically needed to explain the account (e.g. which side a gust came from for it to push the bow onto the structure); never invent people, injuries, other vessels or damage.
- factors: the things that caused or contributed to the incident, most important first, at most 3. "side" is the side of the vessel the force acted from.
- approach.angle_to_structure_deg: 0 means heading straight at the structure (bow-on), 90 means running parallel to it.
- sequence: 3 to 6 short captions in present tense, max 12 words each, in order, covering approach, cause, contact and aftermath. Plain words a non-specialist understands.

Respond with JSON only:
{{"setting": "...", "structure": {{"type": "...", "material": "...", "basis": "..."}},
  "vessel": {{"type": "...", "basis": "..."}},
  "approach": {{"maneuver": "...", "angle_to_structure_deg": 0, "basis": "..."}},
  "conditions": {{"time_of_day": "...", "visibility": "...", "sea": "...", "basis": "..."}},
  "factors": [{{"type": "...", "side": "...", "strength": "...", "basis": "...", "caption": "max 10 words"}}],
  "sequence": [{{"phase": "...", "caption": "...", "basis": "..."}}],
  "aftermath": {{"took_on_water": false, "towed": false, "secured_alongside": false}},
  "damage": {{"area": "...", "height": "...", "summary": "max 12 words", "basis": "..."}}}}"""


def _pick(value: Any, allowed: set, default: Optional[str]) -> Optional[str]:
    v = str(value or "").strip().lower().replace(" ", "_") if value is not None else ""
    if v in allowed:
        return v
    v2 = v.replace("_", " ")
    return v2 if v2 in allowed else default


def _basis(value: Any) -> str:
    return _pick(value, BASES, "inferred")


def _short(text: Any, words: int) -> str:
    parts = str(text or "").strip().split()
    return " ".join(parts[:words]).rstrip(",;") if parts else ""


def _damage_height(damage_location: Optional[str]) -> Optional[str]:
    dl = (damage_location or "").strip().lower()
    if "below" in dl:
        return "below_waterline"
    if dl.startswith("at") or "at waterline" in dl or "both" in dl:
        return "at_waterline"
    if "above" in dl:
        return "above_waterline"
    return None


def fallback_script(kind: str, incident: dict, speed_kn: float) -> Dict[str, Any]:
    """Deterministic script from the intake answers alone -- used when the
    language model is unavailable, so the viewer always has something true
    to show."""
    structure = {"contact": "quay_wall", "grounding": "none", "collision": "none"}.get(kind, "none")
    setting = {"contact": "harbour_berth", "grounding": "reef_or_shoal", "collision": "channel"}.get(kind, "open_water")
    sea = _pick(incident.get("sea_state"), SEAS, "calm")
    impact = (incident.get("point_of_impact") or "bow").strip().lower()
    caption = {
        "contact": f"The {impact} strikes the structure at {speed_kn:.1f} knots.",
        "grounding": f"The vessel runs aground at {speed_kn:.1f} knots.",
        "collision": "The two vessels collide.",
    }.get(kind, "Incident occurs.")
    return {
        "setting": setting,
        "structure": {"type": structure, "material": "concrete" if structure != "none" else "unknown", "basis": "inferred"},
        "vessel": {"type": "unknown", "basis": "inferred"},
        "approach": {"maneuver": "berthing" if kind == "contact" else "transiting", "angle_to_structure_deg": 20, "basis": "inferred"},
        "conditions": {"time_of_day": "day", "visibility": "good", "sea": sea, "basis": "stated" if incident.get("sea_state") else "inferred"},
        "factors": [],
        "sequence": [
            {"phase": "approach", "caption": f"Vessel approaches at {speed_kn:.1f} knots.", "basis": "stated"},
            {"phase": "contact", "caption": caption, "basis": "stated"},
        ],
        "aftermath": {"took_on_water": False, "towed": False, "secured_alongside": False},
        "damage": {"area": impact, "height": _damage_height(incident.get("damage_location")) or "at_waterline",
                   "summary": f"Damage to the {impact}.", "basis": "stated"},
        "source": "intake_only",
    }


_WATER_INGRESS_WORDS = ("took on water", "taking on water", "take on water", "took on some water", "flood",
                        "water ingress", "taking water", "took water", "sinking", "sank")


def _validate(raw: dict, kind: str, incident: dict, speed_kn: float, narrative: str = "") -> Dict[str, Any]:
    base = fallback_script(kind, incident, speed_kn)
    text = (narrative or "").lower()
    s = raw.get("structure") or {}
    v = raw.get("vessel") or {}
    a = raw.get("approach") or {}
    c = raw.get("conditions") or {}
    dmg = raw.get("damage") or {}
    aft = raw.get("aftermath") or {}
    try:
        angle = max(0.0, min(90.0, float(a.get("angle_to_structure_deg", 20))))
    except (TypeError, ValueError):
        angle = 20.0

    factors: List[dict] = []
    for f in (raw.get("factors") or [])[:3]:
        if not isinstance(f, dict):
            continue
        ftype = _pick(f.get("type"), FACTOR_TYPES, None)
        if not ftype:
            continue
        side = _pick(f.get("side"), SIDES, None)
        # The model marks a whole factor "stated" even when only the factor
        # was stated and its side was its own inference -- check the side
        # against the account's actual words.
        side_basis = "stated" if side and side in text else "inferred"
        factors.append({"type": ftype, "side": side, "side_basis": side_basis if side else None,
                        "strength": _pick(f.get("strength"), STRENGTHS, "moderate"),
                        "basis": _basis(f.get("basis")), "caption": _short(f.get("caption"), 10)})

    sequence = []
    for e in (raw.get("sequence") or [])[:6]:
        if isinstance(e, dict) and _pick(e.get("phase"), PHASES, None) and _short(e.get("caption"), 12):
            caption = _short(e.get("caption"), 12)
            basis = _basis(e.get("basis"))
            # A caption naming a side the account never mentions isn't
            # "stated", whatever the model labelled it.
            if basis == "stated" and any(w in caption.lower() and w not in text for w in ("port", "starboard")):
                basis = "inferred"
            sequence.append({"phase": _pick(e.get("phase"), PHASES, None), "caption": caption, "basis": basis})
    if not any(e["phase"] == "contact" for e in sequence):
        sequence = base["sequence"]

    # The physics owns the point of impact and the damage height whenever
    # the intake gave them -- the script can't move the damage elsewhere.
    stated_area = (incident.get("point_of_impact") or "").strip().lower()
    stated_height = _damage_height(incident.get("damage_location"))
    structure_type = _pick(s.get("type"), STRUCTURES, base["structure"]["type"])
    if kind == "contact" and structure_type == "none":
        structure_type = "quay_wall"
    return {
        "setting": _pick(raw.get("setting"), SETTINGS, base["setting"]),
        "structure": {"type": structure_type, "material": _pick(s.get("material"), MATERIALS, "unknown"),
                      "basis": _basis(s.get("basis"))},
        "vessel": {"type": _pick(v.get("type"), VESSEL_TYPES, "unknown"), "basis": _basis(v.get("basis"))},
        "approach": {"maneuver": _pick(a.get("maneuver"), MANEUVERS, base["approach"]["maneuver"]),
                     "angle_to_structure_deg": angle, "basis": _basis(a.get("basis"))},
        "conditions": {"time_of_day": _pick(c.get("time_of_day"), TIMES, "day"),
                       "visibility": _pick(c.get("visibility"), VISIBILITY, "good"),
                       "sea": _pick(c.get("sea"), SEAS, base["conditions"]["sea"]), "basis": _basis(c.get("basis"))},
        "factors": factors,
        "sequence": sequence,
        "aftermath": {
            "took_on_water": bool(aft.get("took_on_water")) or any(w in text for w in _WATER_INGRESS_WORDS),
            "towed": bool(aft.get("towed")) or "towed" in text or "tow " in text,
            "secured_alongside": bool(aft.get("secured_alongside")),
        },
        "damage": {"area": stated_area or _pick(dmg.get("area"), {"bow", "stern", "port side", "starboard side", "keel"}, "bow"),
                   "height": stated_height or _pick(dmg.get("height"), DAMAGE_HEIGHTS, "at_waterline"),
                   "summary": _short(dmg.get("summary"), 12) or base["damage"]["summary"],
                   "basis": "stated" if stated_area else _basis(dmg.get("basis"))},
        "source": "narrative_photo_intake",
    }


async def _describe_photo(photo: Optional[bytes]) -> Optional[dict]:
    if not photo:
        return None
    try:
        from xeai_gateway_client import generate_vision_json
        result = await asyncio.to_thread(generate_vision_json, _PHOTO_PROMPT, [photo], 600, 60, 2)
        return result if isinstance(result, dict) else None
    except Exception as e:
        logger.warning(f"Marine photo description failed: {e}")
        return None


async def build_marine_scenario(
    kind: str, narrative: str, incident: dict, speed_kn: float, vessel_profile: dict, photo: Optional[bytes] = None,
) -> Optional[Dict[str, Any]]:
    """Scene script for kinds the viewer can animate (contact, grounding,
    collision); None otherwise. Never raises."""
    if kind not in ("contact", "grounding", "collision"):
        return None
    photo_desc = await _describe_photo(photo)
    intake = {k: v for k, v in (incident or {}).items() if v not in (None, "", [])}
    prompt = _SCRIPT_PROMPT.format(
        narrative=(narrative or "")[:3000], intake=json.dumps(intake)[:1500], kind=kind,
        speed_kn=f"{speed_kn:.1f}", vessel_class=vessel_profile.get("vessel_class"),
        loa=vessel_profile.get("length_overall_m"),
        photo=json.dumps(photo_desc) if photo_desc else "no photo",
        settings=sorted(SETTINGS), structures=sorted(STRUCTURES), materials=sorted(MATERIALS),
        vessel_types=sorted(VESSEL_TYPES), maneuvers=sorted(MANEUVERS), factor_types=sorted(FACTOR_TYPES),
        sides=sorted(SIDES), strengths=sorted(STRENGTHS), phases=["approach", "cause", "contact", "aftermath"],
        times=sorted(TIMES), visibility=sorted(VISIBILITY), seas=sorted(SEAS), heights=sorted(DAMAGE_HEIGHTS),
    )
    try:
        from xeai_gateway_client import generate_json
        # gpt-oss reasons before answering and that spends the same budget --
        # 2,500 tokens ran out mid-reasoning on a real claim.
        raw = await asyncio.to_thread(
            lambda: generate_json(prompt, max_tokens=8000, reasoning_effort="medium", timeout=180, retries=2)
        )
        script = _validate(raw if isinstance(raw, dict) else {}, kind, incident or {}, speed_kn, narrative)
    except Exception as e:
        logger.warning(f"Marine scenario script failed, using intake-only script: {e}")
        script = fallback_script(kind, incident or {}, speed_kn)
    if photo_desc:
        script["photo_summary"] = _short(photo_desc.get("summary"), 30)
    return script
