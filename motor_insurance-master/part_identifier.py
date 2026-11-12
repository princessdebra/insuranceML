"""
Zoomed-in, specific vehicle-part identification for damage detections whose
YOLO class doesn't encode a part.

The trained damage detector (damage_detector.py) classifies DAMAGE TYPE
(dent, crack, scratch...), and several of its classes are genuinely
part-agnostic by design ("generic-damage", "moderate-deformation") --
that's a different problem than part SEGMENTATION (which part of the car
this is), which the model was never trained to do. Rather than train a
second model, this crops the photo down to just the detected region,
upscales it (a literal "zoom in" on a small/distant region of a wide scene
photo), and asks the vision LLM already running in this pipeline
(gemma4:26b via Ollama) a narrow, focused question: name the part. A
close-up crop is a much easier ask for a vision model than "find and
classify damage across an entire wide accident scene," which is why this
tends to succeed even on photos the whole-image analysis handled poorly.

Advisory only, like everything else here -- if this fails or times out,
callers keep the generic component label rather than blocking the claim.
"""

import asyncio
import io
import json
import logging
import os
import re
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image

logger = logging.getLogger(__name__)

CROP_PADDING_RATIO = 0.20  # extra margin around the bbox so the part's edges/context are visible
MIN_ZOOM_DIMENSION = 512   # upscale small crops so the model gets a genuine close-up, not a thumbnail

# No longer meaningful (the gateway has exactly one vision model) -- kept so
# every existing `_vision_generate(..., VISION_MODEL, ...)` call site below
# doesn't need touching; _vision_generate ignores this argument entirely.
VISION_MODEL = None


def _vision_generate(prompt: str, images: list, model: str = None, json_mode: bool = False, timeout: int = 60) -> str:
    """Every vision call in this module goes through here -- routes to the
    XeAI Gateway's qwen2.5-vl-7b (via ollama_client.py, which now proxies to
    the gateway instead of a dedicated Ollama instance). `model` is accepted
    for call-site compatibility but unused -- the gateway has exactly one
    vision model."""
    from ollama_client import generate
    return generate(prompt, images=images, json_mode=json_mode, timeout=timeout)

_VALID_PARTS = [
    "Front Bumper", "Rear Bumper", "Bonnet/Hood", "Boot/Trunk", "Rear Door/Tailgate", "Roof",
    "Front Left Fender", "Front Right Fender", "Rear Left Fender", "Rear Right Fender",
    "Front Left Door", "Front Right Door", "Rear Left Door", "Rear Right Door",
    "Left Front Wing Mirror", "Right Front Wing Mirror",
    "Windscreen", "Rear Windscreen", "Left Window", "Right Window",
    "Left Headlamp", "Right Headlamp", "Left Taillamp", "Right Taillamp",
    "Front Grille", "Left Pillar", "Right Pillar", "Left Running Board", "Right Running Board",
    "Front Left Wheel", "Front Right Wheel", "Rear Left Wheel", "Rear Right Wheel",
]

# Shared across every prompt that asks the model to pick a part from
# _VALID_PARTS -- these three pairs are the ones that actually sit adjacent
# to each other on a real car and get mixed up at the boundary (confirmed on
# a live claim: front bumper/headlight damage labeled "Front Left Fender").
# Kept as one shared string rather than duplicated per-prompt so a boundary
# fix only needs to happen in one place.
_PART_BOUNDARY_GUIDANCE = """These parts sit right next to each other and are commonly confused -- use these boundaries, not a
guess, when damage straddles two of them:
- Bumper vs fender: the bumper is the horizontal panel spanning the width of the car at the very
  front/rear edge, below the headlamps/taillamps. The fender is the separate vertical/curved panel
  above the wheel arch, behind (not part of) the bumper. Damage centred on the wheel arch curve is
  fender, not bumper, even if it's close to the bumper's corner.
- Bumper vs headlamp/taillamp vs grille: the headlamp/taillamp is the light unit itself (glass/
  plastic lens). The grille is the slatted panel between the headlamps, above the bumper. If the
  damage is mostly cracked/broken light housing, pick the headlamp/taillamp, not the bumper, even
  if the bumper right below it is also dented.
- If a corner impact plausibly damaged two adjacent parts at once (common in real collisions), pick
  whichever one shows MORE damage -- more surface area affected or more clearly the primary hit.
- Front bumper vs rear bumper: check which end of the vehicle you're looking at before naming a
  bumper. The end next to the headlamps, bonnet/hood, and front grille is the FRONT bumper. The end
  next to the taillamps and boot/trunk lid is the REAR bumper. A license/number plate mounted low on
  this same end is visible on either end, so it alone does not tell you front vs rear -- use the
  lamps and hood/boot context instead. Never default to "front bumper" just because it's the first
  option in the list.
- Boot/Trunk vs Rear Door/Tailgate: a saloon/sedan has a boot lid that opens upward above the rear
  bumper. Vans, minibuses/matatus, SUVs, estates and pickups have a full-height rear door or tailgate
  instead -- name that "Rear Door/Tailgate", not Boot/Trunk."""

_PROMPT = f"""You are shown two images for the same vehicle insurance claim:
1. The FULL accident photo, for context -- use this to work out which end of the vehicle you're
   looking at (front vs rear -- check for headlamps vs taillamps, number plate style, the badge/
   grille vs the tailgate) and which side (left vs right, from the vehicle's own perspective, not
   the viewer's).
2. A ZOOMED-IN crop of the specific damaged area, taken from that same photo -- this is what you're
   actually identifying and describing.

A tight crop alone often can't tell front from rear or left from right -- a dented bumper edge looks
structurally similar on either end of the car. Always orient yourself using image 1 first, then use
image 2 to pin down the specific part and describe the damage.

Identify the SPECIFIC vehicle part shown in the crop. Choose the closest match from this list:
{", ".join(_VALID_PARTS)}

{_PART_BOUNDARY_GUIDANCE}

If you genuinely cannot tell -- even after checking the full photo for orientation -- (the crop is
too blurry, dark, or shows no identifiable part), say so honestly rather than guessing.

Also briefly describe the visible damage in one short phrase (e.g. "crumpled and torn metal", "deep dent with paint loss", "spider-crack across the surface").

Respond with ONLY this JSON, no other text:
{{"part": "<part name from the list, or null if you can't tell>", "damage_description": "<short phrase>", "confident": true/false}}"""


