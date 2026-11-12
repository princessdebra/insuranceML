import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useRoleLogin } from "@/lib/useRoleLogin";
import type { Role } from "@/lib/roles";

type Props = { role: Role; icon: string; title: string; subtitle: string; idLabel: string; idPlaceholder: string; maxWidth?: string };

/** Compact sign-in card (ID + password) used by the SIU, repair-shop and reserving portals. */
export default function PortalLoginCard({ role, icon, title, subtitle, idLabel, idPlaceholder, maxWidth = "max-w-md" }: Props) {
  const navigate = useNavigate();
  const { id, setId, password, setPassword, loading, error, notice, submit } = useRoleLogin(role);
  const [show, setShow] = useState(false);
  return (
    <div className="relative flex min-h-screen w-full flex-col bg-background">
      <header className="flex items-center justify-between border-b border-primary/10 bg-card px-6 md:px-20 py-4">
        <div className="flex items-center gap-3 text-primary">
          <div className="w-10 h-10 bg-primary rounded-lg flex items-center justify-center text-primary-foreground"><span className="material-symbols-outlined">shield</span></div>
          <h2 className="text-foreground text-xl font-bold tracking-tight">Claims Intelligence AI</h2>
        </div>
        <button onClick={() => navigate("/")} className="flex items-center gap-1 text-muted-foreground hover:text-primary text-sm font-medium">
          <span className="material-symbols-outlined text-[20px]">chevron_left</span>Back to Home
        </button>
      </header>
      <main className="flex-1 flex items-center justify-center p-4 md:p-8">
        <div className={`w-full ${maxWidth} bg-card rounded-xl shadow-xl shadow-primary/5 border border-primary/10 p-8`}>
          <div className="size-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4"><span className="material-symbols-outlined text-3xl">{icon}</span></div>
          <h1 className="text-2xl font-bold text-foreground">{title}</h1>
          <p className="text-sm text-muted-foreground mt-1 mb-5">{subtitle}</p>
          {notice && <p className="mb-3 p-3 rounded-lg bg-primary/10 text-primary text-sm" role="status">{notice}</p>}
          <form onSubmit={submit} className="space-y-4" noValidate>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="login-id" className="text-foreground text-sm font-semibold">{idLabel}</label>
              <input id="login-id" value={id} onChange={(e) => setId(e.target.value)} placeholder={idPlaceholder} autoComplete="username" autoCapitalize="characters"
                className="rounded-lg border border-border bg-background px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary/30" />
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="login-password" className="text-foreground text-sm font-semibold">Password</label>
              <div className="relative flex items-center">
                <input id="login-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Enter your password" type={show ? "text" : "password"} autoComplete="current-password"
                  className="w-full rounded-lg border border-border bg-background px-3 py-2.5 pr-11 text-sm outline-none focus:ring-2 focus:ring-primary/30" />
                <button type="button" onClick={() => setShow(!show)} aria-label={show ? "Hide password" : "Show password"} className="absolute right-3 text-muted-foreground hover:text-primary">
                  <span className="material-symbols-outlined text-[20px]">{show ? "visibility_off" : "visibility"}</span>
                </button>
              </div>
            </div>
            {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
            <button type="submit" disabled={loading} className="w-full px-4 py-3 rounded-lg bg-primary text-primary-foreground text-sm font-bold disabled:opacity-50">
              {loading ? "Signing in..." : "Sign in"}
            </button>
          </form>
          <p className="text-[11px] text-muted-foreground mt-4">Forgot your password? Ask an administrator to reset it.</p>
        </div>
      </main>
    </div>
  );
}
