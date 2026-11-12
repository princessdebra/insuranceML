import { ReactNode, useEffect, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import NotificationBell from "@/components/hub/NotificationBell";
import { useOptionalHub } from "@/components/hub/HubProvider";
import { listThreads } from "@/lib/hub";
import { ROLE_LOGIN } from "@/lib/roles";
import { getSessionId, getSessionName, logout } from "@/lib/session";

interface AnalystLayoutProps {
  children: ReactNode;
  analystName?: string;
  analystId?: string;
}

const navItems = [
  { label: "Dashboard", icon: "dashboard", path: "/analyst/dashboard" },
  { label: "File a Claim (Phone)", icon: "add_call", path: "/analyst/file-claim" },
  { label: "Upload Claim Form", icon: "document_scanner", path: "/analyst/upload-claim-form" },
  { label: "File a Marine Claim", icon: "anchor", path: "/analyst/file-marine-claim" },
  { label: "All Claims", icon: "list_alt", path: "/analyst/claims" },
  { label: "Messages", icon: "forum", path: "/analyst/messages" },
  { label: "Claims Reserving", icon: "account_balance", path: "/analyst/reserving" },
  { label: "Settings", icon: "tune", path: "/analyst/settings" },
];

export default function AnalystLayout({ children, analystName, analystId }: AnalystLayoutProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const name = analystName || getSessionName("analyst") || "Claims Analyst";
  const id = analystId || getSessionId("analyst") || "";
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const hub = useOptionalHub();
  const [chatUnread, setChatUnread] = useState(0);
  useEffect(() => {
    if (!id) return;
    const load = () => listThreads("analyst", id).then((r) => setChatUnread(r.threads.reduce((n, t) => n + t.unread, 0))).catch(() => undefined);
    load();
    return hub?.subscribe((ev) => { if (ev.type === "message" || ev.type === "read") load(); });
  }, [id, hub, location.pathname]);

  return (
    <div className="flex h-screen w-full overflow-hidden bg-background">
      {/* Mobile backdrop */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/40 z-40 md:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar -- off-canvas drawer below md, static column at md+ */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 flex-shrink-0 bg-card border-r border-border flex flex-col
          transform transition-transform duration-200 ease-out
          md:static md:translate-x-0
          ${mobileMenuOpen ? "translate-x-0" : "-translate-x-full"}`}
      >
        <div className="p-6 pb-2 flex-1 min-h-0 overflow-y-auto">
          <div className="flex items-center gap-3 mb-6">
            <div className="w-10 h-10 bg-primary rounded-lg flex items-center justify-center text-primary-foreground">
              <span className="material-symbols-outlined">shield</span>
            </div>
            <div className="flex flex-col">
              <h2 className="text-sm font-bold uppercase tracking-wider text-primary">Claims Intelligence AI</h2>
              <span className="text-[10px] text-muted-foreground">Analyst Desk</span>
            </div>
          </div>
          <div className="flex items-center gap-3 p-3 bg-background rounded-xl mb-5">
            <div className="size-10 rounded-full bg-primary/20 flex items-center justify-center text-primary font-bold text-xs">
              {name.split(" ").map(n => n[0]).join("")}
            </div>
            <div className="flex flex-col">
              <span className="text-sm font-semibold text-foreground">{name}</span>
              <span className="text-xs text-muted-foreground">{id}</span>
            </div>
          </div>
          <nav className="space-y-1">
            {navItems.map((item) => {
              const isActive = location.pathname === item.path || (item.path === "/analyst/messages" && location.pathname.startsWith("/analyst/messages"));
              return (
                <Link
                  key={item.label}
                  to={item.path}
                  onClick={() => setMobileMenuOpen(false)}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors ${
                    isActive
                      ? "bg-primary/10 text-primary"
                      : "text-muted-foreground hover:bg-primary/10 hover:text-primary"
                  }`}
                >
                  <span className="material-symbols-outlined text-xl">{item.icon}</span>
                  <span className="text-sm font-medium flex-1">{item.label}</span>
                  {item.label === "Messages" && chatUnread > 0 && (
                    <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-primary text-primary-foreground text-[10px] font-black flex items-center justify-center">{chatUnread}</span>
                  )}
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="shrink-0 border-t border-border p-4">
          <button
            onClick={() => {
              logout().then(() => navigate(ROLE_LOGIN["analyst"]));
            }}
            className="flex items-center gap-3 w-full px-3 py-2 text-muted-foreground hover:text-destructive transition-colors"
          >
            <span className="material-symbols-outlined text-[20px]">logout</span>
            <span className="text-sm font-medium">Logout</span>
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 flex flex-col overflow-y-auto bg-background">
        <header className="h-16 bg-card border-b border-border flex items-center justify-between px-4 sm:px-8 sticky top-0 z-10 gap-2">
          <div className="flex items-center gap-2 sm:gap-4 min-w-0">
            <button
              type="button"
              className="md:hidden flex items-center justify-center size-9 rounded-lg border border-border text-foreground shrink-0"
              aria-label={mobileMenuOpen ? "Close menu" : "Open menu"}
              onClick={() => setMobileMenuOpen((v) => !v)}
            >
              <span className="material-symbols-outlined">{mobileMenuOpen ? "close" : "menu"}</span>
            </button>
            <button onClick={() => navigate(-1)} className="hidden sm:flex items-center gap-1 text-muted-foreground hover:text-primary transition-colors text-sm font-medium shrink-0">
              <span className="material-symbols-outlined text-[20px]">chevron_left</span>
              Back
            </button>
            <span className="hidden sm:block h-4 w-px bg-border"></span>
            <h1 className="text-base sm:text-lg font-bold text-foreground truncate">Analyst Portal</h1>
          </div>
          <div className="flex items-center gap-2 sm:gap-4 shrink-0">
            <Link
              to="/analyst/file-claim"
              className="flex items-center gap-2 px-3 sm:px-4 py-2 bg-primary text-primary-foreground rounded-lg text-xs sm:text-sm font-bold hover:bg-primary/90 transition-colors shadow-sm shadow-primary/20"
            >
              <span className="material-symbols-outlined text-[18px]">add_call</span>
              <span className="hidden sm:inline">File New Claim</span>
            </Link>
            <NotificationBell />
          </div>
        </header>
        {children}
      </main>
    </div>
  );
}