def crop_and_zoom(image_data: bytes, bbox: List[float]) -> bytes:
    """Crops to the detection's bbox (with padding) and upscales small
    crops so the vision model gets a real close-up instead of a tiny
    region of a wide scene photo."""
    image = Image.open(io.BytesIO(image_data)).convert("RGB")
    x1, y1, x2, y2 = bbox
    w, h = x2 - x1, y2 - y1
    pad_x, pad_y = w * CROP_PADDING_RATIO, h * CROP_PADDING_RATIO
    left = max(0, x1 - pad_x)
    top = max(0, y1 - pad_y)
    right = min(image.width, x2 + pad_x)
    bottom = min(image.height, y2 + pad_y)
    crop = image.crop((left, top, right, bottom))

    if crop.width > 0 and crop.height > 0:
        scale = max(1.0, MIN_ZOOM_DIMENSION / min(crop.width, crop.height))
        if scale > 1.0:
            crop = crop.resize((int(crop.width * scale), int(crop.height * scale)), Image.LANCZOS)

    buf = io.BytesIO()
    crop.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


_VERIFY_PROMPT = f"""This is a zoomed-in crop from a wider vehicle accident photo, at a location the damage detector flagged as POSSIBLE damage but was not confident enough about to report on its own (below its normal confidence threshold) -- common on wide scene photos where the vehicle is small in frame.

Look closely and decide: is there ACTUAL visible vehicle damage in this crop (a dent, crack, crumple, scratch, or similar), or is this just an undamaged part of the vehicle / not a vehicle at all / too unclear to tell?

If real damage is visible, identify the SPECIFIC part from this list:
{", ".join(_VALID_PARTS)}

{_PART_BOUNDARY_GUIDANCE}

Respond with ONLY this JSON, no other text:
{{"damage_visible": true/false, "part": "<part name from the list, or null>", "damage_description": "<short phrase, or null>"}}"""


async def verify_and_identify_low_confidence_region(image_data: bytes, bbox: List[float]) -> Optional[Dict[str, Any]]:
    """For a region the detector considered but didn't clear its normal
    confidence threshold on (see service.py's fallback when a photo comes
    back with zero detections) -- crops+zooms in and asks the vision model
    to confirm whether real damage is actually visible there before trusting
    it, rather than just lowering the detector's threshold globally (which
    would flood ordinary photos with false positives). Returns None unless
    the model affirmatively confirms damage."""
    if not bbox or len(bbox) != 4:
        return None
    try:
        crop_bytes = crop_and_zoom(image_data, bbox)
        response_text = await asyncio.to_thread(
            _vision_generate, _VERIFY_PROMPT, [crop_bytes], VISION_MODEL, True, 60,
        )
        result = json.loads(response_text)
        if not result.get("damage_visible"):
            return None
        part = result.get("part")
        if not part or part not in _VALID_PARTS:
            return None
        return {"part": part, "damage_description": result.get("damage_description", "")}
    except Exception as e:
        logger.warning(f"Low-confidence region verification failed for bbox {bbox}: {e}")
        return None


# Damage-type vocabulary for the whole-photo scan below (not the YOLO
# taxonomy -- this is the vision model's own free judgment of damage
# category per zone it finds, kept intentionally small and generic).
# Damage types that mean "replace" regardless of how severe the model
# rated it -- a crack or a shattered part isn't safely repairable even
# when "minor".
_REPLACE_DAMAGE_TYPES = {"crack", "cracked", "broken", "shattered", "detached", "torn", "missing"}


def _action_for_damage_type(damage_type: str, severity: str = "moderate") -> str:
    """
    A real bug a live test caught: this previously judged only the damage-
    type keyword and ignored severity entirely, so a bonnet the model
    itself rated "severe crumpling" still came back "repair" (crumpling
    alone doesn't match the replace-keyword list) -- directly contradicting
    the same part's other (correct) "replace" finding from the YOLO-
    detection path, which does treat severe deformation as replace.
    Severity now overrides the type-keyword default: anything the model
    itself calls "severe" is treated as replace, matching that same logic.
    """
    dt = (damage_type or "").lower()
    if any(kw in dt for kw in _REPLACE_DAMAGE_TYPES):
        return "replace"
    if (severity or "").lower() == "severe":
        return "replace"
    return "repair"


_CLASSIFY_PROMPT = """Look at this photo, submitted as evidence for a motor insurance claim.

Decide: is this photo actually useful for assessing VEHICLE DAMAGE -- i.e. does it show a vehicle closely or clearly enough that dents, scratches, cracks, or missing parts could plausibly be judged from it?

Answer "false" for photos whose main subject is NOT close/clear vehicle damage -- e.g. a wide parking-lot or street scene included only to show location/context, a photo of documents or a police report, a photo of people, or a vehicle so small/distant in frame that individual damage isn't visible.

Answer "true" for anything showing a vehicle up close or at a distance where damage is actually visible, even if the photo also includes background context.

Respond with ONLY this JSON, no other text:
{"is_damage_photo": true or false, "reason": "one short phrase"}"""


async def classify_photo_purpose(image_data: bytes) -> bool:
    """
    Gate before the (expensive, and prone to overconfident false positives
    on non-damage photos) per-vehicle
    damage scan below. A live claim included a wide parking-lot photo
    submitted purely to show the member's location (corroborating their
    narrative), and the damage-scan prompt -- which is never given the
    option to say "there's no damage here to describe" -- still returned a
    confident, fabricated "Front Bumper: dented and misaligned" finding on
    it. Rather than try to make the damage-scan prompt itself refuse to
    answer (which fights its own instructions to be thorough), this asks a
    separate, narrow yes/no question first and skips the damage scan
    entirely for anything that isn't actually a damage-assessment photo.
    Fails OPEN (treats the photo as a damage photo) on any error, since a
    missed real damage zone is worse than an occasional wasted scan call.
    """
    try:
        response_text = await asyncio.to_thread(
            _vision_generate, _CLASSIFY_PROMPT, [image_data], VISION_MODEL, True, 30,
        )
        parsed = json.loads(response_text)
        if isinstance(parsed, dict) and "is_damage_photo" in parsed:
            return bool(parsed["is_damage_photo"])
        return True
    except Exception as e:
        logger.warning(f"Photo-purpose classification failed, defaulting to treating it as a damage photo: {e}")
        return True


