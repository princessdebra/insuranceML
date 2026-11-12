import { buildMarineTimeline, cameraFor, drawMarineFrame, getFontFamily, pill } from "./marineScene";
import type { MarineCamera, MarineTimeline, Phase } from "./marineScene";
import { drawCompass, drawElevationInset } from "./marineHud";
import type { MarineScenario, MarineSceneData, MarineVesselProfile, ScenarioBasis } from "./types";

// Frame-by-frame renderer for the downloadable reconstruction video. It reuses
// the exact scene drawing of the in-browser viewer and paints the HUD on the
// canvas (the browser viewer uses DOM for the same elements).

type Ctx = CanvasRenderingContext2D;

export const VIDEO_W = 1280;
export const VIDEO_H = 720;
export const VIDEO_FPS = 30;
const BAR = 44;
const INTRO_S = 2.5;
const OUTRO_S = 3.5;

const PHASE_LABEL: Record<Phase, string> = { approach: "APPROACH", cause: "WHAT WENT WRONG", contact: "CONTACT", aftermath: "AFTERMATH" };
const PHASE_COL: Record<Phase, [string, string]> = {
  approach: ["rgba(14,165,233,0.25)", "#e0f2fe"],
  cause: ["rgba(245,158,11,0.28)", "#fef3c7"],
  contact: ["rgba(239,68,68,0.32)", "#fee2e2"],
  aftermath: ["rgba(100,116,139,0.35)", "#f1f5f9"],
};
const BASIS_LABEL: Record<ScenarioBasis, string> = { stated: "STATED BY CLAIMANT", photo: "SEEN IN PHOTO", inferred: "RECONSTRUCTED" };
const BASIS_COL: Record<ScenarioBasis, [string, string]> = {
  stated: ["rgba(16,185,129,0.3)", "#d1fae5"],
  photo: ["rgba(139,92,246,0.3)", "#ede9fe"],
  inferred: ["rgba(245,158,11,0.3)", "#fef3c7"],
};
const STRUCTURE_LABEL: Record<string, string> = {
  quay_wall: "quay wall", jetty: "jetty", pier: "pier", breakwater: "breakwater", piling: "piling", pontoon: "pontoon", buoy: "buoy",
};

export type VideoPlan = {
  tl: MarineTimeline;
  title: string;
  subtitle: string;
  claimId: string;
  draft: number;
  /** sim time for each scene frame */
  times: number[];
  totalFrames: number;
  introFrames: number;
  outroFrames: number;
  verdict: string;
  figures: { label: string; value: string }[];
};

export function planVideo(input: {
  claimId: string;
  scene: MarineSceneData;
  scenario: MarineScenario;
  profile: MarineVesselProfile | null;
  verdict?: string;
  figures?: { label: string; value: string }[];
}): VideoPlan | null {
  const tl = buildMarineTimeline(input.scene, input.scenario, input.profile);
  if (!tl) return null;
  const times: number[] = [];
  let t = tl.tStart;
  const dt = 1 / VIDEO_FPS;
  while (t < tl.tEnd) {
    times.push(t);
    t += dt * tl.playbackRate * (t >= -0.2 && t < 1.5 ? 0.35 : 1);
  }
  for (let i = 0; i < VIDEO_FPS; i++) times.push(tl.tEnd); // brief hold on the final frame
  const sc = input.scenario;
  const struct = sc.structure?.type && sc.structure.type !== "none" ? STRUCTURE_LABEL[sc.structure.type] : null;
  const title = tl.kind === "contact"
    ? `Contact with ${sc.structure.material !== "unknown" ? sc.structure.material + " " : ""}${struct || "structure"}`
    : tl.kind === "grounding" ? "Grounding" : "Collision between vessels";
  return {
    tl, title, subtitle: tl.own.label, claimId: input.claimId, draft: input.profile?.draft_m ?? 1,
    times,
    introFrames: Math.round(INTRO_S * VIDEO_FPS),
    outroFrames: Math.round(OUTRO_S * VIDEO_FPS),
    totalFrames: Math.round(INTRO_S * VIDEO_FPS) + times.length + Math.round(OUTRO_S * VIDEO_FPS),
    verdict: input.verdict || "",
    figures: input.figures || [],
  };
}

function roundRectScreen(g: Ctx, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
}

function pillW(g: Ctx, text: string, size: number) {
  g.save(); g.font = `700 ${size}px ${getFontFamily()}`;
  const w = g.measureText(text).width + 16; g.restore();
  return w;
}

function wrap(g: Ctx, text: string, maxW: number): string[] {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const test = cur ? cur + " " + w : w;
    if (g.measureText(test).width > maxW && cur) { lines.push(cur); cur = w; } else cur = test;
  }
  if (cur) lines.push(cur);
  return lines;
}

function card(g: Ctx, W: number, H: number, alpha: number) {
  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#020617"); bg.addColorStop(1, "#0b2a3f");
  g.globalAlpha = alpha;
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.globalAlpha = 1;
}

