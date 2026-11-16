import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AnalysisQueuePanel from "./AnalysisQueuePanel";

const api = vi.hoisted(() => ({
  getAnalysisQueueSummary: vi.fn(),
  retryAnalysisJob: vi.fn(),
  reanalyseClaim: vi.fn(),
}));
vi.mock("@/lib/api", () => api);

const summary = (over: Record<string, unknown> = {}) => ({
  success: true, queued: 2, running: 1, failed: 1, done: 40, oldest_queued_at: null, max_concurrent: 3,
  failed_jobs: [{ job_id: 7, claim_id: "CLM-2026-000120", kind: "member", status: "failed", attempts: 4, max_attempts: 4,
                  last_error: "GatewayError: timed out", created_at: null, started_at: null, finished_at: null, next_attempt_at: null }],
  unanalysed_claims: [{ claim_id: "CLM-2026-000099", member_id: "MEM1", created_at: "2026-11-01 09:00:00" }],
  unanalysed_total: 1,
  ...over,
});

const show = () => render(<MemoryRouter><AnalysisQueuePanel /></MemoryRouter>);

describe("AnalysisQueuePanel", () => {
  beforeEach(() => { Object.values(api).forEach((f) => f.mockReset()); });

  it("shows counts, failed analyses with the reason, and never-analysed claims", async () => {
    api.getAnalysisQueueSummary.mockResolvedValue(summary());
    show();
    expect(await screen.findByText("CLM-2026-000120")).toBeInTheDocument();
    expect(screen.getByText(/GatewayError: timed out/)).toBeInTheDocument();
    expect(screen.getByText("CLM-2026-000099")).toBeInTheDocument();
    expect(screen.getByText(/never analysed/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "CLM-2026-000120" })).toHaveAttribute("href", "/analyst/claim/CLM-2026-000120");
  });

  it("retry re-queues a failed job and refreshes", async () => {
    api.getAnalysisQueueSummary.mockResolvedValueOnce(summary()).mockResolvedValue(summary({ failed: 0, failed_jobs: [] }));
    api.retryAnalysisJob.mockResolvedValue({ success: true });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(api.retryAnalysisJob).toHaveBeenCalledWith(7));
    expect(await screen.findByRole("status")).toHaveTextContent("queued again");
    await waitFor(() => expect(screen.queryByText("CLM-2026-000120")).not.toBeInTheDocument());
  });

  it("can start an analysis for a claim that never got one", async () => {
    api.getAnalysisQueueSummary.mockResolvedValue(summary());
    api.reanalyseClaim.mockResolvedValue({ success: true, job_id: 9 });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Run analysis" }));
    await waitFor(() => expect(api.reanalyseClaim).toHaveBeenCalledWith("CLM-2026-000099"));
  });

  it("lists at most 10 never-analysed claims and counts the rest", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ claim_id: `CLM-SYN-${i}`, member_id: null, created_at: null }));
    api.getAnalysisQueueSummary.mockResolvedValue(summary({ failed_jobs: [], failed: 0, unanalysed_claims: many, unanalysed_total: 111 }));
    show();
    expect(await screen.findByText("CLM-SYN-0")).toBeInTheDocument();
    expect(screen.queryByText("CLM-SYN-10")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Run analysis" })).toHaveLength(10);
    expect(screen.getByText(/and 101 more/)).toBeInTheDocument();
    expect(screen.getByText("111")).toBeInTheDocument();
  });

  it("says so plainly when everything is analysed", async () => {
    api.getAnalysisQueueSummary.mockResolvedValue(summary({ failed: 0, failed_jobs: [], unanalysed_claims: [], unanalysed_total: 0, queued: 0, running: 0 }));
    show();
    expect(await screen.findByText("Every claim has been analysed.")).toBeInTheDocument();
  });

  it("degrades quietly when the queue can't be loaded", async () => {
    api.getAnalysisQueueSummary.mockRejectedValue(new Error("Analysis queue unavailable (403)"));
    show();
    expect(await screen.findByText(/unavailable right now/)).toBeInTheDocument();
  });
});
