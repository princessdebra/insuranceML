import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useOptionalHub } from "./HubProvider";

const ICON: Record<string, string> = {
  message: "chat", availability_request: "event_available", callback_request: "phone_callback",
  inspection_assigned: "assignment_turned_in", no_assessor: "person_alert", escalation: "priority_high",
};

export default function NotificationBell() {
  const hub = useOptionalHub();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  if (!hub) return null;

  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen((o) => !o)} className="relative text-muted-foreground hover:text-primary transition-colors flex items-center" aria-label="Notifications">
        <span className="material-symbols-outlined">notifications</span>
        {hub.unread > 0 && (
          <span className="absolute -top-1.5 -right-2 min-w-[18px] h-[18px] px-1 rounded-full bg-destructive text-destructive-foreground text-[10px] font-black flex items-center justify-center border-2 border-card">
            {hub.unread > 9 ? "9+" : hub.unread}
          </span>
        )}
      </button>
      {open && (
        <div className="absolute right-0 mt-3 w-[min(92vw,380px)] rounded-xl border border-border bg-card shadow-2xl z-50 overflow-hidden">
          <div className="flex items-center justify-between px-4 py-3 border-b border-border">
            <p className="text-sm font-black text-foreground">Notifications</p>
            <div className="flex items-center gap-3">
              <span className={`text-[10px] font-bold flex items-center gap-1 ${hub.connected ? "text-emerald-600" : "text-muted-foreground"}`}>
                <span className={`size-1.5 rounded-full ${hub.connected ? "bg-emerald-500" : "bg-muted-foreground"}`} />{hub.connected ? "Live" : "Reconnecting"}
              </span>
              {hub.unread > 0 && <button type="button" onClick={() => hub.markRead()} className="text-[11px] font-bold text-primary hover:underline">Mark all read</button>}
            </div>
          </div>
          <div className="max-h-[420px] overflow-y-auto divide-y divide-border">
            {hub.notifications.length === 0 && <p className="p-6 text-center text-xs text-muted-foreground">Nothing yet.</p>}
            {hub.notifications.map((n) => (
              <button
                key={n.notif_id}
                type="button"
                onClick={() => { setOpen(false); hub.markRead([n.notif_id]); if (n.link) navigate(n.link); }}
                className={`w-full text-left px-4 py-3 flex gap-3 hover:bg-muted/40 transition-colors ${n.read_at ? "" : "bg-primary/5"}`}
              >
                <span className="material-symbols-outlined text-primary text-[20px] mt-0.5">{ICON[n.kind] || "notifications"}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-bold text-foreground leading-snug">{n.title}</span>
                  {n.body && <span className="block text-xs text-muted-foreground mt-0.5 line-clamp-2">{n.body}</span>}
                  <span className="block text-[10px] text-muted-foreground/70 mt-1">{new Date(n.created_at.replace(" ", "T") + "Z").toLocaleString("en-KE", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}</span>
                </span>
                {!n.read_at && <span className="size-2 rounded-full bg-primary mt-1.5 shrink-0" />}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