_LOCATION_CONTEXT_PROMPT = """Look at this photo, submitted alongside a motor insurance claim to help show WHERE the incident happened or where the vehicle currently is.

Describe, in one short factual sentence, any visible clues to the location: readable signage/shop names, landmark buildings, road names or markings, or a general setting description (e.g. "residential street", "shopping mall parking lot", "highway shoulder"). Only report what's actually visible/readable -- do not guess a specific place name you can't actually read in the image.

If there are no useful location clues at all (e.g. it's a close-up with no background visible), respond with null for description.

Respond with ONLY this JSON, no other text:
{"description": "one short sentence, or null if nothing useful is visible"}"""


async def describe_location_context(image_data: bytes) -> Optional[str]:
    """
    Extracts visible location clues (signage, landmarks, setting) from a
    photo -- meant to be called on photos classify_photo_purpose() already
    ruled out as damage photos (a wide parking-lot/street shot submitted
    purely to corroborate where the member says they were), which is
    exactly the class of photo this kind of clue tends to appear in. Feeds
    business_rules.py's location_narrative_correlation rule, which compares
    this against the claim's stated incident location. Advisory only --
    returns None on any failure or if nothing useful is visible, same
    fail-safe spirit as everything else in this module.
    """
    try:
        response_text = await asyncio.to_thread(
            _vision_generate, _LOCATION_CONTEXT_PROMPT, [image_data], VISION_MODEL, True, 30,
        )
        parsed = json.loads(response_text)
        if not isinstance(parsed, dict):
            return None
        desc = parsed.get("description")
        if not desc or not isinstance(desc, str) or desc.strip().lower() in ("null", "none", ""):
            return None
        return desc.strip()
    except Exception as e:
        logger.warning(f"Location-context extraction failed: {e}")
        return None


# ── Per-vehicle crop pipeline ────────────────────────────────────────────────
# On a wide accident scene (a live claim: 1024x559, two vehicles) a single
# whole-photo scan found 0 of 6 real damaged parts and put the one it did
# report on the wrong vehicle. Cropping each vehicle out and upscaling it
# found all 6. The crop scan over-reports (intact windscreens read as cracked
# from reflections), and a follow-up yes/no verification call with the same
# model could not separate real from false findings (9/14 and 8/14 on a
# labelled set, depending only on how the question leaned) -- so findings are
# instead marked confirmed only when the trained YOLO damage detector found
# compatible damage in the same place, and everything else is flagged for the
# assessor.
VEHICLE_CROP_PADDING = 0.08
VEHICLE_MIN_LONG_SIDE = 1024

_POSITION_ROWS = {"top": (0.0, 0.4), "middle": (0.3, 0.7), "bottom": (0.6, 1.0)}
_POSITION_COLS = {"left": (0.0, 0.4), "center": (0.3, 0.7), "right": (0.6, 1.0)}

# The scan names "which end faces the camera" reliably but still labels parts
# on a rear view with front names (a matatu's shattered rear windscreen came
# back as "Windscreen", its crushed rear quarter as "Front Left Fender").
# Doors are left alone -- they sit mid-vehicle and are visible from either end.
_FRONT_TO_REAR = {
    "Front Bumper": "Rear Bumper", "Bonnet/Hood": "Boot/Trunk", "Windscreen": "Rear Windscreen",
    "Left Headlamp": "Left Taillamp", "Right Headlamp": "Right Taillamp",
    "Front Left Fender": "Rear Left Fender", "Front Right Fender": "Rear Right Fender",
    "Front Left Wheel": "Rear Left Wheel", "Front Right Wheel": "Rear Right Wheel",
}
_REAR_TO_FRONT = {v: k for k, v in _FRONT_TO_REAR.items()}

_GLASS_PARTS = {"Windscreen", "Rear Windscreen", "Left Window", "Right Window"}
_LAMP_PARTS = {"Left Headlamp", "Right Headlamp", "Left Taillamp", "Right Taillamp"}
_DETECTOR_CLASS_PARTS = {
    # The detector's glass sub-classes are unreliable (a matatu's cracked
    # rear windscreen came back "glass-crack-window"), so any glass crack on
    # a vehicle backs any of its glass parts.
    "glass-crack-generic": _GLASS_PARTS,
    "glass-crack-windscreen-front": _GLASS_PARTS,
    "glass-crack-windscreen-rear": _GLASS_PARTS,
    "glass-crack-window": _GLASS_PARTS,
    "lamp-damage-generic": _LAMP_PARTS,
    "signlight-damage": _LAMP_PARTS,
    "headlight-damage": {"Left Headlamp", "Right Headlamp"},
    "taillight-damage": {"Left Taillamp", "Right Taillamp"},
    "side-mirror-crack": {"Left Front Wing Mirror", "Right Front Wing Mirror"},
    "flat-tire": {p for p in _VALID_PARTS if "Wheel" in p},
    "bumper-dent-front": {"Front Bumper"},
    "bumper-dent-rear": {"Rear Bumper"},
    "hood-bonnet-dent": {"Bonnet/Hood"},
    "trunk-damage": {"Boot/Trunk", "Rear Door/Tailgate"},
    "door-dent": {p for p in _VALID_PARTS if "Door" in p},
    "fender-dent": {p for p in _VALID_PARTS if "Fender" in p},
    "roof-dent": {"Roof"},
    "pillar-dent": {"Left Pillar", "Right Pillar"},
    "runningboard-dent": {"Left Running Board", "Right Running Board"},
}

_VEHICLE_SCAN_PROMPT = f"""This is a zoomed-in crop of ONE vehicle from a road accident photo. Other vehicles may be partly visible at the edges -- ignore them and describe only the main vehicle in the centre.

1. Describe the vehicle briefly (colour, make if recognisable, type), e.g. "silver Toyota estate", "yellow matatu minibus".
2. Say which end of it faces the camera: "front", "rear", or "side".
3. Read its number plate exactly as printed, if readable. Use null if no plate is visible or you cannot read every character.
4. List every part that shows ANY sign of damage -- cracks or spiderweb patterns in glass, crumpled or dented metal, broken or missing lamp lenses, hanging or detached pieces. Glass normally shows reflections of sky, trees and buildings; reflections are not cracks. Left/right means the VEHICLE'S OWN left/right, not the image's.

For each damaged part give:
- part: one of {", ".join(_VALID_PARTS)}
- damage_type: one or two words (dent, crack, shattered, crumpled, scratch, broken, missing, detached)
- severity: "minor", "moderate" or "severe"
- position: where the damage sits in this image, as "<top|middle|bottom>-<left|center|right>"
- description: one short factual sentence

{_PART_BOUNDARY_GUIDANCE}

Respond with JSON only:
{{"vehicle": "...", "facing": "front" | "rear" | "side", "plate": "..." or null, "damaged_parts": [{{"part": "...", "damage_type": "...", "severity": "...", "position": "middle-left", "description": "..."}}]}}"""

