import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Appointment, createAppointment, formatSlot, listAppointments, listShops, openThread, RepairShop, requestCallback,
} from "@/lib/hub";

// Analyst picks a repair shop (three closest to the accident are suggested, the
// rest are found by typing the start of the name), proposes an inspection
// window, and the request goes to the shop as a chat message. The inspection
// is only scheduled once the shop confirms (or they agree a time in the chat).

const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10); };

function ShopRow({ s, active, onPick }: { s: RepairShop; active: boolean; onPick: () => void }) {
  return (
    <button
      type="button"
      onClick={onPick}
      className={`w-full flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-all
        ${active ? "border-primary bg-primary/5 ring-2 ring-primary/20" : "border-border hover:border-primary/50 hover:bg-muted/40"}`}
    >
      <span className={`size-9 rounded-full flex items-center justify-center shrink-0 ${active ? "bg-primary text-primary-foreground" : "bg-primary/10 text-primary"}`}>
        <span className="material-symbols-outlined text-[18px]">{active ? "check" : "build"}</span>
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-black text-foreground truncate">{s.name}</span>
        <span className="block text-[11px] text-muted-foreground truncate">{s.location}</span>
      </span>
      <span className="flex flex-col items-end gap-1 shrink-0">
        {s.distance_km != null && <span className="text-[11px] font-bold text-primary tabular-nums">{s.distance_km} km</span>}
        <span className={`text-[9px] font-black uppercase tracking-wider px-1.5 py-0.5 rounded-full border ${s.availability === "busy" ? "bg-amber-100 text-amber-800 border-amber-200" : "bg-emerald-100 text-emerald-800 border-emerald-200"}`}>
          {s.availability === "busy" ? "Busy" : "Available"}
        </span>
      </span>
    </button>
  );
}

