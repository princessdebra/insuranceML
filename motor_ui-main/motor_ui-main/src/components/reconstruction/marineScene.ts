import type { MarineSceneData, MarineScenario, MarineVesselProfile, ScenarioBasis } from "./types";

// Font stack used by every label. The in-browser viewer uses the system UI font;
// the server-side video renderer swaps in a bundled font via setFontFamily().
let FONT = "ui-sans-serif, system-ui";
export function setFontFamily(family: string) { FONT = family; }
export function getFontFamily() { return FONT; }


// Marine Hull reconstruction scene: kinematics + Canvas2D drawing.
//
// World units are metres, +x east, +y north, angles in radians CCW from
// east. Everything is a pure function of sim time t (contact at t = 0), so
// playing, pausing and scrubbing always show the same frame for the same t.
// The physics result owns speed, vessel size and point of impact; the
// scenario script (marine_scenario.py) only decides how the moments are
// staged (e.g. a gust pushing the bow off its line before contact).

export type Vec = { x: number; y: number };
export type Phase = "approach" | "cause" | "contact" | "aftermath";
export type HullType = "catamaran" | "monohull" | "sail" | "dhow" | "ship";

export type VesselState = { pos: Vec; ang: number; speedKn: number; flood: number; list: number };

export type MarineEvent = { t: number; phase: Phase; caption: string; basis: ScenarioBasis };

type Body = {
  L: number;
  B: number;
  hull: HullType;
  label: string;
  state: (t: number) => VesselState;
};

export type MarineTimeline = {
  kind: "contact" | "grounding" | "collision";
  tStart: number;
  tEnd: number;
  tCause: number | null;
  playbackRate: number;
  own: Body & { impactLocal: Vec };
  other: (Body & { impactLocal: Vec }) | null;
  structure: { type: string; material: string; label: string; p: Vec; n: Vec; f: Vec } | null;
  shoal: { rings: Vec[][]; label: string } | null;
  intended: { a: Vec; b: Vec } | null;
  wind: { toward: Vec; strength: number; label: string; t0: number; t1: number } | null;
  current: { toward: Vec; label: string } | null;
  night: number;
  dusk: number;
  fog: number;
  contactPoint: Vec;
  damage: { area: string; height: string; summary: string; basis: ScenarioBasis };
  events: MarineEvent[];
  bounds: { min: Vec; max: Vec };
  phaseAt: (t: number) => Phase;
};

// ── vector helpers ──────────────────────────────────────────────────────
const V = (x: number, y: number): Vec => ({ x, y });
const add = (a: Vec, b: Vec): Vec => V(a.x + b.x, a.y + b.y);
const sub = (a: Vec, b: Vec): Vec => V(a.x - b.x, a.y - b.y);
const mul = (a: Vec, k: number): Vec => V(a.x * k, a.y * k);
const dir = (ang: number): Vec => V(Math.cos(ang), Math.sin(ang));
const angOf = (a: Vec) => Math.atan2(a.y, a.x);
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));
const smooth = (x: number) => { const k = clamp(x, 0, 1); return k * k * (3 - 2 * k); };
const easeOut = (x: number) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
const rotLocal = (p: Vec, ang: number): Vec => V(p.x * Math.cos(ang) - p.y * Math.sin(ang), p.x * Math.sin(ang) + p.y * Math.cos(ang));
const KN = 0.514444;

