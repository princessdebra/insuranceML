import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PhysicsReconstruction, ScenarioBasis } from "./types";
import {
  buildMarineTimeline, cameraFor, drawMarineFrame, MarineCamera, MarineCameraMode, MarineTimeline, Phase,
} from "./marineScene";

// Interactive Marine Hull reconstruction: the incident replayed from the
// physics result and the scene script, with captions that say which parts
// the claimant stated and which are reconstructed.

const PHASE_STYLE: Record<Phase, { label: string; bar: string; chip: string }> = {
  approach: { label: "Approach", bar: "bg-sky-500/60", chip: "bg-sky-500/20 text-sky-100 border-sky-400/40" },
  cause: { label: "What went wrong", bar: "bg-amber-400/70", chip: "bg-amber-500/20 text-amber-100 border-amber-400/40" },
  contact: { label: "Contact", bar: "bg-red-500/80", chip: "bg-red-500/25 text-red-100 border-red-400/50" },
  aftermath: { label: "Aftermath", bar: "bg-slate-400/60", chip: "bg-slate-500/25 text-slate-100 border-slate-400/40" },
};

const BASIS_STYLE: Record<ScenarioBasis, { label: string; className: string }> = {
  stated: { label: "Stated by claimant", className: "bg-emerald-500/20 text-emerald-100 border-emerald-400/40" },
  photo: { label: "Seen in photo", className: "bg-violet-500/20 text-violet-100 border-violet-400/40" },
  inferred: { label: "Reconstructed", className: "bg-amber-500/20 text-amber-100 border-amber-400/40" },
};

const STRUCTURE_LABEL: Record<string, string> = {
  quay_wall: "quay wall", jetty: "jetty", pier: "pier", breakwater: "breakwater", piling: "piling", pontoon: "pontoon", buoy: "buoy",
};

export default function MarineReconstructionViewer({ physics }: { physics: PhysicsReconstruction }) {
  const tl = useMemo(
    () => buildMarineTimeline(physics.scene, physics.scenario, physics.vessel_profile),
    [physics.scene, physics.scenario, physics.vessel_profile],
  );
  if (!tl) return null;
  return <Viewer tl={tl} physics={physics} />;
}

