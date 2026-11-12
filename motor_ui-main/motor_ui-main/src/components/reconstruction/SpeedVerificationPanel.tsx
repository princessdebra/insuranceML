import { useState } from "react";
import { PhysicsReconstruction } from "./types";
import CalculationModal, { CalculationDetail } from "./CalculationModal";

// Marine Hull's speed-verification story, built for this specific case
// (claimant-stated speed vs. AIS/GPS-measured speed) rather than repurposing
// Motor's crush-energy speed card -- see EvidencePanel.tsx's marine branch
// for why that reuse was wrong. Presents the discrepancy as a fact to be
// investigated, not a verdict: no "fraud detected" language, matching the
// tool's own "risk indicator, not proof" framing throughout.

function fmtKn(kmh?: number | null): string {
  if (kmh == null) return "—";
  return `${(kmh / 1.852).toFixed(1)} kn`;
}

const SEVERITY_STYLES: Record<string, { label: string; className: string }> = {
  critical: { label: "CRITICAL", className: "bg-destructive/10 text-destructive border-destructive/30" },
  high: { label: "HIGH", className: "bg-amber-500/10 text-amber-700 border-amber-500/30" },
  medium: { label: "MEDIUM", className: "bg-blue-500/10 text-blue-600 border-blue-500/30" },
  low: { label: "LOW", className: "bg-muted text-muted-foreground border-border" },
};