function mulberry32(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hullTypeOf(scenario: MarineScenario | null | undefined, profile: MarineVesselProfile | null | undefined): HullType {
  const t = scenario?.vessel?.type || "";
  if (t === "catamaran") return "catamaran";
  if (t === "sailing_monohull") return "sail";
  if (t === "dhow") return "dhow";
  if (t === "ferry" || t === "cargo") return "ship";
  const cls = (profile?.vessel_class || "").toLowerCase();
  if (cls.includes("dhow")) return "dhow";
  if (cls.includes("cargo") || cls.includes("steel")) return "ship";
  return "monohull";
}

const HULL_NAME: Record<HullType, string> = {
  catamaran: "Catamaran", monohull: "Motor vessel", sail: "Sailing yacht", dhow: "Dhow", ship: "Steel vessel",
};

const STRUCTURE_NAME: Record<string, string> = {
  quay_wall: "quay wall", jetty: "jetty", pier: "pier", breakwater: "breakwater", piling: "piling",
  pontoon: "pontoon", buoy: "buoy",
};

/** Builds the full timeline, or null when there's nothing to animate. */
export function buildMarineTimeline(
  scene: MarineSceneData | null | undefined,
  scenario: MarineScenario | null | undefined,
  profile: MarineVesselProfile | null | undefined,
): MarineTimeline | null {
  if (!scene || !scenario || !["contact", "grounding", "collision"].includes(scene.kind)) return null;
  const kind = scene.kind as MarineTimeline["kind"];

  const hull = hullTypeOf(scenario, profile);
  const L = profile?.length_overall_m || 10;
  // The registry's class beam is a monohull figure; a catamaran of the same
  // length is much wider. Drawing-only -- the physics mass is unchanged.
  const B = hull === "catamaran" ? Math.max(profile?.beam_m || 3, L * 0.46) : profile?.beam_m || 3;
  const speedKn = scene.speed_kn || 0;
  const vms = Math.max(speedKn * KN, 0.35);
  const bearing = scene.heading_deg ?? 0;
  const thM = ((90 - bearing) * Math.PI) / 180;
  const area = (scenario.damage?.area || scene.point_of_impact || "bow").toLowerCase();
  const sideHit = area.includes("port") ? "port" : area.includes("starboard") ? "starboard" : null;
  const sternHit = area.includes("stern");
  const P = V(0, 0);

  // ── what pushed the vessel off its line ─────────────────────────────
  const lateral = scenario.factors.find((x) => ["wind_gust", "steady_wind", "current", "swell"].includes(x.type));
  const D = Math.max(5 * L, vms * 10);
  const T = D / vms;
  const tStart = -T;
  const tCause = scenario.factors.length ? -T * 0.45 : null;
  const tEnd = kind === "grounding" ? 8 : 9;
  const RAD = Math.PI / 180;

  // Side the structure lies on, relative to the track: the push must come
  // from the far side for it to drive the vessel onto the structure.
  // s = -1 puts the structure to starboard (push from port), +1 to port.
  const pushFrom = lateral?.side === "port" || lateral?.side === "starboard" ? lateral.side : null;
  const s = sideHit ? (sideHit === "port" ? 1 : -1) : pushFrom === "starboard" ? 1 : -1;

  // ── own vessel orientation and the pose at the moment of contact ──────
  const thV = sternHit ? thM + Math.PI : thM;
  let n: Vec; // structure face normal, pointing out of the structure into the water
  let Cc: Vec;
  let impactLocal: Vec;
  let vel = mul(dir(thM), vms);
  const berthing = (scenario.approach?.maneuver || "") === "berthing";
  // A berthing approach is never bow-on: skippers come in at a shallow
  // angle to lie alongside. The model often answers 0 (head-on) for any
  // bow strike, so berthing contacts are staged at 35-70° to the face.
  let a = clamp(scenario.approach?.angle_to_structure_deg ?? 20, 0, 85);
  if (kind === "contact" && berthing && !sideHit) a = a < 10 ? 50 : clamp(a, 35, 70);

  if (sideHit) {
    // Coming alongside and pushed sideways onto the structure.
    n = dir(thV + (sideHit === "port" ? -Math.PI / 2 : Math.PI / 2));
    vel = add(mul(dir(thV), vms), mul(n, -vms * 0.35));
    Cc = add(P, mul(n, B / 2));
    impactLocal = V(0, sideHit === "port" ? B / 2 : -B / 2);
  } else {
    n = dir(thM + Math.PI + s * a * RAD);
    Cc = sub(P, mul(dir(thM), L / 2));
    impactLocal = sternHit ? V(-L / 2, 0) : V(L / 2, 0);
  }
  const f = dir(angOf(n) + Math.PI / 2);
  const windward: Vec | null = lateral ? (sideHit ? n : dir(thV - s * Math.PI / 2)) : null;

  // Before the push, the vessel holds a shallower line (15° to the face);
  // the push swings it onto the reported final heading. The path is
  // integrated from that heading history, so it curves the way a real
  // track would rather than jumping sideways.
  const turning = !!lateral && !sideHit && kind !== "collision";
  const thIntendedMotion = turning ? angOf(mul(n, -1)) - s * 75 * RAD : thM;
  const motionAt = (t: number) => {
    if (!turning || tCause == null || t <= tCause) return turning ? thIntendedMotion : thM;
    let d = thM - thIntendedMotion;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return thIntendedMotion + d * smooth(((t - tCause) / (0 - tCause)) * 1.25);
  };
  const dt = 0.05;
  const steps = Math.ceil(T / dt) + 2;
  const track: { pos: Vec; th: number }[] = [{ pos: Cc, th: thM }];
  for (let i = 1; i <= steps; i++) {
    const tMid = -(i - 0.5) * dt;
    const th = motionAt(tMid);
    const prev = track[i - 1].pos;
    track.push({ pos: sub(prev, mul(dir(th), vms * dt)), th: motionAt(-i * dt) });
  }
  const sideVel = sideHit ? mul(n, -vms * 0.35) : V(0, 0);
  const fwdOnly = mul(dir(thV), vms);

  const took = !!scenario.aftermath?.took_on_water;
  const secured = !!scenario.aftermath?.secured_alongside;
  const yawSign = s === -1 ? -1 : 1;

  const ownState = (t: number): VesselState => {
    if (t < 0) {
      if (sideHit) return { pos: add(Cc, mul(add(fwdOnly, sideVel), t)), ang: thV, speedKn, flood: 0, list: 0 };
      const x = -t / dt;
      const i = Math.min(track.length - 2, Math.floor(x));
      const k = x - i;
      const p0 = track[i], p1 = track[i + 1];
      const th = lerp(p0.th, p1.th, k);
      return { pos: V(lerp(p0.pos.x, p1.pos.x, k), lerp(p0.pos.y, p1.pos.y, k)), ang: sternHit ? th + Math.PI : th, speedKn, flood: 0, list: 0 };
    }
    const fwd = dir(angOf(vel));
    let pos = Cc;
    let ang = thV;
    let list = 0;
    if (kind === "grounding") {
      const slide = vms * 0.45 * easeOut(t / 0.9);
      pos = add(Cc, mul(fwd, slide));
      list = 7 * smooth(t / 1.5);
    } else {
      const crush = 0.25 * easeOut(t / 0.25);
      const rebound = -0.55 * smooth((t - 0.25) / 1.4);
      pos = add(Cc, mul(fwd, crush + rebound));
      ang = thV + (yawSign || 1) * (6 * Math.PI / 180) * smooth(t / 0.7);
      if (secured && kind === "contact") {
        const k = smooth((t - 3) / 5);
        const alongF = Math.cos(ang - angOf(f)) >= 0;
        const faceAng = alongF ? angOf(f) : angOf(f) + Math.PI;
        const target = add(add(P, mul(n, B / 2 + 0.8)), mul(f, alongF ? -L * 0.15 : L * 0.15));
        pos = V(lerp(pos.x, target.x, k), lerp(pos.y, target.y, k));
        let dAng = faceAng - ang;
        while (dAng > Math.PI) dAng -= 2 * Math.PI;
        while (dAng < -Math.PI) dAng += 2 * Math.PI;
        ang = ang + dAng * k;
      }
    }
    const speed = t < 0.3 ? speedKn * (1 - t / 0.3) : 0;
    return { pos, ang, speedKn: Math.max(0, speed), flood: took ? smooth((t - 0.8) / 4) : 0, list };
  };

  // ── the other body ─────────────────────────────────────────────────────
  let structure: MarineTimeline["structure"] = null;
  let shoal: MarineTimeline["shoal"] = null;
  let other: MarineTimeline["other"] = null;

  if (kind === "contact") {
    const sType = scenario.structure?.type && scenario.structure.type !== "none" ? scenario.structure.type : "quay_wall";
    const material = scenario.structure?.material || "concrete";
    const label = `${material !== "unknown" ? material[0].toUpperCase() + material.slice(1) + " " : ""}${STRUCTURE_NAME[sType] || "structure"}`;
    structure = { type: sType, material, label, p: P, n, f };
  } else if (kind === "grounding") {
    const R0 = L * 1.25;
    const center = add(P, mul(dir(thM), R0));
    const back = thM + Math.PI;
    const ringAt = (scale: number) => {
      const pts: Vec[] = [];
      for (let i = 0; i < 64; i++) {
        const phi = (i / 64) * Math.PI * 2;
        const wob = (p: number) => 1 + 0.16 * Math.sin(3 * p + 1.3) + 0.09 * Math.sin(5 * p + 0.4);
        const r = (R0 * scale * wob(phi)) / wob(back);
        pts.push(add(center, mul(dir(phi), r)));
      }
      return pts;
    };
    const depth = scene.water_depth_m != null ? ` · ${scene.water_depth_m} m reported` : "";
    shoal = { rings: [ringAt(1), ringAt(0.62), ringAt(0.3)], label: `Shoal${depth}` };
  } else if (kind === "collision" && scene.other_vessel) {
    const ov = scene.other_vessel;
    const Lo = ov.length_overall_m || 10;
    const Bo = ov.beam_m || 3;
    const thO = ov.heading_deg != null ? ((90 - ov.heading_deg) * Math.PI) / 180 : thM + Math.PI / 2;
    const vo = (ov.speed_kn || 0) * KN;
    const rel = Math.abs(Math.cos(thO - thM));
    const headOn = Math.cos(thO - thM) < -0.7;
    const Co = headOn ? sub(P, mul(dir(thO), Lo / 2)) : add(P, mul(dir(thM), Bo / 2));
    const m1 = L * B, m2 = Lo * Bo;
    const v1 = mul(dir(thM), vms), v2 = mul(dir(thO), vo);
    const vc = mul(add(mul(v1, m1), mul(v2, m2)), 1 / (m1 + m2));
    const otherState = (t: number): VesselState => {
      if (t < 0) return { pos: add(Co, mul(v2, t)), ang: thO, speedKn: ov.speed_kn || 0, flood: 0, list: 0 };
      const drift = 2.5 * (1 - Math.exp(-t / 1.2));
      return { pos: add(Co, mul(vc, drift)), ang: thO - 0.12 * smooth(t / 0.8), speedKn: (ov.speed_kn || 0) * Math.exp(-t), flood: 0, list: 0 };
    };
    other = {
      L: Lo, B: Bo, hull: hullTypeOf(null, { vessel_class: ov.vessel_class } as MarineVesselProfile),
      label: ov.vessel_class.split("(")[0].trim(), state: otherState,
      impactLocal: headOn ? V(Lo / 2, 0) : V(0, rel > 0 ? Bo / 2 : -Bo / 2),
    };
    // own vessel continues with the shared post-impact drift
    const base = ownState;
    const merged = (t: number): VesselState => {
      if (t < 0) return base(t);
      const s = base(t);
      return { ...s, pos: add(Cc, mul(vc, 2.5 * (1 - Math.exp(-t / 1.2)))) };
    };
    return finish(merged);
  }
  return finish(ownState);

  // Where the vessel was heading before the push: along the shallow
  // berthing line, stopping just short of the face.
  function intendedLine(from: Vec): { a: Vec; b: Vec } {
    const u = dir(thIntendedMotion);
    const gap = (from.x - P.x) * n.x + (from.y - P.y) * n.y - (B / 2 + 0.6);
    const closing = Math.max(0.05, -(u.x * n.x + u.y * n.y));
    const travel = Math.min(gap / closing, vms * (0 - (tCause ?? 0)) * 1.3);
    return { a: from, b: add(from, mul(u, Math.max(0, travel))) };
  }

  function finish(state: (t: number) => VesselState): MarineTimeline {
    // Bounds over the whole path plus the fixed scenery near the contact.
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const grow = (p: Vec, r = 0) => { minX = Math.min(minX, p.x - r); minY = Math.min(minY, p.y - r); maxX = Math.max(maxX, p.x + r); maxY = Math.max(maxY, p.y + r); };
    for (let k = 0; k <= 40; k++) {
      const t = lerp(tStart, tEnd, k / 40);
      grow(state(t).pos, L * 0.7);
      if (other) grow(other.state(t).pos, other.L * 0.7);
    }
    grow(P, L);
    if (shoal) shoal.rings[0].forEach((p) => grow(p));

    const events: MarineEvent[] = [];
    const byPhase = (ph: Phase) => scenario!.sequence.filter((e) => e.phase === ph);
    const spread = (list: Omit<MarineEvent, "t">[], t0: number, t1: number) =>
      list.forEach((e, i) => events.push({ ...e, t: list.length === 1 ? t0 : lerp(t0, t1, i / (list.length - 1)) }));
    spread(byPhase("approach"), tStart + 0.6, (tCause ?? -T * 0.3) - 1);
    spread(byPhase("cause"), tCause != null ? tCause + 0.4 : -T * 0.4, -1.5);
    spread(byPhase("contact"), 0, 0.6);
    spread(byPhase("aftermath"), 1.8, tEnd - 2.5);
    events.sort((a, b) => a.t - b.t);

    const sideLabel = lateral?.side && (lateral.side === "port" || lateral.side === "starboard")
      ? ` from ${lateral.side}${lateral.side_basis === "inferred" ? " (inferred)" : ""}` : "";
    const windName: Record<string, string> = { wind_gust: "Gust", steady_wind: "Wind", current: "Current", swell: "Swell" };
    const conditions = scenario!.conditions;

    return {
      kind, tStart, tEnd, tCause,
      playbackRate: clamp(T / 10, 0.5, 8),
      own: { L, B, hull, label: HULL_NAME[hull], state, impactLocal },
      other, structure, shoal,
      intended: turning && tCause != null ? intendedLine(state(tCause).pos) : null,
      wind: lateral && windward && lateral.type !== "current"
        ? { toward: mul(windward, -1), strength: lateral.strength === "strong" ? 1 : lateral.strength === "light" ? 0.45 : 0.7,
            label: `${windName[lateral.type] || "Wind"}${sideLabel}`, t0: (tCause ?? -T * 0.45) - 1, t1: 1.2 }
        : null,
      current: lateral && windward && lateral.type === "current" ? { toward: mul(windward, -1), label: `Current${sideLabel}` } : null,
      night: conditions?.time_of_day === "night" ? 1 : 0,
      dusk: conditions?.time_of_day === "dusk" ? 1 : 0,
      fog: conditions?.visibility === "poor" ? 0.55 : conditions?.visibility === "reduced" ? 0.3 : 0,
      contactPoint: P,
      damage: scenario!.damage,
      events,
      bounds: { min: V(minX, minY), max: V(maxX, maxY) },
      phaseAt: (t: number) => (t >= 1.5 ? "aftermath" : t >= 0 ? "contact" : tCause != null && t >= tCause ? "cause" : "approach"),
    };
  }
}

// ── camera ──────────────────────────────────────────────────────────────
export type MarineCamera = { cx: number; cy: number; scale: number };
export type MarineCameraMode = "follow" | "overview" | "impact";

export function cameraFor(mode: MarineCameraMode, tl: MarineTimeline, t: number, w: number, h: number): MarineCamera {
  const pad = 0.82;
  if (mode === "overview") {
    const { min, max } = tl.bounds;
    const scale = Math.min((w * pad) / (max.x - min.x), (h * pad) / (max.y - min.y));
    return { cx: (min.x + max.x) / 2, cy: (min.y + max.y) / 2, scale };
  }
  if (mode === "impact") {
    const span = tl.own.L * 2.6;
    return { cx: tl.contactPoint.x, cy: tl.contactPoint.y, scale: Math.min(w, h) / span };
  }
  // follow: keep both the vessel and the contact point in frame on approach,
  // then settle on the vessel.
  const s = tl.own.state(t);
  const k = t < 0 ? 0.5 : 0.25;
  const cx = lerp(s.pos.x, tl.contactPoint.x, k);
  const cy = lerp(s.pos.y, tl.contactPoint.y, k);
  const dist = Math.hypot(s.pos.x - tl.contactPoint.x, s.pos.y - tl.contactPoint.y);
  const span = Math.max(tl.own.L * 3.4, dist * 1.5 + tl.own.L * 1.6);
  return { cx, cy, scale: Math.min(w, h) / span };
}

// ── drawing ─────────────────────────────────────────────────────────────
let waveTile: HTMLCanvasElement | null = null;
function getWaveTile(): HTMLCanvasElement {
  if (waveTile) return waveTile;
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  const rnd = mulberry32(11);
  for (let i = 0; i < 260; i++) {
    const x = rnd() * 256, y = rnd() * 256, len = 8 + rnd() * 34, a = -0.35 + rnd() * 0.7;
    g.strokeStyle = `rgba(210,235,255,${0.035 + rnd() * 0.07})`;
    g.lineWidth = 0.8 + rnd() * 1.6;
    g.lineCap = "round";
    for (const ox of [-256, 0, 256]) for (const oy of [-256, 0, 256]) {
      g.beginPath();
      g.moveTo(x + ox, y + oy);
      g.quadraticCurveTo(x + ox + (len / 2) * Math.cos(a), y + oy - 3, x + ox + len * Math.cos(a), y + oy + len * Math.sin(a));
      g.stroke();
    }
  }
  waveTile = c;
  return c;
}

type Ctx = CanvasRenderingContext2D;

export function drawMarineFrame(ctx: Ctx, w: number, h: number, tl: MarineTimeline, t: number, cam: MarineCamera) {
  const S = (p: Vec) => V(w / 2 + (p.x - cam.cx) * cam.scale, h / 2 - (p.y - cam.cy) * cam.scale);
  const px = (m: number) => m * cam.scale;

  drawWater(ctx, w, h, cam, t);
  if (tl.shoal) drawShoal(ctx, tl, S, px);
  if (tl.structure) drawStructure(ctx, tl, S, px, w, h, t);
  if (tl.current) drawCurrent(ctx, tl, w, h, t);

  if (tl.intended && t < 0.5) {
    const a = S(tl.intended.a), b = S(tl.intended.b);
    ctx.save();
    ctx.setLineDash([8, 7]);
    ctx.strokeStyle = "rgba(125,211,252,0.55)";
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.setLineDash([]);
    pill(ctx, b.x, b.y - 14, "Intended line (inferred)", "rgba(8,24,40,0.72)", "#bae6fd", 10);
    ctx.restore();
  }

  drawWake(ctx, tl.own, tl, t, S, px);
  if (tl.other) drawWake(ctx, tl.other, tl, t, S, px);
  if (tl.other) drawVessel(ctx, tl.other, tl.other.state(t), S, px, tl, false, t);
  drawVessel(ctx, tl.own, tl.own.state(t), S, px, tl, true, t);

  drawContactEffects(ctx, tl, t, S, px);
  drawLabels(ctx, tl, t, S, px);
  if (tl.wind) drawWind(ctx, tl, w, h, t);
  drawAtmosphere(ctx, tl, w, h, S, t);
  drawScaleBar(ctx, w, h, cam);
}

function drawWater(ctx: Ctx, w: number, h: number, cam: MarineCamera, t: number) {
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, "#0d4a63");
  g.addColorStop(0.55, "#0b3d55");
  g.addColorStop(1, "#08334a");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  const tile = getWaveTile();
  const pat = ctx.createPattern(tile, "repeat");
  if (!pat) return;
  const tileMetres = 22;
  const k = (cam.scale * tileMetres) / 256;
  for (const [speed, alpha, rot] of [[0.35, 0.9, 0], [-0.22, 0.6, 0.6]] as const) {
    const ox = w / 2 - cam.cx * cam.scale + t * speed * cam.scale;
    const oy = h / 2 + cam.cy * cam.scale + t * speed * 0.4 * cam.scale;
    pat.setTransform(new DOMMatrix().translate(ox, oy).rotate((rot * 180) / Math.PI).scale(k));
    ctx.globalAlpha = alpha;
    ctx.fillStyle = pat;
    ctx.fillRect(0, 0, w, h);
  }
  ctx.globalAlpha = 1;
  const vg = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.max(w, h) * 0.75);
  vg.addColorStop(0, "rgba(0,0,0,0)");
  vg.addColorStop(1, "rgba(2,10,20,0.45)");
  ctx.fillStyle = vg;
  ctx.fillRect(0, 0, w, h);
}

