import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listShops, RepairShop } from "@/lib/hub";

export default function RepairShopLogin() {
  const navigate = useNavigate();
  const [shops, setShops] = useState<RepairShop[]>([]);
  const [q, setQ] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { listShops().then((r) => setShops(r.shops)).catch(() => setError("Could not load the repair shop list.")); }, []);
  const filtered = useMemo(() => {
    const ql = q.trim().toLowerCase();
    return (ql ? shops.filter((s) => s.name.toLowerCase().includes(ql) || (s.location || "").toLowerCase().includes(ql) || s.shop_id.toLowerCase() === ql) : shops).slice(0, 60);
  }, [shops, q]);

  const enter = (s: RepairShop) => {
    localStorage.setItem("repairShopId", s.shop_id);
    localStorage.setItem("repairShopName", s.name);
    navigate("/repair-shop/dashboard");
  };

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
        <div className="w-full max-w-xl bg-card rounded-xl shadow-xl shadow-primary/5 border border-primary/10 p-8">
          <div className="size-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4"><span className="material-symbols-outlined text-3xl">build</span></div>
          <h1 className="text-2xl font-bold text-foreground">Repair Shop Portal</h1>
          <p className="text-sm text-muted-foreground mt-1 mb-5">Choose your workshop to see inspection requests and message the claims team.</p>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search your workshop name or area…" className="w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary/30 mb-3" />
          {error && <p className="text-xs text-destructive mb-2">{error}</p>}
          <div className="max-h-[360px] overflow-y-auto rounded-lg border border-border divide-y divide-border">
            {filtered.map((s) => (
              <button key={s.shop_id} onClick={() => enter(s)} className="w-full text-left px-4 py-3 hover:bg-muted/50 transition-colors flex items-center justify-between gap-3">
                <span className="min-w-0"><span className="block text-sm font-bold text-foreground truncate">{s.name}</span><span className="block text-xs text-muted-foreground truncate">{s.location}</span></span>
                <span className="text-[10px] font-mono text-muted-foreground">{s.shop_id}</span>
              </button>
            ))}
            {filtered.length === 0 && <p className="p-6 text-center text-xs text-muted-foreground">No workshop matches.</p>}
          </div>
        </div>
      </main>
    </div>
  );
}