// `compact` drops the mass-assumption and impact-figure boxes, for layouts
// (MarineReconstructionReport) that show those as figure cards and in the
// methodology section instead.
export default function SpeedVerificationPanel({ physics, compact = false }: { physics: PhysicsReconstruction; compact?: boolean }) {
  const [calc, setCalc] = useState<CalculationDetail | null>(null);
  const c = physics.comparison;
  const ais = physics.ais_correlation;
  const mass = physics.mass_breakdown;
  const applicability = physics.reconstruction_applicability;

  const speedMismatch = physics.inconsistencies?.find((i) => i.type === "ais_speed_mismatch");
  const wasAisMeasured = physics.data_sources?.v1_speed === "ais_measured";

  const stated = c?.speed_v1_kmh?.claimed;
  const verified = c?.speed_v1_kmh?.reconstructed;
  const delta = c?.speed_v1_kmh?.delta;

  const massCalc = (): CalculationDetail => ({
    title: "V1 Effective Mass",
    formula: "effective_mass = displacement × added_mass_coefficient",
    formulaNote: "A vessel accelerating or decelerating in water must also move the water around it -- naval architecture accounts for this with an added-mass coefficient. This has no car analogue and directly changes the mass used in the momentum/energy calculations above.",
    steps: [
      { label: "Vessel class", value: mass?.vessel_class || "—" },
      { label: "Hull material", value: mass?.hull_material || "—" },
      { label: "Displacement", value: mass?.displacement_kg != null ? `${mass.displacement_kg.toLocaleString()} kg` : "—" },
      { label: "Added-mass coefficient", value: mass?.added_mass_coefficient != null ? `×${mass.added_mass_coefficient}` : "—" },
    ],
    resultLabel: "Effective mass used",
    resultValue: mass?.effective_mass_kg != null ? `${mass.effective_mass_kg.toLocaleString()} kg` : "—",
    caveat: "This is a class-level estimate for this vessel type (vessel_registry.py), not a measurement of this specific vessel -- cross-check against its actual displacement/tonnage certificate if available.",
  });

  if (stated == null && verified == null) return null;

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
      <div className="px-5 py-3.5 border-b border-border flex items-center justify-between">
        <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Speed Verification</p>
        {wasAisMeasured && (
          <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-full bg-primary/10 text-primary">AIS/GPS Measured</span>
        )}
      </div>

      <div className="p-5 space-y-5">
        {/* Side-by-side claimant vs. verified speed */}
        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-xl border border-border p-3.5">
            <p className="text-[9px] font-black uppercase text-muted-foreground mb-1">Claimant Reported</p>
            <p className="text-xl font-black text-foreground tabular-nums">{stated != null ? `${stated} km/h` : "—"}</p>
            <p className="text-[10px] text-muted-foreground tabular-nums">{fmtKn(stated)}</p>
          </div>
          <div className={`rounded-xl border p-3.5 ${wasAisMeasured ? "border-primary/30 bg-primary/5" : "border-border"}`}>
            <p className="text-[9px] font-black uppercase text-muted-foreground mb-1">
              {wasAisMeasured ? "AIS/GPS Verified" : "No Independent Verification"}
            </p>
            <p className="text-xl font-black text-foreground tabular-nums">{verified != null ? `${verified} km/h` : "—"}</p>
            <p className="text-[10px] text-muted-foreground tabular-nums">{fmtKn(verified)}</p>
          </div>
        </div>

        {/* Delta callout */}
        {delta != null && delta > 0 && (
          <div className={`rounded-xl border px-4 py-3 flex items-center justify-between gap-3 ${speedMismatch ? SEVERITY_STYLES[speedMismatch.severity || "medium"]?.className : "border-border"}`}>
            <div>
              <p className="text-xs font-black">
                +{delta.toFixed(1)} km/h discrepancy {speedMismatch ? `(+${(delta / 1.852).toFixed(1)} kn)` : ""}
              </p>
              <p className="text-[10px] opacity-80 mt-0.5">
                {speedMismatch
                  ? "Flagged as a discrepancy worth investigating -- not evidence of intent to mislead on its own."
                  : "Within the range this reconstruction treats as consistent with claimant reporting error."}
              </p>
            </div>
            {speedMismatch && (
              <span className={`text-[9px] font-black uppercase px-2 py-1 rounded-full border shrink-0 ${SEVERITY_STYLES[speedMismatch.severity || "medium"]?.className}`}>
                {SEVERITY_STYLES[speedMismatch.severity || "medium"]?.label}
              </span>
            )}
          </div>
        )}

        {/* Why AIS overrides the stated figure -- visible copy, not a tooltip */}
        {wasAisMeasured && (
          <p className="text-xs text-muted-foreground leading-relaxed bg-muted/30 rounded-xl p-3.5 border border-border/50">
            <span className="font-bold text-foreground">Why the AIS figure is used instead of the stated one: </span>
            AIS/GPS is a position and speed track recorded directly by the vessel's own onboard equipment,
            independent of what either party reported. When available, it takes precedence over a stated
            figure the same way GPS telemetry overrides a stated speed in Motor claims -- not because the
            claimant is assumed to be lying, but because a self-reported estimate can be mistaken or
            rounded in a way a device's own recorded track isn't.
          </p>
        )}

        {/* AIS sample timing correlation */}
        {ais && (
          <div className="rounded-xl border border-border/50 p-3.5 space-y-2">
            <p className="text-[9px] font-black uppercase text-muted-foreground">AIS Sample Timing</p>
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">AIS sample recorded at</span>
              <span className="font-bold text-foreground tabular-nums">{ais.ais_timestamp || "—"}</span>
            </div>
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">Reported incident time</span>
              <span className="font-bold text-foreground tabular-nums">{ais.incident_datetime || "—"}</span>
            </div>
            <div className="flex items-center justify-between text-xs pt-2 border-t border-border/50">
              <span className="text-muted-foreground">Time gap</span>
              <span className="flex items-center gap-1.5">
                <span className="font-bold text-foreground tabular-nums">
                  {ais.time_delta_minutes != null ? `${ais.time_delta_minutes} min` : "—"}
                </span>
                <span className={`text-[8px] font-black uppercase px-1.5 py-0.5 rounded-full ${ais.representative ? "bg-primary/10 text-primary" : "bg-amber-500/10 text-amber-700"}`}>
                  {ais.representative ? "Representative sample" : "Use with caution"}
                </span>
              </span>
            </div>
            <p className="text-[10px] text-muted-foreground italic">
              {ais.representative
                ? "Within 10 minutes of the reported incident time -- a reasonable basis for comparison."
                : "More than 10 minutes from the reported incident time -- vessel speed/position may have changed materially in the gap; weigh this sample accordingly."}
            </p>
          </div>
        )}

        {/* Mass assumption, surfaced explicitly */}
        {mass && !compact && (
          <div className="rounded-xl border border-border/50 p-3.5 space-y-1.5">
            <div className="flex items-center justify-between">
              <p className="text-[9px] font-black uppercase text-muted-foreground">Vessel Mass Assumption Used</p>
              <button
                type="button"
                onClick={() => setCalc(massCalc())}
                className="text-[8px] font-black uppercase px-1.5 py-0.5 rounded-full bg-violet-500/10 text-violet-600 hover:brightness-95 cursor-pointer underline decoration-dotted underline-offset-2"
              >
                DETAILS
              </button>
            </div>
            <p className="text-xs text-foreground">
              {mass.displacement_kg.toLocaleString()} kg displacement × {mass.added_mass_coefficient} added-mass coefficient
              {" "}= <span className="font-bold">{mass.effective_mass_kg.toLocaleString()} kg</span> effective mass
            </p>
            <p className="text-[10px] text-muted-foreground">
              Class estimate for "{mass.vessel_class}" ({mass.hull_material} hull) -- not a measurement of this specific vessel.
            </p>
          </div>
        )}

        {/* Delta-V / impact-force / impact-angle -- honest unavailable states */}
        {applicability && !compact && (
          <div className="rounded-xl border border-border/50 p-3.5 space-y-2">
            <p className="text-[9px] font-black uppercase text-muted-foreground">Impact Reconstruction Figures</p>
            {(["delta_v", "impact_angle", "impact_force"] as const).map((key) => {
              const info = applicability[key];
              if (!info) return null;
              const labels: Record<string, string> = { delta_v: "Delta-V (ΔV)", impact_angle: "Impact angle", impact_force: "Impact force" };
              return (
                <div key={key} className="flex items-start justify-between gap-3 text-xs py-1">
                  <span className="text-muted-foreground shrink-0">{labels[key]}</span>
                  {info.available ? (
                    <span className="font-bold text-foreground text-right">
                      {key === "delta_v" && physics.delta_v_kmh != null ? `${physics.delta_v_kmh.toFixed(1)} km/h` : "Computed"}
                    </span>
                  ) : (
                    <span className="text-right">
                      <span className="text-[9px] font-black uppercase px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">UNAVAILABLE</span>
                      {info.reason && <p className="text-[10px] text-muted-foreground italic mt-1 max-w-[220px]">{info.reason}</p>}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {calc && <CalculationModal detail={calc} onClose={() => setCalc(null)} />}
    </div>
  );
}
