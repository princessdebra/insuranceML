import { useCallback, useEffect, useState } from "react";
import { injuryCase, injuryTransition, injuryValuation, InjuryView, kes, openInjury } from "@/lib/reserving";

const LABEL: Record<string, string> = {
  REPORTED: "Reported", LIABILITY_DECISION: "Liability decision", MEDICAL_EVIDENCE: "Medical evidence", TREATMENT_REHAB: "Treatment & rehab", VALUATION: "Valuation",
  OFFER: "Offer", NEGOTIATION: "Negotiation", SETTLED_OR_COURT: "Settled / court", CLOSED: "Closed", LIABILITY_DENIED: "Liability denied",
};
const MAIN = ["REPORTED", "LIABILITY_DECISION", "MEDICAL_EVIDENCE", "TREATMENT_REHAB", "VALUATION", "OFFER", "NEGOTIATION", "SETTLED_OR_COURT", "CLOSED"];

// The bodily-injury journey: a stage per step, a valuation, and a mandatory reserve review each time it moves on.
export default function InjuryPanel({ claimId, userId, onChanged, disabled }: { claimId: string; userId: string; onChanged: () => void; disabled: boolean }) {
  const [view, setView] = useState<InjuryView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [claimant, setClaimant] = useState("");
  const [desc, setDesc] = useState("");
  const [next, setNext] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [reserve, setReserve] = useState("");
  const [vals, setVals] = useState<Record<string, string>>({});

  const load = useCallback(() => injuryCase(claimId).then((r) => setView(r.injury)).catch((e) => setError(e.message)), [claimId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (view) setVals({
      general_damages: String(view.case.general_damages_minor / 100), special_medical: String(view.case.special_medical_minor / 100), special_earnings: String(view.case.special_earnings_minor / 100),
      special_care: String(view.case.special_care_minor / 100), future_loss: String(view.case.future_loss_minor / 100), offer: String(view.case.offer_minor / 100), fault_pct: String(view.case.fault_pct),
    });
  }, [view]);

  const wrap = async (fn: () => Promise<any>) => { setError(null); try { const r = await fn(); if (r?.injury) setView(r.injury); onChanged(); } catch (e: any) { setError(e.message); } };

  if (view === undefined) return null;
  return (
    <section className="rounded-2xl border border-border bg-card shadow-sm">
      <header className="px-5 py-4 border-b border-border flex items-center gap-2"><span className="material-symbols-outlined text-primary">personal_injury</span><h3 className="text-sm font-black uppercase tracking-widest">Bodily injury</h3></header>
      <div className="p-5 space-y-5">
        {error && <p className="text-xs text-destructive font-semibold">{error}</p>}
        {view === null ? (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">No injury case is open. Open one if anyone was injured in this accident; payments for bodily injury need an open case.</p>
            {!disabled && (
              <div className="grid md:grid-cols-3 gap-2">
                <input value={claimant} onChange={(e) => setClaimant(e.target.value)} placeholder="Injured person" className="rounded-lg border border-border bg-background px-3 py-2 text-sm" />
                <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Injuries" className="rounded-lg border border-border bg-background px-3 py-2 text-sm" />
                <button type="button" onClick={() => wrap(() => openInjury(claimId, { user_id: userId, claimant_name: claimant, description: desc }))} className="rounded-lg bg-primary text-primary-foreground text-xs font-bold">Open injury case</button>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5">
              {MAIN.map((s, i) => {
                const idx = MAIN.indexOf(view.case.state);
                const denied = view.case.state === "LIABILITY_DENIED" || (view.case.liability_note || "").startsWith("DENIED");
                const done = !denied && i < idx || view.case.state === "CLOSED" && !denied;
                const cur = view.case.state === s;
                return <span key={s} className={`text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-full border ${cur ? "bg-primary text-primary-foreground border-primary" : done ? "bg-primary/10 text-primary border-primary/30" : "border-border text-muted-foreground"}`}>{LABEL[s]}</span>;
              })}
              {(view.case.state === "LIABILITY_DENIED" || (view.case.liability_note || "").startsWith("DENIED")) && <span className="text-[10px] font-black uppercase tracking-wider px-2.5 py-1 rounded-full border bg-red-100 text-red-800 border-red-200">Liability denied</span>}
            </div>
            <p className="text-xs text-muted-foreground">{view.case.claimant_name || "Injured person"}{view.case.injury_description ? ` · ${view.case.injury_description}` : ""}</p>

            <div className="grid lg:grid-cols-2 gap-5">
              <div>
                <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground mb-2">Valuation</p>
                <div className="grid grid-cols-2 gap-2">
                  {[["general_damages", "General damages"], ["special_medical", "Medical costs"], ["special_earnings", "Loss of earnings"], ["special_care", "Care costs"], ["future_loss", "Future loss"], ["offer", "Offer made"]].map(([k, label]) => (
                    <label key={k} className="text-[10px] font-bold uppercase text-muted-foreground">{label}
                      <input type="number" min={0} disabled={disabled} value={vals[k] ?? ""} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} className="mt-1 w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm font-semibold text-foreground" /></label>
                  ))}
                  <label className="text-[10px] font-bold uppercase text-muted-foreground col-span-2">Injured person's share of fault (%)
                    <input type="number" min={0} max={100} disabled={disabled} value={vals.fault_pct ?? ""} onChange={(e) => setVals({ ...vals, fault_pct: e.target.value })} className="mt-1 w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm font-semibold text-foreground" /></label>
                </div>
                {!disabled && <button type="button" onClick={() => wrap(() => injuryValuation(claimId, { user_id: userId, general_damages: Number(vals.general_damages) || 0, special_medical: Number(vals.special_medical) || 0, special_earnings: Number(vals.special_earnings) || 0, special_care: Number(vals.special_care) || 0, future_loss: Number(vals.future_loss) || 0, offer: Number(vals.offer) || 0, fault_pct: Number(vals.fault_pct) || 0 }))}
                  className="mt-3 px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted">Save valuation</button>}
              </div>
              <div className="rounded-xl bg-muted/30 border border-border p-4 text-xs space-y-1.5 h-fit">
                <Line l="Gross damages" v={kes(view.valuation.gross_minor)} />
                <Line l={`Less contributory negligence (${view.case.fault_pct}%)`} v={`– ${kes(view.valuation.contributory_reduction_minor)}`} />
                <Line l="Net valuation" v={kes(view.valuation.net_minor)} bold />
                <Line l="Interim payments made" v={`– ${kes(view.valuation.interim_paid_minor)}`} />
                <Line l="Balance" v={kes(view.valuation.balance_after_interim_minor)} bold />
                {view.valuation.general_damages_capped && <p className="text-[11px] text-amber-700 font-semibold">General damages capped by the configured limit.</p>}
                {view.valuation.tariff_note && <p className="text-[10px] text-muted-foreground pt-1">{view.valuation.tariff_note}</p>}
              </div>
            </div>

            {!disabled && view.allowed_next.length > 0 && (
              <div className="rounded-xl border border-border p-4 space-y-3">
                <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground">Move to the next stage (this also reviews the reserve)</p>
                <div className="flex flex-wrap gap-2">
                  {view.allowed_next.map((s) => (
                    <button key={s} type="button" onClick={() => setNext(next === s ? null : s)}
                      className={`px-3 py-1.5 rounded-lg border text-xs font-bold ${next === s ? "bg-primary text-primary-foreground border-primary" : s === "LIABILITY_DENIED" ? "border-red-300 text-red-700 hover:bg-red-50" : "border-border hover:bg-muted"}`}>{LABEL[s]}</button>
                  ))}
                </div>
                {next && (
                  <div className="grid md:grid-cols-3 gap-2 items-end">
                    <label className="text-[10px] font-bold uppercase text-muted-foreground md:col-span-1">Note<input value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 w-full rounded-lg border border-border bg-background px-2.5 py-2 text-xs" /></label>
                    <label className="text-[10px] font-bold uppercase text-muted-foreground">Reserve after review (KES, blank = use valuation)<input type="number" value={reserve} onChange={(e) => setReserve(e.target.value)} className="mt-1 w-full rounded-lg border border-border bg-background px-2.5 py-2 text-xs" /></label>
                    <button type="button" onClick={() => { wrap(() => injuryTransition(claimId, { user_id: userId, to_state: next, note, reserve_amount: reserve === "" ? undefined : Number(reserve) })); setNext(null); setNote(""); setReserve(""); }} className="rounded-lg bg-primary text-primary-foreground text-xs font-bold py-2">Move to {LABEL[next]}</button>
                  </div>
                )}
              </div>
            )}
            <ol className="text-[11px] text-muted-foreground space-y-1">
              {[...view.transitions].reverse().map((t) => <li key={t.id}>{new Date(t.created_at.replace(" ", "T") + "Z").toLocaleDateString("en-KE", { day: "numeric", month: "short" })} · {t.from_state ? `${LABEL[t.from_state]} → ` : ""}<b className="text-foreground">{LABEL[t.to_state]}</b> · {t.by_user}{t.note ? ` · ${t.note}` : ""}</li>)}
            </ol>
          </>
        )}
      </div>
    </section>
  );
}

const Line = ({ l, v, bold }: { l: string; v: string; bold?: boolean }) => (
  <div className="flex justify-between gap-3"><span className="text-muted-foreground">{l}</span><span className={`tabular-nums ${bold ? "font-black text-foreground" : "font-semibold"}`}>{v}</span></div>
);