function Viewer({ tl, physics }: { tl: MarineTimeline; physics: PhysicsReconstruction }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ w: 960, h: 540 });
  const [t, setT] = useState(tl.tStart);
  const [playing, setPlaying] = useState(false);
  const [started, setStarted] = useState(false);
  const [mult, setMult] = useState(1);
  const [mode, setMode] = useState<MarineCameraMode | "free">("follow");
  const tRef = useRef(tl.tStart);
  const camRef = useRef<MarineCamera | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    tRef.current = tl.tStart;
    setT(tl.tStart);
    camRef.current = null;
  }, [tl]);

  // Render loop: advances time while playing, eases the camera towards the
  // active preset, and redraws every frame.
  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const loop = (now: number) => {
      const dtReal = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (playing) {
        const next = Math.min(tl.tEnd, tRef.current + dtReal * tl.playbackRate * mult * (tRef.current >= -0.2 && tRef.current < 1.5 ? 0.35 : 1));
        tRef.current = next;
        setT(next);
        if (next >= tl.tEnd) setPlaying(false);
      }
      const canvas = canvasRef.current;
      if (canvas) {
        const dpr = window.devicePixelRatio || 1;
        const w = size.w, h = size.h;
        if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
        const ctx = canvas.getContext("2d");
        if (ctx) {
          if (mode !== "free") {
            const target = cameraFor(mode, tl, tRef.current, w, h);
            const cur = camRef.current;
            camRef.current = cur
              ? { cx: cur.cx + (target.cx - cur.cx) * 0.1, cy: cur.cy + (target.cy - cur.cy) * 0.1, scale: cur.scale * Math.pow(target.scale / cur.scale, 0.1) }
              : target;
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          drawMarineFrame(ctx, w, h, tl, tRef.current, camRef.current!);
        }
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [playing, mult, mode, size, tl]);

  const play = () => {
    if (tRef.current >= tl.tEnd) { tRef.current = tl.tStart; setT(tl.tStart); }
    setStarted(true);
    setPlaying(true);
  };
  const seek = (v: number) => { tRef.current = v; setT(v); setStarted(true); };
  const replay = () => { seek(tl.tStart); if (mode === "free") setMode("follow"); setPlaying(true); };

  const onWheel = useCallback((e: React.WheelEvent) => {
    if (!camRef.current) return;
    setMode("free");
    camRef.current = { ...camRef.current, scale: camRef.current.scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12) };
  }, []);
  const onDown = (e: React.PointerEvent) => { drag.current = { x: e.clientX, y: e.clientY }; (e.target as HTMLElement).setPointerCapture(e.pointerId); };
  const onMove = (e: React.PointerEvent) => {
    if (!drag.current || !camRef.current) return;
    const dx = e.clientX - drag.current.x, dy = e.clientY - drag.current.y;
    if (Math.abs(dx) + Math.abs(dy) < 2) return;
    setMode("free");
    drag.current = { x: e.clientX, y: e.clientY };
    camRef.current = { ...camRef.current, cx: camRef.current.cx - dx / camRef.current.scale, cy: camRef.current.cy + dy / camRef.current.scale };
  };
  const onUp = () => { drag.current = null; };

  const phase = tl.phaseAt(t);
  const own = tl.own.state(t);
  const heading = ((90 - (own.ang * 180) / Math.PI) % 360 + 360) % 360;
  // A caption stays up until the next one replaces it (capped, so a long
  // quiet stretch doesn't hold stale text forever).
  const event = [...tl.events].reverse().find((e) => e.t <= t + 0.05 && t - e.t < 14);
  const windVisible = tl.wind && t > tl.wind.t0 - 0.5 && t < tl.wind.t1 + 1;
  const scenario = physics.scenario!;
  const structure = scenario.structure?.type && scenario.structure.type !== "none" ? STRUCTURE_LABEL[scenario.structure.type] : null;
  const title = tl.kind === "contact" ? `Contact with ${scenario.structure.material !== "unknown" ? scenario.structure.material + " " : ""}${structure || "structure"}`
    : tl.kind === "grounding" ? "Grounding" : "Collision between vessels";
  const span = tl.tEnd - tl.tStart;
  const pct = (x: number) => `${((x - tl.tStart) / span) * 100}%`;

  return (
    <div className="rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 shadow-xl">
      <div
        ref={wrapRef}
        className="relative h-[380px] sm:h-[480px] xl:h-[560px] cursor-grab active:cursor-grabbing select-none"
        onWheel={onWheel}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
      >
        <canvas ref={canvasRef} className="absolute inset-0 w-full h-full" />

        {/* top-left: title, phase, clock */}
        <div className="absolute top-3 left-3 flex flex-col gap-2 pointer-events-none">
          <div className="rounded-xl bg-slate-950/70 backdrop-blur px-3 py-2 border border-white/10">
            <p className="text-[9px] font-black uppercase tracking-[0.18em] text-slate-400">Marine reconstruction</p>
            <p className="text-sm font-bold text-white leading-tight">{title}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-1 rounded-full border ${PHASE_STYLE[phase].chip}`}>{PHASE_STYLE[phase].label}</span>
            <span className="text-[11px] font-mono font-bold text-white/90 bg-slate-950/60 rounded-full px-2 py-1 border border-white/10">
              {t < 0 ? `T−${Math.abs(t).toFixed(1)} s` : `T+${t.toFixed(1)} s`}
            </span>
          </div>
          <div className="rounded-xl bg-slate-950/60 backdrop-blur px-3 py-2 border border-white/10 grid grid-cols-2 gap-x-4 gap-y-0.5">
            <span className="text-[9px] uppercase font-bold text-slate-400">Speed</span>
            <span className="text-[9px] uppercase font-bold text-slate-400">Heading</span>
            <span className="text-sm font-black text-white tabular-nums">{own.speedKn.toFixed(1)} kn</span>
            <span className="text-sm font-black text-white tabular-nums">{Math.round(heading)}°</span>
          </div>
        </div>

        {/* top-right: compass + wind */}
        <div className="absolute top-3 right-3 flex flex-col items-end gap-2 pointer-events-none">
          <Compass heading={heading} windToward={windVisible && tl.wind ? tl.wind.toward : null} />
          {windVisible && tl.wind && (
            <span className="text-[10px] font-bold text-sky-100 bg-slate-950/70 border border-sky-400/30 rounded-full px-2 py-1">{tl.wind.label}</span>
          )}
        </div>

        {/* caption */}
        {event && started && (
          <div className="absolute bottom-5 inset-x-0 flex justify-center pointer-events-none px-4 sm:pl-[260px] sm:pr-6">
            <div key={event.caption} className="max-w-xl rounded-xl bg-slate-950/80 backdrop-blur px-4 py-2.5 border border-white/10 text-center shadow-lg animate-in fade-in slide-in-from-bottom-2 duration-500">
              <p className="text-sm sm:text-base font-semibold text-white leading-snug">{event.caption}</p>
              <span className={`inline-block mt-1.5 text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full border ${BASIS_STYLE[event.basis].className}`}>
                {BASIS_STYLE[event.basis].label}
              </span>
            </div>
          </div>
        )}

        {/* damage-height inset */}
        <div className="absolute bottom-3 left-3 hidden sm:block pointer-events-none">
          <ElevationInset tl={tl} draft={physics.vessel_profile?.draft_m ?? 1} highlight={t >= 0} />
        </div>

        {!started && (
          <button
            type="button"
            onClick={play}
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-gradient-to-t from-slate-950/80 via-slate-950/30 to-slate-950/10"
          >
            <span className="size-16 rounded-full bg-white/95 text-slate-900 flex items-center justify-center shadow-2xl hover:scale-105 transition-transform">
              <span className="material-symbols-outlined text-[36px]">play_arrow</span>
            </span>
            <span className="text-sm font-bold text-white drop-shadow">Play reconstruction</span>
            <span className="text-[11px] text-slate-200/90 max-w-md text-center px-6">
              {tl.events.length} moments · {(span / tl.playbackRate).toFixed(0)} s · built from the claimant's account, the uploaded photo and the physics model
            </span>
          </button>
        )}
      </div>

      {/* controls */}
      <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 space-y-3">
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => (playing ? setPlaying(false) : play())}
            className="size-9 shrink-0 rounded-full bg-white text-slate-900 flex items-center justify-center hover:brightness-95">
            <span className="material-symbols-outlined text-[22px]">{playing ? "pause" : "play_arrow"}</span>
          </button>
          <button type="button" onClick={replay} title="Replay"
            className="size-9 shrink-0 rounded-full border border-slate-700 text-slate-200 flex items-center justify-center hover:bg-slate-800">
            <span className="material-symbols-outlined text-[20px]">replay</span>
          </button>
          <div className="relative flex-1 h-9">
            <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 h-1.5 rounded-full overflow-hidden flex bg-slate-800">
              <div className={PHASE_STYLE.approach.bar} style={{ width: pct(tl.tCause ?? 0) }} />
              {tl.tCause != null && <div className={PHASE_STYLE.cause.bar} style={{ width: `${(-tl.tCause / span) * 100}%` }} />}
              <div className={PHASE_STYLE.contact.bar} style={{ width: `${(1.5 / span) * 100}%` }} />
              <div className={`${PHASE_STYLE.aftermath.bar} flex-1`} />
            </div>
            {tl.events.map((e, i) => (
              <button key={i} type="button" title={e.caption} onClick={() => seek(e.t)}
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 size-3 rounded-full bg-white border-2 border-slate-900 hover:scale-125 transition-transform"
                style={{ left: pct(e.t) }} />
            ))}
            <input
              type="range" min={tl.tStart} max={tl.tEnd} step={0.01} value={t}
              onChange={(e) => { setPlaying(false); seek(Number(e.target.value)); }}
              className="absolute inset-0 w-full opacity-0 cursor-pointer"
              aria-label="Reconstruction timeline"
            />
            <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-5 w-1 rounded-full bg-white shadow pointer-events-none" style={{ left: pct(t) }} />
          </div>
          <div className="hidden sm:flex items-center rounded-full border border-slate-700 overflow-hidden shrink-0">
            {[0.5, 1, 2].map((m) => (
              <button key={m} type="button" onClick={() => setMult(m)}
                className={`px-2.5 py-1 text-[11px] font-bold ${mult === m ? "bg-white text-slate-900" : "text-slate-300 hover:bg-slate-800"}`}>
                {m}×
              </button>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center rounded-full border border-slate-700 overflow-hidden">
            {(["follow", "overview", "impact"] as const).map((m) => (
              <button key={m} type="button" onClick={() => setMode(m)}
                className={`px-3 py-1 text-[11px] font-bold capitalize ${mode === m ? "bg-white text-slate-900" : "text-slate-300 hover:bg-slate-800"}`}>
                {m}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-slate-400">
            Playback {(tl.playbackRate * mult).toFixed(1)}× real time, slowed around contact · drag to pan, scroll to zoom
          </p>
        </div>
        <p className="text-[10px] text-slate-500 leading-relaxed border-t border-slate-800 pt-2">
          Speed, vessel size and impact energy come from the physics model. The sequence is staged from the claimant's account
          {scenario.source === "intake_only" ? " (structured answers only)" : ", the uploaded photo"} and plausible reconstruction, labelled on each caption.
          This is a reconstruction, not a recording.
        </p>
      </div>
    </div>
  );
}

function Compass({ heading, windToward }: { heading: number; windToward: { x: number; y: number } | null }) {
  const windAng = windToward ? (Math.atan2(windToward.x, windToward.y) * 180) / Math.PI : 0;
  return (
    <svg width="74" height="74" viewBox="-37 -37 74 74" className="drop-shadow">
      <circle r="34" fill="rgba(2,6,23,0.7)" stroke="rgba(255,255,255,0.15)" />
      {[0, 90, 180, 270].map((d) => (
        <line key={d} x1="0" y1="-30" x2="0" y2="-25" stroke="rgba(255,255,255,0.5)" strokeWidth="1.5" transform={`rotate(${d})`} />
      ))}
      <text y="-17" textAnchor="middle" fontSize="9" fontWeight="800" fill="#f8fafc">N</text>
      {windToward && (
        <g transform={`rotate(${windAng})`}>
          <line x1="0" y1="24" x2="0" y2="-6" stroke="#7dd3fc" strokeWidth="2" strokeDasharray="3 2" />
          <path d="M0,-12 L4,-4 L-4,-4 Z" fill="#7dd3fc" />
        </g>
      )}
      <g transform={`rotate(${heading})`}>
        <path d="M0,-22 L5,6 L0,2 L-5,6 Z" fill="#fde047" stroke="#0f172a" strokeWidth="0.8" />
      </g>
    </svg>
  );
}

// Side view: where on the hull the damage sits relative to the waterline.
function ElevationInset({ tl, draft, highlight }: { tl: MarineTimeline; draft: number; highlight: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const dpr = window.devicePixelRatio || 1;
    const W = 230, H = 104;
    c.width = W * dpr; c.height = H * dpr;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const wl = 52;
    const sky = g.createLinearGradient(0, 0, 0, wl);
    sky.addColorStop(0, "rgba(30,41,59,0.95)"); sky.addColorStop(1, "rgba(51,65,85,0.95)");
    g.fillStyle = sky; g.fillRect(0, 0, W, wl);
    const sea = g.createLinearGradient(0, wl, 0, H);
    sea.addColorStop(0, "rgba(14,82,110,0.95)"); sea.addColorStop(1, "rgba(7,40,60,0.98)");
    g.fillStyle = sea; g.fillRect(0, wl, W, H - wl);

    const bowRight = tl.own.impactLocal.x >= 0;
    const x0 = 22, x1 = 160;
    const free = 15, dr = Math.min(30, Math.max(10, draft * 18));
    g.save();
    g.beginPath();
    g.moveTo(x0, wl - free);
    g.lineTo(x1, wl - free - 4);
    g.lineTo(x1 + 14, wl - free - 6);
    g.quadraticCurveTo(x1 + 4, wl + dr * 0.4, x1 - 26, wl + dr);
    g.lineTo(x0 + 10, wl + dr * 0.85);
    g.lineTo(x0, wl - 2);
    g.closePath();
    g.fillStyle = "#e5ebf0"; g.fill();
    g.strokeStyle = "#94a3b8"; g.lineWidth = 1; g.stroke();
    g.fillStyle = "#cbd5e1";
    g.fillRect(x0 + 28, wl - free - 14, 62, 10);
    g.fillStyle = "#1e293b";
    g.fillRect(x0 + 74, wl - free - 12, 12, 6);
    g.restore();

    // what the vessel met
    const sx = W - 34;
    if (tl.kind === "contact") {
      g.fillStyle = "#8b877b"; g.fillRect(sx + 6, 8, 28, H - 8);
      g.strokeStyle = "rgba(40,38,32,0.45)"; g.lineWidth = 0.8;
      for (let y = 12; y < H; y += 8) { g.beginPath(); g.moveTo(sx + 6, y); g.lineTo(W, y); g.stroke(); }
      g.fillStyle = "#1f2937"; g.fillRect(sx + 2, wl - 14, 5, 20);
    } else if (tl.kind === "grounding") {
      g.fillStyle = "#b9a477";
      g.beginPath(); g.moveTo(W * 0.45, H); g.quadraticCurveTo(W * 0.75, wl + dr + 6, W, wl + dr - 2); g.lineTo(W, H); g.closePath(); g.fill();
    } else {
      g.fillStyle = "#7f1d1d"; g.fillRect(sx + 4, wl - 18, 30, 30);
    }

    // damage marker
    const height = tl.damage.height;
    const dy = height === "above_waterline" ? -9 : height === "below_waterline" ? dr * 0.55 : 0;
    const mx = bowRight ? x1 + 10 : x0 + 2;
    if (highlight) {
      const r = g.createRadialGradient(mx, wl + dy, 0, mx, wl + dy, 14);
      r.addColorStop(0, "rgba(239,68,68,0.95)"); r.addColorStop(1, "rgba(239,68,68,0)");
      g.fillStyle = r; g.beginPath(); g.arc(mx, wl + dy, 14, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = "rgba(255,255,255,0.75)"; g.setLineDash([3, 3]);
    g.beginPath(); g.moveTo(0, wl); g.lineTo(W, wl); g.stroke(); g.setLineDash([]);
    g.font = "700 8px ui-sans-serif, system-ui"; g.fillStyle = "rgba(226,232,240,0.9)";
    g.fillText("WATERLINE", 6, wl - 3);
    g.fillText(`DRAFT ${draft} m`, 6, H - 5);
  }, [tl, draft, highlight]);
  return (
    <div className="rounded-xl overflow-hidden border border-white/10 bg-slate-950/70 backdrop-blur">
      <canvas ref={ref} style={{ width: 230, height: 104 }} />
      <p className="px-2 py-1 text-[9px] font-bold uppercase tracking-wider text-slate-300">
        Damage · {tl.damage.area} · {tl.damage.height.replace("_", " ")}
      </p>
    </div>
  );
}
