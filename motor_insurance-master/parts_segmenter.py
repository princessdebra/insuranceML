"""
Wraps parts_v1_yolov8n_seg (13-class vehicle-part instance segmentation,
PoC) so damage masks from damage_detector can be geometrically assigned to
a part name instead of relying on the vision-LLM to guess the part from
pixels in text. Trained on the same photo set as the production damage
model (merged-damage-dataset-v2), remapping the subset of its classes that
already encode a part name (e.g. "bumper-dent-front" -> "Front Bumper")
onto this 13-class taxonomy -- see cv/models/parts_v1_yolov8n_seg/data.yaml.

Known weak classes from training validation (mask mAP50): Boot/Trunk
(0.07 -- effectively unusable, only 1 labeled instance in the source data)
and Roof (0.43 -- only 23 training images). Treat part assignments to
either of those with low trust until more data exists for them. Everything
else validated at mask mAP50 0.63-0.88.

Loaded once at first use and kept resident, same pattern as damage_detector.
"""

import io
import logging
from pathlib import Path
from typing import Any, Dict, List

logger = logging.getLogger(__name__)

MODEL_PATH = Path(__file__).parent / "cv" / "models" / "parts_v1_yolov8n_seg" / "best.pt"
CONF_THRESHOLD = 0.25
INFER_IMGSZ = 1280

_model = None

# Classes validated as too weak to trust a part assignment from directly --
# callers should fall back to the VLM text-naming path for these rather
# than reporting a geometric assignment we don't actually believe.
LOW_TRUST_PARTS = {"Boot/Trunk", "Roof"}


def _get_model():
    global _model
    if _model is None:
        from ultralytics import YOLO

        if not MODEL_PATH.exists():
            raise FileNotFoundError(f"Parts segmentation checkpoint not found at {MODEL_PATH}")

        logger.info(f"Loading parts segmentation model from {MODEL_PATH}")
        _model = YOLO(str(MODEL_PATH))
        logger.info(f"Parts segmentation model loaded -- {len(_model.names)} classes")

    return _model


def segment_parts(image_data: bytes, conf_threshold: float = CONF_THRESHOLD) -> List[Dict[str, Any]]:
    """
    Run part segmentation on raw image bytes.

    Returns a list of part regions:
        [{"part": "Front Bumper", "confidence": 0.81, "bbox": [x1,y1,x2,y2],
          "polygon": [[x,y], [x,y], ...], "low_trust": False}, ...]
    Empty list if nothing found above threshold or inference fails -- callers
    should treat that as "no part signal", not fail the whole photo analysis.
    """
    try:
        from PIL import Image

        model = _get_model()
        image = Image.open(io.BytesIO(image_data))

        results = model.predict(source=image, conf=conf_threshold, imgsz=INFER_IMGSZ, verbose=False)
        r = results[0]

        parts = []
        if r.boxes is not None and len(r.boxes) > 0:
            mask_polygons = r.masks.xy if r.masks is not None else None

            for i, (box, cls, conf) in enumerate(zip(r.boxes.xyxy, r.boxes.cls, r.boxes.conf)):
                part_name = model.names[int(cls)]
                part = {
                    "part": part_name,
                    "confidence": round(float(conf), 3),
                    "bbox": [round(float(v), 1) for v in box.tolist()],
                    "low_trust": part_name in LOW_TRUST_PARTS,
                }
                if mask_polygons is not None and i < len(mask_polygons) and len(mask_polygons[i]) >= 3:
                    part["polygon"] = [[round(float(x), 1), round(float(y), 1)] for x, y in mask_polygons[i]]
                parts.append(part)

        return parts
    except Exception as e:
        logger.warning(f"Part segmentation failed: {e}")
        return []