function polyPath(ctx: Ctx, pts: Vec[], S: (p: Vec) => Vec) {
  ctx.beginPath();
  pts.forEach((p, i) => { const s = S(p); if (i) ctx.lineTo(s.x, s.y); else ctx.moveTo(s.x, s.y); });
  ctx.closePath();
}

function drawShoal(ctx: Ctx, tl: MarineTimeline, S: (p: Vec) => Vec, px: (m: number) => number) {
  const [outer, mid, inner] = tl.shoal!.rings;
  ctx.save();
  polyPath(ctx, outer, S);
  ctx.fillStyle = "rgba(56,170,175,0.55)";
  ctx.fill();
  polyPath(ctx, mid, S);
  ctx.fillStyle = "rgba(120,200,185,0.55)";
  ctx.fill();
  polyPath(ctx, inner, S);
  ctx.fillStyle = "rgba(214,196,150,0.85)";
  ctx.fill();
  for (const ring of [outer, mid]) {
    polyPath(ctx, ring, S);
    ctx.setLineDash([3, 5]);
    ctx.strokeStyle = "rgba(225,245,240,0.35)";
    ctx.lineWidth = Math.max(1, px(0.08));
    ctx.stroke();
  }
  ctx.setLineDash([]);
  const c = S(inner.reduce((a, p) => add(a, mul(p, 1 / inner.length)), V(0, 0)));
  pill(ctx, c.x, c.y, tl.shoal!.label, "rgba(60,48,24,0.75)", "#f5e9c8", 10);
  ctx.restore();
}

