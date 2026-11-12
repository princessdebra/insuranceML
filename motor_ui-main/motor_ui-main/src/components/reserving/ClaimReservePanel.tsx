import { useCallback, useEffect, useState } from "react";
import PremiumSelect from "@/components/PremiumSelect";
import RepairEstimatePanel from "./RepairEstimatePanel";
import InjuryPanel from "./InjuryPanel";
import {
  ClaimReserveSummary, confirmInitial, claimSummary, closeClaimReserves, Coverage, COVERAGE_ICON, COVERAGE_LABEL, COVERAGES, kes, reasonCodes,
  recordPayment, setReserve,
} from "@/lib/reserving";
import { getSessionId } from "@/lib/session";

// Reserves tab on a motor claim: where the claim stands (reserve, paid, outstanding, incurred) per coverage, every
// revision with its reason, payments, the repair estimate and the bodily-injury journey.

const REASON_OPTIONS_HIDDEN = new Set(["INITIAL_SUGGESTED", "INITIAL_ADJUSTER", "CLOSURE", "INJURY_STAGE_CHANGE"]);

const fmtWhen = (s: string) => new Date(s.replace(" ", "T") + "Z").toLocaleString("en-KE", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

export default function ClaimReservePanel({ claimId }: { claimId: string }) {
  const userId = getSessionId("actuary") || getSessionId("analyst") || "";
  const [data, setData] = useState<ClaimReserveSummary | null>(null);
  const [reasons, setReasons] = useState<{ code: string; label: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notEnabled, setNotEnabled] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setData(await claimSummary(claimId)); setError(null); }
    catch (e: any) { if (/not enabled/i.test(e.message)) setNotEnabled(true); else setError(e.message); }
  }, [claimId]);
  useEffect(() => { load(); reasonCodes().then((r) => setReasons(r.reason_codes)).catch(() => undefined); }, [load]);

  const run = async (fn: () => Promise<ClaimReserveSummary>) => {
    setBusy(true); setError(null);
    try { setData(await fn()); } catch (e: any) { setError(e.message); } finally { setBusy(false); }
  };

  if (notEnabled) return <p className="text-sm text-muted-foreground rounded-xl border border-dashed border-border p-6 text-center">Reserving isn't enabled for this line of business yet.</p>;
  if (!data) return <p className="text-sm text-muted-foreground p-6">{error || "Loading reserves…"}</p>;
  const closed = data.status === "CLOSED";

  return (
    <div className="space-y-6">
      {error && <p className="text-xs text-destructive font-semibold rounded-lg bg-destructive/10 border border-destructive/20 px-3 py-2">{error}</p>}

      {/* totals */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: "Case reserve", value: data.totals.case_reserve_minor, icon: "savings" },
          { label: "Paid to date", value: data.totals.paid_minor, icon: "payments" },
          { label: "Outstanding", value: data.totals.outstanding_minor, icon: "hourglass_top" },
          { label: "Incurred", value: data.totals.incurred_minor, icon: "functions" },
        ].map((k) => (
          <div key={k.label} className="rounded-2xl border border-border bg-card p-4 shadow-sm">
            <div className="flex items-center gap-2 text-muted-foreground"><span className="material-symbols-outlined text-[18px]">{k.icon}</span><p className="text-[10px] font-black uppercase tracking-widest">{k.label}</p></div>
            <p className="text-xl font-black text-foreground mt-1.5 tabular-nums">{kes(k.value)}</p>
          </div>
        ))}
      </div>

      {data.reviews_due.length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-900 flex items-start gap-2">
          <span className="material-symbols-outlined text-[18px]">event_repeat</span>
          <p><b>Review due:</b> the bodily-injury reserve hasn't been revised for {data.reviews_due[0].days_since_review} days (policy: every 90 days on open injury claims). Revise it, or confirm it unchanged, below.</p>
        </div>
      )}

      {!data.initial_confirmed && !closed && <InitialReserves data={data} userId={userId} busy={busy} onConfirm={(reserves) => run(() => confirmInitial(claimId, { confirmed_by: userId, reserves }))} />}

      {/* coverages */}
      <div className="grid lg:grid-cols-3 gap-4">
        {data.positions.map((p) => (
          <CoverageCard key={p.coverage} pos={p} reasons={reasons.filter((r) => !REASON_OPTIONS_HIDDEN.has(r.code))} disabled={closed || busy}
            onReserve={(amount, reason, note) => run(() => setReserve(claimId, { coverage: p.coverage, amount, reason_code: reason, set_by: userId, note }))}
            onPay={(amount, payee, kind) => run(() => recordPayment(claimId, { coverage: p.coverage, amount, payee, recorded_by: userId, kind }))} />
        ))}
      </div>

      <div className="grid xl:grid-cols-2 gap-6">
        <section className="rounded-2xl border border-border bg-card shadow-sm">
          <header className="px-5 py-4 border-b border-border flex items-center gap-2"><span className="material-symbols-outlined text-primary">history</span><h3 className="text-sm font-black uppercase tracking-widest">Reserve history</h3></header>
          <ol className="p-5 space-y-4 max-h-[420px] overflow-y-auto">
            {[...data.history].reverse().map((e) => (
              <li key={e.id} className="flex gap-3">
                <span className="size-8 rounded-full bg-primary/10 text-primary flex items-center justify-center shrink-0"><span className="material-symbols-outlined text-[16px]">{COVERAGE_ICON[e.coverage]}</span></span>
                <div className="min-w-0 text-xs">
                  <p className="font-bold text-foreground">{COVERAGE_LABEL[e.coverage]}: {e.previous_minor != null ? `${kes(e.previous_minor)} → ` : "set at "}{kes(e.amount_minor)}</p>
                  <p className="text-muted-foreground">{e.reason_text}{e.note ? ` · ${e.note}` : ""}</p>
                  <p className="text-[10px] text-muted-foreground/80 mt-0.5">{e.set_by === "system" ? "System suggestion" : e.set_by} · {fmtWhen(e.created_at)}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
        <section className="rounded-2xl border border-border bg-card shadow-sm">
          <header className="px-5 py-4 border-b border-border flex items-center gap-2"><span className="material-symbols-outlined text-primary">payments</span><h3 className="text-sm font-black uppercase tracking-widest">Payments</h3></header>
          {data.payments.length === 0 ? <p className="p-5 text-xs text-muted-foreground">No payments recorded yet.</p> : (
            <table className="w-full text-xs"><thead><tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground"><th className="px-5 py-2">Date</th><th>Coverage</th><th>Payee</th><th className="text-right pr-5">Amount</th></tr></thead>
              <tbody className="divide-y divide-border">
                {[...data.payments].reverse().map((p) => (
                  <tr key={p.id}><td className="px-5 py-2.5 text-muted-foreground">{fmtWhen(p.paid_at)}</td><td>{COVERAGE_LABEL[p.coverage]}{p.kind === "INTERIM" ? " (interim)" : ""}</td><td>{p.payee}</td><td className="text-right pr-5 font-bold tabular-nums">{kes(p.amount_minor)}</td></tr>
                ))}
              </tbody></table>
          )}
        </section>
      </div>

      <RepairEstimatePanel claimId={claimId} userId={userId} onReserveChanged={load} disabled={closed} />
      <InjuryPanel claimId={claimId} userId={userId} onChanged={load} disabled={closed} />

      {!closed && (
        <div className="flex justify-end">
          <button type="button" disabled={busy} onClick={() => { if (confirm("Close this claim's reserves? Outstanding is set to zero for every coverage.")) run(() => closeClaimReserves(claimId, userId)); }}
            className="px-4 py-2 rounded-lg border border-border text-xs font-bold hover:bg-muted">Close claim reserves</button>
        </div>
      )}
      {closed && <p className="text-xs text-muted-foreground text-center">These reserves are closed.</p>}
    </div>
  );
}

function InitialReserves({ data, userId, busy, onConfirm }: { data: ClaimReserveSummary; userId: string; busy: boolean; onConfirm: (r: Record<string, number>) => void }) {
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(COVERAGES.map((c) => [c, String((data.suggestions[c]?.amount_minor || 0) / 100)])));
  return (
    <div className="rounded-2xl border-2 border-primary/30 bg-primary/5 p-5">
      <div className="flex items-start gap-3">
        <span className="material-symbols-outlined text-primary">fact_check</span>
        <div className="flex-1">
          <p className="text-sm font-black text-foreground">Confirm the initial reserve for each coverage</p>
          <p className="text-xs text-muted-foreground mt-0.5">Pre-filled from similar closed claims (or this claim's repair estimate once there is one). Overwrite any figure you disagree with.</p>
          <div className="grid md:grid-cols-3 gap-3 mt-4">
            {COVERAGES.map((c) => (
              <label key={c} className="text-[10px] font-bold uppercase text-muted-foreground">
                {COVERAGE_LABEL[c]}
                <div className="mt-1 flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 focus-within:ring-2 focus-within:ring-primary/30">
                  <span className="text-xs text-muted-foreground">KES</span>
                  <input type="number" min={0} value={vals[c]} onChange={(e) => setVals({ ...vals, [c]: e.target.value })} className="w-full bg-transparent py-2 text-sm font-bold text-foreground outline-none tabular-nums" />
                </div>
                <span className="block normal-case font-medium text-[10px] mt-1">{data.suggestions[c]?.basis}</span>
              </label>
            ))}
          </div>
          <button type="button" disabled={busy || !userId} onClick={() => onConfirm(Object.fromEntries(COVERAGES.map((c) => [c, Number(vals[c]) || 0])))}
            className="mt-4 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-bold disabled:opacity-50">Confirm initial reserves</button>
        </div>
      </div>
    </div>
  );
}

function CoverageCard({ pos, reasons, disabled, onReserve, onPay }: {
  pos: ClaimReserveSummary["positions"][number]; reasons: { code: string; label: string }[]; disabled: boolean;
  onReserve: (amount: number, reason: string, note?: string) => void; onPay: (amount: number, payee: string, kind: string) => void;
}) {
  const [mode, setMode] = useState<null | "reserve" | "pay">(null);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("NEW_INFORMATION");
  const [note, setNote] = useState("");
  const [payee, setPayee] = useState("");
  const [kind, setKind] = useState("PAYMENT");
  const cov: Coverage = pos.coverage;
  const done = () => { setMode(null); setAmount(""); setNote(""); setPayee(""); };
  const paidShare = pos.case_reserve_minor ? Math.min(100, (pos.paid_minor / pos.case_reserve_minor) * 100) : 0;
  return (
    <div className="rounded-2xl border border-border bg-card p-5 shadow-sm flex flex-col gap-3">
      <div className="flex items-center gap-2"><span className="size-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center"><span className="material-symbols-outlined text-[20px]">{COVERAGE_ICON[cov]}</span></span>
        <div><p className="text-sm font-black text-foreground">{COVERAGE_LABEL[cov]}</p><p className="text-[10px] text-muted-foreground">{pos.has_reserve ? `Last set by ${pos.last_set_by === "system" ? "system (suggested)" : pos.last_set_by}` : "No reserve yet"}</p></div></div>
      <div className="text-xs space-y-1.5">
        <Row label="Case reserve" value={kes(pos.case_reserve_minor)} bold />
        <Row label="Paid" value={kes(pos.paid_minor)} />
        <Row label="Outstanding" value={kes(pos.outstanding_minor)} />
        <Row label="Incurred" value={kes(pos.incurred_minor)} />
      </div>
      <div className="h-1.5 rounded-full bg-muted overflow-hidden"><div className="h-full bg-primary rounded-full" style={{ width: `${paidShare}%` }} /></div>
      {pos.over_paid && <p className="text-[11px] font-bold text-destructive">Paid exceeds the reserve — revise it.</p>}
      {!disabled && mode === null && (
        <div className="flex gap-2 pt-1">
          <button type="button" onClick={() => setMode("reserve")} className="flex-1 px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold hover:bg-muted">Revise reserve</button>
          <button type="button" onClick={() => setMode("pay")} className="flex-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-[11px] font-bold">Record payment</button>
        </div>
      )}
      {mode === "reserve" && (
        <div className="space-y-2 border-t border-border pt-3">
          <input type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="New reserve (KES)" className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
          <PremiumSelect searchable={false} value={reason} onChange={setReason} options={reasons.map((r) => ({ value: r.code, label: r.label }))} />
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (optional)" className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs" />
          <div className="flex gap-2"><button type="button" onClick={done} className="px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold">Cancel</button>
            <button type="button" disabled={amount === ""} onClick={() => { onReserve(Number(amount), reason, note || undefined); done(); }} className="flex-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-[11px] font-bold disabled:opacity-50">Save revision</button></div>
        </div>
      )}
      {mode === "pay" && (
        <div className="space-y-2 border-t border-border pt-3">
          <input type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount (KES)" className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
          <input value={payee} onChange={(e) => setPayee(e.target.value)} placeholder="Payee" className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs" />
          {cov === "BODILY_INJURY" && <PremiumSelect searchable={false} value={kind} onChange={setKind} options={[{ value: "PAYMENT", label: "Payment" }, { value: "INTERIM", label: "Interim payment" }]} />}
          <div className="flex gap-2"><button type="button" onClick={done} className="px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold">Cancel</button>
            <button type="button" disabled={!amount || !payee} onClick={() => { onPay(Number(amount), payee, kind); done(); }} className="flex-1 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-[11px] font-bold disabled:opacity-50">Record payment</button></div>
        </div>
      )}
    </div>
  );
}

const Row = ({ label, value, bold }: { label: string; value: string; bold?: boolean }) => (
  <div className="flex justify-between"><span className="text-muted-foreground">{label}</span><span className={`tabular-nums ${bold ? "font-black text-foreground" : "font-semibold text-foreground"}`}>{value}</span></div>
);