export default function AssignRepairShopModal({ claimId, analystId, onClose }: { claimId: string; analystId: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [suggested, setSuggested] = useState<RepairShop[]>([]);
  const [place, setPlace] = useState<string | null>(null);
  const [resolved, setResolved] = useState<{ town: string; matched: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<RepairShop[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<RepairShop | null>(null);
  const [date, setDate] = useState(tomorrow());
  const [start, setStart] = useState("08:00");
  const [end, setEnd] = useState("11:00");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [existing, setExisting] = useState<Appointment | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    (async () => {
      try {
        const [s, a] = await Promise.all([listShops(claimId, { limit: 3 }), listAppointments({ claim_id: claimId })]);
        setSuggested(s.shops); setPlace(s.accident_location); setResolved(s.resolved);
        setExisting(a.appointments.find((x) => x.status !== "cancelled") || null);
        if (s.shops[0]) setSelected(s.shops[0]);
      } catch (e: any) { setError(e.message); } finally { setLoading(false); }
    })();
  }, [claimId]);

  // Server-side search: names starting with what's typed, nearest first.
  useEffect(() => {
    const q = query.trim();
    if (!q) { setResults(null); setSearching(false); return; }
    setSearching(true);
    const mine = ++seq.current;
    const t = setTimeout(() => {
      listShops(claimId, { q, limit: 30 })
        .then((r) => { if (mine === seq.current) setResults(r.shops); })
        .catch(() => { if (mine === seq.current) setResults([]); })
        .finally(() => { if (mine === seq.current) setSearching(false); });
    }, 200);
    return () => clearTimeout(t);
  }, [query, claimId]);

  const go = async (fn: () => Promise<{ thread_id: string }>) => {
    setBusy(true); setError(null);
    try { navigate(`/analyst/messages/${(await fn()).thread_id}`); } catch (e: any) { setError(e.message); setBusy(false); }
  };
  const send = () => selected && go(() => createAppointment({ claim_id: claimId, shop_id: selected.shop_id, analyst_id: analystId, date, start_time: start, end_time: end }));
  const chatNow = () => selected && go(() => openThread({ claim_id: claimId, shop_id: selected.shop_id, analyst_id: analystId }));
  const callback = () => selected && go(() => requestCallback({ claim_id: claimId, shop_id: selected.shop_id, analyst_id: analystId }));

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-xl max-h-[92vh] overflow-y-auto rounded-2xl bg-card border border-border shadow-2xl">
        <div className="px-6 pt-5 pb-4 border-b border-border flex items-start justify-between gap-4">
          <div>
            <p className="text-[10px] font-black uppercase tracking-[0.18em] text-muted-foreground">Claim {claimId}</p>
            <h2 className="text-lg font-black text-foreground">Assign repair shop</h2>
          </div>
          <button type="button" onClick={onClose} className="size-8 rounded-lg hover:bg-muted flex items-center justify-center"><span className="material-symbols-outlined">close</span></button>
        </div>

        <div className="p-6 space-y-5">
          {existing && (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 flex items-start gap-2">
              <span className="material-symbols-outlined text-[18px]">info</span>
              <div className="flex-1">
                <p className="font-bold">{existing.shop_name} already has a {existing.status === "scheduled" ? "scheduled inspection" : "pending request"} for this claim ({formatSlot(existing.date, existing.start_time, existing.end_time)}).</p>
                <p className="mt-0.5">Sending a new request replaces it. <button type="button" className="font-bold underline" onClick={() => navigate(`/analyst/messages/${existing.thread_id}`)}>Open that conversation</button></p>
              </div>
            </div>
          )}

          <div className="rounded-xl bg-muted/40 border border-border p-3 flex items-start gap-2.5">
            <span className="material-symbols-outlined text-primary text-[20px]">location_on</span>
            <div className="text-xs">
              <p className="font-bold text-foreground">Accident location: {place || "not recorded"}</p>
              <p className="text-muted-foreground mt-0.5">
                {resolved ? `Closest repair shops to ${resolved.town} are suggested first.` : "We couldn't place this location on the map, so suggestions aren't ranked by distance."}
              </p>
            </div>
          </div>

          {loading ? <p className="text-sm text-muted-foreground">Loading repair shops…</p> : (
            <>
              <div className="space-y-2">
                <p className="text-xs font-bold text-foreground">Suggested near the accident</p>
                {suggested.map((s) => <ShopRow key={s.shop_id} s={s} active={selected?.shop_id === s.shop_id} onPick={() => setSelected(s)} />)}
                {suggested.length === 0 && <p className="text-xs text-muted-foreground">No suggestions available. Search below.</p>}
              </div>

              <div>
                <label className="text-xs font-bold text-foreground">Or search a different repair shop</label>
                <div className="mt-1.5 flex items-center gap-2 rounded-xl border border-border bg-background px-3 focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/20 transition-all">
                  <span className="material-symbols-outlined text-muted-foreground text-[20px]">search</span>
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Type the first letters of the name, e.g. A"
                    className="w-full bg-transparent py-3 text-sm outline-none placeholder:text-muted-foreground"
                  />
                  {searching && <span className="material-symbols-outlined text-muted-foreground text-[18px] animate-spin">progress_activity</span>}
                  {query && !searching && <button type="button" onClick={() => setQuery("")} className="text-muted-foreground hover:text-foreground"><span className="material-symbols-outlined text-[18px]">close</span></button>}
                </div>
                {results && (
                  <div className="mt-2 space-y-2 max-h-[260px] overflow-y-auto pr-1">
                    {results.length === 0 && !searching && <p className="text-xs text-muted-foreground px-1 py-3">No repair shop matches “{query.trim()}”.</p>}
                    {results.map((s) => <ShopRow key={s.shop_id} s={s} active={selected?.shop_id === s.shop_id} onPick={() => setSelected(s)} />)}
                  </div>
                )}
              </div>

              {selected && (
                <div className="flex flex-wrap gap-2 items-center">
                  <span className="text-xs text-muted-foreground mr-1">Selected: <span className="font-bold text-foreground">{selected.name}</span></span>
                  {selected.phone && (
                    <a href={`tel:${selected.phone.split(",")[0].trim()}`} className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted flex items-center gap-1.5">
                      <span className="material-symbols-outlined text-[16px]">call</span>Call
                    </a>
                  )}
                  <button type="button" disabled={busy} onClick={chatNow} className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted flex items-center gap-1.5">
                    <span className="material-symbols-outlined text-[16px]">chat</span>Chat now
                  </button>
                  {selected.availability === "busy" && (
                    <button type="button" disabled={busy} onClick={callback} className="px-3 py-1.5 rounded-lg border border-amber-300 bg-amber-50 text-amber-900 text-xs font-bold hover:bg-amber-100 flex items-center gap-1.5">
                      <span className="material-symbols-outlined text-[16px]">phone_callback</span>Request a callback
                    </button>
                  )}
                </div>
              )}

              <div>
                <p className="text-xs font-bold text-foreground mb-1.5">Proposed inspection window</p>
                <div className="grid grid-cols-3 gap-2">
                  <label className="text-[10px] font-bold text-muted-foreground">Date<input type="date" min={new Date().toISOString().slice(0, 10)} value={date} onChange={(e) => setDate(e.target.value)} className="mt-0.5 w-full rounded-lg border border-border bg-background px-2 py-2 text-sm" /></label>
                  <label className="text-[10px] font-bold text-muted-foreground">From<input type="time" value={start} onChange={(e) => setStart(e.target.value)} className="mt-0.5 w-full rounded-lg border border-border bg-background px-2 py-2 text-sm" /></label>
                  <label className="text-[10px] font-bold text-muted-foreground">To<input type="time" value={end} onChange={(e) => setEnd(e.target.value)} className="mt-0.5 w-full rounded-lg border border-border bg-background px-2 py-2 text-sm" /></label>
                </div>
                <p className="text-[11px] text-muted-foreground mt-2">The shop is asked if they're free. The inspection is only scheduled, and the assessor only told where to go, once they confirm or you agree a time in the chat.</p>
              </div>
            </>
          )}
          {error && <p className="text-xs text-destructive font-medium">{error}</p>}
        </div>

        <div className="px-6 py-4 border-t border-border flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg border border-border text-sm font-bold hover:bg-muted">Cancel</button>
          <button type="button" disabled={!selected || busy || end <= start} onClick={send} className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-bold disabled:opacity-50 flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">send</span>{busy ? "Sending…" : "Ask shop if they're free"}
          </button>
        </div>
      </div>
    </div>
  );
}
