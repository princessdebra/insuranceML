import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { getSiuTeam, SiuMember } from "@/lib/hub";

export default function SiuLogin() {
  const navigate = useNavigate();
  const [members, setMembers] = useState<SiuMember[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { getSiuTeam().then((r) => setMembers(r.members)).catch(() => setError("Could not load the SIU team.")); }, []);

  const enter = (m: SiuMember) => {
    localStorage.setItem("siuId", m.member_id);
    localStorage.setItem("siuName", m.name);
    navigate("/siu/messages");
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
        <div className="w-full max-w-md bg-card rounded-xl shadow-xl shadow-primary/5 border border-primary/10 p-8">
          <div className="size-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4"><span className="material-symbols-outlined text-3xl">policy</span></div>
          <h1 className="text-2xl font-bold text-foreground">Special Investigations Unit</h1>
          <p className="text-sm text-muted-foreground mt-1 mb-5">Choose your name to see claims escalated to the SIU.</p>
          {error && <p className="text-xs text-destructive mb-2">{error}</p>}
          <div className="rounded-lg border border-border divide-y divide-border">
            {members.map((m) => (
              <button key={m.member_id} onClick={() => enter(m)} className="w-full text-left px-4 py-3 hover:bg-muted/50 transition-colors flex items-center justify-between gap-3">
                <span><span className="block text-sm font-bold text-foreground">{m.name}</span><span className="block text-xs text-muted-foreground">{m.email}</span></span>
                <span className="text-[10px] font-mono text-muted-foreground">{m.member_id}</span>
              </button>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}
