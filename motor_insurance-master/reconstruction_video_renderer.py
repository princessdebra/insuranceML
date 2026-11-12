"""
Rendered-animation output for Goods-in-Transit rollover reconstructions
(matplotlib Agg backend, FuncAnimation, FFMpegWriter -> MP4).

Marine Hull reconstructions are no longer rendered here -- they are
animated in the browser by MarineReconstructionViewer from the physics
result plus marine_scenario.py's scene script.
"""

import logging
import math
import os
from typing import Optional

logger = logging.getLogger(__name__)


def render_git_rollover_video(
    claim_id: str,
    vehicle_speed_kmh: float,
    ssf: float,
    physics_verdict: str,
    physics_fraud_score: float,
    output_dir: str = "./claim_videos",
) -> Optional[str]:
    """
    Straight-line approach, then a roll-angle ramp (0 -> 90 degrees) around
    the incident moment -- the one piece of this animation with no Motor
    equivalent at all, since Motor's own renderer only ever shows in-plane
    translation, never a roll/tip event.
    """
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    import matplotlib.patches as mpatches
    from matplotlib.animation import FuncAnimation, FFMpegWriter
    from matplotlib.transforms import Affine2D

    os.makedirs(output_dir, exist_ok=True)
    output_path = os.path.join(output_dir, f"git_rollover_{claim_id.replace('-', '_')}.mp4")

    speed_ms = (vehicle_speed_kmh or 0) / 3.6
    pre_seconds, roll_duration, post_seconds, fps = 4.0, 1.0, 2.0, 15
    frames = []
    t = -pre_seconds
    while t <= roll_duration + post_seconds:
        frames.append(round(t, 2))
        t += 1.0 / fps

    fig, ax = plt.subplots(figsize=(8, 4.5), dpi=100)
    extent_x = max(40.0, speed_ms * (pre_seconds + roll_duration) * 1.3)
    ax.set_xlim(0, extent_x)
    ax.set_ylim(-4, 4)
    ax.set_xticks([])
    ax.set_yticks([])
    ax.axhspan(-4, -1.2, color="#6b8f4e")  # verge
    ax.axhspan(-1.2, 1.2, color="#5a5a5a")  # road
    ax.axhspan(1.2, 4, color="#6b8f4e")

    truck_w, truck_h = 4.0, 1.8
    truck = mpatches.FancyBboxPatch((-truck_w / 2, -truck_h / 2), truck_w, truck_h,
                                     boxstyle="round,pad=0.05", facecolor="#c1440e")
    ax.add_patch(truck)

    verdict_color = {"CONSISTENT": "#1a7431", "SUSPICIOUS": "#b8860b", "INCONSISTENT": "#a3242a"}.get(physics_verdict, "#444444")
    hud = ax.text(0.02, 0.92, "", transform=ax.transAxes, fontsize=9, color=verdict_color, va="top",
                   bbox={"facecolor": "white", "alpha": 0.8, "edgecolor": verdict_color})
    ax.set_title(f"GIT Overturning Reconstruction -- {claim_id}", fontsize=10)

    stop_x = extent_x * 0.55

    def update(t):
        x = stop_x + speed_ms * min(0, t)
        if t <= 0:
            roll_deg = 0.0
        elif t <= roll_duration:
            roll_deg = 90.0 * (t / roll_duration)
        else:
            roll_deg = 90.0
        # Rotate around the patch's own local origin (it's defined at
        # (-w/2,-h/2) fixed), then translate to the current x position --
        # avoids needing to move the patch's raw xy each frame, which
        # FancyBboxPatch doesn't expose a settable property for.
        trans = Affine2D().rotate_deg(roll_deg).translate(x, 0) + ax.transData
        truck.set_transform(trans)
        hud.set_text(
            f"Speed: {speed_ms*3.6:.0f} km/h\n"
            f"Static Stability Factor: {ssf:.2f}\n"
            f"Verdict: {physics_verdict} ({physics_fraud_score:.0f}/100)"
        )
        return truck, hud

    anim = FuncAnimation(fig, update, frames=frames, blit=False)
    writer = FFMpegWriter(fps=fps, metadata={"title": f"GIT Overturning -- {claim_id}"})
    try:
        anim.save(output_path, writer=writer)
    finally:
        plt.close(fig)
    logger.info(f"GIT rollover video rendered for {claim_id}: {output_path}")
    return output_path
