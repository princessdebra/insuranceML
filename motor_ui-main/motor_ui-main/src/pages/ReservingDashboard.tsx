import { useCallback, useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import AnalystLayout from "@/layouts/AnalystLayout";
import ActuaryLayout from "@/layouts/ActuaryLayout";
import PremiumSelect from "@/components/PremiumSelect";
import {
  adequacy, AdequacyReport, Coverage, COVERAGE_LABEL, COVERAGES, getAudit, getConfig, getInflation, importPartsCsv, importPremiumCsv, kes, methodsReport,
  MethodsReport, monitoring, MonitoringReport, monthlyReport, MonthlyReport, pct, putConfig, seedSample, selectMethod, setElr, takeSnapshot, triangle, TriangleView, whoami,
} from "@/lib/reserving";
import { getSessionId } from "@/lib/session";

// Motor reserving dashboard: what has been paid, what is expected to be paid, what the actuarial methods say the
// reserve should be, whether the book is drifting, and whether past estimates held up.

const TABS = [
  { id: "overview", label: "Payouts", icon: "payments" },
  { id: "methods", label: "Reserving methods", icon: "functions" },
  { id: "monitoring", label: "Loss ratio monitoring", icon: "monitoring" },
  { id: "adequacy", label: "Adequacy", icon: "fact_check" },
  { id: "assumptions", label: "Assumptions", icon: "tune" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const METHOD_LABEL: Record<string, string> = { CHAIN_LADDER: "Chain ladder", EXPECTED_LOSS_RATIO: "Expected loss ratio", BORNHUETTER_FERGUSON: "Bornhuetter-Ferguson" };
const COLORS: Record<Coverage, string> = { OWN_DAMAGE: "hsl(var(--primary))", THIRD_PARTY_PROPERTY: "#38bdf8", BODILY_INJURY: "#f59e0b" };

const prevMonth = () => { const d = new Date(); d.setMonth(d.getMonth() - 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };

export default function ReservingDashboard({ portal = "analyst" }: { portal?: "analyst" | "actuary" }) {
  const Layout = portal === "actuary" ? ActuaryLayout : AnalystLayout;
  const userId = (portal === "actuary" ? getSessionId("actuary") : getSessionId("analyst")) || "";
  const [role, setRole] = useState<"actuary" | "adjuster" | null>(null);
  const [tab, setTab] = useState<TabId>("overview");
  useEffect(() => { if (userId) whoami(userId).then((r) => setRole(r.role)).catch(() => undefined); }, [userId]);
  const isActuary = role === "actuary";

  return (
    <Layout>
      <div className="p-6 md:p-8 max-w-7xl mx-auto w-full space-y-6 pb-24">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-3">
          <div>
            <p className="text-[10px] font-black uppercase tracking-[0.18em] text-muted-foreground">Motor</p>
            <h1 className="text-2xl font-bold text-foreground">Claims reserving</h1>
            <p className="text-sm text-muted-foreground mt-1">Case reserves, expected payouts and the actuarial view of what is still to come.</p>
          </div>
          <span className={`self-start text-[10px] font-black uppercase tracking-wider px-3 py-1.5 rounded-full border ${isActuary ? "bg-primary/10 text-primary border-primary/30" : "bg-muted text-muted-foreground border-border"}`}>
            {isActuary ? "Reserving role: can change assumptions" : "View only: assumptions are changed by the reserving role"}
          </span>
        </div>
        <div className="flex gap-1.5 border-b border-border overflow-x-auto">
          {TABS.map((t) => (
            <button key={t.id} type="button" onClick={() => setTab(t.id)}
              className={`flex items-center gap-2 px-4 py-2.5 text-xs font-bold whitespace-nowrap border-b-2 -mb-px transition-colors ${tab === t.id ? "border-primary text-primary" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              <span className="material-symbols-outlined text-[18px]">{t.icon}</span>{t.label}
            </button>
          ))}
        </div>
        {tab === "overview" && <Overview />}
        {tab === "methods" && <Methods userId={userId} isActuary={isActuary} />}
        {tab === "monitoring" && <Monitoring />}
        {tab === "adequacy" && <Adequacy userId={userId} isActuary={isActuary} />}
        {tab === "assumptions" && <Assumptions userId={userId} isActuary={isActuary} />}
      </div>
    </Layout>
  );
}

const Card = ({ title, icon, right, children }: { title: string; icon: string; right?: React.ReactNode; children: React.ReactNode }) => (
  <section className="rounded-2xl border border-border bg-card shadow-sm">
    <header className="px-5 py-4 border-b border-border flex items-center justify-between gap-3 flex-wrap">
      <div className="flex items-center gap-2"><span className="material-symbols-outlined text-primary">{icon}</span><h3 className="text-sm font-black uppercase tracking-widest">{title}</h3></div>{right}
    </header>
    <div className="p-5">{children}</div>
  </section>
);
const Kpi = ({ label, value, sub, icon }: { label: string; value: string; sub?: string; icon: string }) => (
  <div className="rounded-2xl border border-border bg-card p-4 shadow-sm">
    <div className="flex items-center gap-2 text-muted-foreground"><span className="material-symbols-outlined text-[18px]">{icon}</span><p className="text-[10px] font-black uppercase tracking-widest">{label}</p></div>
    <p className="text-xl font-black text-foreground mt-1.5 tabular-nums">{value}</p>{sub && <p className="text-[11px] text-muted-foreground mt-0.5">{sub}</p>}
  </div>
);
const Err = ({ msg }: { msg: string | null }) => (msg ? <p className="text-xs text-destructive font-semibold rounded-lg bg-destructive/10 border border-destructive/20 px-3 py-2">{msg}</p> : null);
const NoData = () => <p className="text-sm text-muted-foreground rounded-xl border border-dashed border-border p-8 text-center">No motor reserving data yet. The reserving role can load sample data from the Assumptions tab.</p>;

// ── payouts ────────────────────────────────────────────────────────────────
function Overview() {
  const [month, setMonth] = useState(prevMonth());
  const [r, setR] = useState<MonthlyReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { monthlyReport(month).then(setR).catch((e) => setErr(e.message)); }, [month]);
  if (!r) return <Err msg={err} />;
  const empty = r.outstanding_total === 0 && r.paid_by_accident_month.length === 0;
  if (empty) return <NoData />;
  const chart = r.paid_by_accident_month.slice(-18).map((x) => ({ ...x, OWN_DAMAGE: x.OWN_DAMAGE / 100, THIRD_PARTY_PROPERTY: x.THIRD_PARTY_PROPERTY / 100, BODILY_INJURY: x.BODILY_INJURY / 100 }));
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3"><label className="text-xs font-bold text-muted-foreground">Month</label>
        <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} className="rounded-lg border border-border bg-background px-3 py-1.5 text-sm" /></div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi icon="payments" label={`Paid in ${r.month}`} value={kes(r.paid_this_month_total, { compact: true })} />
        <Kpi icon="hourglass_top" label="Outstanding case reserves" value={kes(r.outstanding_total, { compact: true })} sub={`${r.open_claims} open claims`} />
        <Kpi icon="event_upcoming" label="Expected next 3 months" value={kes(r.expected_payout_total["3"], { compact: true })} />
        <Kpi icon="calendar_month" label="Expected next 12 months" value={kes(r.expected_payout_total["12"], { compact: true })} />
      </div>
      <Card title="Paid this month and expected payout" icon="table_chart">
        <div className="overflow-x-auto"><table className="w-full text-xs whitespace-nowrap">
          <thead><tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground"><th className="py-2">Coverage</th><th className="text-right">Paid this month</th><th className="text-right">Outstanding</th><th className="text-right">Next 1m</th><th className="text-right">3m</th><th className="text-right">6m</th><th className="text-right">12m</th><th className="pl-4">Pattern</th></tr></thead>
          <tbody className="divide-y divide-border">
            {COVERAGES.map((c) => (
              <tr key={c}><td className="py-2.5 font-bold text-foreground">{COVERAGE_LABEL[c]}</td><td className="text-right tabular-nums">{kes(r.paid_this_month[c])}</td><td className="text-right tabular-nums">{kes(r.outstanding_case_reserves[c])}</td>
                {["1", "3", "6", "12"].map((h) => <td key={h} className="text-right tabular-nums">{kes(r.expected_payout[c][h])}</td>)}
                <td className="pl-4 text-[10px] text-muted-foreground">{r.pattern_source[c]}</td></tr>
            ))}
            <tr className="font-black"><td className="py-2.5">Total</td><td className="text-right tabular-nums">{kes(r.paid_this_month_total)}</td><td className="text-right tabular-nums">{kes(r.outstanding_total)}</td>
              {["1", "3", "6", "12"].map((h) => <td key={h} className="text-right tabular-nums">{kes(r.expected_payout_total[h])}</td>)}<td /></tr>
          </tbody></table></div>
        <p className="text-[11px] text-muted-foreground mt-3">{r.note} Assumed inflation: parts/labour {pct(r.inflation_assumed_annual?.PARTS_LABOUR, 1)}, injury/medical {pct(r.inflation_assumed_annual?.INJURY_MEDICAL, 1)} a year.</p>
      </Card>
      <Card title="Paid by accident month and coverage" icon="bar_chart">
        <div className="h-72"><ResponsiveContainer><BarChart data={chart}><CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="accident_month" tick={{ fontSize: 10 }} /><YAxis tickFormatter={(v) => `${(v / 1e6).toFixed(1)}m`} tick={{ fontSize: 10 }} />
          <Tooltip formatter={(v: number) => `KES ${Math.round(v).toLocaleString("en-KE")}`} /><Legend wrapperStyle={{ fontSize: 11 }} />
          {COVERAGES.map((c) => <Bar key={c} dataKey={c} name={COVERAGE_LABEL[c]} stackId="a" fill={COLORS[c]} />)}</BarChart></ResponsiveContainer></div>
      </Card>
    </div>
  );
}

// ── methods ────────────────────────────────────────────────────────────────
function Methods({ userId, isActuary }: { userId: string; isActuary: boolean }) {
  const [cov, setCov] = useState<Coverage>("OWN_DAMAGE");
  const [restate, setRestate] = useState(true);
  const [rep, setRep] = useState<MethodsReport | null>(null);
  const [tri, setTri] = useState<TriangleView | null>(null);
  const [triKind, setTriKind] = useState<"paid" | "incurred">("paid");
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    methodsReport(cov, restate).then(setRep).catch((e) => setErr(e.message));
    triangle(cov, triKind, restate).then(setTri).catch(() => undefined);
  }, [cov, restate, triKind]);
  useEffect(() => { load(); }, [load]);
  const act = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); load(); } catch (e: any) { setErr(e.message); } };
  if (!rep) return <Err msg={err} />;
  if (rep.periods.length === 0) return <NoData />;
  return (
    <div className="space-y-6">
      <Err msg={err} />
      <div className="flex flex-wrap items-center gap-4">
        <div className="w-60"><PremiumSelect compact={false} searchable={false} value={cov} onChange={(v) => setCov(v as Coverage)} options={COVERAGES.map((c) => ({ value: c, label: COVERAGE_LABEL[c] }))} /></div>
        <label className="flex items-center gap-2 text-xs font-semibold text-foreground"><input type="checkbox" checked={restate} onChange={(e) => setRestate(e.target.checked)} />Restate payments to today's money (inflation indices)</label>
        <span className="text-[11px] text-muted-foreground">Valued at {rep.as_of}</span>
      </div>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi icon="payments" label="Paid" value={kes(rep.totals.paid_minor, { compact: true })} />
        <Kpi icon="functions" label="Selected ultimate" value={kes(rep.totals.selected_ultimate_minor, { compact: true })} />
        <Kpi icon="savings" label="Reserve needed" value={kes(rep.totals.reserve_minor, { compact: true })} />
        <Kpi icon="visibility_off" label="IBNR" value={kes(rep.totals.ibnr_minor, { compact: true })} sub="selected ultimate less incurred" />
      </div>
      <Card title="Three methods side by side" icon="compare_arrows">
        <div className="overflow-x-auto"><table className="w-full text-xs whitespace-nowrap">
          <thead><tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground"><th className="py-2">Accident month</th><th className="text-right">Earned premium</th><th className="text-right">Paid</th><th className="text-right">Incurred</th><th className="text-right">Chain ladder</th><th className="text-right">Expected LR</th><th className="text-right">B-F</th><th className="pl-4">Selected</th><th className="text-right">IBNR</th></tr></thead>
          <tbody className="divide-y divide-border">
            {rep.periods.map((p) => (
              <tr key={p.accident_period}>
                <td className="py-2 font-bold text-foreground">{p.accident_period}</td><td className="text-right tabular-nums">{kes(p.earned_premium_minor, { compact: true })}</td>
                <td className="text-right tabular-nums">{kes(p.paid_minor, { compact: true })}</td><td className="text-right tabular-nums">{kes(p.incurred_minor, { compact: true })}</td>
                {(["chain_ladder_ultimate_minor", "elr_ultimate_minor", "bf_ultimate_minor"] as const).map((k, i) => {
                  const m = ["CHAIN_LADDER", "EXPECTED_LOSS_RATIO", "BORNHUETTER_FERGUSON"][i];
                  return <td key={k} className={`text-right tabular-nums ${p.selected_method === m ? "font-black text-primary" : ""}`}>{kes(p[k], { compact: true })}</td>;
                })}
                <td className="pl-4">
                  {isActuary ? (
                    <PremiumSelect compact searchable={false} minPanelWidth={200} value={p.selected_method} onChange={(v) => act(() => selectMethod({ user_id: userId, accident_period: p.accident_period, coverage: cov, method: v }))}
                      options={Object.entries(METHOD_LABEL).map(([value, label]) => ({ value, label }))} />
                  ) : <span className="font-semibold">{METHOD_LABEL[p.selected_method]}</span>}
                  <p className="text-[10px] text-muted-foreground mt-0.5">{p.selection_is_default ? "default for its age" : `chosen by ${p.selected_by}`} · ELR {pct(p.elr, 1)}</p>
                </td>
                <td className="text-right tabular-nums font-bold">{kes(p.ibnr_minor, { compact: true })}</td>
              </tr>
            ))}
          </tbody></table></div>
        <p className="text-[11px] text-muted-foreground mt-3">Recent months default to Bornhuetter-Ferguson, mature months to chain ladder. {isActuary ? "Change any month's method with the selector; it is recorded with your ID and the time." : "Only the reserving role can change the selected method."}</p>
      </Card>
      {tri && tri.origins.length > 0 && (
        <Card title={`${triKind === "paid" ? "Paid" : "Incurred"} development triangle`} icon="grid_on"
          right={<div className="flex gap-1.5">{(["paid", "incurred"] as const).map((k) => <button key={k} type="button" onClick={() => setTriKind(k)} className={`px-3 py-1 rounded-full text-[11px] font-bold border ${triKind === k ? "bg-primary text-primary-foreground border-primary" : "border-border text-muted-foreground"}`}>{k}</button>)}</div>}>
          <div className="overflow-x-auto"><table className="text-[10px] tabular-nums whitespace-nowrap">
            <thead><tr className="text-muted-foreground"><th className="text-left pr-3 py-1">Accident month</th>{Array.from({ length: Math.min(tri.max_dev + 1, 24) }, (_, d) => <th key={d} className="px-2 text-right">{d}</th>)}</tr></thead>
            <tbody>
              {tri.origins.slice(-24).map((o) => (
                <tr key={o}><td className="pr-3 py-0.5 font-bold text-foreground">{o}</td>
                  {tri.cumulative[o].slice(0, 24).map((v, d) => <td key={d} className={`px-2 text-right ${v == null ? "" : "text-foreground"}`}>{v == null ? "" : (v / 100 / 1000).toFixed(0)}</td>)}</tr>
              ))}
              <tr className="border-t border-border font-bold text-primary"><td className="pr-3 py-1">Age-to-age</td>{tri.factors.slice(0, 23).map((f, d) => <td key={d} className="px-2 text-right">{f ? f.toFixed(3) : ""}</td>)}<td /></tr>
              <tr className="font-bold text-primary"><td className="pr-3 py-0.5">CDF to ultimate</td>{tri.cdf.slice(0, 24).map((f, d) => <td key={d} className="px-2 text-right">{f.toFixed(3)}</td>)}</tr>
            </tbody></table></div>
          <p className="text-[11px] text-muted-foreground mt-2">Cumulative, KES thousands. Columns are months after the accident month.{tri.restated ? " Payments restated to today's money." : ""}</p>
        </Card>
      )}
    </div>
  );
}

// ── monitoring ─────────────────────────────────────────────────────────────
function Monitoring() {
  const [m, setM] = useState<MonitoringReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { monitoring().then(setM).catch((e) => setErr(e.message)); }, []);
  if (!m) return <Err msg={err} />;
  if (m.months.length === 0) return <NoData />;
  const data = m.months.map((x) => ({ month: x.accident_month, incurred: +(x.incurred_loss_ratio * 100).toFixed(1), developed: +(x.developed_loss_ratio * 100).toFixed(1), flag: x.flag }));
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
        <Kpi icon="percent" label="Long-run loss ratio" value={pct(m.long_run_ratio, 1)} sub="developed, premium-weighted" />
        <Kpi icon="flag" label="Months flagged" value={String(m.flagged_months.length)} sub={m.flagged_months.join(", ") || "none"} />
        <Kpi icon="segment" label="Segments flagged" value={String(m.flagged_segments.length)} sub={m.flagged_segments.join(" · ") || "none"} />
      </div>
      <Card title="Loss ratio by accident month" icon="show_chart">
        <div className="h-72"><ResponsiveContainer><LineChart data={data}><CartesianGrid strokeDasharray="3 3" vertical={false} /><XAxis dataKey="month" tick={{ fontSize: 10 }} /><YAxis unit="%" tick={{ fontSize: 10 }} />
          <Tooltip /><Legend wrapperStyle={{ fontSize: 11 }} /><ReferenceLine y={m.long_run_ratio * 100} stroke="#94a3b8" strokeDasharray="4 4" label={{ value: "long-run", fontSize: 10, fill: "#64748b" }} />
          <Line type="monotone" dataKey="incurred" name="Incurred ÷ premium" stroke="#94a3b8" dot={false} />
          <Line type="monotone" dataKey="developed" name="Developed ÷ premium" stroke="hsl(var(--primary))" strokeWidth={2.5}
            dot={(p: any) => p.payload.flag ? <circle key={p.key} cx={p.cx} cy={p.cy} r={6} fill={p.payload.flag === "HIGH" ? "#ef4444" : "#3b82f6"} stroke="#fff" strokeWidth={2} /> : <circle key={p.key} cx={p.cx} cy={p.cy} r={0} />} /></LineChart></ResponsiveContainer></div>
        <p className="text-[11px] text-muted-foreground mt-2">{m.method_note}</p>
      </Card>
      <Card title="By vehicle class and region" icon="segment">
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground"><th className="py-2">Segment</th><th>Dimension</th><th className="text-right">Claims</th><th className="text-right">Premium</th><th className="text-right">Incurred LR</th><th className="text-right">Developed LR</th><th className="text-right">Credibility Z</th><th className="pl-4">Flag</th></tr></thead>
          <tbody className="divide-y divide-border">
            {m.segments.map((s) => (
              <tr key={s.dimension + s.segment}><td className="py-2 font-bold text-foreground">{s.segment}</td><td className="text-muted-foreground">{s.dimension}</td><td className="text-right">{s.claims}</td><td className="text-right tabular-nums">{kes(s.earned_premium_minor, { compact: true })}</td>
                <td className="text-right tabular-nums">{pct(s.incurred_loss_ratio, 0)}</td><td className="text-right tabular-nums font-semibold">{pct(s.developed_loss_ratio, 0)}</td><td className="text-right tabular-nums">{s.z.toFixed(2)}</td>
                <td className="pl-4">{s.flag ? <span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${s.flag === "HIGH" ? "bg-red-100 text-red-800 border-red-200" : "bg-sky-100 text-sky-800 border-sky-200"}`}>{s.flag === "HIGH" ? "Running high" : "Running low"}</span> : <span className="text-muted-foreground">–</span>}</td></tr>
            ))}
          </tbody></table></div>
      </Card>
    </div>
  );
}

// ── adequacy ───────────────────────────────────────────────────────────────
function Adequacy({ userId, isActuary }: { userId: string; isActuary: boolean }) {
  const [a, setA] = useState<AdequacyReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = () => adequacy().then(setA).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  if (!a) return <Err msg={err} />;
  const tone = (v: string | null) => (v === "ADEQUATE" ? "bg-emerald-100 text-emerald-800 border-emerald-200" : v === "INADEQUATE" ? "bg-red-100 text-red-800 border-red-200" : "bg-sky-100 text-sky-800 border-sky-200");
  const word = (v: string | null) => (v === "ADEQUATE" ? "Adequate" : v === "INADEQUATE" ? "Too low" : v === "REDUNDANT" ? "Too high" : "–");
  return (
    <div className="space-y-6">
      <Err msg={err} />
      <Card title="Run-off test: how did earlier estimates hold up?" icon="fact_check">
        <div className="overflow-x-auto"><table className="w-full text-xs"><thead><tr className="text-left text-[10px] uppercase tracking-wider text-muted-foreground"><th className="py-2">Coverage</th><th>Estimated as at</th><th className="text-right">Estimated reserve</th><th className="text-right">Paid since</th><th className="text-right">Still outstanding</th><th className="text-right">Actual ÷ estimate</th><th className="pl-4">Verdict</th></tr></thead>
          <tbody className="divide-y divide-border">
            {COVERAGES.flatMap((c) => a.tests[c].map((t) => (
              <tr key={c + t.lag_months}><td className="py-2 font-bold text-foreground">{COVERAGE_LABEL[c]}</td><td>{t.estimated_as_of} ({t.lag_months}m ago)</td><td className="text-right tabular-nums">{kes(t.estimated_reserve_minor, { compact: true })}</td>
                <td className="text-right tabular-nums">{kes(t.actual_paid_since_minor, { compact: true })}</td><td className="text-right tabular-nums">{kes(t.still_outstanding_minor, { compact: true })}</td>
                <td className="text-right tabular-nums font-semibold">{t.ratio == null ? "–" : t.ratio.toFixed(2)}</td><td className="pl-4"><span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${tone(t.verdict)}`}>{word(t.verdict)}</span></td></tr>
            )))}
          </tbody></table></div>
        <p className="text-[11px] text-muted-foreground mt-3">{a.note} Each earlier estimate is rebuilt using only the data that existed at the time.</p>
      </Card>
      <Card title="Frozen estimates" icon="photo_camera" right={isActuary && <button type="button" onClick={async () => { try { const r: any = await takeSnapshot(userId); setMsg(`Froze ${r.rows} estimate rows.`); load(); } catch (e: any) { setErr(e.message); } }} className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold">Freeze today's estimates</button>}>
        {msg && <p className="text-xs text-emerald-700 font-semibold mb-2">{msg}</p>}
        {a.snapshots.length === 0 ? <p className="text-xs text-muted-foreground">No frozen estimates old enough to test yet. Freeze today's and they will be tested against what is paid from here on.</p> : (
          <table className="w-full text-xs"><tbody className="divide-y divide-border">{a.snapshots.map((s) => <tr key={s.coverage + s.snapshot_as_of}><td className="py-2 font-bold">{COVERAGE_LABEL[s.coverage]}</td><td>{s.snapshot_as_of}</td><td className="text-right tabular-nums">{kes(s.estimated_reserve_minor, { compact: true })}</td><td className="text-right">{s.ratio?.toFixed(2)}</td><td className="pl-4"><span className={`text-[10px] font-black uppercase px-2 py-0.5 rounded-full border ${tone(s.verdict)}`}>{word(s.verdict)}</span></td></tr>)}</tbody></table>
        )}
      </Card>
    </div>
  );
}

// ── assumptions ────────────────────────────────────────────────────────────
function Assumptions({ userId, isActuary }: { userId: string; isActuary: boolean }) {
  const [cfg, setCfg] = useState<Record<string, any> | null>(null);
  const [aud, setAud] = useState<any[]>([]);
  const [infl, setInfl] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [premium, setPremium] = useState("");
  const [parts, setParts] = useState("");
  const load = useCallback(() => {
    getConfig().then((r) => { setCfg(r.config); }).catch((e) => setErr(e.message));
    getAudit().then((r) => setAud(r.audit.slice(0, 30))).catch(() => undefined);
    getInflation().then(setInfl).catch(() => undefined);
  }, []);
  useEffect(() => { load(); }, [load]);
  const save = async (key: string, value: unknown) => { setErr(null); setOk(null); try { await putConfig(key, userId, value); setOk(`${key} saved.`); load(); } catch (e: any) { setErr(e.message); } };
  const run = async (fn: () => Promise<any>, msg: (r: any) => string) => { setErr(null); setOk(null); try { setOk(msg(await fn())); load(); } catch (e: any) { setErr(e.message); } };
  const months = useMemo(() => (infl ? Object.keys(infl.indices.PARTS_LABOUR || {}).sort() : []), [infl]);
  if (!cfg) return <Err msg={err} />;
  const pattern = cfg.payment_pattern?.value || {};
  return (
    <div className="space-y-6">
      <Err msg={err} />{ok && <p className="text-xs text-emerald-700 font-semibold">{ok}</p>}
      {!isActuary && <p className="text-xs text-muted-foreground rounded-xl border border-border bg-muted/30 px-4 py-3">These are the assumptions the reports use. Only the reserving role can change them, and every change is logged below.</p>}
      <Card title="Payment pattern" icon="timeline">
        <p className="text-[11px] text-muted-foreground mb-3">Share of the outstanding reserve paid in each month from now (month 1, month 2, …). Used where there is not enough history to learn the pattern.</p>
        {COVERAGES.map((c) => (
          <div key={c} className="flex items-center gap-3 mb-2"><span className="w-44 text-xs font-bold">{COVERAGE_LABEL[c]}</span>
            <input disabled={!isActuary} value={edit[c] ?? (pattern[c] || []).join(", ")} onChange={(e) => setEdit({ ...edit, [c]: e.target.value })} className="flex-1 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-mono disabled:opacity-70" />
            {isActuary && <button type="button" onClick={() => save("payment_pattern", { ...pattern, [c]: (edit[c] ?? "").split(",").map((x) => Number(x.trim())).filter((x) => !isNaN(x)) })} className="px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold hover:bg-muted">Save</button>}</div>
        ))}
      </Card>
      <div className="grid lg:grid-cols-2 gap-6">
        <Card title="Scalar assumptions" icon="tune">
          {[["tail_factor", "Chain-ladder tail factor"], ["drift_n_full", "Full-credibility claim count (drift flags)"], ["total_loss_threshold_pct", "Total-loss threshold (% of market value)"], ["bi_review_days", "Injury reserve review (days)"]].map(([k, label]) => (
            <div key={k} className="flex items-center gap-3 mb-2"><span className="flex-1 text-xs font-semibold">{label}</span>
              <input disabled={!isActuary} defaultValue={cfg[k]?.value} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} type="number" step="any" className="w-28 rounded-lg border border-border bg-background px-3 py-1.5 text-xs disabled:opacity-70" />
              {isActuary && <button type="button" onClick={() => save(k, Number(edit[k] ?? cfg[k]?.value))} className="px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold hover:bg-muted">Save</button>}</div>
          ))}
        </Card>
        <Card title="Default expected loss ratios and inflation" icon="percent">
          {COVERAGES.map((c) => (
            <div key={c} className="flex items-center gap-3 mb-2"><span className="flex-1 text-xs font-semibold">{COVERAGE_LABEL[c]} ELR</span>
              <input disabled={!isActuary} defaultValue={cfg.default_elr?.value?.[c]} onChange={(e) => setEdit({ ...edit, ["elr" + c]: e.target.value })} type="number" step="0.01" className="w-24 rounded-lg border border-border bg-background px-3 py-1.5 text-xs disabled:opacity-70" />
              {isActuary && <button type="button" onClick={() => save("default_elr", { ...cfg.default_elr.value, [c]: Number(edit["elr" + c] ?? cfg.default_elr.value[c]) })} className="px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold hover:bg-muted">Save</button>}</div>
          ))}
          {["PARTS_LABOUR", "INJURY_MEDICAL"].map((k) => (
            <div key={k} className="flex items-center gap-3 mb-2"><span className="flex-1 text-xs font-semibold">{k === "PARTS_LABOUR" ? "Parts & labour" : "Injury & medical"} inflation (a year)</span>
              <input disabled={!isActuary} defaultValue={cfg.assumed_inflation_annual?.value?.[k]} onChange={(e) => setEdit({ ...edit, ["inf" + k]: e.target.value })} type="number" step="0.005" className="w-24 rounded-lg border border-border bg-background px-3 py-1.5 text-xs disabled:opacity-70" />
              {isActuary && <button type="button" onClick={() => save("assumed_inflation_annual", { ...cfg.assumed_inflation_annual.value, [k]: Number(edit["inf" + k] ?? cfg.assumed_inflation_annual.value[k]) })} className="px-3 py-1.5 rounded-lg border border-border text-[11px] font-bold hover:bg-muted">Save</button>}</div>
          ))}
          {months.length > 0 && <p className="text-[11px] text-muted-foreground mt-3">Indices on file: {months[0]} to {months[months.length - 1]} (latest parts/labour {infl.indices.PARTS_LABOUR[months[months.length - 1]]}, injury/medical {infl.indices.INJURY_MEDICAL[months[months.length - 1]]}).</p>}
        </Card>
      </div>
      {isActuary && (
        <div className="grid lg:grid-cols-2 gap-6">
          <Card title="Import earned premium (CSV)" icon="upload_file">
            <p className="text-[11px] text-muted-foreground mb-2">Columns: month,vehicle_class,region,earned_premium (KES). Leave class and region blank for a total.</p>
            <textarea value={premium} onChange={(e) => setPremium(e.target.value)} rows={4} placeholder={"month,vehicle_class,region,earned_premium\n2026-10,saloon,Nairobi,1250000"} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono" />
            <button type="button" disabled={!premium.trim()} onClick={() => run(() => importPremiumCsv(userId, premium), (r) => `Imported ${r.rows} premium rows.`)} className="mt-2 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold disabled:opacity-50">Import</button>
          </Card>
          <Card title="Import parts catalogue (CSV)" icon="inventory_2">
            <p className="text-[11px] text-muted-foreground mb-2">Columns: part_number,name,category,make,model,year_from,year_to,oem,supplier,price,valid_from,valid_to</p>
            <textarea value={parts} onChange={(e) => setParts(e.target.value)} rows={4} className="w-full rounded-lg border border-border bg-background px-3 py-2 text-xs font-mono" />
            <button type="button" disabled={!parts.trim()} onClick={() => run(() => importPartsCsv(userId, parts), (r) => `${r.parts_created} new parts, ${r.prices_added} prices.`)} className="mt-2 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold disabled:opacity-50">Import</button>
          </Card>
        </div>
      )}
      {isActuary && (
        <Card title="Sample data" icon="science"><p className="text-xs text-muted-foreground mb-3">Loads 24 months of clearly-labelled synthetic motor claims, payments, premium and inflation indices so the screens above have something to show. It never touches real claims and can be reloaded at any time.</p>
          <button type="button" onClick={() => run(() => seedSample(userId), (r: any) => `Loaded ${r.claims} sample claims and ${r.payments} payments.`)} className="px-3 py-1.5 rounded-lg border border-border text-xs font-bold hover:bg-muted">Load / reload sample data</button></Card>
      )}
      <Card title="Change log" icon="history">
        {aud.length === 0 ? <p className="text-xs text-muted-foreground">Nothing yet.</p> : (
          <table className="w-full text-[11px]"><tbody className="divide-y divide-border">{aud.map((a) => <tr key={a.id}><td className="py-1.5 text-muted-foreground whitespace-nowrap">{a.created_at}</td><td className="px-3 font-bold">{a.user_id}</td><td>{a.action.replace(/_/g, " ").toLowerCase()}</td><td className="px-3 text-muted-foreground truncate max-w-[220px]">{a.target}</td><td className="text-muted-foreground truncate max-w-[260px]">{a.old_value} → {a.new_value}</td></tr>)}</tbody></table>
        )}
      </Card>
    </div>
  );
}
