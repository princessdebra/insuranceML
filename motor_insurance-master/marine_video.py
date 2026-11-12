"""
Server-side MP4 for marine hull reconstructions.

Runs marine_render/render.mjs (Node + @napi-rs/canvas + ffmpeg), which draws
the same scene as the in-browser viewer, so the downloadable video and the
interactive one never disagree.
"""
import json
import logging
import os
import shutil
import subprocess
import tempfile
from typing import Optional

logger = logging.getLogger(__name__)

_RENDER_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "marine_render")
_RENDER_TIMEOUT_S = 900


def render_marine_hull_video(claim_id: str, physics: dict, output_dir: str) -> Optional[str]:
    """Renders the reconstruction MP4 for a marine hull physics result.

    Returns the file path, or None if the scene is missing or rendering fails
    (the interactive viewer still works in that case).
    """
    scene = physics.get("scene")
    scenario = physics.get("scenario")
    if not scene or not scenario:
        return None
    node = shutil.which("node")
    if not node or not os.path.exists(os.path.join(_RENDER_DIR, "lib", "marineVideo.js")):
        logger.warning("Marine video renderer unavailable (node or marine_render/lib missing)")
        return None

    os.makedirs(output_dir, exist_ok=True)
    out_path = os.path.join(output_dir, f"marine_reconstruction_{claim_id}.mp4")
    payload = {
        "claimId": claim_id,
        "scene": scene,
        "scenario": scenario,
        "profile": physics.get("vessel_profile"),
        "verdict": physics.get("verdict_reason") or "",
        "figures": [
            {"label": f.get("label", ""), "value": str(f.get("value", ""))}
            for f in (physics.get("key_figures") or [])
        ],
    }
    fd, in_path = tempfile.mkstemp(suffix=".json", prefix="marine_in_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        tmp_out = out_path + ".part.mp4"
        proc = subprocess.run(
            [node, "render.mjs", in_path, tmp_out],
            cwd=_RENDER_DIR, capture_output=True, text=True, timeout=_RENDER_TIMEOUT_S,
        )
        # Node can abort while tearing down the canvas module after a complete
        # render, so the "ok" line plus a file on disk is what counts as success.
        if "ok" not in (proc.stdout or "") or not os.path.exists(tmp_out):
            logger.error("Marine video render failed for %s: %s", claim_id, (proc.stderr or proc.stdout)[-500:])
            return None
        os.replace(tmp_out, out_path)
        return out_path
    except Exception as exc:  # noqa: BLE001 - rendering must never break the claim flow
        logger.error("Marine video render error for %s: %s", claim_id, exc)
        return None
    finally:
        try:
            os.remove(in_path)
        except OSError:
            pass
