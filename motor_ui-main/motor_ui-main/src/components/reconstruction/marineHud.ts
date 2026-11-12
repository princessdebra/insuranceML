import type { MarineTimeline } from "./marineScene";
import { getFontFamily } from "./marineScene";

// Canvas versions of the instrument overlays (compass, damage-height inset),
// shared by the in-browser viewer and the server-side video renderer so the
// two always show the same thing.

type Ctx = CanvasRenderingContext2D;

export function drawCompass(g: Ctx, cx: number, cy: number, r: number, headingDeg: number, windToward: { x: number; y: number } | null) {
  g.save();
  g.translate(cx, cy);
  const k = r / 34;
  g.scale(k, k);
  g.beginPath(); g.arc(0, 0, 34, 0, Math.PI * 2);
  g.fillStyle = "rgba(2,6,23,0.72)"; g.fill();
  g.strokeStyle = "rgba(255,255,255,0.18)"; g.lineWidth = 1; g.stroke();
  g.strokeStyle = "rgba(255,255,255,0.5)"; g.lineWidth = 1.5;
  for (let d = 0; d < 360; d += 90) {
    g.save(); g.rotate((d * Math.PI) / 180);
    g.beginPath(); g.moveTo(0, -30); g.lineTo(0, -25); g.stroke();
    g.restore();
  }
  g.fillStyle = "#f8fafc"; g.font = `800 9px ${getFontFamily()}`; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText("N", 0, -17);
  if (windToward) {
    const a = Math.atan2(windToward.x, windToward.y);
    g.save(); g.rotate(a);
    g.strokeStyle = "#7dd3fc"; g.lineWidth = 2; g.setLineDash([3, 2]);
    g.beginPath(); g.moveTo(0, 24); g.lineTo(0, -6); g.stroke(); g.setLineDash([]);
    g.fillStyle = "#7dd3fc"; g.beginPath(); g.moveTo(0, -12); g.lineTo(4, -4); g.lineTo(-4, -4); g.closePath(); g.fill();
    g.restore();
  }
  g.save(); g.rotate((headingDeg * Math.PI) / 180);
  g.beginPath(); g.moveTo(0, -22); g.lineTo(5, 6); g.lineTo(0, 2); g.lineTo(-5, 6); g.closePath();
  g.fillStyle = "#fde047"; g.fill(); g.strokeStyle = "#0f172a"; g.lineWidth = 0.8; g.stroke();
  g.restore();
  g.restore();
}

/** Side view: where on the hull the damage sits relative to the waterline. Draws into a W x H box at the origin. */
export function drawElevationInset(g: Ctx, W: number, H: number, tl: MarineTimeline, draft: number, highlight: boolean) {
  const wl = 52 * (H / 104);
  g.save();
  g.scale(W / 230, H / 104);
  const sw = 230, sh = 104, wlL = 52;
  g.clearRect(0, 0, sw, sh);
  const sky = g.createLinearGradient(0, 0, 0, wlL);
  sky.addColorStop(0, "rgba(30,41,59,0.95)"); sky.addColorStop(1, "rgba(51,65,85,0.95)");
  g.fillStyle = sky; g.fillRect(0, 0, sw, wlL);
  const sea = g.createLinearGradient(0, wlL, 0, sh);
  sea.addColorStop(0, "rgba(14,82,110,0.95)"); sea.addColorStop(1, "rgba(7,40,60,0.98)");
  g.fillStyle = sea; g.fillRect(0, wlL, sw, sh - wlL);

  const bowRight = tl.own.impactLocal.x >= 0;
  const x0 = 22, x1 = 160;
  const free = 15, dr = Math.min(30, Math.max(10, draft * 18));
  g.beginPath();
  g.moveTo(x0, wlL - free);
  g.lineTo(x1, wlL - free - 4);
  g.lineTo(x1 + 14, wlL - free - 6);
  g.quadraticCurveTo(x1 + 4, wlL + dr * 0.4, x1 - 26, wlL + dr);
  g.lineTo(x0 + 10, wlL + dr * 0.85);
  g.lineTo(x0, wlL - 2);
  g.closePath();
  g.fillStyle = "#e5ebf0"; g.fill();
  g.strokeStyle = "#94a3b8"; g.lineWidth = 1; g.stroke();
  g.fillStyle = "#cbd5e1"; g.fillRect(x0 + 28, wlL - free - 14, 62, 10);
  g.fillStyle = "#1e293b"; g.fillRect(x0 + 74, wlL - free - 12, 12, 6);

  const sx = sw - 34;
  if (tl.kind === "contact") {
    g.fillStyle = "#8b877b"; g.fillRect(sx + 6, 8, 28, sh - 8);
    g.strokeStyle = "rgba(40,38,32,0.45)"; g.lineWidth = 0.8;
    for (let y = 12; y < sh; y += 8) { g.beginPath(); g.moveTo(sx + 6, y); g.lineTo(sw, y); g.stroke(); }
    g.fillStyle = "#1f2937"; g.fillRect(sx + 2, wlL - 14, 5, 20);
  } else if (tl.kind === "grounding") {
    g.fillStyle = "#b9a477";
    g.beginPath(); g.moveTo(sw * 0.45, sh); g.quadraticCurveTo(sw * 0.75, wlL + dr + 6, sw, wlL + dr - 2); g.lineTo(sw, sh); g.closePath(); g.fill();
  } else {
    g.fillStyle = "#7f1d1d"; g.fillRect(sx + 4, wlL - 18, 30, 30);
  }

  const height = tl.damage.height;
  const dy = height === "above_waterline" ? -9 : height === "below_waterline" ? dr * 0.55 : 0;
  const mx = bowRight ? x1 + 10 : x0 + 2;
  if (highlight) {
    const r = g.createRadialGradient(mx, wlL + dy, 0, mx, wlL + dy, 14);
    r.addColorStop(0, "rgba(239,68,68,0.95)"); r.addColorStop(1, "rgba(239,68,68,0)");
    g.fillStyle = r; g.beginPath(); g.arc(mx, wlL + dy, 14, 0, Math.PI * 2); g.fill();
  }
  g.strokeStyle = "rgba(255,255,255,0.75)"; g.setLineDash([3, 3]);
  g.beginPath(); g.moveTo(0, wlL); g.lineTo(sw, wlL); g.stroke(); g.setLineDash([]);
  g.font = `700 8px ${getFontFamily()}`; g.fillStyle = "rgba(226,232,240,0.9)"; g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.fillText("WATERLINE", 6, wlL - 3);
  g.fillText(`DRAFT ${draft} m`, 6, sh - 5);
  g.restore();
  void wl;
}