def _crop_vehicle(image: Image.Image, bbox: List[float]) -> Tuple[bytes, List[float]]:
    x1, y1, x2, y2 = bbox
    pad_x, pad_y = (x2 - x1) * VEHICLE_CROP_PADDING, (y2 - y1) * VEHICLE_CROP_PADDING
    box = [max(0.0, x1 - pad_x), max(0.0, y1 - pad_y), min(float(image.width), x2 + pad_x), min(float(image.height), y2 + pad_y)]
    crop = image.crop(tuple(int(round(v)) for v in box))
    scale = VEHICLE_MIN_LONG_SIDE / max(crop.size)
    if scale > 1:
        crop = crop.resize((round(crop.width * scale), round(crop.height * scale)), Image.LANCZOS)
    buf = io.BytesIO()
    crop.save(buf, "JPEG", quality=95)
    return buf.getvalue(), box


def _position_to_bbox(position: Any, crop_box: List[float], image_w: int, image_h: int) -> List[float]:
    """Maps a coarse "middle-left" answer inside a vehicle crop back to a
    normalized box on the full photo; the whole vehicle box if unparseable."""
    cx1, cy1, cx2, cy2 = crop_box
    rows, cols = (0.0, 1.0), (0.0, 1.0)
    if isinstance(position, str) and "-" in position:
        row, col = position.lower().split("-", 1)
        rows = _POSITION_ROWS.get(row.strip(), rows)
        cols = _POSITION_COLS.get(col.strip(), cols)
    cw, ch = cx2 - cx1, cy2 - cy1
    return [
        round((cx1 + cols[0] * cw) / image_w, 4), round((cy1 + rows[0] * ch) / image_h, 4),
        round((cx1 + cols[1] * cw) / image_w, 4), round((cy1 + rows[1] * ch) / image_h, 4),
    ]


def _clean_plate(plate: Any) -> Optional[str]:
    if not isinstance(plate, str):
        return None
    text = " ".join(plate.upper().split())
    compact = text.replace(" ", "")
    if not (4 <= len(compact) <= 10 and compact.isalnum()):
        return None
    if not any(ch.isdigit() for ch in compact) or not any(ch.isalpha() for ch in compact):
        return None
    return text


def _align_part_with_facing(part: str, facing: str) -> Optional[str]:
    if facing == "rear":
        return None if part == "Front Grille" else _FRONT_TO_REAR.get(part, part)
    if facing == "front":
        return _REAR_TO_FRONT.get(part, part)
    return part


def _assign_detections_to_vehicles(detections: List[Dict[str, Any]], boxes: List[List[float]]) -> Dict[int, List[Dict[str, Any]]]:
    """Each YOLO detection goes to the vehicle box containing its centre --
    the smallest such box when vehicles overlap, since that one is the more
    specific match."""
    assigned: Dict[int, List[Dict[str, Any]]] = {i: [] for i in range(len(boxes))}
    for d in detections:
        b = d.get("bbox")
        if not b:
            continue
        cx, cy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
        containing = [i for i, bx in enumerate(boxes) if bx[0] <= cx <= bx[2] and bx[1] <= cy <= bx[3]]
        if containing:
            best = min(containing, key=lambda i: (boxes[i][2] - boxes[i][0]) * (boxes[i][3] - boxes[i][1]))
            assigned[best].append(d)
    return assigned


def _find_detector_support(
    part: str, zone_bbox_norm: List[float], vehicle_detections: List[Dict[str, Any]], image_w: int, image_h: int,
) -> Optional[Dict[str, Any]]:
    """A detection on the same vehicle whose class names this part (glass
    crack -> windscreen, bumper-dent-rear -> rear bumper, ...) backs it
    regardless of position -- the scan's coarse positions are too rough to
    require overlap. Part-agnostic classes (scratches, deformation...) only
    back a body panel they actually overlap."""
    for d in vehicle_detections:
        parts = _DETECTOR_CLASS_PARTS.get(d.get("class", ""))
        if parts is not None and part in parts:
            return d
    if part in _GLASS_PARTS or part in _LAMP_PARTS:
        return None
    zx1, zy1 = zone_bbox_norm[0] * image_w, zone_bbox_norm[1] * image_h
    zx2, zy2 = zone_bbox_norm[2] * image_w, zone_bbox_norm[3] * image_h
    for d in vehicle_detections:
        if d.get("class", "") in _DETECTOR_CLASS_PARTS:
            continue
        b = d["bbox"]
        if min(zx2, b[2]) > max(zx1, b[0]) and min(zy2, b[3]) > max(zy1, b[1]):
            return d
    return None


def _rename_part_in_text(text: str, old: str, new: str) -> str:
    """Rewrites a part name inside model-written text after the part was
    renamed, so a "Rear Bumper" finding doesn't describe "the front bumper"."""
    if not text or old == new:
        return text
    if old.lower() in new.lower():  # e.g. Windscreen -> Rear Windscreen: don't touch an existing "rear windscreen"
        pattern = r"(?<!rear )\b" + re.escape(old) + r"\b"
    else:
        pattern = r"\b" + re.escape(old) + r"\b"
    return re.sub(pattern, lambda m: new if m.group(0)[0].isupper() else new.lower(), text, flags=re.IGNORECASE)


def align_detection_components(detections: List[Dict[str, Any]], vehicles: List[Dict[str, Any]], image_w: int, image_h: int) -> None:
    """Applies the same front/rear correction to the YOLO detection rows'
    part names (named by a crop-only call that can't see which way the vehicle
    faces -- a matatu's rear panel came back "Front Left Fender"), and tags
    each row with the vehicle it sits on."""
    boxes = [[v["bbox_normalized"][0] * image_w, v["bbox_normalized"][1] * image_h,
              v["bbox_normalized"][2] * image_w, v["bbox_normalized"][3] * image_h] for v in vehicles]
    for i, dets in _assign_detections_to_vehicles(detections, boxes).items():
        for d in dets:
            d["vehicle_index"] = vehicles[i]["index"]
            old = d.get("component")
            if old in _VALID_PARTS:
                aligned = _align_part_with_facing(old, vehicles[i]["facing"])
                if aligned:
                    d["component"] = aligned
                    d["reason"] = _rename_part_in_text(d.get("reason", ""), old, aligned)


