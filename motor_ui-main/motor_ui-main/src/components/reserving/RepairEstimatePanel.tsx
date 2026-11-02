import { useCallback, useEffect, useState } from "react";
import { addRepairLine, applyRepairReserve, kes, Part, removeRepairLine, repairSummary, RepairSummary, searchParts, setMarketValue } from "@/lib/reserving";

// Parts + labour estimate for the claim. Prices come from the catalogue as valid on the accident date.
export default function RepairEstimatePanel({ claimId, userId, onReserveChanged, disabled }: { claimId: string; userId: string; onReserveChanged: () => void; disabled: boolean }) {
  const [data, setData] = useState<RepairSummary | null>(null);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Part[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [manual, setManual] = useState({ description: "", price: "", qty: "1", hours: "0" });
  const [mv, setMv] = useState("");

  const load = useCallback(() => repairSummary(claimId).then(setData).catch((e) => setError(e.message)), [claimId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (q.trim().length < 2) { setResults([]); return; }
    const t = setTimeout(() => searchParts(q).then((r) => setResults(r.parts.slice(0, 8))).catch(() => undefined), 200);
    return () => clearTimeout(t);
  }, [q]);

  const act = async (fn: () => Promise<RepairSummary>) => { setError(null); try { setData(await fn()); } catch (e: any) { setError(e.message); } };
  const a = data?.assessment;

  return (
    <section className="rounded-2xl border border-border bg-card shadow-sm">
      <header className="px-5 py-4 border-b border-border flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2"><span className="material-symbols-outlined text-primary">build</span><h3 className="text-sm font-black uppercase tracking-widest">Repair estimate</h3></div>
        {data && <p className="text-sm font-black tabular-nums">{kes(data.estimate_minor)}</p>}
      </header>
      <div className="p-5 space-y-4">
        {error && <p className="text-xs text-destructive font-semibold">{error}</p>}
        {data && data.lines.length > 0 && (
          <table className="w-full text-xs">
            <thead><tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground"><th>Item</th><th className="text-right">Qty</th><th className="text-right">Unit price</th><th className="text-right">Labour</th><th className="text-right">Line total</th><th /></tr></thead>
            <tbody className="divide-y divide-border">
              {data.lines.map((l) => (
                <tr key={l.id}>
                  <td className="py-2"><p className="font-semibold text-foreground">{l.description}</p><p className="text-[10px] text-muted-foreground">price as at {l.price_as_of}</p></td>
                  <td className="text-right">{l.quantity}</td><td className="text-right tabular-nums">{kes(l.unit_price_minor)}</td>
                  <td className="text-right text-muted-foreground">{l.labour_minutes ? `${(l.labour_minutes / 60).toFixed(2)} h` : "–"}</td>
                  <td className="text-right font-bold tabular-nums">{kes(l.line_total_minor)}</td>
                  <td className="text-right">{!disabled && <button type="button" title="Remove" onClick={() => act(() => removeRepairLine(claimId, l.id, userId))} className="text-muted-foreground hover:text-destructive"><span className="material-symbols-outlined text-[16px]">close</span></button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {!disabled && (
          <div className="grid md:grid-cols-2 gap-4">
            <div>
              <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground mb-1.5">Add from the parts catalogue</p>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search part name or number…" className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm" />
              {results.length > 0 && (
                <div className="mt-1.5 rounded-lg border border-border divide-y divide-border max-h-52 overflow-y-auto">
                  {results.map((p) => (
                    <button key={p.part_id} type="button" onClick={() => { act(() => addRepairLine(claimId, { created_by: userId, part_id: p.part_id, quantity: 1, labour_hours: 0 })); setQ(""); }}
                      className="w-full text-left px-3 py-2 hover:bg-muted/50 flex items-center justify-between gap-2">
                      <span><span className="block text-xs font-bold text-foreground">{p.name}</span><span className="block text-[10px] text-muted-foreground">{[p.make, p.model].filter(Boolean).join(" ")} · {p.part_number} · {p.oem ? "OEM" : "Aftermarket"}</span></span>
                      <span className="text-[11px] font-bold tabular-nums">{p.current_price_minor != null ? kes(p.current_price_minor) : "no price"}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div>
              <p className="text-[10px] font-black uppercase tracking-widest text-muted-foreground mb-1.5">Or add a line by hand (e.g. labour, paint)</p>
              <div className="grid grid-cols-6 gap-2">
                <input value={manual.description} onChange={(e) => setManual({ ...manual, description: e.target.value })} placeholder="Description" className="col-span-6 rounded-lg border border-border bg-background px-3 py-2 text-xs" />
                <input value={manual.price} onChange={(e) => setManual({ ...manual, price: e.target.value })} placeholder="Unit KES" type="number" className="col-span-2 rounded-lg border border-border bg-background px-2 py-2 text-xs" />
                <input value={manual.qty} onChange={(e) => setManual({ ...manual, qty: e.target.value })} placeholder="Qty" type="number" className="col-span-1 rounded-lg border border-border bg-background px-2 py-2 text-xs" />
                <input value={manual.hours} onChange={(e) => setManual({ ...manual, hours: e.target.value })} placeholder="Labour h" type="number" className="col-span-2 rounded-lg border border-border bg-background px-2 py-2 text-xs" />
                <button type="button" disabled={!manual.description} onClick={() => { act(() => addRepairLine(claimId, { created_by: userId, description: manual.description, quantity: Number(manual.qty) || 1, unit_price: Number(manual.price) || 0, labour_hours: Number(manual.hours) || 0 })); setManual({ description: "", price: "", qty: "1", hours: "0" }); }}
                  className="col-span-1 rounded-lg bg-primary text-primary-foreground text-xs font-bold disabled:opacity-50">Add</button>
              </div>
            </div>
          </div>
        )}

        {data && data.lines.length > 0 && (
          <div className={`rounded-xl border p-4 text-xs ${a?.total_loss ? "border-red-300 bg-red-50" : "border-border bg-muted/30"}`}>
            <div className="flex flex-wrap items-end gap-4 justify-between">
              <div className="space-y-1">
                <p className="font-black text-foreground flex items-center gap-1.5">{a?.total_loss && <span className="material-symbols-outlined text-[18px] text-red-600">warning</span>}{a?.total_loss ? "Total loss" : "Repairable"}</p>
                {a?.ratio_pct != null && <p className="text-muted-foreground">Estimate is {a.ratio_pct}% of market value (total loss above {a.threshold_pct}%).</p>}
                {a?.reason && <p className="text-muted-foreground">{a.reason} — add the market value to test for a total loss.</p>}
                <p className="text-muted-foreground">Suggested own-damage reserve: <b className="text-foreground">{kes(a?.suggested_reserve_minor)}</b> ({a?.basis || "repair estimate less excess"}; excess {kes(data.excess_minor)})</p>
              </div>
              {!disabled && (
                <div className="flex items-end gap-2 flex-wrap">
                  <label className="text-[10px] font-bold uppercase text-muted-foreground">Market value (KES)
                    <div className="mt-1 flex gap-1.5"><input type="number" value={mv} onChange={(e) => setMv(e.target.value)} placeholder={data.market_value_minor ? String(data.market_value_minor / 100) : "e.g. 1800000"} className="w-36 rounded-lg border border-border bg-background px-2 py-1.5 text-xs" />
                      <button type="button" disabled={!mv} onClick={() => act(() => setMarketValue(claimId, userId, Number(mv)))} className="px-2.5 rounded-lg border border-border text-[11px] font-bold hover:bg-muted">Set</button></div>
                  </label>
                  <button type="button" onClick={async () => { try { await applyRepairReserve(claimId, userId); onReserveChanged(); } catch (e: any) { setError(e.message); } }}
                    className="px-3 py-2 rounded-lg bg-primary text-primary-foreground text-[11px] font-bold">Use as own-damage reserve</button>
                </div>
              )}
            </div>
          </div>
        )}
        {data && data.lines.length === 0 && <p className="text-xs text-muted-foreground">No repair lines yet. Add parts from the catalogue or enter a line by hand; the total feeds the suggested own-damage reserve.</p>}
      </div>
    </section>
  );
}