function drawIntro(g: Ctx, W: number, H: number, plan: VideoPlan, k: number) {
  card(g, W, H, 1);
  const a = Math.min(1, k * 3) * Math.min(1, (1 - k) * 4 + 0.0001 + (k < 0.8 ? 1 : 0));
  g.globalAlpha = Math.max(0, Math.min(1, a));
  const F = getFontFamily();
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.fillStyle = "#38bdf8"; g.font = `700 20px ${F}`;
  g.fillText("MARINE CLAIM RECONSTRUCTION", 96, H / 2 - 70);
  g.fillStyle = "#f8fafc"; g.font = `700 54px ${F}`;
  const lines = wrap(g, plan.title, W - 192);
  lines.forEach((l, i) => g.fillText(l, 96, H / 2 - 8 + i * 62));
  g.fillStyle = "#94a3b8"; g.font = `500 24px ${F}`;
  g.fillText(`${plan.claimId}  ·  ${plan.subtitle}`, 96, H / 2 + 20 + lines.length * 62);
  g.fillStyle = "#64748b"; g.font = `500 17px ${F}`;
  g.fillText("Built from the claimant's account, the uploaded photo and the physics model. Each caption is tagged with its source.", 96, H - 80);
  g.globalAlpha = 1;
}

function drawOutro(g: Ctx, W: number, H: number, plan: VideoPlan, k: number) {
  card(g, W, H, 1);
  g.globalAlpha = Math.min(1, k * 4);
  const F = getFontFamily();
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.fillStyle = "#38bdf8"; g.font = `700 20px ${F}`;
  g.fillText("WHAT THE PHYSICS CHECKED", 96, 110);
  g.fillStyle = "#f8fafc"; g.font = `700 38px ${F}`;
  let y = 170;
  if (plan.verdict) {
    for (const l of wrap(g, plan.verdict, W - 192).slice(0, 3)) { g.fillText(l, 96, y); y += 46; }
  }
  y += 24;
  const figs = plan.figures.slice(0, 4);
  const cw = (W - 192 - (figs.length - 1) * 20) / Math.max(1, figs.length);
  figs.forEach((f, i) => {
    const x = 96 + i * (cw + 20);
    g.fillStyle = "rgba(255,255,255,0.06)"; roundRectScreen(g, x, y, cw, 130, 16); g.fill();
    g.strokeStyle = "rgba(255,255,255,0.12)"; g.lineWidth = 1; g.stroke();
    g.fillStyle = "#94a3b8"; g.font = `700 14px ${F}`;
    g.fillText(f.label.toUpperCase().slice(0, 28), x + 18, y + 34);
    g.fillStyle = "#f8fafc"; g.font = `700 34px ${F}`;
    g.fillText(f.value.slice(0, 16), x + 18, y + 86);
  });
  g.fillStyle = "#64748b"; g.font = `500 17px ${F}`;
  g.fillText("Reconstruction is an aid to the assessor, not a finding of fact. Open the claim for the full physics report.", 96, H - 70);
  g.globalAlpha = 1;
}