# The summary is assembled from the findings rather than written freely by an
# LLM: a free-text summary given the claimant's narrative copied damage from
# the narrative into the photo summary, and invented phrasing like
# "front-ending". Only the narrative cross-check needs a model.
_FRONT_END_PARTS = {"Front Bumper", "Bonnet/Hood", "Windscreen", "Front Grille", "Left Headlamp", "Right Headlamp",
                    "Front Left Fender", "Front Right Fender"}
_REAR_END_PARTS = {"Rear Bumper", "Boot/Trunk", "Rear Door/Tailgate", "Rear Windscreen", "Left Taillamp", "Right Taillamp",
                   "Rear Left Fender", "Rear Right Fender"}

_NARRATIVE_CHECK_PROMPT = """An insurance claim photo was analysed automatically. What the photo shows:
{evidence}

The claimant's own account of the incident:
"{narrative}"

Does the photo agree with the claimant's account of HOW the incident happened -- the number of vehicles involved and which ends or sides were hit? Ignore details the photo cannot show (speed, weather, who was at fault, injuries, costs).
The account may describe damage to the claimant's own vehicle AND to a third party's vehicle. First work out which vehicle in the photo is which party (use number plates where given), then compare each vehicle's visible damage with the damage the account gives for THAT party.
A single photo often shows only one of the vehicles, or only part of the damage -- that alone is NOT inconsistent. Answer "inconsistent" only when what IS visible contradicts the account (e.g. the account says no other vehicle was involved but the photo shows two vehicles in contact, or the account says the car was hit from behind but the visible damage is only on its front). Otherwise answer "consistent" if the visible damage fits the account, or "unclear".
Respond with JSON only: {{"verdict": "consistent" | "inconsistent" | "unclear", "reason": "one short clause, under 20 words"}}"""


def _vehicle_name(v: Dict[str, Any]) -> str:
    plate = f" ({v['plate']})" if v.get("plate") else ""
    return f"the {v['description']}{plate}"


def _contact_sentence(damaged: List[Dict[str, Any]], parts_by_vehicle: Dict[int, set]) -> Optional[str]:
    if len(damaged) != 2:
        return None
    hit_end = {}
    for v in damaged:
        parts = parts_by_vehicle[v["index"]]
        if v["facing"] == "front" and parts & _FRONT_END_PARTS:
            hit_end[v["index"]] = "front"
        elif v["facing"] == "rear" and parts & _REAR_END_PARTS:
            hit_end[v["index"]] = "rear"
    a, b = damaged
    ends = (hit_end.get(a["index"]), hit_end.get(b["index"]))
    if ends == ("front", "rear"):
        return f"The damage is consistent with {_vehicle_name(a)} rear-ending {_vehicle_name(b)}."
    if ends == ("rear", "front"):
        return f"The damage is consistent with {_vehicle_name(b)} rear-ending {_vehicle_name(a)}."
    if ends == ("front", "front"):
        return f"The damage is consistent with a head-on collision between {_vehicle_name(a)} and {_vehicle_name(b)}."
    return None


def _parts_sentence(v: Dict[str, Any], vehicle_zones: List[Dict[str, Any]]) -> str:
    confirmed = [z["part"].lower() for z in vehicle_zones if z["corroborated_by_detector"]]
    possible = [z["part"].lower() for z in vehicle_zones if not z["corroborated_by_detector"]]
    name = _vehicle_name(v)
    name = name[0].upper() + name[1:]
    join = lambda xs: xs[0] if len(xs) == 1 else ", ".join(xs[:-1]) + " and " + xs[-1]
    if confirmed and possible:
        return f"{name} has a damaged {join(confirmed)}, and possible damage to the {join(possible)}."
    if confirmed:
        return f"{name} has a damaged {join(confirmed)}."
    return f"{name} has possible damage to the {join(possible)}."


async def _narrative_check(evidence: str, narrative: str) -> Optional[str]:
    try:
        from xeai_gateway_client import generate_json
        result = await asyncio.to_thread(
            generate_json, _NARRATIVE_CHECK_PROMPT.format(evidence=evidence, narrative=narrative[:2000]), None, 2000, "medium",
        )
    except Exception as e:
        logger.warning(f"Narrative cross-check failed: {e}")
        return None
    verdict = result.get("verdict") if isinstance(result, dict) else None
    reason = str(result.get("reason") or "").strip().rstrip(".") if isinstance(result, dict) else ""
    if verdict == "consistent":
        return "This is consistent with the claimant's account."
    if verdict == "inconsistent":
        return f"This does not match the claimant's account{': ' + reason if reason else ''}."
    return None


async def _summarize_collision(vehicles: List[Dict[str, Any]], zones: List[Dict[str, Any]], narrative: str = "") -> Optional[str]:
    zones_by_vehicle = {v["index"]: [z for z in zones if z["vehicle_index"] == v["index"]] for v in vehicles}
    damaged = [v for v in vehicles if zones_by_vehicle[v["index"]]]
    if not damaged:
        return None
    parts_by_vehicle = {i: {z["part"] for z in zs} for i, zs in zones_by_vehicle.items()}
    sentences = [s for s in [_contact_sentence(damaged, parts_by_vehicle)] if s]
    sentences += [_parts_sentence(v, zones_by_vehicle[v["index"]]) for v in damaged]
    narrative = (narrative or "").strip()
    if narrative:
        evidence = f"{len(vehicles)} vehicle(s) in the photo. " + " ".join(sentences)
        check = await _narrative_check(evidence, narrative)
        if check:
            sentences.append(check)
    return " ".join(sentences)


