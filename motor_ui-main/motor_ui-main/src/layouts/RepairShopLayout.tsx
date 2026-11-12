import { ReactNode, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import NotificationBell from "@/components/hub/NotificationBell";
import { useOptionalHub } from "@/components/hub/HubProvider";
import { listThreads } from "@/lib/hub";
import { ROLE_LOGIN } from "@/lib/roles";
import { getSessionId, getSessionName, logout } from "@/lib/session";

const navItems = [
  { label: "Dashboard", icon: "dashboard", path: "/repair-shop/dashboard" },
  { label: "Messages", icon: "forum", path: "/repair-shop/messages" },
];

export default function RepairShopLayout({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const id = getSessionId("repair_shop") || "";
  const name = getSessionName("repair_shop") || "Repair shop";
  const hub = useOptionalHub();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [unread, setUnread] = useState(0);

  useEffect(() => { if (!id) navigate("/repair-shop/login", { replace: true }); }, [id, navigate]);
  useEffect(() => {
    if (!id) return;
    const load = () => listThreads("repair_shop", id).then((r) => setUnread(r.threads.reduce((n, t) => n + t.unread, 0))).catch(() => undefined);
    load();
    return hub?.subscribe((ev) => { if (ev.type === "message" || ev.type === "read") load(); });
  }, [id, hub, location.pathname]);

  return (
    <div className="flex h-screen w-full overflow-hidden bg-background">
      {mobileMenuOpen && <div className="fixed inset-0 bg-black/40 z-40 md:hidden" onClick={() => setMobileMenuOpen(false)} />}
      <aside className={`fixed inset-y-0 left-0 z-50 w-64 flex-shrink-0 bg-card border-r border-border flex flex-col transform transition-transform duration-200 ease-out md:static md:translate-x-0 ${mobileMenuOpen ? "translate-x-0" : "-translate-x-full"}`}>
        <div className="p-6">
          <div className="flex items-center gap-3 mb-8">
            <div className="w-10 h-10 bg-primary rounded-lg flex items-center justify-center text-primary-foreground"><span className="material-symbols-outlined">build</span></div>
            <div className="flex flex-col">
              <h2 className="text-sm font-bold uppercase tracking-wider text-primary">Claims Intelligence AI</h2>
              <span className="text-[10px] text-muted-foreground">Repair Shop Portal</span>
            </div>
          </div>
          <div className="flex items-center gap-3 p-3 bg-background rounded-xl mb-8">
            <div className="size-10 rounded-full bg-primary/20 flex items-center justify-center text-primary font-bold text-xs">{name.split(" ").slice(0, 2).map((n) => n[0]).join("")}</div>
            <div className="flex flex-col min-w-0">
              <span className="text-sm font-semibold text-foreground truncate">{name}</span>
              <span className="text-xs text-muted-foreground">{id}</span>
            </div>
          </div>
          <nav className="space-y-1">
            {navItems.map((item) => {
              const active = location.pathname === item.path || (item.path.endsWith("messages") && location.pathname.startsWith(item.path));
              return (
                <Link key={item.label} to={item.path} onClick={() => setMobileMenuOpen(false)}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors ${active ? "bg-primary/10 text-primary" : "text-muted-foreground hover:bg-primary/10 hover:text-primary"}`}>
                  <span className="material-symbols-outlined text-xl">{item.icon}</span>
                  <span className="text-sm font-medium flex-1">{item.label}</span>
                  {item.label === "Messages" && unread > 0 && <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-primary text-primary-foreground text-[10px] font-black flex items-center justify-center">{unread}</span>}
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="mt-auto p-6 pt-0">
          <button onClick={() => { logout().then(() => navigate(ROLE_LOGIN["repair_shop"])); }}
            className="flex items-center gap-3 w-full px-3 py-2 text-muted-foreground hover:text-destructive transition-colors">
            <span className="material-symbols-outlined text-[20px]">logout</span><span className="text-sm font-medium">Logout</span>
          </button>
        </div>
      </aside>
      <main className="flex-1 flex flex-col overflow-y-auto bg-background min-w-0">
        <header className="h-16 bg-card border-b border-border flex items-center justify-between px-4 sm:px-8 sticky top-0 z-10 gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <button type="button" className="md:hidden flex items-center justify-center size-9 rounded-lg border border-border shrink-0" aria-label="Menu" onClick={() => setMobileMenuOpen((v) => !v)}>
              <span className="material-symbols-outlined">{mobileMenuOpen ? "close" : "menu"}</span>
            </button>
            <h1 className="text-base sm:text-lg font-bold text-foreground truncate">Repair Shop Portal</h1>
          </div>
          <NotificationBell />
        </header>
        {children}
      </main>
    </div>
  );
}
