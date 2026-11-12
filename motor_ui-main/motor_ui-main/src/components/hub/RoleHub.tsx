import { useEffect, useState } from "react";
import { Outlet, useNavigate } from "react-router-dom";
import { HubProvider, useHub } from "./HubProvider";
import { HubNotification } from "@/lib/hub";
import { getSessionId } from "@/lib/session";

// Layout routes: keep ONE live connection per signed-in role while the user
// moves between pages of that portal.
export const AnalystHub = () => (
  <HubProvider role="analyst" userId={getSessionId("analyst") || ""}><Outlet /></HubProvider>
);
export const RepairShopHub = () => (
  <HubProvider role="repair_shop" userId={getSessionId("repair_shop") || ""}><Outlet /></HubProvider>
);
export const SiuHub = () => (
  <HubProvider role="siu" userId={getSessionId("siu") || ""}><Outlet /></HubProvider>
);
export const AssessorHub = () => (
  <HubProvider role="assessor" userId={getSessionId("assessor") || ""}>
    <Outlet />
    <InspectionBanner />
  </HubProvider>
);

/** Pop-up for the assessor: "go to <repair shop> to assess claim X". Shown for every unread assignment until dismissed. */
function InspectionBanner() {
  const hub = useHub();
  const navigate = useNavigate();
  const [dismissed, setDismissed] = useState<number[]>([]);
  const pending: HubNotification[] = hub.notifications.filter((n) => n.kind === "inspection_assigned" && !n.read_at && !dismissed.includes(n.notif_id));
  const n = pending[0];
  useEffect(() => { setDismissed((d) => d); }, [hub.unread]);
  if (!n) return null;
  const m = n.meta || {};
  const day = m.date ? new Date(`${m.date}T00:00:00`).toLocaleDateString("en-KE", { weekday: "long", day: "numeric", month: "long", year: "numeric" }) : "";
  const close = () => { setDismissed((d) => [...d, n.notif_id]); hub.markRead([n.notif_id]); };
  return (
    <div className="fixed inset-0 z-[90] flex items-start sm:items-center justify-center bg-black/55 p-4 overflow-y-auto">
      <div className="w-full max-w-md rounded-2xl bg-card border border-border shadow-2xl overflow-hidden animate-in fade-in zoom-in-95">
        <div className="bg-primary text-primary-foreground px-6 py-4 flex items-center gap-3">
          <span className="material-symbols-outlined text-3xl">assignment_turned_in</span>
          <div>
            <p className="text-[10px] font-black uppercase tracking-[0.18em] opacity-80">New inspection</p>
            <p className="text-base font-black leading-tight">Repair shop inspection scheduled</p>
          </div>
        </div>
        <div className="p-6 space-y-4">
          <p className="text-sm text-foreground leading-relaxed">
            You must go to <span className="font-black">{m.shop_name || "the repair shop"}</span> to assess claim <span className="font-black">{n.claim_id}</span>.
          </p>
          <div className="rounded-xl bg-muted/40 border border-border divide-y divide-border text-sm">
            <div className="px-4 py-2.5 flex gap-3"><span className="material-symbols-outlined text-primary text-[20px]">event</span><div><p className="font-bold text-foreground">{day}</p><p className="text-muted-foreground text-xs">{m.start} to {m.end}</p></div></div>
            <div className="px-4 py-2.5 flex gap-3"><span className="material-symbols-outlined text-primary text-[20px]">location_on</span><div><p className="font-bold text-foreground">{m.shop_name}</p><p className="text-muted-foreground text-xs">{m.shop_location}</p></div></div>
          </div>
          {pending.length > 1 && <p className="text-[11px] text-muted-foreground">{pending.length - 1} more inspection{pending.length > 2 ? "s" : ""} waiting after this one.</p>}
          <div className="flex gap-2 pt-1">
            <button onClick={close} className="flex-1 px-4 py-2.5 rounded-lg border border-border text-sm font-bold hover:bg-muted">Got it</button>
            <button onClick={() => { close(); navigate(`/assessor/claim/${n.claim_id}`); }} className="flex-1 px-4 py-2.5 rounded-lg bg-primary text-primary-foreground text-sm font-bold">Open claim</button>
          </div>
        </div>
      </div>
    </div>
  );
}
