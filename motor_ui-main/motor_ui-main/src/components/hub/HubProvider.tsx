import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchWsTicket } from "@/lib/authApi";
import { HubNotification, HubRole, hubWsUrl, listNotifications, markNotificationsRead } from "@/lib/hub";

// One live socket per signed-in user (analyst / repair shop / assessor). Chat
// screens subscribe to its events; the bell, toasts and the assessor's
// inspection banner are driven from here too.

type Handler = (event: any) => void;

type HubContextValue = {
  role: HubRole;
  userId: string;
  connected: boolean;
  notifications: HubNotification[];
  unread: number;
  toasts: HubNotification[];
  dismissToast: (id: number) => void;
  markRead: (ids?: number[]) => Promise<void>;
  send: (payload: object) => boolean;
  subscribe: (fn: Handler) => () => void;
  setFocus: (threadId: string | null) => void;
};

const HubContext = createContext<HubContextValue | null>(null);

export const useHub = () => {
  const ctx = useContext(HubContext);
  if (!ctx) throw new Error("useHub must be used inside HubProvider");
  return ctx;
};
export const useOptionalHub = () => useContext(HubContext);

export function HubProvider({ role, userId, children }: { role: HubRole; userId: string; children: ReactNode }) {
  const [connected, setConnected] = useState(false);
  const [notifications, setNotifications] = useState<HubNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [toasts, setToasts] = useState<HubNotification[]>([]);
  const wsRef = useRef<WebSocket | null>(null);
  const handlers = useRef(new Set<Handler>());
  const focusRef = useRef<string | null>(null);
  const navigate = useNavigate();

  const refresh = useCallback(async () => {
    if (!userId) return;
    try {
      const r = await listNotifications(role, userId);
      setNotifications(r.notifications);
      setUnread(r.unread);
    } catch { /* bell just stays as is */ }
  }, [role, userId]);

  useEffect(() => {
    if (!userId) return;
    let stopped = false;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout>;
    let ping: ReturnType<typeof setInterval>;
    refresh();

    const scheduleReconnect = () => {
      if (stopped) return;
      retry += 1;
      timer = setTimeout(open, Math.min(15000, 1000 * 2 ** Math.min(retry, 4)));
    };

    // Every (re)connect first gets a fresh one-time ticket: a ticket works once and expires after ~60 s, so a dropped
    // socket can never be re-opened with the old one. The server takes identity from the ticket, not from the URL.
    const open = async () => {
      if (stopped) return;
      let ticket: string;
      try {
        ticket = await fetchWsTicket();
      } catch {
        scheduleReconnect(); // session problems are handled by the API client (redirect to login); network ones just retry
        return;
      }
      if (stopped) return;
      const ws = new WebSocket(hubWsUrl(role, userId, ticket));
      wsRef.current = ws;
      ws.onopen = () => {
        retry = 0;
        setConnected(true);
        if (focusRef.current) ws.send(JSON.stringify({ type: "focus", thread_id: focusRef.current }));
        ping = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: "ping" })), 25000);
      };
      ws.onmessage = (e) => {
        let ev: any;
        try { ev = JSON.parse(e.data); } catch { return; }
        if (ev.type === "notification") {
          const n: HubNotification = ev.notification;
          setNotifications((cur) => [n, ...cur].slice(0, 40));
          setUnread((u) => u + 1);
          setToasts((t) => [...t, n]);
          setTimeout(() => setToasts((t) => t.filter((x) => x.notif_id !== n.notif_id)), 7000);
        }
        handlers.current.forEach((h) => h(ev));
      };
      ws.onclose = () => {
        clearInterval(ping);
        setConnected(false);
        scheduleReconnect();
      };
      ws.onerror = () => ws.close();
    };
    void open();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(ping);
      wsRef.current?.close();
    };
  }, [role, userId, refresh]);

  const value = useMemo<HubContextValue>(() => ({
    role, userId, connected, notifications, unread, toasts,
    dismissToast: (id) => setToasts((t) => t.filter((x) => x.notif_id !== id)),
    markRead: async (ids) => {
      await markNotificationsRead(role, userId, ids).catch(() => undefined);
      setNotifications((cur) => cur.map((n) => (!ids || ids.includes(n.notif_id) ? { ...n, read_at: n.read_at || "now" } : n)));
      setUnread((u) => (ids ? Math.max(0, u - ids.length) : 0));
    },
    send: (payload) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== 1) return false;
      ws.send(JSON.stringify(payload));
      return true;
    },
    subscribe: (fn) => { handlers.current.add(fn); return () => { handlers.current.delete(fn); }; },
    setFocus: (threadId) => {
      focusRef.current = threadId;
      const ws = wsRef.current;
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "focus", thread_id: threadId }));
    },
  }), [role, userId, connected, notifications, unread, toasts]);

  return (
    <HubContext.Provider value={value}>
      {children}
      {/* toasts */}
      <div className="fixed top-4 right-4 z-[100] flex flex-col gap-2 w-[min(92vw,360px)] pointer-events-none">
        {toasts.map((t) => (
          <button
            key={t.notif_id}
            type="button"
            onClick={() => { value.dismissToast(t.notif_id); value.markRead([t.notif_id]); if (t.link) navigate(t.link); }}
            className="pointer-events-auto text-left rounded-xl border border-border bg-card shadow-xl p-3 flex gap-3 items-start hover:bg-muted/40 transition-colors animate-in fade-in slide-in-from-top-2"
          >
            <span className="material-symbols-outlined text-primary mt-0.5">{t.kind === "message" ? "chat" : t.kind === "inspection_assigned" ? "assignment_turned_in" : "notifications_active"}</span>
            <span className="min-w-0">
              <span className="block text-sm font-bold text-foreground leading-snug">{t.title}</span>
              {t.body && <span className="block text-xs text-muted-foreground mt-0.5 line-clamp-2">{t.body}</span>}
            </span>
          </button>
        ))}
      </div>
    </HubContext.Provider>
  );
}