async def analyze_vehicles_in_photo(
    image_data: bytes,
    is_damage_photo: Optional[bool] = None,
    detections: Optional[List[Dict[str, Any]]] = None,
    narrative: str = "",
) -> Dict[str, Any]:
    """
    Per-vehicle damage analysis: locate each vehicle, crop and upscale it,
    list its damaged parts, read its plate, and summarise the photo (checked
    against `narrative`, the claimant's own account, when given).

    `detections` are the trained YOLO damage detections for the same photo
    (pixel bboxes + class); a zone they back gets corroborated_by_detector=True,
    every other zone needs_confirmation=True.

    Returns {"damage_zones": [...], "unverified_damage_zones": [...], "vehicles": [...],
    "collision_summary": str | None}; unverified_damage_zones holds glass findings
    the detector didn't back, kept out of the list and summary.
    Never raises; empty result on failure.
    """
    empty: Dict[str, Any] = {"damage_zones": [], "unverified_damage_zones": [], "vehicles": [], "collision_summary": None}
    try:
        if is_damage_photo is None:
            is_damage_photo = await classify_photo_purpose(image_data)
        if not is_damage_photo:
            return empty

        from vehicle_detector import detect_vehicles
        from xeai_gateway_client import generate_vision

        image = Image.open(io.BytesIO(image_data)).convert("RGB")
        image_w, image_h = image.size
        detected = await asyncio.to_thread(detect_vehicles, image_data)
        boxes = [v["bbox"] for v in detected] or [[0.0, 0.0, float(image_w), float(image_h)]]
        crops = [_crop_vehicle(image, b) for b in boxes]

        async def _scan(crop_bytes: bytes) -> Optional[Dict[str, Any]]:
            try:
                # temperature 0: the same photo must give the same findings on re-analysis
                parsed = json.loads(await asyncio.to_thread(
                    generate_vision, _VEHICLE_SCAN_PROMPT, [crop_bytes], 1024, True, 90, 3, 0.0,
                ))
                return parsed if isinstance(parsed, dict) else None
            except Exception as e:
                logger.warning(f"Vehicle crop scan failed: {e}")
                return None

        scans = await asyncio.gather(*[_scan(c) for c, _ in crops])
        dets_by_crop = _assign_detections_to_vehicles(detections or [], [box for _, box in crops])
        detection_index = {id(d): i for i, d in enumerate(detections or [])}

        vehicles, zones, unverified = [], [], []
        for crop_index, ((_, crop_box), scan) in enumerate(zip(crops, scans)):
            if not scan:
                continue
            facing = str(scan.get("facing") or "").lower()
            facing = facing if facing in ("front", "rear", "side") else "unknown"
            vehicle = {
                "index": len(vehicles) + 1,
                "description": str(scan.get("vehicle") or "vehicle"),
                "facing": facing,
                "plate": _clean_plate(scan.get("plate")),
                "bbox_normalized": [round(crop_box[0] / image_w, 4), round(crop_box[1] / image_h, 4),
                                    round(crop_box[2] / image_w, 4), round(crop_box[3] / image_h, 4)],
            }
            vehicles.append(vehicle)
            seen = set()
            for cand in (scan.get("damaged_parts") or [])[:12]:
                scanned_part = cand.get("part") if isinstance(cand, dict) else None
                if scanned_part not in _VALID_PARTS:
                    continue
                part = _align_part_with_facing(scanned_part, facing)
                if not part or part in seen:
                    continue
                seen.add(part)
                damage_type = cand.get("damage_type", "")
                severity = cand.get("severity", "moderate")
                coarse_bbox = _position_to_bbox(cand.get("position"), crop_box, image_w, image_h)
                support = _find_detector_support(part, coarse_bbox, dets_by_crop[crop_index], image_w, image_h)
                zone = {
                    "part": part,
                    "vehicle": vehicle["description"],
                    "vehicle_index": vehicle["index"],
                    "damage_type": damage_type,
                    "severity": severity,
                    "confidence": 0.8 if support else 0.5,
                    "description": _rename_part_in_text(cand.get("description", ""), scanned_part, part),
                    # Lets the UI show one row instead of two when the backing
                    # detection is already listed under the same part name.
                    "detection_index": detection_index[id(support)] if support else None,
                    # Only a detector-backed finding gets a box, drawn where the
                    # detector found the damage; the scan's own coarse position
                    # landed on the wrong vehicle too often to draw.
                    "bbox_normalized": [
                        round(support["bbox"][0] / image_w, 4), round(support["bbox"][1] / image_h, 4),
                        round(support["bbox"][2] / image_w, 4), round(support["bbox"][3] / image_h, 4),
                    ] if support else None,
                    "recommended_action": _action_for_damage_type(damage_type, severity),
                    "corroborated_by_detector": bool(support),
                    "needs_confirmation": not support,
                }
                # Reflections on intact glass are this scan's most common false
                # finding (4 of 7 windscreen findings on the test set), so glass
                # is only listed when the damage detector also found a crack on
                # this vehicle; otherwise it's set aside for the assessor.
                (unverified if part in _GLASS_PARTS and not support else zones).append(zone)

        summary = await _summarize_collision(vehicles, zones, narrative)
        return {"damage_zones": zones, "unverified_damage_zones": unverified, "vehicles": vehicles, "collision_summary": summary}
    except Exception as e:
        logger.warning(f"Per-vehicle photo analysis failed: {e}")
        return empty


# parts_v1_yolov8n_seg (see parts_segmenter.py) outputs a coarser 13-class
# taxonomy than _VALID_PARTS -- its source labels never distinguished
# left/right or front/rear for fender, door, roof, trunk. Classes below map
# 1:1; "sided" classes get left/right resolved from bbox x-position
# (camera-left/right, a known simplification); fender/door/roof/trunk are
# left to the existing VLM path entirely since neither side nor front/rear
# can be recovered from this model's own labels.
_GEOMETRIC_DIRECT_MAP = {
    "Front Bumper": "Front Bumper",
    "Rear Bumper": "Rear Bumper",
    "Bonnet/Hood": "Bonnet/Hood",
    "Windscreen": "Windscreen",
    "Rear Windscreen": "Rear Windscreen",
}
_GEOMETRIC_SIDED_MAP = {
    "Headlamp": ("Left Headlamp", "Right Headlamp"),
    "Taillamp": ("Left Taillamp", "Right Taillamp"),
    "Wing Mirror": ("Left Front Wing Mirror", "Right Front Wing Mirror"),
}
_GEOMETRIC_MIN_OVERLAP = 0.4
_GEOMETRIC_MIN_PART_CONF = 0.4


def _bbox_overlap_ratio(damage_bbox: List[float], part_bbox: List[float]) -> float:
    """Intersection area as a fraction of the damage bbox's own area."""
    ax1, ay1, ax2, ay2 = damage_bbox
    bx1, by1, bx2, by2 = part_bbox
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    if ix2 <= ix1 or iy2 <= iy1:
        return 0.0
    inter = (ix2 - ix1) * (iy2 - iy1)
    area = max(1e-6, (ax2 - ax1) * (ay2 - ay1))
    return inter / area


