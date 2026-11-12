import { useState } from "react";
import { MarineCheck, MarineFigure, PhysicsReconstruction } from "./types";
import MarineReconstructionViewer from "./MarineReconstructionViewer";
import SpeedVerificationPanel from "./SpeedVerificationPanel";
import CalculationModal, { CalculationDetail } from "./CalculationModal";
import { AuthVideo } from "@/components/AuthMedia";
import { openProtectedFile } from "@/lib/protectedFiles";
import { simulationVideoPath } from "@/lib/api";

// Marine Hull report: what happened (the reconstruction), the numbers that
// matter, and every check the physics ran -- each figure labelled with how
// much weight it can bear.

const VERDICT: Record<string, { label: string; tone: string; bar: string }> = {
  CONSISTENT: { label: "Consistent with the account", tone: "text-emerald-700 bg-emerald-50 border-emerald-200", bar: "bg-emerald-500" },
  SUSPICIOUS: { label: "Requires review", tone: "text-amber-800 bg-amber-50 border-amber-200", bar: "bg-amber-500" },
  INCONSISTENT: { label: "Requires investigation", tone: "text-red-800 bg-red-50 border-red-200", bar: "bg-red-500" },
};

const INCIDENT_TITLE: Record<string, string> = {
  marine_hull_contact_v1: "Contact with a fixed structure",
  marine_hull_grounding_v1: "Grounding",
  marine_hull_collision_v1: "Collision",
  marine_hull_weather_mechanical_v1: "Weather or machinery loss",
};

