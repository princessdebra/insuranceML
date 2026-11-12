import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import RepairShopLayout from "@/layouts/RepairShopLayout";
import { useOptionalHub } from "@/components/hub/HubProvider";
import { Appointment, formatSlot, getShop, listAppointments, RepairShop, setShopAvailability } from "@/lib/hub";
import { getSessionId } from "@/lib/session";

const STATUS: Record<string, { label: string; cls: string }> = {
  awaiting_shop: { label: "Needs your reply", cls: "bg-amber-100 text-amber-800 border-amber-200" },
  negotiating: { label: "Agreeing a time", cls: "bg-sky-100 text-sky-800 border-sky-200" },
  scheduled: { label: "Scheduled", cls: "bg-emerald-100 text-emerald-800 border-emerald-200" },
};

export default function RepairShopDashboard() {
  const id = getSessionId("repair_shop") || "";
  const hub = useOptionalHub();
  const [shop, setShop] = useState<RepairShop | null>(null);
  const [appts, setAppts] = useState<Appointment[]>([]);

  const load = useCallback(async () => {
    if (!id) return;
    const [s, a] = await Promise.all([getShop(id), listAppointments({ shop_id: id })]);
    setShop(s.shop); setAppts(a.appointments.filter((x) => x.status !== "cancelled"));
  }, [id]);
  useEffect(() => { load().catch(() => undefined); }, [load]);
  useEffect(() => hub?.subscribe((ev) => { if (ev.type === "appointment") load().catch(() => undefined); }), [hub, load]);

  const toggle = async () => {
    if (!shop) return;
    const next = shop.availability === "busy" ? "available" : "busy";
    await setShopAvailability(shop.shop_id, next);
    setShop({ ...shop, availability: next });
  };

  const pending = appts.filter((a) => a.status !== "scheduled");
  const scheduled = appts.filter((a) => a.status === "scheduled");

  return (
    <RepairShopLayout>
      <div className="p-6 md:p-8 max-w-5xl mx-auto w-full space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-2xl font-bold text-foreground">{shop?.name || "Your workshop"}</h2>
            <p className="text-sm text-muted-foreground">{shop?.location}</p>
          </div>
          {shop && (
            <button onClick={toggle} className={`flex items-center gap-3 rounded-xl border px-4 py-2.5 text-left ${shop.availability === "busy" ? "border-amber-300 bg-amber-50" : "border-emerald-300 bg-emerald-50"}`}>
              <span className={`size-3 rounded-full ${shop.availability === "busy" ? "bg-amber-500" : "bg-emerald-500"}`} />
              <span>
                <span className="block text-sm font-black text-foreground">{shop.availability === "busy" ? "Marked as busy" : "Marked as available"}</span>
                <span className="block text-[11px] text-muted-foreground">Tap to switch. Analysts see this when choosing a shop.</span>
              </span>
            </button>
          )}
        </div>

        <section>
          <h3 className="text-sm font-black uppercase tracking-widest text-muted-foreground mb-3">Needs attention ({pending.length})</h3>
          {pending.length === 0 ? <p className="text-sm text-muted-foreground rounded-xl border border-dashed border-border p-6 text-center">No requests waiting.</p> : (
            <div className="grid gap-3">{pending.map((a) => <ApptCard key={a.appt_id} a={a} />)}</div>
          )}
        </section>
        <section>
          <h3 className="text-sm font-black uppercase tracking-widest text-muted-foreground mb-3">Scheduled inspections ({scheduled.length})</h3>
          {scheduled.length === 0 ? <p className="text-sm text-muted-foreground rounded-xl border border-dashed border-border p-6 text-center">Nothing scheduled yet.</p> : (
            <div className="grid gap-3">{scheduled.map((a) => <ApptCard key={a.appt_id} a={a} />)}</div>
          )}
        </section>
      </div>
    </RepairShopLayout>
  );
}

function ApptCard({ a }: { a: Appointment }) {
  const st = STATUS[a.status];
  return (
    <div className="rounded-xl border border-border bg-card p-4 flex flex-wrap items-center gap-x-5 gap-y-2">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-black text-foreground">Claim {a.claim_id}</p>
        <p className="text-xs text-muted-foreground">{formatSlot(a.date, a.start_time, a.end_time)}</p>
      </div>
      {st && <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-1 rounded-full border ${st.cls}`}>{st.label}</span>}
      <div className="flex gap-2">
        <Link to={`/repair-shop/messages/${a.thread_id}`} className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold flex items-center gap-1.5"><span className="material-symbols-outlined text-[16px]">chat</span>Open chat</Link>
        <Link to={`/repair-shop/${a.claim_id}`} className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted flex items-center gap-1.5"><span className="material-symbols-outlined text-[16px]">request_quote</span>Submit estimate</Link>
      </div>
    </div>
  );
}
