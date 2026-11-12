import { PhysicsReconstruction } from "./types";

// Framed as open investigative questions for the claims team, not a
// verdict -- matches the tool's own "risk indicator, not proof of fraud"
// disclaimer. Built from real data already on `physics` (inconsistencies,
// reconstruction_applicability), nothing fabricated for the checklist.

const FIGURE_LABELS: Record<string, string> = {
  delta_v: "V2 (other vessel) speed/heading -- needed for delta-V",
  impact_angle: "Vessel heading(s) -- needed for impact-geometry check",
  impact_force: "Impact force estimate",
  contact_energy: "Contact-energy estimate",
};

export default function ReviewerChecklist({ physics }: { physics: PhysicsReconstruction }) {
  const disagreements = physics.inconsistencies || [];
  const applicability = physics.reconstruction_applicability;
  // not_applicable means no amount of additional evidence would ever make
  // this computable (e.g. delta-V on a debris-strike claim that never had
  // a second vessel) -- distinct from genuinely missing-but-obtainable
  // evidence (e.g. impact angle once headings are provided). Only the
  // latter belongs in "what's missing to resolve uncertainty"; listing the
  // former reads as asking for evidence that could never exist.
  const missing = applicability
    ? Object.entries(applicability).filter(([, info]) => info && !info.available && !info.not_applicable)
    : [];

  if (disagreements.length === 0 && missing.length === 0) return null;

  return (
    <div className="rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
      <div className="px-5 py-3.5 border-b border-border">
        <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Reviewer Checklist</p>
      </div>
      <div className="p-5 space-y-4 text-xs">
        {disagreements.length > 0 && (
          <div>
            <p className="text-[9px] font-black uppercase text-destructive mb-2">What disagrees with the reported account</p>
            <ul className="space-y-1.5">
              {disagreements.map((d, i) => (
                <li key={i} className="flex items-start gap-2">
                  <span className="material-symbols-outlined text-[14px] text-destructive shrink-0 mt-0.5">help</span>
                  <span className="text-foreground/90 leading-relaxed">{d.description}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {missing.length > 0 && (
          <div>
            <p className="text-[9px] font-black uppercase text-amber-700 mb-2">What's missing to resolve the remaining uncertainty</p>
            <ul className="space-y-1.5">
              {missing.map(([key, info]) => (
                <li key={key} className="flex items-start gap-2">
                  <span className="material-symbols-outlined text-[14px] text-amber-600 shrink-0 mt-0.5">radio_button_unchecked</span>
                  <span className="text-foreground/90 leading-relaxed">
                    <span className="font-semibold">{FIGURE_LABELS[key] || key}</span>
                    {info?.reason && <span className="text-muted-foreground"> -- {info.reason}</span>}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="pt-3 border-t border-border/50">
          <p className="text-[9px] font-black uppercase text-muted-foreground mb-1.5">What this means for severity assessment</p>
          <p className="text-foreground/80 leading-relaxed">
            The reconstruction identifies where the reported account and the available verified data diverge,
            and what additional evidence would close the remaining gaps. It does not determine claim severity
            or liability on its own -- obtaining the missing evidence above (where feasible) would materially
            improve confidence in either direction before a decision is made.
          </p>
        </div>

        <p className="text-[10px] text-muted-foreground italic pt-2 border-t border-border/50">
          This is a risk indicator to guide further review, not proof of fraud -- the claimant or their
          surveyor should have the opportunity to address these points directly.
        </p>
      </div>
    </div>
  );
}
