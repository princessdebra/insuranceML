"""
What the accident photo shows about HOW the vehicles ended up.

Two cues, both deliberately coarse and both reported with their basis so a
reviewer can see what the reconstruction leaned on:

  * contact corners -- which corner of the striking vehicle is touching which
    corner of the struck one (read by the vision model, which is reliable at
    "front-right corner against rear-left corner" even though it is NOT
    reliable at estimating headings);
  * relative orientation -- a vehicle seen side-on has a wide, flat bounding
    box, one seen end-on has a roughly square one. A side-on car beside an
    end-on one means the two long axes are about 90 degrees apart; two end-on
    (or two side-on) vehicles are about parallel.

Anything that cannot be read returns None, and the simulation then relies on
physics alone.
"""
import logging
import re
from typing import Dict, List, Optional

logger = logging.getLogger(__name__)

_CORNER_RE = re.compile(r"(front|rear|back)[\s_-]*(left|right)|(left|right)[\s_-]*(front|rear|back)", re.I)

_CONTACT_PROMPT = """This photo shows the scene after a collision between two vehicles. Identify which vehicle struck the other (its FRONT is damaged and pressed against the other) and which one was struck.
Reply as JSON:
{"striking_vehicle":"<colour/type>","striking_corner":"front-left|front-center|front-right|other","struck_vehicle":"<colour/type>","struck_corner":"rear-left|rear-center|rear-right|front-left|front-right|left-side|right-side|other"}
"left" and "right" are the vehicle's OWN left and right (as seen by its driver), not the left/right of the picture."""


def _norm_corner(text: Optional[str]) -> Optional[str]:
    if not text:
        return None
    m = _CORNER_RE.search(text)
    if not m:
        return None
    parts = [p.lower() for p in m.groups() if p]
    end = "rear" if any(p in ("rear", "back") for p in parts) else "front"
    side = "left" if "left" in parts else "right"
    return f"{end}_{side}"


def _view(box: List[float]) -> str:
    w, h = box[2] - box[0], box[3] - box[1]
    ar = w / max(h, 1.0)
    return "side" if ar >= 1.6 else "end" if ar <= 1.25 else "oblique"


def relative_orientation(boxes: List[List[float]]) -> Optional[Dict]:
    if len(boxes) < 2:
        return None
    a, b = _view(boxes[0]), _view(boxes[1])
    if {a, b} == {"side", "end"}:
        deg, why = 90.0, "one vehicle is seen side-on and the other end-on"
    elif a == b and a != "oblique":
        deg, why = 0.0, f"both vehicles are seen {a}-on"
    else:
        deg, why = 45.0, "the vehicles are at an oblique angle to each other"
    return {"relative_yaw_deg": deg, "basis": why, "views": [a, b]}


_TEXT_CORNER_RE = re.compile(
    r"(?:(left|right)[\s-]+(?:tail|rear|brake|back)[\s-]*(?:lamp|light|bumper|corner|panel)|"
    r"(?:tail|rear|brake|back)[\s-]*(left|right)[\s-]*(?:lamp|light|bumper|corner|panel)?|"
    r"rear[\s-]+(left|right)|(?:left|right)[\s-]+rear)", re.I)

_STRUCK_PROMPTS = [
    """Two vehicles have collided in this photo. One vehicle's FRONT is pressed against the other. For the OTHER vehicle (the one being pressed on), which part is in contact? Reply JSON {"contacted_part":"rear-left|rear-center|rear-right|left-side|right-side|front"}. Left and right are that vehicle's own left and right as seen by its driver, not the picture's.""",
    """Look at the damaged vehicle whose back end is crushed. Is the damage at its rear-left corner, rear-center, or rear-right corner (the vehicle's own left/right as seen by its driver)? Reply JSON {"damage":"rear-left|rear-center|rear-right"}.""",
    """In this collision photo, a car's front is touching a minibus or van. Which corner of the minibus/van's REAR end is touched: its own rear-left, rear-center or rear-right (as seen by its driver)? Reply JSON {"corner":"rear-left|rear-center|rear-right"}.""",
]


def struck_corner_from_text(texts: List[str]) -> Optional[str]:
    """The struck vehicle's side straight from the claim's own words ('left tail lamp broken')."""
    votes = {"left": 0, "right": 0}
    for t in texts:
        for m in _TEXT_CORNER_RE.finditer(t or ""):
            side = next((g for g in m.groups() if g), None)
            if side:
                votes[side.lower()] += 1
    if votes["left"] == votes["right"]:
        return None
    return "rear_left" if votes["left"] > votes["right"] else "rear_right"


def estimate_scene_pose(images: List[bytes], texts: Optional[List[str]] = None) -> Dict:
    """images: scene photos for the claim; texts: claim narrative / intake text. Returns {} when nothing usable."""
    out: Dict = {}
    try:
        from vehicle_detector import detect_vehicles
    except Exception as e:  # noqa: BLE001
        logger.warning(f"pose evidence: vehicle detector unavailable ({e})")
        return out

    best_img = None
    for img in images:
        vehicles = detect_vehicles(img)
        if len(vehicles) >= 2:
            best_img = img
            rel = relative_orientation([v["bbox"] for v in vehicles[:2]])
            if rel:
                out["relative_yaw_deg"] = rel["relative_yaw_deg"]
                out["relative_yaw_basis"] = rel["basis"]
            break

    struck = struck_corner_from_text(texts or [])
    basis = "the claim's own description of the other vehicle's damage" if struck else None
    if struck is None and best_img is not None:
        # The model is unreliable about left/right on a single read, so take a majority over three differently
        # worded questions and only use it when at least two agree.
        try:
            from xeai_gateway_client import generate_vision_json
            votes: Dict[str, int] = {}
            for prompt in _STRUCK_PROMPTS:
                try:
                    j = generate_vision_json(prompt, [best_img], max_tokens=200, timeout=90, retries=1)
                except Exception:  # noqa: BLE001
                    continue
                c = _norm_corner(" ".join(str(v) for v in j.values()))
                if c and c.startswith("rear"):
                    votes[c] = votes.get(c, 0) + 1
            if votes:
                top = max(votes, key=votes.get)
                if votes[top] >= 2:
                    struck, basis = top, f"photo (agreed on {votes[top]} of {len(_STRUCK_PROMPTS)} reads)"
        except Exception as e:  # noqa: BLE001
            logger.warning(f"pose evidence: contact read failed ({e})")

    if struck:
        # An offset rear-end only works one way round: if the struck vehicle is caught at its rear-LEFT, the
        # striker is shifted left of it and so meets it with its front-RIGHT corner (and vice versa).
        out["struck_corner"] = struck
        out["striker_corner"] = "front_right" if struck.endswith("left") else "front_left"
        out["contact_basis"] = f"contact at the other vehicle's {struck.replace('_', '-')}, from {basis}"
    return out