def _geometric_part_assignment(image_data: bytes, bbox: List[float]) -> Optional[Dict[str, Any]]:
    """Grounds the part name in the parts-segmentation model's pixels
    instead of a VLM text guess, for the subset of classes where this
    model's coarser taxonomy maps unambiguously onto _VALID_PARTS. Returns
    None (falls through to the VLM path) for anything it can't resolve."""
    try:
        from parts_segmenter import segment_parts, LOW_TRUST_PARTS
        from PIL import Image

        parts = segment_parts(image_data)
        if not parts:
            return None
        image_width = Image.open(io.BytesIO(image_data)).width

        best, best_overlap = None, 0.0
        for p in parts:
            if p["part"] in LOW_TRUST_PARTS or p["confidence"] < _GEOMETRIC_MIN_PART_CONF:
                continue
            if p["part"] not in _GEOMETRIC_DIRECT_MAP and p["part"] not in _GEOMETRIC_SIDED_MAP:
                continue
            overlap = _bbox_overlap_ratio(bbox, p["bbox"])
            if overlap > best_overlap:
                best_overlap, best = overlap, p

        if best is None or best_overlap < _GEOMETRIC_MIN_OVERLAP:
            return None

        name = best["part"]
        if name in _GEOMETRIC_DIRECT_MAP:
            resolved = _GEOMETRIC_DIRECT_MAP[name]
        else:
            left_name, right_name = _GEOMETRIC_SIDED_MAP[name]
            part_cx = (best["bbox"][0] + best["bbox"][2]) / 2
            resolved = left_name if part_cx < image_width / 2 else right_name

        return {"part": resolved, "damage_description": "", "source": "geometric"}
    except Exception as e:
        logger.warning(f"Geometric part assignment failed: {e}")
        return None


async def identify_specific_part(image_data: bytes, bbox: List[float]) -> Optional[Dict[str, Any]]:
    """Returns {"part": str, "damage_description": str} or None if the
    model couldn't confidently identify the part, or the call failed --
    callers should keep their existing generic label in either case."""
    if not bbox or len(bbox) != 4:
        return None

    geometric = _geometric_part_assignment(image_data, bbox)
    if geometric is not None:
        return geometric

    try:
        crop_bytes = crop_and_zoom(image_data, bbox)
        # Send the full photo first (orientation context) then the zoomed
        # crop (what's actually being identified) -- a crop alone has no
        # way to tell front from rear or left from right, see _PROMPT.
        response_text = await asyncio.to_thread(
            _vision_generate, _PROMPT, [image_data, crop_bytes], VISION_MODEL, True, 60,
        )
        result = json.loads(response_text)
        part = result.get("part")
        if not part or not result.get("confident", True) or part not in _VALID_PARTS:
            return None
        return {"part": part, "damage_description": result.get("damage_description", "")}
    except Exception as e:
        logger.warning(f"Part identification failed for bbox {bbox}: {e}")
        return None


# Illustrative Kenyan parts + labour cost ranges (KES) by part category and
# action, same spirit as business_rules.py's _ILLUSTRATIVE_MARKET_VALUE_KES
# -- NOT a live pricing feed, just enough of a grounded anchor that the
# estimate lands in a realistic band instead of being a raw LLM number. An
# LLM asked to freely guess a total KES figure has no numeric anchor at all
# and can be off by an order of magnitude (a live test came back ~KES 1.9M
# for a single bumper + fender, versus a realistic ~30-80K) -- doing the
# arithmetic here in code and using the LLM only to classify each zone into
# one of these known categories is far more reliable than trusting an LLM's
# own large-number arithmetic.
#
# Calibrated (Aug 2026) against real part listings on Jiji.co.ke and
# Partfinder Kenya for common Toyota models (the dominant fleet on Kenyan
# roads), a Probox-specific bumper price breakdown, plus quoted Nairobi
# garage service prices -- not invented from scratch:
#   - bumper, Probox-specific: used/aftermarket KES 5K-15K, new/full
#     assembly KES 30K-50K. The first calibration of this table priced
#     "replace" off the NEW-part figures, which a real-world check flagged
#     as unrealistically high (a full bumper replace job for KES 40.5K) --
#     Kenyan repair shops default to used/aftermarket parts unless a
#     customer specifically pays for new/genuine, so "replace" here is
#     calibrated off the USED-part price (the realistic default), not new
#   - fender part-only: KES 7K-18K (Vitz ~7K, Prado ~13-18K)
#   - headlight/taillight assemblies: genuine/aftermarket Toyota units
#     commonly KES 5K-15K/1.5K-6K respectively (marketplace "from KES 150"
#     listings are broken/incomplete parts, not representative units)
#   - windscreen: real quoted all-in Nairobi replacement service, KES
#     10K-25K -- the one figure here that's a full service price already,
#     not a part-only price with labour added on top
#   - panel spray/paint labour: Nairobi garages quote "from KES 2,000" per
#     panel for a basic respray, more for prep/filler work on real damage
# "replace" bands below = typical used/aftermarket part price + ~3-8K
# fitting/paint labour. Everything without a direct data point (bonnet,
# door, roof, boot, mirror, wheel) is interpolated from the same
# part-size/complexity logic and the same used-part-by-default assumption
# as the sourced figures above -- still an estimate, just not a blind one.
# (repair_low, repair_high, replace_low, replace_high)
_PART_COST_RANGES_KES: Dict[str, tuple] = {
    "bumper":       (5_000, 15_000, 8_000, 25_000),
    "fender":       (5_000, 12_000, 8_000, 20_000),
    "wing":         (5_000, 12_000, 8_000, 20_000),
    "headlight":    (2_000, 5_000, 4_000, 12_000),
    "taillight":    (1_500, 4_000, 3_000, 8_000),
    "bonnet":       (8_000, 20_000, 12_000, 30_000),
    "hood":         (8_000, 20_000, 12_000, 30_000),
    "door":         (8_000, 20_000, 10_000, 25_000),
    "windshield":   (0, 0, 10_000, 25_000),
    "windscreen":   (0, 0, 10_000, 25_000),
    "mirror":       (0, 0, 2_500, 8_000),
    "roof":         (12_000, 30_000, 20_000, 55_000),
    "boot":         (8_000, 20_000, 12_000, 30_000),
    "trunk":        (8_000, 20_000, 12_000, 30_000),
    "wheel":        (0, 0, 4_000, 15_000),
    "windowglass":  (0, 0, 2_500, 8_000),
}
_DEFAULT_COST_RANGE_KES = (5_000, 15_000, 7_000, 20_000)  # unmatched/generic part

