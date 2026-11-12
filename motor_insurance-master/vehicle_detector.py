"""
Locates the vehicles in an accident photo with the stock COCO-pretrained
YOLOv8n detector (no custom training), so part_identifier can crop and
upscale each vehicle before asking the vision-LLM about it. Accident photos
are often wide scenes where a headlamp or a cracked rear windscreen is only
a few dozen pixels -- too small for the VLM to judge at full-scene scale.

Loaded once at first use and kept resident, same pattern as damage_detector.
"""

import io
import logging
from pathlib import Path
from typing import Any, Dict, List

logger = logging.getLogger(__name__)

MODEL_PATH = Path(__file__).parent / "cv" / "models" / "coco_yolov8n" / "yolov8n.pt"
CONF_THRESHOLD = 0.35
# COCO class ids: car, motorcycle, bus, truck
_VEHICLE_CLASSES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
# Background traffic is everywhere in road-scene photos. Only vehicles that
# are a meaningful share of the frame, relative to the biggest one, are
# treated as involved in the incident.
MIN_IMAGE_AREA_FRACTION = 0.03
MIN_AREA_VS_LARGEST = 0.25
MAX_VEHICLES = 3

_model = None


def _get_model():
    global _model
    if _model is None:
        from ultralytics import YOLO

        if not MODEL_PATH.exists():
            raise FileNotFoundError(f"Vehicle detection checkpoint not found at {MODEL_PATH}")
        logger.info(f"Loading vehicle detection model from {MODEL_PATH}")
        _model = YOLO(str(MODEL_PATH))
    return _model


def detect_vehicles(image_data: bytes) -> List[Dict[str, Any]]:
    """
    Returns the prominent vehicles in the photo, largest first:
        [{"type": "car", "confidence": 0.91, "bbox": [x1, y1, x2, y2]}, ...]
    Empty list when none qualify (e.g. a tight close-up of one panel, where
    no whole vehicle is in frame) or inference fails -- callers should then
    treat the whole photo as a single vehicle view.
    """
    try:
        from PIL import Image

        image = Image.open(io.BytesIO(image_data))
        img_area = image.width * image.height
        r = _get_model().predict(source=image, conf=CONF_THRESHOLD, verbose=False)[0]

        found = []
        if r.boxes is not None:
            for box, cls, conf in zip(r.boxes.xyxy, r.boxes.cls, r.boxes.conf):
                if int(cls) not in _VEHICLE_CLASSES:
                    continue
                x1, y1, x2, y2 = [float(v) for v in box.tolist()]
                found.append({
                    "type": _VEHICLE_CLASSES[int(cls)],
                    "confidence": round(float(conf), 3),
                    "bbox": [round(x1, 1), round(y1, 1), round(x2, 1), round(y2, 1)],
                    "_area": (x2 - x1) * (y2 - y1),
                })
        if not found:
            return []

        found.sort(key=lambda v: v["_area"], reverse=True)
        largest = found[0]["_area"]
        kept = [
            v for v in found
            if v["_area"] >= MIN_IMAGE_AREA_FRACTION * img_area and v["_area"] >= MIN_AREA_VS_LARGEST * largest
        ][:MAX_VEHICLES]
        for v in kept:
            del v["_area"]
        return kept
    except Exception as e:
        logger.warning(f"Vehicle detection failed: {e}")
        return []