const BASIS: Record<MarineFigure["basis"], { label: string; className: string }> = {
  measured: { label: "Measured", className: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  stated: { label: "Claimant stated", className: "bg-sky-50 text-sky-700 border-sky-200" },
  calculated: { label: "Calculated", className: "bg-violet-50 text-violet-700 border-violet-200" },
  estimate: { label: "Estimate", className: "bg-amber-50 text-amber-800 border-amber-200" },
  assumption: { label: "Class assumption", className: "bg-slate-100 text-slate-600 border-slate-200" },
};

const CHECK: Record<MarineCheck["status"], { icon: string; className: string; label: string }> = {
  pass: { icon: "check_circle", className: "text-emerald-600", label: "Consistent" },
  flag: { icon: "error", className: "text-red-600", label: "Flagged" },
  info: { icon: "info", className: "text-sky-600", label: "For the reviewer" },
  missing: { icon: "radio_button_unchecked", className: "text-slate-400", label: "Not yet possible" },
};

export default function MarineReconstructionReport({ physics, claimId }: { physics: PhysicsReconstruction; claimId?: string }) {
  const [calc, setCalc] = useState<CalculationDetail | null>(null);
  const [methodOpen, setMethodOpen] = useState(false);
  const verdict = VERDICT[physics.physics_verdict || ""] || { label: physics.physics_verdict || "—", tone: "text-slate-700 bg-slate-50 border-slate-200", bar: "bg-slate-400" };
  const vp = physics.vessel_profile;
  const score = physics.physics_fraud_score ?? 0;
  const checks = physics.checks || [];
  const flags = checks.filter((c) => c.status === "flag");
  const order: MarineCheck["status"][] = ["flag", "missing", "info", "pass"];
  const sortedChecks = [...checks].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const animatable = !!physics.scenario && !!physics.scene && physics.scene.kind !== "none";
  const mass = physics.mass_breakdown;

  return (
    <div className="space-y-4">
      {/* header */}
      <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <div className="p-5 flex flex-col lg:flex-row lg:items-center gap-5 justify-between">
          <div className="min-w-0">
            <p className="text-[10px] font-black uppercase tracking-[0.18em] text-muted-foreground">Marine hull physics reconstruction</p>
            <h3 className="text-xl font-black text-foreground mt-0.5">{INCIDENT_TITLE[physics.pathway || ""] || "Marine incident"}</h3>
            {vp && (
              <p className="text-xs text-muted-foreground mt-1">
                {vp.vessel_class} · {vp.length_overall_m} m LOA · {vp.beam_m} m beam · {vp.draft_m} m draft · {vp.hull_material} hull
              </p>
            )}
          </div>
          <div className="flex items-center gap-5 shrink-0">
            <div className={`rounded-xl border px-4 py-2.5 ${verdict.tone}`}>
              <p className="text-[9px] font-black uppercase tracking-wider opacity-70">Verdict</p>
              <p className="text-sm font-black">{verdict.label}</p>
            </div>
            <div className="w-40">
              <div className="flex items-baseline justify-between">
                <p className="text-[9px] font-black uppercase tracking-wider text-muted-foreground">Fraud signal</p>
                <p className="text-sm font-black tabular-nums text-foreground">{score}<span className="text-muted-foreground text-[10px]">/100</span></p>
              </div>
              <div className="h-1.5 rounded-full bg-muted mt-1 overflow-hidden">
                <div className={`h-full rounded-full ${verdict.bar}`} style={{ width: `${Math.max(3, score)}%` }} />
              </div>
              {physics.confidence != null && (
                <p className="text-[10px] text-muted-foreground mt-1">Model confidence {Math.round(physics.confidence * 100)}%</p>
              )}
            </div>
          </div>
        </div>
        {flags.length > 0 && (
          <div className="px-5 py-3 bg-red-50/60 border-t border-red-100 text-xs text-red-900">
            <span className="font-bold">{flags.length} point{flags.length > 1 ? "s" : ""} to resolve: </span>
            {flags.map((f) => f.label).join(" · ")}
          </div>
        )}
      </div>

      {claimId && physics.simulation_video_path && (
        <div className="rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 shadow-xl">
          <AuthVideo
            key={`${claimId}-marine-video`}
            controls
            preload="metadata"
            className="w-full aspect-video bg-black"
            path={simulationVideoPath(claimId)}
          />
          <div className="px-4 py-2.5 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-3">
            <p className="text-[11px] text-slate-300">Reconstruction video, built from the claimant's account, the uploaded photo and the physics model. Each caption is tagged with its source.</p>
            <a
              href="#"
              onClick={(e) => { e.preventDefault(); openProtectedFile(simulationVideoPath(claimId), { download: `marine_reconstruction_${claimId}.mp4` }); }}
              className="shrink-0 text-[11px] font-bold text-sky-300 hover:text-sky-200 flex items-center gap-1"
            >
              <span className="material-symbols-outlined text-[16px]">download</span>Download
            </a>
          </div>
        </div>
      )}

      {animatable ? (
        <MarineReconstructionViewer physics={physics} />
      ) : (
        <div className="rounded-2xl border border-dashed border-border bg-muted/20 p-6 text-center">
          <span className="material-symbols-outlined text-2xl text-muted-foreground">sailing</span>
          <p className="text-xs font-bold text-foreground mt-1">No motion to reconstruct for this loss type</p>
          <p className="text-[11px] text-muted-foreground mt-1">Weather and machinery losses are checked against the reported conditions and AIS data instead -- see the checks below.</p>
        </div>
      )}

      {/* key figures */}
      {physics.key_figures && physics.key_figures.length > 0 && (
        <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-5 gap-3">
          {physics.key_figures.map((f) => (
            <div key={f.id} className="rounded-2xl border border-border bg-card shadow-sm p-4 flex flex-col">
              <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">{f.label}</p>
              <p className="text-xl font-black text-foreground tabular-nums mt-1 leading-tight">{f.value}</p>
              {f.sub && <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">{f.sub}</p>}
              <span className={`mt-auto pt-2 self-start`}>
                <span className={`inline-block text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full border ${BASIS[f.basis]?.className || ""}`}>
                  {BASIS[f.basis]?.label || f.basis}
                </span>
              </span>
            </div>
          ))}
        </div>
      )}

      {/* checks */}
      {sortedChecks.length > 0 && (
        <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
          <div className="px-5 py-3.5 border-b border-border flex items-center justify-between">
            <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">What the physics checked</p>
            <p className="text-[10px] text-muted-foreground">
              {checks.filter((c) => c.status === "pass").length} consistent · {flags.length} flagged · {checks.filter((c) => c.status === "missing").length} awaiting data
            </p>
          </div>
          <ul className="divide-y divide-border">
            {sortedChecks.map((c) => (
              <li key={c.id} className="px-5 py-3 flex items-start gap-3">
                <span className={`material-symbols-outlined text-[20px] shrink-0 ${CHECK[c.status].className}`}>{CHECK[c.status].icon}</span>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-bold text-foreground">{c.label}</p>
                    <span className={`text-[9px] font-black uppercase tracking-wider ${CHECK[c.status].className}`}>
                      {CHECK[c.status].label}{c.status === "flag" && c.severity ? ` · ${c.severity}` : ""}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed mt-0.5">{c.detail}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <SpeedVerificationPanel physics={physics} compact />

      {/* methodology */}
      <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <button type="button" onClick={() => setMethodOpen((o) => !o)}
          className="w-full px-5 py-3.5 flex items-center justify-between text-[10px] font-black uppercase tracking-widest text-muted-foreground">
          Methodology and assumptions
          <span className="material-symbols-outlined text-[18px] transition-transform" style={{ transform: methodOpen ? "rotate(180deg)" : "none" }}>expand_more</span>
        </button>
        {methodOpen && (
          <div className="px-5 pb-5 space-y-4 text-xs text-foreground/85 leading-relaxed">
            {mass && (
              <div>
                <p className="font-bold text-foreground">Effective mass</p>
                <p>
                  {mass.displacement_kg.toLocaleString()} kg displacement × {mass.added_mass_coefficient} added-mass coefficient = {mass.effective_mass_kg.toLocaleString()} kg.
                  A hull moving through water also has to move the water around it, so the mass used in the energy figures is larger than the vessel's weight.
                  {" "}
                  <button type="button" className="text-violet-600 font-semibold underline decoration-dotted" onClick={() => setCalc({
                    title: "Effective mass",
                    formula: "effective_mass = displacement × added_mass_coefficient",
                    formulaNote: "Class-level figures for this vessel type (vessel_registry.py), not a measurement of this vessel.",
                    steps: [
                      { label: "Vessel class", value: mass.vessel_class },
                      { label: "Displacement", value: `${mass.displacement_kg.toLocaleString()} kg` },
                      { label: "Added-mass coefficient", value: `×${mass.added_mass_coefficient}` },
                    ],
                    resultLabel: "Effective mass",
                    resultValue: `${mass.effective_mass_kg.toLocaleString()} kg`,
                    caveat: "Cross-check against the vessel's tonnage certificate where available.",
                  })}>Details</button>
                </p>
              </div>
            )}
            <div>
              <p className="font-bold text-foreground">Impact energy</p>
              <p>E = ½ × effective mass × speed². The hull-material band (from the vessel class) says what damage that energy normally produces: below the band, cosmetic; inside it, moderate with no breach; above it, a breach is plausible.</p>
            </div>
            {physics.pathway === "marine_hull_contact_v1" && (
              <div>
                <p className="font-bold text-foreground">Impact force</p>
                <p>F = E ÷ stopping distance. The distance the hull and structure give at contact isn't known for any specific claim, so the force is shown as a range across 0.15–0.5 m rather than a single number.</p>
              </div>
            )}
            {physics.scenario && (
              <div>
                <p className="font-bold text-foreground">How the reconstruction is staged</p>
                <p>
                  The sequence comes from the claimant's account{physics.scenario.photo_summary ? ", the uploaded photo" : ""} and the structured intake answers,
                  with each caption marked as stated, seen in the photo, or reconstructed. Speed, vessel size, point of impact and damage height always follow the physics result.
                  {physics.scenario.photo_summary && <> Photo, as described by the vision model: <i>“{physics.scenario.photo_summary}”</i></>}
                </p>
              </div>
            )}
            {physics.physics_explanation && (
              <details className="rounded-xl bg-muted/40 border border-border p-3">
                <summary className="cursor-pointer font-bold text-foreground">Full reconstruction log</summary>
                <pre className="mt-2 whitespace-pre-wrap font-mono text-[11px] text-foreground/80">{physics.physics_explanation}</pre>
              </details>
            )}
            <p className="text-[10px] text-muted-foreground italic">
              The fraud signal is a risk indicator, not proof of fraud -- final decisions remain with the claims team, and the claimant or their surveyor should have the chance to address any flagged point.
            </p>
          </div>
        )}
      </div>

      {calc && <CalculationModal detail={calc} onClose={() => setCalc(null)} />}
    </div>
  );
}