_SEVERITY_POSITION = {"minor": 0.15, "low": 0.15, "moderate": 0.5, "medium": 0.5, "severe": 0.9, "high": 0.9, "critical": 1.0}


def _match_part_category(part_name: str) -> tuple:
    normalized = (part_name or "").lower().replace(" ", "").replace("-", "").replace("_", "")
    for key, cost_range in _PART_COST_RANGES_KES.items():
        if key in normalized:
            return cost_range
    return _DEFAULT_COST_RANGE_KES


def _zone_cost_kes(zone: Dict[str, Any]) -> float:
    action = (zone.get("recommended_action") or "repair").lower()
    severity = (zone.get("severity") or "moderate").lower()
    repair_low, repair_high, replace_low, replace_high = _match_part_category(zone.get("part", ""))
    position = _SEVERITY_POSITION.get(severity, 0.5)

    if action == "replace" or (repair_high == 0 and replace_high > 0):
        low, high = replace_low, replace_high
    else:
        low, high = repair_low, repair_high
        if high == 0:  # e.g. windshield/mirror -- repair isn't a real option
            low, high = replace_low, replace_high

    return low + (high - low) * position


async def estimate_damage_cost(
    damage_zones: List[Dict[str, Any]],
    vehicle_make: str = "",
    vehicle_model: str = "",
    vehicle_year: str = "",
) -> Optional[Dict[str, Any]]:
    """
    AI's own independent repair-cost estimate from detected damage, used to
    cross-check whatever cost figure a human (member/assessor) entered --
    see business_rules.py's cost-reasonableness rule. Advisory only, like
    everything else here: if this fails, callers should treat the human
    figure as the only one available rather than blocking the claim.

    Cost per zone is computed deterministically from _PART_COST_RANGES_KES
    (illustrative reference ranges, not a live pricing source) rather than
    asked of the LLM as raw arithmetic -- see the comment on that table for
    why. No LLM involvement in the breakdown either: it's the literal
    per-zone line items so the total is independently checkable (add up
    the lines yourself and you get the same number), not a prose summary
    that collapses/rounds individual figures and hides the arithmetic.

    Returns {"estimated_cost_kes": float, "breakdown": str} or None.
    """
    if not damage_zones:
        return None
    try:
        line_items = []
        total = 0.0
        for z in damage_zones:
            cost = _zone_cost_kes(z)
            total += cost
            action = (z.get("recommended_action") or "repair").lower()
            line_items.append(f"{z.get('part', 'Unknown part')} ({action}, {z.get('severity', 'moderate')}): KES {cost:,.0f}")

        if total <= 0:
            return None

        # No rounding to a "round number" here -- each line item already
        # displays its exact per-zone cost, so the exact (unrounded) sum is
        # used for both the breakdown's "Total" line and the returned
        # estimated_cost_kes. Rounding either one separately (e.g. to the
        # nearest 100) would make the headline number disagree with what
        # adding up the line items by hand actually gives you.
        breakdown = "\n".join(f"- {item}" for item in line_items) + f"\nTotal: KES {total:,.0f}"

        return {"estimated_cost_kes": total, "breakdown": breakdown}
    except Exception as e:
        logger.warning(f"AI damage cost estimation failed: {e}")
        return None


_CRUSH_DEPTH_PROMPT_TEMPLATE = """You are looking at a close-up photo of vehicle damage to the {part}.

This vehicle's overall body width is approximately {vehicle_width_mm:.0f}mm -- use that as your scale reference: judge roughly what fraction of the vehicle's width is visible across this photo's frame, then use that to convert the visible deformation into a real-world measurement.

Estimate how deep the crush/deformation goes into the vehicle's body, in millimeters -- i.e. how far the original body line has been pushed inward, not the total visible damaged area. A scuff or paint-only scratch is close to 0mm. A dent that's still shallow relative to the panel is often 20-80mm. A deep crumple where the panel has folded is often 150-400mm+.

This is a rough single-photo visual estimate, not a physical measurement -- be honest that you're estimating, and give a confidence (0-100) for how sure you are given the photo angle, lighting, and how clearly the deformation depth is actually visible (a straight-on shot with clear deformation should score higher than an oblique angle or a photo where the depth is hard to judge).

Respond with ONLY this JSON, no other text:
{{"crush_depth_mm": 0-500, "confidence": 0-100, "reasoning": "one short phrase"}}"""


async def estimate_crush_depth_mm(image_data: bytes, part: str, vehicle_width_mm: float) -> Optional[Dict[str, Any]]:
    """
    Single-photo, scale-calibrated crush-depth estimate -- used as a fallback
    ONLY when neither the narrative nor an assessor provided a crush-depth
    measurement (physics reconstruction otherwise has no independent way to
    check a claimed speed against the actual damage). This is genuinely an
    estimate, not a measurement: a monocular photo has no depth channel, so
    what this actually does is ask the vision model to reason about apparent
    deformation proportional to the vehicle's own known real-world width
    (from vehicle_registry.py) as a scale anchor -- a legitimate but rough
    photogrammetry technique, meaningfully different in reliability from an
    assessor's tape-measure reading or a narrative-stated figure. Callers
    MUST label this data source as a vision estimate (not "measured" or
    "calculated"), matching the honesty rule already used for every other
    inferred value in this pipeline. Returns None on any failure -- physics
    reconstruction falls back to a 0mm/no-crush-check run rather than a
    fabricated number.
    """
    try:
        prompt = _CRUSH_DEPTH_PROMPT_TEMPLATE.format(part=part, vehicle_width_mm=vehicle_width_mm)
        response_text = await asyncio.to_thread(
            _vision_generate, prompt, [image_data], VISION_MODEL, True, 45,
        )
        parsed = json.loads(response_text)
        if not isinstance(parsed, dict):
            return None
        depth = parsed.get("crush_depth_mm")
        if depth is None:
            return None
        depth = max(0.0, min(500.0, float(depth)))
        confidence = max(0, min(100, int(parsed.get("confidence", 40))))
        return {"crush_depth_mm": round(depth, 1), "confidence": confidence, "reasoning": parsed.get("reasoning", "")}
    except Exception as e:
        logger.warning(f"Vision crush-depth estimation failed: {e}")
        return None