function drawHud(g: Ctx, W: number, H: number, plan: VideoPlan, t: number) {
  const tl = plan.tl;
  const F = getFontFamily();
  const phase = tl.phaseAt(t);
  const own = tl.own.state(t);
  const heading = ((90 - (own.ang * 180) / Math.PI) % 360 + 360) % 360;

  // title card, top-left
  g.fillStyle = "rgba(2,6,23,0.72)"; roundRectScreen(g, 24, 24, 330, 58, 12); g.fill();
  g.strokeStyle = "rgba(255,255,255,0.1)"; g.lineWidth = 1; g.stroke();
  g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.fillStyle = "#94a3b8"; g.font = `800 11px ${F}`; g.fillText("MARINE RECONSTRUCTION", 40, 44);
  g.fillStyle = "#fff"; g.font = `700 17px ${F}`;
  let ttl = plan.title;
  while (g.measureText(ttl).width > 295 && ttl.length > 4) ttl = ttl.slice(0, -2);
  g.fillText(ttl === plan.title ? ttl : ttl + "…", 40, 68);

  // phase chip + clock
  const [pbg, pfg] = PHASE_COL[phase];
  const pw = pillW(g, PHASE_LABEL[phase], 11);
  pill(g, 24 + pw / 2, 106, PHASE_LABEL[phase], pbg, pfg, 11, true);
  const clock = t < 0 ? `T−${Math.abs(t).toFixed(1)} s` : `T+${t.toFixed(1)} s`;
  pill(g, 24 + pw + 10 + pillW(g, clock, 11) / 2, 106, clock, "rgba(2,6,23,0.65)", "#f1f5f9", 11, true);

  // speed / heading
  g.fillStyle = "rgba(2,6,23,0.65)"; roundRectScreen(g, 24, 132, 200, 62, 12); g.fill();
  g.strokeStyle = "rgba(255,255,255,0.1)"; g.stroke();
  g.fillStyle = "#94a3b8"; g.font = `800 10px ${F}`; g.fillText("SPEED", 40, 152); g.fillText("HEADING", 128, 152);
  g.fillStyle = "#fff"; g.font = `800 20px ${F}`;
  g.fillText(`${own.speedKn.toFixed(1)} kn`, 40, 180); g.fillText(`${Math.round(heading)}°`, 128, 180);

  // compass + wind label
  const windVisible = tl.wind && t > tl.wind.t0 - 0.5 && t < tl.wind.t1 + 1;
  drawCompass(g, W - 64, 68, 40, heading, windVisible && tl.wind ? tl.wind.toward : null);
  if (windVisible && tl.wind) {
    g.font = `700 12px ${F}`;
    const lw = g.measureText(tl.wind.label).width + 24;
    g.fillStyle = "rgba(2,6,23,0.72)"; roundRectScreen(g, W - 24 - lw, 118, lw, 26, 13); g.fill();
    g.strokeStyle = "rgba(125,211,252,0.4)"; g.stroke();
    g.fillStyle = "#e0f2fe"; g.textAlign = "center"; g.fillText(tl.wind.label, W - 24 - lw / 2, 136); g.textAlign = "left";
  }

  // elevation inset, bottom-left
  g.save(); g.translate(24, H - BAR - 12 - 112);
  roundRectScreen(g, 0, 0, 240, 112, 12); g.clip();
  drawElevationInset(g, 240, 112, tl, plan.draft, t >= 0);
  g.restore();
  g.strokeStyle = "rgba(255,255,255,0.15)"; g.lineWidth = 1; roundRectScreen(g, 24, H - BAR - 12 - 112, 240, 112, 12); g.stroke();

  // caption, bottom-centre
  const ev = [...tl.events].reverse().find((e) => e.t <= t + 0.05 && t - e.t < 14);
  if (ev) {
    g.font = `600 22px ${F}`;
    const maxW = 640;
    const lines = wrap(g, ev.caption, maxW - 40).slice(0, 3);
    const h = lines.length * 30 + 52;
    const x = 380 + (W - 380 - 130 - maxW) / 2, y = 24;
    g.fillStyle = "rgba(2,6,23,0.82)"; roundRectScreen(g, x, y, maxW, h, 14); g.fill();
    g.strokeStyle = "rgba(255,255,255,0.12)"; g.stroke();
    g.fillStyle = "#fff"; g.textAlign = "center";
    lines.forEach((l, i) => g.fillText(l, x + maxW / 2, y + 34 + i * 30));
    const [bbg, bfg] = BASIS_COL[ev.basis];
    pill(g, x + maxW / 2, y + h - 22, BASIS_LABEL[ev.basis], bbg, bfg, 10, true);
    g.textAlign = "left";
  }

  // timeline strip
  const bx = 24, bw = W - 48, by = H - 24, bh = 6;
  g.fillStyle = "#020617"; g.fillRect(0, H - BAR, W, BAR);
  const span = tl.tEnd - tl.tStart;
  const X = (v: number) => bx + ((v - tl.tStart) / span) * bw;
  const seg = (a: number, b: number, c: string) => { g.fillStyle = c; g.fillRect(X(a), by, Math.max(0, X(b) - X(a)), bh); };
  const cause = tl.tCause ?? 0;
  seg(tl.tStart, cause, "rgba(14,165,233,0.6)");
  if (tl.tCause != null) seg(cause, 0, "rgba(251,191,36,0.7)");
  seg(0, 1.5, "rgba(239,68,68,0.85)");
  seg(1.5, tl.tEnd, "rgba(148,163,184,0.6)");
  for (const e of tl.events) {
    g.fillStyle = "#fff"; g.beginPath(); g.arc(X(e.t), by + bh / 2, 4.5, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#0f172a"; g.lineWidth = 1.5; g.stroke();
  }
  g.fillStyle = "#fff"; roundRectScreen(g, X(t) - 2, by - 7, 4, bh + 14, 2); g.fill();
}

/** Paints frame `i` (0-based) of the video onto `g` (a W x H context). */
export function drawVideoFrame(g: Ctx, plan: VideoPlan, i: number, camState: { cam: MarineCamera | null }) {
  const W = VIDEO_W, H = VIDEO_H;
  if (i < plan.introFrames) { drawIntro(g, W, H, plan, i / plan.introFrames); return; }
  const si = i - plan.introFrames;
  if (si >= plan.times.length) { drawOutro(g, W, H, plan, (si - plan.times.length) / plan.outroFrames); return; }
  const t = plan.times[si];
  const SH = H - BAR;
  const target = cameraFor("follow", plan.tl, t, W, SH);
  const cur = camState.cam;
  camState.cam = cur
    ? { cx: cur.cx + (target.cx - cur.cx) * 0.19, cy: cur.cy + (target.cy - cur.cy) * 0.19, scale: cur.scale * Math.pow(target.scale / cur.scale, 0.19) }
    : target;
  g.save(); g.beginPath(); g.rect(0, 0, W, SH); g.clip();
  drawMarineFrame(g, W, SH, plan.tl, t, camState.cam!);
  g.restore();
  drawHud(g, W, H, plan, t);
  // fade in from the intro card
  if (si < 12) { g.fillStyle = `rgba(2,6,23,${1 - si / 12})`; g.fillRect(0, 0, W, H); }
}
