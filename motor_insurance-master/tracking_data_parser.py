"""
Permissive CSV parsing for AIS/GPS, telematics, and temperature-log uploads.

Runs once at upload time (routes.py), writing the result into
claim_tracking_data.parsed_summary -- the same "parse once, store
structured JSON, let downstream code read the structured form" pattern
document_ocr.py already uses for claim_documents.parsed_fields. Missing or
unrecognized columns degrade gracefully (whatever's present is used;
nothing usable found -> {"points": []}, never a raised exception), since a
real-world CSV export's exact column names vary by device/logger.
"""

import csv
import io
import logging
from typing import Optional

logger = logging.getLogger(__name__)

_COLUMN_ALIASES = {
    "ais_gps": {
        "timestamp": ["timestamp", "time", "datetime", "date_time"],
        "lat": ["lat", "latitude"],
        "lon": ["lon", "lng", "longitude"],
        "speed_knots": ["speed_knots", "speed", "sog", "speed_kn"],
        "heading": ["heading", "course", "cog"],
    },
    "telematics": {
        "timestamp": ["timestamp", "time", "datetime", "date_time"],
        "lat": ["lat", "latitude"],
        "lon": ["lon", "lng", "longitude"],
        "speed_kmh": ["speed_kmh", "speed", "speed_kph"],
        "lateral_accel_g": ["lateral_accel_g", "lateral_g", "lat_accel", "lateral_acceleration_g"],
    },
    "temperature_log": {
        "timestamp": ["timestamp", "time", "datetime", "date_time"],
        "temperature_c": ["temperature_c", "temperature", "temp_c", "temp"],
    },
}

MAX_POINTS = 2000  # sane cap -- a demo/claim-scale CSV, not a firehose


def _build_header_map(fieldnames: list, aliases: dict) -> dict:
    """Maps our canonical field name -> the actual CSV column name present,
    case-insensitively."""
    lower_fields = {f.strip().lower(): f for f in (fieldnames or []) if f}
    mapping = {}
    for canonical, variants in aliases.items():
        for variant in variants:
            if variant in lower_fields:
                mapping[canonical] = lower_fields[variant]
                break
    return mapping


def parse_tracking_csv(data_type: str, raw_bytes: bytes) -> dict:
    """Returns {"points": [...], "row_count": N, "columns_found": [...]}."""
    aliases = _COLUMN_ALIASES.get(data_type)
    if not aliases:
        return {"points": [], "row_count": 0, "columns_found": [], "error": f"unknown data_type '{data_type}'"}

    try:
        text = raw_bytes.decode("utf-8-sig", errors="replace")
    except Exception as e:
        logger.warning(f"Tracking CSV decode failed: {e}")
        return {"points": [], "row_count": 0, "columns_found": [], "error": "could not decode file as text/CSV"}

    try:
        reader = csv.DictReader(io.StringIO(text))
        header_map = _build_header_map(reader.fieldnames or [], aliases)
        if "timestamp" not in header_map:
            logger.warning(f"Tracking CSV for {data_type}: no recognizable timestamp column in {reader.fieldnames}")
            return {"points": [], "row_count": 0, "columns_found": list(header_map.keys()),
                    "error": "no recognizable timestamp column"}

        points = []
        row_count = 0
        for row in reader:
            row_count += 1
            if len(points) >= MAX_POINTS:
                continue
            point = {}
            for canonical, actual_col in header_map.items():
                val = row.get(actual_col)
                if val is None or val == "":
                    continue
                point[canonical] = val.strip()
            if "timestamp" in point:
                points.append(point)

        return {"points": points, "row_count": row_count, "columns_found": list(header_map.keys())}
    except Exception as e:
        logger.error(f"Tracking CSV parse failed for {data_type}: {e}")
        return {"points": [], "row_count": 0, "columns_found": [], "error": str(e)}
