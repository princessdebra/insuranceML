import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { whoami } from "@/lib/reserving";

const PEOPLE = [{ id: "ACT001", name: "Naomi Chebet" }, { id: "ACT002", name: "Peter Mutiso" }];

export default function ActuaryLogin() {
  const navigate = useNavigate();
  const [id, setId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const enter = async (userId: string, fallbackName?: string) => {
    setError(null);
    try {
      const r = await whoami(userId.toUpperCase());
      if (r.role !== "actuary") { setError("That ID doesn't have the reserving role."); return; }
      localStorage.setItem("actuaryId", userId.toUpperCase());
      localStorage.setItem("actuaryName", PEOPLE.find((p) => p.id === userId.toUpperCase())?.name || fallbackName || "Reserving actuary");
      navigate("/actuary/reserving");
    } catch { setError("Could not reach the server."); }
  };

  return (
    <div className="relative flex min-h-screen w-full flex-col bg-background">
      <header className="flex items-center justify-between border-b border-primary/10 bg-card px-6 md:px-20 py-4">
        <div className="flex items-center gap-3 text-primary"><div className="w-10 h-10 bg-primary rounded-lg flex items-center justify-center text-primary-foreground"><span className="material-symbols-outlined">shield</span></div><h2 className="text-foreground text-xl font-bold tracking-tight">Claims Intelligence AI</h2></div>
        <button onClick={() => navigate("/")} className="flex items-center gap-1 text-muted-foreground hover:text-primary text-sm font-medium"><span className="material-symbols-outlined text-[20px]">chevron_left</span>Back to Home</button>
      </header>
      <main className="flex-1 flex items-center justify-center p-4 md:p-8">
        <div className="w-full max-w-md bg-card rounded-xl shadow-xl shadow-primary/5 border border-primary/10 p-8">
          <div className="size-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4"><span className="material-symbols-outlined text-3xl">account_balance</span></div>
          <h1 className="text-2xl font-bold text-foreground">Reserving & actuarial</h1>
          <p className="text-sm text-muted-foreground mt-1 mb-5">Sign in with your reserving ID to set IBNR selections, assumptions and inflation indices.</p>
          <form onSubmit={(e) => { e.preventDefault(); if (id.trim()) enter(id.trim()); }} className="flex gap-2">
            <input value={id} onChange={(e) => setId(e.target.value)} placeholder="Reserving ID, e.g. ACT001" className="flex-1 rounded-lg border border-border bg-background px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary/30" />
            <button className="px-4 rounded-lg bg-primary text-primary-foreground text-sm font-bold">Sign in</button>
          </form>
          {error && <p className="text-xs text-destructive mt-2">{error}</p>}
          <div className="mt-5 rounded-lg border border-border divide-y divide-border">
            {PEOPLE.map((p) => (
              <button key={p.id} onClick={() => enter(p.id)} className="w-full text-left px-4 py-3 hover:bg-muted/50 flex items-center justify-between"><span className="text-sm font-bold text-foreground">{p.name}</span><span className="text-[10px] font-mono text-muted-foreground">{p.id}</span></button>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
