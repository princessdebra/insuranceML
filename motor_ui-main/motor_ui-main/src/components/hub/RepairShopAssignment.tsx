import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import AssignRepairShopModal from "./AssignRepairShopModal";
import { useOptionalHub } from "./HubProvider";
import { Appointment, formatSlot, listAppointments } from "@/lib/hub";
import { getSessionId } from "@/lib/session";

const STATUS: Record<string, { label: string; cls: string }> = {
  awaiting_shop: { label: "Waiting for the shop to reply", cls: "bg-amber-50 border-amber-200 text-amber-900" },
  negotiating: { label: "Agreeing a time with the shop", cls: "bg-sky-50 border-sky-200 text-sky-900" },
  scheduled: { label: "Inspection scheduled", cls: "bg-emerald-50 border-emerald-200 text-emerald-900" },
};

/** "Assign repair shops" button for the analyst's claim view, plus the current appointment (if any). */
export default function RepairShopAssignment({ claimId }: { claimId: string }) {
  const analystId = getSessionId("analyst") || "";
  const hub = useOptionalHub();
  const [open, setOpen] = useState(false);
  const [appt, setAppt] = useState<Appointment | null>(null);

  const load = () => listAppointments({ claim_id: claimId }).then((r) => setAppt(r.appointments.find((a) => a.status !== "cancelled") || null)).catch(() => undefined);
  useEffect(() => { load(); }, [claimId, open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => hub?.subscribe((ev) => { if (ev.type === "appointment" && ev.appointment?.claim_id === claimId) setAppt(ev.appointment.status === "cancelled" ? null : ev.appointment); }), [hub, claimId]);

  const st = appt ? STATUS[appt.status] : null;
  return (
    <>
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <button type="button" onClick={() => setOpen(true)} className="inline-flex items-center gap-2 self-start px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-bold hover:bg-primary/90 shadow-sm">
          <span className="material-symbols-outlined text-[18px]">build</span>
          {appt ? "Change repair shop" : "Assign repair shop"}
        </button>
        {appt && st && (
          <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-3 py-2 text-xs ${st.cls}`}>
            <span className="material-symbols-outlined text-[18px]">{appt.status === "scheduled" ? "event_available" : "schedule"}</span>
            <span className="font-bold">{st.label}</span>
            <span>{appt.shop_name} · {formatSlot(appt.date, appt.start_time, appt.end_time)}</span>
            <Link to={`/analyst/messages/${appt.thread_id}`} className="font-bold underline">Open chat</Link>
          </div>
        )}
      </div>
      {open && <AssignRepairShopModal claimId={claimId} analystId={analystId} onClose={() => setOpen(false)} />}
    </>
  );
}
