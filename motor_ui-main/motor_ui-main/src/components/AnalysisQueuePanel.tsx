import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { AnalysisQueueSummary, getAnalysisQueueSummary, reanalyseClaim, retryAnalysisJob } from "@/lib/api";

const KIND_LABEL: Record<string, string> = {
  member: "Member submission",
  assessor: "Assessor report",
  repair_shop: "Repair-shop estimate",
  reprocess: "Re-analysis",
  business_rules: "Business-rules re-check",
};

const when = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—";

/**
 * Status of the background AI analysis queue: what is running/waiting, analyses that failed after all retries,
 * and claims that never got an analysis. Analysts and admins can retry / start an analysis from here.
 */
export default function AnalysisQueuePanel({ claimLinkBase = "/analyst/claim" }: { claimLinkBase?: string }) {
  const [data, setData] = useState<AnalysisQueueSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await getAnalysisQueueSummary());
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Analysis queue unavailable");
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const act = async (key: string, fn: () => Promise<{ success: boolean; detail?: string }>, ok: string) => {
    setBusy(key);
    setNotice(null);
    try {
      const r = await fn();
      setNotice(r.success ? ok : r.detail || "That didn't work. Please try again.");
      await load();
    } catch {
      setNotice("That didn't work. Please try again.");
    } finally {
      setBusy(null);
    }
  };

  if (error) {
    return (
      <div className="bg-card rounded-2xl border border-border shadow-sm px-5 py-3 mb-6 text-sm text-muted-foreground">
        Analysis queue status is unavailable right now.
      </div>
    );
  }
  if (!data) return null;

  const SHOWN = 10;
  const unanalysedTotal = data.unanalysed_total ?? data.unanalysed_claims.length;
  const unanalysedShown = data.unanalysed_claims.slice(0, SHOWN);
  const problems = data.failed_jobs.length + unanalysedTotal;
  return (
    <section aria-label="Analysis queue" className="bg-card rounded-2xl border border-border shadow-sm mb-6 overflow-hidden">
      <div className="px-5 py-3 flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
        <span className="font-black text-foreground flex items-center gap-2">
          <span className="material-symbols-outlined text-[18px] text-primary" aria-hidden>neurology</span>
          AI analysis queue
        </span>
        <span><b>{data.running}</b> running</span>
        <span><b>{data.queued}</b> waiting{data.oldest_queued_at ? ` (oldest since ${when(data.oldest_queued_at)})` : ""}</span>
        <span className={data.failed ? "text-destructive font-bold" : ""}><b>{data.failed}</b> failed</span>
        {unanalysedTotal > 0 && (
          <span className="text-amber-600 font-bold"><b>{unanalysedTotal}</b> never analysed</span>
        )}
        {problems === 0 && <span className="text-muted-foreground">Every claim has been analysed.</span>}
      </div>

      {notice && <p role="status" className="px-5 pb-2 text-sm text-muted-foreground">{notice}</p>}

      {problems > 0 && (
        <ul className="border-t border-border divide-y divide-border text-sm">
          {data.failed_jobs.map((j) => (
            <li key={`j${j.job_id}`} className="px-5 py-3 flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
              <div className="min-w-0">
                <Link to={`${claimLinkBase}/${encodeURIComponent(j.claim_id)}`} className="font-bold text-primary hover:underline">
                  {j.claim_id}
                </Link>
                <span className="text-muted-foreground"> · {KIND_LABEL[j.kind] || j.kind} · failed after {j.attempts} attempt(s), {when(j.finished_at)}</span>
                {j.last_error && <p className="text-xs text-muted-foreground truncate" title={j.last_error}>{j.last_error}</p>}
              </div>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => act(`j${j.job_id}`, () => retryAnalysisJob(j.job_id), `Analysis of ${j.claim_id} queued again.`)}
                className="shrink-0 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-bold disabled:opacity-50"
              >
                {busy === `j${j.job_id}` ? "Queuing…" : "Retry"}
              </button>
            </li>
          ))}
          {unanalysedShown.map((c) => (
            <li key={`c${c.claim_id}`} className="px-5 py-3 flex flex-col sm:flex-row sm:items-center gap-2 justify-between">
              <div>
                <Link to={`${claimLinkBase}/${encodeURIComponent(c.claim_id)}`} className="font-bold text-primary hover:underline">
                  {c.claim_id}
                </Link>
                <span className="text-muted-foreground"> · filed {c.created_at ? c.created_at.slice(0, 16) : "—"} · no AI analysis yet</span>
              </div>
              <button
                type="button"
                disabled={busy !== null}
                onClick={() => act(`c${c.claim_id}`, () => reanalyseClaim(c.claim_id), `Analysis of ${c.claim_id} queued.`)}
                className="shrink-0 px-3 py-1.5 rounded-lg border border-primary text-primary text-xs font-bold disabled:opacity-50"
              >
                {busy === `c${c.claim_id}` ? "Queuing…" : "Run analysis"}
              </button>
            </li>
          ))}
          {unanalysedTotal > unanalysedShown.length && (
            <li className="px-5 py-2 text-xs text-muted-foreground">
              …and {unanalysedTotal - unanalysedShown.length} more submitted claims with no AI analysis (most recent shown).
            </li>
          )}
        </ul>
      )}
    </section>
  );
}