function drawStructure(ctx: Ctx, tl: MarineTimeline, S: (p: Vec) => Vec, px: (m: number) => number, w: number, h: number, t: number) {
  const st = tl.structure!;
  const { p, n, f } = st;
  const reach = Math.max(w, h) / Math.max(px(1), 0.01) + 200;
  const deck = ["jetty", "pier", "pontoon"].includes(st.type) ? 6 : reach;
  const back = mul(n, -deck);
  const quad = [add(p, mul(f, -reach)), add(p, mul(f, reach)), add(add(p, mul(f, reach)), back), add(add(p, mul(f, -reach)), back)];

  // Shadow and wash line on the water along the face.
  ctx.save();
  const a = S(p), b = S(add(p, mul(n, 2.2)));
  const sg = ctx.createLinearGradient(a.x, a.y, b.x, b.y);
  sg.addColorStop(0, "rgba(2,12,22,0.55)");
  sg.addColorStop(1, "rgba(2,12,22,0)");
  ctx.fillStyle = sg;
  polyPath(ctx, [add(p, mul(f, -reach)), add(p, mul(f, reach)), add(add(p, mul(f, reach)), mul(n, 2.2)), add(add(p, mul(f, -reach)), mul(n, 2.2))], S);
  ctx.fill();
  ctx.strokeStyle = "rgba(235,248,255,0.55)";
  ctx.lineWidth = Math.max(1.2, px(0.12));
  ctx.beginPath();
  for (let i = -60; i <= 60; i++) {
    const q = add(add(p, mul(f, i * 1.5)), mul(n, 0.18 + 0.08 * Math.sin(i * 1.7 + t * 2.2)));
    const s = S(q);
    if (i === -60) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
  }
  ctx.stroke();
  ctx.restore();

  // Structure body.
  ctx.save();
  polyPath(ctx, quad, S);
  ctx.shadowColor = "rgba(0,0,0,0.45)";
  ctx.shadowBlur = 18;
  const timber = st.material === "timber" || ["jetty", "pier", "pontoon"].includes(st.type) && st.material === "unknown";
  ctx.fillStyle = timber ? "#7a5b3e" : st.material === "stone" ? "#8b877b" : st.material === "steel" ? "#5f6872" : "#9c9f99";
  ctx.fill();
  ctx.shadowBlur = 0;
  polyPath(ctx, quad, S);
  ctx.clip();

  const rnd = mulberry32(5);
  if (timber) {
    for (let i = -80; i <= 80; i++) {
      const a1 = S(add(p, mul(f, i * 0.25))), a2 = S(add(add(p, mul(f, i * 0.25)), back));
      ctx.strokeStyle = `rgba(40,25,12,${0.25 + rnd() * 0.2})`;
      ctx.lineWidth = Math.max(0.6, px(0.03));
      ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.stroke();
    }
  } else if (px(1) > 3) {
    // Masonry courses along the face, then plain apron beyond.
    const courses = st.material === "stone" ? 6 : 3;
    for (let row = 0; row < courses; row++) {
      const blockL = st.material === "stone" ? 1.1 : 2.4;
      const offs = row % 2 ? blockL / 2 : 0;
      for (let i = -70; i <= 70; i++) {
        const s0 = i * blockL + offs;
        const pts = [
          add(add(p, mul(f, s0)), mul(n, -row * 0.6)),
          add(add(p, mul(f, s0 + blockL - 0.06)), mul(n, -row * 0.6)),
          add(add(p, mul(f, s0 + blockL - 0.06)), mul(n, -row * 0.6 - 0.54)),
          add(add(p, mul(f, s0)), mul(n, -row * 0.6 - 0.54)),
        ];
        const shade = 0.82 + rnd() * 0.3;
        ctx.fillStyle = st.material === "stone"
          ? `rgb(${Math.round(139 * shade)},${Math.round(135 * shade)},${Math.round(123 * shade)})`
          : `rgb(${Math.round(160 * shade)},${Math.round(163 * shade)},${Math.round(157 * shade)})`;
        polyPath(ctx, pts, S);
        ctx.fill();
      }
    }
  }
  if (!timber && px(1) > 2) {
    // Apron behind the face: slab joints and weathering.
    const start = st.material === "stone" ? 3.6 : 1.8;
    ctx.strokeStyle = "rgba(40,40,36,0.16)";
    ctx.lineWidth = Math.max(0.6, px(0.04));
    for (let i = -30; i <= 30; i++) {
      const a1 = S(add(add(p, mul(f, i * 4)), mul(n, -start))), a2 = S(add(add(p, mul(f, i * 4)), mul(n, -60)));
      ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.stroke();
    }
    for (let d = start; d <= 60; d += 4) {
      const a1 = S(add(add(p, mul(f, -120)), mul(n, -d))), a2 = S(add(add(p, mul(f, 120)), mul(n, -d)));
      ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a2.x, a2.y); ctx.stroke();
    }
    const stains = mulberry32(31);
    for (let i = 0; i < 40; i++) {
      const c = S(add(add(p, mul(f, (stains() - 0.5) * 120)), mul(n, -(start + 1 + stains() * 40))));
      const r = px(1.5 + stains() * 4);
      const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, r);
      g.addColorStop(0, `rgba(55,52,45,${0.04 + stains() * 0.07})`);
      g.addColorStop(1, "rgba(55,52,45,0)");
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(c.x, c.y, r, 0, Math.PI * 2); ctx.fill();
    }
  }
  // Coping edge and safety line.
  const e1 = S(add(p, mul(f, -reach))), e2 = S(add(p, mul(f, reach)));
  ctx.strokeStyle = "rgba(230,230,222,0.9)";
  ctx.lineWidth = Math.max(2, px(0.25));
  ctx.beginPath(); ctx.moveTo(e1.x, e1.y); ctx.lineTo(e2.x, e2.y); ctx.stroke();
  const y1 = S(add(add(p, mul(f, -reach)), mul(n, -0.55))), y2 = S(add(add(p, mul(f, reach)), mul(n, -0.55)));
  ctx.strokeStyle = "rgba(234,179,8,0.85)";
  ctx.lineWidth = Math.max(1, px(0.1));
  ctx.beginPath(); ctx.moveTo(y1.x, y1.y); ctx.lineTo(y2.x, y2.y); ctx.stroke();
  ctx.restore();

  // Fenders on the face and bollards on the apron.
  ctx.save();
  for (let i = -12; i <= 12; i++) {
    const c = S(add(add(p, mul(f, i * 6 + 3)), mul(n, 0.22)));
    const along = S(add(add(p, mul(f, i * 6 + 3.9)), mul(n, 0.22)));
    ctx.strokeStyle = "#1b1d20";
    ctx.lineWidth = Math.max(3, px(0.42));
    ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(c.x, c.y); ctx.lineTo(along.x, along.y); ctx.stroke();
    if (i % 2 === 0) {
      const bp = S(add(add(p, mul(f, i * 6)), mul(n, -1.4)));
      ctx.fillStyle = "#2a2d31";
      ctx.beginPath(); ctx.arc(bp.x, bp.y, Math.max(2.5, px(0.28)), 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.18)";
      ctx.beginPath(); ctx.arc(bp.x - px(0.06), bp.y - px(0.06), Math.max(1, px(0.1)), 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
  const lp = S(add(add(p, mul(f, tl.own.L * 0.9)), mul(n, -3)));
  pill(ctx, lp.x, lp.y, st.label, "rgba(30,32,36,0.78)", "#f1f5f9", 11);
}

function drawCurrent(ctx: Ctx, tl: MarineTimeline, w: number, h: number, t: number) {
  const d = tl.current!.toward;
  const ang = Math.atan2(-d.y, d.x);
  ctx.save();
  ctx.strokeStyle = "rgba(186,230,253,0.35)";
  ctx.lineWidth = 1.5;
  const rnd = mulberry32(3);
  for (let i = 0; i < 26; i++) {
    const x0 = rnd() * w, y0 = rnd() * h;
    const k = ((t * 0.08 + rnd()) % 1) * 60;
    const x = x0 + Math.cos(ang) * k, y = y0 + Math.sin(ang) * k;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(ang) * 22, y + Math.sin(ang) * 22);
    ctx.lineTo(x + Math.cos(ang) * 22 - Math.cos(ang - 0.5) * 6, y + Math.sin(ang) * 22 - Math.sin(ang - 0.5) * 6);
    ctx.stroke();
  }
  ctx.restore();
}

function sternPoints(body: Body, s: VesselState): Vec[] {
  const back = rotLocal(V(-body.L * 0.48, 0), s.ang);
  if (body.hull === "catamaran") {
    return [-1, 1].map((k) => add(s.pos, rotLocal(V(-body.L * 0.48, k * (body.B / 2 - body.B * 0.14)), s.ang)));
  }
  return [add(s.pos, back)];
}

// Wake: a soft turbulent trail straight behind each stern, plus the two
// Kelvin arms (about 19.5° either side) a displacement hull leaves behind.
const KELVIN = Math.tan(19.5 * Math.PI / 180);

function drawWake(ctx: Ctx, body: Body, tl: MarineTimeline, t: number, S: (p: Vec) => Vec, px: (m: number) => number) {
  const steps = 60, dt = 0.16;
  const samples: { s: VesselState; age: number; travelled: number }[] = [];
  let travelled = 0;
  let prev: Vec | null = null;
  for (let k = 0; k <= steps; k++) {
    const tp = t - k * dt;
    if (tp < tl.tStart) break;
    const s = body.state(tp);
    if (prev) travelled += Math.hypot(s.pos.x - prev.x, s.pos.y - prev.y);
    prev = s.pos;
    if (s.speedKn < 0.3 && k > 0) continue;
    samples.push({ s, age: k / steps, travelled });
  }
  if (samples.length < 3) return;
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const sterns = samples.map((x) => sternPoints(body, x.s));
  for (let j = 0; j < sterns[0].length; j++) {
    for (let k = 1; k < samples.length; k++) {
      const a = S(sterns[k - 1][j]), b = S(sterns[k][j]);
      const age = samples[k].age;
      ctx.strokeStyle = `rgba(232,246,255,${0.2 * (1 - age) ** 1.6})`;
      ctx.lineWidth = Math.max(1.5, px(0.22 + age * body.B * 0.3));
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }
  }
  const arms = samples.filter((x) => x.age < 0.6 && x.s.speedKn >= 0.3);
  for (const side of arms.length > 2 ? [-1, 1] : []) {
    ctx.beginPath();
    arms.forEach((x, k) => {
      const spread = body.B * 0.45 + x.travelled * KELVIN;
      const centre = add(x.s.pos, rotLocal(V(-body.L * 0.45, 0), x.s.ang));
      const p = S(add(centre, rotLocal(V(0, side * spread), x.s.ang)));
      if (k === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    });
    const grad = ctx.createLinearGradient(S(arms[0].s.pos).x, S(arms[0].s.pos).y,
      S(arms[arms.length - 1].s.pos).x, S(arms[arms.length - 1].s.pos).y);
    grad.addColorStop(0, "rgba(225,242,255,0.24)");
    grad.addColorStop(1, "rgba(225,242,255,0)");
    ctx.strokeStyle = grad;
    ctx.lineWidth = Math.max(1.2, px(0.12));
    ctx.stroke();
  }
  ctx.restore();
}

function hullPath(ctx: Ctx, L: number, B: number) {
  ctx.beginPath();
  ctx.moveTo(L / 2, 0);
  ctx.quadraticCurveTo(L * 0.32, B * 0.5, L * 0.05, B / 2);
  ctx.lineTo(-L / 2, B * 0.44);
  ctx.lineTo(-L / 2, -B * 0.44);
  ctx.lineTo(L * 0.05, -B / 2);
  ctx.quadraticCurveTo(L * 0.32, -B * 0.5, L / 2, 0);
  ctx.closePath();
}

function catHullPath(ctx: Ctx, L: number, hw: number, cy: number) {
  ctx.moveTo(L / 2, cy);
  ctx.quadraticCurveTo(L * 0.25, cy + hw / 2, -L * 0.1, cy + hw / 2);
  ctx.lineTo(-L / 2, cy + hw * 0.42);
  ctx.lineTo(-L / 2, cy - hw * 0.42);
  ctx.lineTo(-L * 0.1, cy - hw / 2);
  ctx.quadraticCurveTo(L * 0.25, cy - hw / 2, L / 2, cy);
}

function drawVessel(ctx: Ctx, body: Body & { impactLocal: Vec }, s: VesselState, S: (p: Vec) => Vec, px: (m: number) => number,
                    tl: MarineTimeline, own: boolean, t: number) {
  const { L, B, hull } = body;
  const c = S(s.pos);
  ctx.save();
  ctx.translate(c.x, c.y);
  ctx.rotate(-s.ang);
  const k = px(1);
  ctx.scale(k, -k);
  const listSquash = 1 - Math.min(0.12, (s.list / 90) * 1.2);
  ctx.scale(1, listSquash);

  ctx.shadowColor = "rgba(0,8,16,0.38)";
  ctx.shadowBlur = 16;
  ctx.shadowOffsetX = 3;
  ctx.shadowOffsetY = 4;

  const white = "#f3f6f8", trim = "#c9d3dc";
  if (hull === "catamaran") {
    const hw = B * 0.28;
    const cy = B / 2 - hw / 2;
    ctx.beginPath();
    catHullPath(ctx, L, hw, cy);
    catHullPath(ctx, L, hw, -cy);
    ctx.fillStyle = white;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = trim;
    ctx.lineWidth = 0.06;
    ctx.stroke();
    // bridge deck
    ctx.fillStyle = "#eef2f5";
    ctx.fillRect(-L * 0.46, -cy, L * 0.62, cy * 2);
    ctx.strokeRect(-L * 0.46, -cy, L * 0.62, cy * 2);
    // trampoline net between the bows
    ctx.strokeStyle = "rgba(40,55,70,0.55)";
    ctx.lineWidth = 0.03;
    for (let x = L * 0.17; x < L * 0.42; x += 0.28) {
      ctx.beginPath(); ctx.moveTo(x, -cy); ctx.lineTo(x, cy); ctx.stroke();
    }
    for (let y = -cy; y <= cy; y += 0.28) {
      ctx.beginPath(); ctx.moveTo(L * 0.16, y); ctx.lineTo(L * 0.42, y); ctx.stroke();
    }
    // cabin
    roundRect(ctx, -L * 0.24, -B * 0.27, L * 0.36, B * 0.54, 0.35, "#e2e8ee");
    ctx.fillStyle = "#24384a";
    ctx.fillRect(L * 0.06, -B * 0.24, L * 0.05, B * 0.48);
    // hull lines over the deck, so both hulls still read from above
    ctx.beginPath();
    catHullPath(ctx, L, hw, cy);
    catHullPath(ctx, L, hw, -cy);
    ctx.strokeStyle = "#9fb0bf";
    ctx.lineWidth = 0.07;
    ctx.stroke();
  } else {
    hullPath(ctx, L, B);
    ctx.fillStyle = hull === "dhow" ? "#8a5a32" : hull === "ship" ? "#3e4954" : white;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = hull === "dhow" ? "#5c3a1e" : trim;
    ctx.lineWidth = 0.06;
    ctx.stroke();
    ctx.save();
    ctx.scale(0.86, 0.8);
    hullPath(ctx, L, B);
    ctx.fillStyle = hull === "dhow" ? "#a07047" : hull === "ship" ? "#6b7682" : "#e8edf1";
    ctx.fill();
    ctx.restore();
    if (hull === "dhow") {
      ctx.strokeStyle = "rgba(60,35,15,0.5)";
      ctx.lineWidth = 0.04;
      for (let y = -B * 0.3; y <= B * 0.3; y += B * 0.15) { ctx.beginPath(); ctx.moveTo(-L * 0.45, y); ctx.lineTo(L * 0.35, y * 0.6); ctx.stroke(); }
      ctx.strokeStyle = "#3b2512"; ctx.lineWidth = 0.12;
      ctx.beginPath(); ctx.moveTo(L * 0.35, B * 0.15); ctx.lineTo(-L * 0.4, -B * 0.25); ctx.stroke();
    } else if (hull === "ship") {
      roundRect(ctx, -L * 0.45, -B * 0.32, L * 0.18, B * 0.64, 0.3, "#f1f5f9");
    } else {
      roundRect(ctx, -L * 0.18, -B * 0.3, L * 0.36, B * 0.6, 0.3, "#dde4ea");
      ctx.fillStyle = "#24384a";
      ctx.fillRect(L * 0.1, -B * 0.26, L * 0.06, B * 0.52);
      if (hull === "sail") {
        ctx.fillStyle = "#94a3b8";
        ctx.beginPath(); ctx.arc(L * 0.12, 0, 0.12, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#94a3b8"; ctx.lineWidth = 0.08;
        ctx.beginPath(); ctx.moveTo(L * 0.12, 0); ctx.lineTo(-L * 0.3, 0); ctx.stroke();
      }
    }
  }

  // Water ingress at the damaged end once contact has happened.
  if (own && s.flood > 0.01) {
    const end = body.impactLocal.x >= 0 ? 1 : -1;
    const g = ctx.createLinearGradient(end * L / 2, 0, end * L * 0.05, 0);
    g.addColorStop(0, `rgba(30,120,210,${0.55 * s.flood})`);
    g.addColorStop(1, "rgba(30,120,210,0)");
    ctx.fillStyle = g;
    ctx.fillRect(-L / 2, -B / 2, L, B);
  }

  // Navigation lights at night/dusk.
  if (tl.night + tl.dusk > 0) {
    const glow = (x: number, y: number, col: string) => {
      const gr = ctx.createRadialGradient(x, y, 0, x, y, 1.6);
      gr.addColorStop(0, col); gr.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, 1.6, 0, Math.PI * 2); ctx.fill();
    };
    glow(L * 0.3, B / 2, "rgba(255,60,60,0.9)");
    glow(L * 0.3, -B / 2, "rgba(60,255,120,0.9)");
    glow(-L * 0.48, 0, "rgba(255,255,240,0.8)");
  }
  ctx.restore();

  // Damage marker after contact.
  if (own && t >= 0) {
    const ip = S(add(s.pos, rotLocal(body.impactLocal, s.ang)));
    const pulse = 0.5 + 0.5 * Math.sin(t * 5);
    ctx.save();
    ctx.strokeStyle = `rgba(248,113,113,${0.55 + 0.4 * pulse})`;
    ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.arc(ip.x, ip.y, Math.max(9, px(0.7)) + pulse * 4, 0, Math.PI * 2); ctx.stroke();
    ctx.fillStyle = "rgba(239,68,68,0.35)";
    ctx.beginPath(); ctx.arc(ip.x, ip.y, Math.max(6, px(0.45)), 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }
}

function drawContactEffects(ctx: Ctx, tl: MarineTimeline, t: number, S: (p: Vec) => Vec, px: (m: number) => number) {
  if (t < 0 || t > 4) return;
  const p = tl.contactPoint;
  const c = S(p);
  ctx.save();
  for (let i = 0; i < 4; i++) {
    const tau = t - i * 0.45;
    if (tau <= 0 || tau > 3) continue;
    ctx.strokeStyle = `rgba(230,246,255,${0.5 * (1 - tau / 3)})`;
    ctx.lineWidth = 1.6;
    ctx.beginPath(); ctx.arc(c.x, c.y, px(0.5 + tau * 2.4), 0, Math.PI * 2); ctx.stroke();
  }
  if (t < 1.6) {
    const away = tl.structure ? tl.structure.n : dir(tl.own.state(0).ang + Math.PI);
    const base = Math.atan2(away.y, away.x);
    const rnd = mulberry32(19);
    const sand = tl.kind === "grounding";
    for (let i = 0; i < 46; i++) {
      const a = base + (rnd() - 0.5) * 2.6, sp = 1.2 + rnd() * 3.2, life = 0.6 + rnd() * 0.9;
      if (t > life) continue;
      const d = sp * t - 1.6 * t * t * 0.5;
      const q = S(add(p, mul(dir(a), Math.max(0, d))));
      ctx.fillStyle = sand ? `rgba(196,170,120,${0.75 * (1 - t / life)})` : `rgba(240,250,255,${0.85 * (1 - t / life)})`;
      ctx.beginPath(); ctx.arc(q.x, q.y, Math.max(1.2, px(0.08 + rnd() * 0.12)), 0, Math.PI * 2); ctx.fill();
    }
    const flash = Math.max(0, 1 - t / 0.35);
    if (flash > 0) {
      const gr = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, px(3));
      gr.addColorStop(0, `rgba(255,255,255,${0.55 * flash})`);
      gr.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = gr;
      ctx.beginPath(); ctx.arc(c.x, c.y, px(3), 0, Math.PI * 2); ctx.fill();
    }
  }
  ctx.restore();
}

function drawLabels(ctx: Ctx, tl: MarineTimeline, t: number, S: (p: Vec) => Vec, px: (m: number) => number) {
  const s = tl.own.state(t);
  const c = S(s.pos);
  const off = Math.max(28, px(tl.own.B * 0.9));
  pill(ctx, c.x, c.y - off, `${tl.own.label} · ${tl.own.L} m`, "rgba(255,255,255,0.94)", "#0f172a", 11, true);
  if (t < 0 && s.speedKn > 0) {
    // velocity vector from the bow
    const bow = add(s.pos, rotLocal(V(tl.own.L / 2, 0), s.ang));
    const tip = add(bow, mul(dir(s.ang), Math.max(tl.own.L * 0.35, s.speedKn * 1.1)));
    const a = S(bow), b = S(tip);
    ctx.save();
    ctx.strokeStyle = "rgba(253,224,71,0.95)";
    ctx.fillStyle = "rgba(253,224,71,0.95)";
    ctx.lineWidth = 2.2;
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - 9 * Math.cos(ang - 0.4), b.y - 9 * Math.sin(ang - 0.4));
    ctx.lineTo(b.x - 9 * Math.cos(ang + 0.4), b.y - 9 * Math.sin(ang + 0.4));
    ctx.closePath(); ctx.fill();
    ctx.restore();
    pill(ctx, b.x + 6 * Math.cos(ang), b.y + 6 * Math.sin(ang) - 12, `${s.speedKn.toFixed(1)} kn`, "rgba(20,20,10,0.75)", "#fde047", 10);
  }
  if (t >= 0.4) {
    const ip = S(add(s.pos, rotLocal(tl.own.impactLocal, s.ang)));
    const h = tl.damage.height.replace("_", " ");
    pill(ctx, ip.x, ip.y + Math.max(26, px(1.4)), `${cap(tl.damage.area)} · ${h}`, "rgba(127,29,29,0.88)", "#fee2e2", 10);
  }
  if (tl.other) {
    const o = tl.other.state(t);
    const oc = S(o.pos);
    pill(ctx, oc.x, oc.y - Math.max(26, px(tl.other.B * 0.9)), `${tl.other.label} · ${o.speedKn.toFixed(1)} kn`, "rgba(255,255,255,0.9)", "#7f1d1d", 10, true);
  }
}

function drawWind(ctx: Ctx, tl: MarineTimeline, w: number, h: number, t: number) {
  const wd = tl.wind!;
  const ramp = smooth((t - wd.t0) / 1.2) * (1 - smooth((t - wd.t1) / 1.5));
  if (ramp <= 0.01) return;
  const ang = Math.atan2(-wd.toward.y, wd.toward.x);
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const span = w + h;
  ctx.save();
  // Cat's paws: darker, ruffled patches the gust drags across the surface.
  const rnd = mulberry32(23);
  for (let i = 0; i < 9; i++) {
    const lateral = (rnd() - 0.5) * span;
    const along = ((t * (120 + rnd() * 60) + rnd() * span) % (span * 1.4)) - span * 0.7;
    const cx = w / 2 + ca * along - sa * lateral, cy = h / 2 + sa * along + ca * lateral;
    const rx = (90 + rnd() * 140) * (0.7 + wd.strength * 0.5), ry = rx * (0.35 + rnd() * 0.2);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(ang);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    g.addColorStop(0, `rgba(2,16,30,${0.5 * ramp * wd.strength})`);
    g.addColorStop(1, "rgba(2,18,32,0)");
    ctx.scale(1, ry / rx);
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(0, 0, rx, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = `rgba(200,228,245,${0.26 * ramp * wd.strength})`;
    ctx.lineWidth = 1.2;
    for (let r = 0; r < 14; r++) {
      const x = (rnd() - 0.5) * rx * 1.4, y = (rnd() - 0.5) * rx * 1.2;
      ctx.beginPath(); ctx.moveTo(x - 7, y); ctx.quadraticCurveTo(x, y - 4, x + 7, y); ctx.stroke();
    }
    ctx.restore();
  }
  // A few long, faint streaks for direction.
  for (let i = 0; i < 18; i++) {
    const lateral = (rnd() - 0.5) * span;
    const along = ((t * (260 + rnd() * 120) + rnd() * span) % (span * 1.4)) - span * 0.7;
    const x = w / 2 + ca * along - sa * lateral, y = h / 2 + sa * along + ca * lateral;
    const len = 70 + rnd() * 90;
    const g = ctx.createLinearGradient(x, y, x + ca * len, y + sa * len);
    g.addColorStop(0, "rgba(255,255,255,0)");
    g.addColorStop(1, `rgba(235,246,255,${0.22 * ramp * wd.strength})`);
    ctx.strokeStyle = g;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + ca * len, y + sa * len); ctx.stroke();
  }
  ctx.restore();
}

function drawAtmosphere(ctx: Ctx, tl: MarineTimeline, w: number, h: number, S: (p: Vec) => Vec, t: number) {
  if (tl.dusk) {
    ctx.fillStyle = "rgba(120,60,30,0.18)";
    ctx.fillRect(0, 0, w, h);
  }
  if (tl.night) {
    const c = S(tl.own.state(t).pos);
    const g = ctx.createRadialGradient(c.x, c.y, 40, c.x, c.y, Math.max(w, h) * 0.7);
    g.addColorStop(0, "rgba(2,6,18,0.35)");
    g.addColorStop(1, "rgba(2,6,18,0.78)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }
  if (tl.fog) {
    const c = S(tl.own.state(t).pos);
    const g = ctx.createRadialGradient(c.x, c.y, 60, c.x, c.y, Math.max(w, h) * 0.6);
    g.addColorStop(0, `rgba(200,210,220,${tl.fog * 0.25})`);
    g.addColorStop(1, `rgba(200,210,220,${tl.fog})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }
}

function drawScaleBar(ctx: Ctx, w: number, h: number, cam: MarineCamera) {
  const target = 110 / cam.scale;
  const nice = [1, 2, 5, 10, 20, 50, 100, 200].find((x) => x >= target * 0.6) || 200;
  const len = nice * cam.scale;
  const x = w - 24 - len, y = h - 22;
  ctx.save();
  ctx.fillStyle = "rgba(4,14,26,0.55)";
  roundRectScreen(ctx, x - 10, y - 20, len + 20, 30, 8);
  ctx.strokeStyle = "rgba(255,255,255,0.85)";
  ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x, y - 4); ctx.lineTo(x, y); ctx.lineTo(x + len, y); ctx.lineTo(x + len, y - 4); ctx.stroke();
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.font = `600 10px ${FONT}`;
  ctx.textAlign = "center";
  ctx.fillText(`${nice} m`, x + len / 2, y - 7);
  ctx.restore();
}

// ── small drawing helpers ──────────────────────────────────────────────
function cap(s: string) { return s ? s[0].toUpperCase() + s.slice(1) : s; }

function roundRect(ctx: Ctx, x: number, y: number, w: number, h: number, r: number, fill: string) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = fill;
  ctx.fill();
}

export function roundRectScreen(ctx: Ctx, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fill();
}

export function pill(ctx: Ctx, x: number, y: number, text: string, bg: string, fg: string, size = 10, bold = false) {
  ctx.save();
  ctx.font = `${bold ? 700 : 600} ${size}px ${FONT}`;
  const tw = ctx.measureText(text).width;
  ctx.fillStyle = bg;
  ctx.shadowColor = "rgba(0,0,0,0.25)";
  ctx.shadowBlur = 6;
  ctx.beginPath();
  ctx.roundRect(x - tw / 2 - 8, y - size / 2 - 5, tw + 16, size + 10, (size + 10) / 2);
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.fillStyle = fg;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 0.5);
  ctx.restore();
}
