import { BASE_URL } from "@/lib/api";
import { apiFetch } from "@/lib/apiClient";

// Claims reserving API. Money is integer minor units (cents) everywhere on the wire; kes() formats it for people.

export type Coverage = "OWN_DAMAGE" | "THIRD_PARTY_PROPERTY" | "BODILY_INJURY";
export const COVERAGES: Coverage[] = ["OWN_DAMAGE", "THIRD_PARTY_PROPERTY", "BODILY_INJURY"];
export const COVERAGE_LABEL: Record<Coverage, string> = {
  OWN_DAMAGE: "Own damage",
  THIRD_PARTY_PROPERTY: "Third-party property",
  BODILY_INJURY: "Bodily injury",
};
export const COVERAGE_ICON: Record<Coverage, string> = { OWN_DAMAGE: "car_crash", THIRD_PARTY_PROPERTY: "home_repair_service", BODILY_INJURY: "personal_injury" };

export const kes = (minor: number | null | undefined, opts: { compact?: boolean } = {}) => {
  const v = (minor || 0) / 100;
  if (opts.compact && Math.abs(v) >= 1_000_000) return `KES ${(v / 1_000_000).toFixed(2)}m`;
  if (opts.compact && Math.abs(v) >= 10_000) return `KES ${(v / 1_000).toFixed(0)}k`;
  return `KES ${v.toLocaleString("en-KE", { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
};
export const pct = (r: number | null | undefined, digits = 0) => (r == null ? "–" : `${(r * 100).toFixed(digits)}%`);

export type Position = {
  coverage: Coverage; case_reserve_minor: number; paid_minor: number; outstanding_minor: number; incurred_minor: number;
  over_paid: boolean; last_set_by: string | null; last_reason: string | null; last_set_at: string | null; has_reserve: boolean;
};
export type ReserveEvent = {
  id: number; coverage: Coverage; reserve_type: string; amount_minor: number; previous_minor: number | null; set_by: string;
  reason_code: string; reason_text: string; note: string | null; created_at: string;
};
export type Payment = { id: number; coverage: Coverage; amount_minor: number; payee: string; kind: string; paid_at: string; recorded_by: string | null };
export type ClaimReserveSummary = {
  claim_id: string; line_of_business: string; status: "OPEN" | "CLOSED"; segment: { vehicle_class: string | null; region: string | null };
  accident_month: string | null; initial_confirmed: boolean; initial_confirmed_by: string | null; positions: Position[];
  totals: { case_reserve_minor: number; paid_minor: number; outstanding_minor: number; incurred_minor: number };
  history: ReserveEvent[]; payments: Payment[]; suggestions: Record<Coverage, { amount_minor: number; basis: string }>;
  reviews_due: { coverage: Coverage; days_since_review: number }[]; currency: string;
};

async function j(res: Response) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `Request failed (${res.status})`);
  return data;
}
const get = (path: string) => apiFetch(`${BASE_URL}/api/reserving${path}`).then(j);
const send = (method: string, path: string, body: unknown) =>
  apiFetch(`${BASE_URL}/api/reserving${path}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(j);

export const whoami = (userId: string): Promise<{ role: "actuary" | "adjuster" | null }> => get(`/whoami?user_id=${encodeURIComponent(userId)}`);
export const reasonCodes = (): Promise<{ reason_codes: { code: string; label: string }[]; enabled_lines: string[] }> => get("/reason-codes");

// claim level
export const claimSummary = (id: string): Promise<ClaimReserveSummary> => get(`/claims/${id}/summary`);
export const setReserve = (id: string, b: { coverage: Coverage; amount: number; reason_code: string; set_by: string; note?: string }): Promise<ClaimReserveSummary> =>
  send("POST", `/claims/${id}/reserves`, b);
export const confirmInitial = (id: string, b: { confirmed_by: string; reserves: Record<string, number> }): Promise<ClaimReserveSummary> =>
  send("POST", `/claims/${id}/confirm-initial`, b);
export const recordPayment = (id: string, b: { coverage: Coverage; amount: number; payee: string; recorded_by: string; kind?: string }): Promise<ClaimReserveSummary> =>
  send("POST", `/claims/${id}/payments`, b);
export const closeClaimReserves = (id: string, closed_by: string): Promise<ClaimReserveSummary> => send("POST", `/claims/${id}/close`, { closed_by });

// parts + repair
export type Part = { part_id: number; part_number: string; name: string; category: string | null; make: string | null; model: string | null; oem: number; current_price_minor: number | null; supplier: string | null };
export type RepairLine = { id: number; part_id: number | null; description: string; quantity: number; unit_price_minor: number; price_as_of: string; labour_minutes: number; labour_rate_minor: number; garage: string | null; line_total_minor: number };
export type RepairSummary = {
  claim_id: string; lines: RepairLine[]; estimate_minor: number; market_value_minor: number | null; excess_minor: number;
  assessment: null | { total_loss: boolean; ratio_pct?: number; threshold_pct?: number; suggested_reserve_minor: number; basis?: string; reason?: string };
};
export const searchParts = (q: string, make = "", model = ""): Promise<{ parts: Part[] }> => get(`/parts?q=${encodeURIComponent(q)}&make=${encodeURIComponent(make)}&model=${encodeURIComponent(model)}`);
export const repairSummary = (id: string): Promise<RepairSummary> => get(`/claims/${id}/repair`);
export const addRepairLine = (id: string, b: { created_by: string; part_id?: number; description?: string; quantity: number; unit_price?: number; labour_hours: number; garage?: string }): Promise<RepairSummary> =>
  send("POST", `/claims/${id}/repair-lines`, b);
export const removeRepairLine = (id: string, lineId: number, user_id: string): Promise<RepairSummary> => send("POST", `/claims/${id}/repair-lines/${lineId}/remove`, { user_id });
export const setMarketValue = (id: string, user_id: string, market_value: number): Promise<RepairSummary> => send("POST", `/claims/${id}/market-value`, { user_id, market_value });
export const applyRepairReserve = (id: string, user_id: string): Promise<ClaimReserveSummary> => send("POST", `/claims/${id}/repair/apply-reserve`, { user_id });
export const importPartsCsv = (user_id: string, csv: string): Promise<{ parts_created: number; parts_updated: number; prices_added: number }> => send("POST", "/parts/import", { user_id, csv });

// injury
export type InjuryView = {
  case: { claim_id: string; state: string; claimant_name: string | null; injury_description: string | null; fault_pct: number; liability_note: string | null;
    general_damages_minor: number; special_medical_minor: number; special_earnings_minor: number; special_care_minor: number; future_loss_minor: number; offer_minor: number };
  valuation: { gross_minor: number; contributory_reduction_minor: number; net_minor: number; interim_paid_minor: number; balance_after_interim_minor: number; general_damages_capped: boolean; tariff_note: string | null };
  transitions: { id: number; from_state: string | null; to_state: string; by_user: string; note: string | null; created_at: string }[];
  allowed_next: string[]; interim_allowed: boolean; states: string[]; side_states: string[];
};
export const injuryCase = (id: string): Promise<{ injury: InjuryView | null; states: string[]; side_states: string[] }> => get(`/claims/${id}/injury`);
export const openInjury = (id: string, b: { user_id: string; claimant_name: string; description: string }): Promise<{ injury: InjuryView }> => send("POST", `/claims/${id}/injury`, b);
export const injuryValuation = (id: string, b: Record<string, unknown>): Promise<{ injury: InjuryView }> => send("POST", `/claims/${id}/injury/valuation`, b);
export const injuryTransition = (id: string, b: { user_id: string; to_state: string; note?: string; reserve_amount?: number }): Promise<{ injury: InjuryView; reserves: ClaimReserveSummary }> =>
  send("POST", `/claims/${id}/injury/transition`, b);

// reports
export type MonthlyReport = {
  month: string; paid_this_month: Record<Coverage, number>; paid_this_month_total: number; outstanding_case_reserves: Record<Coverage, number>; outstanding_total: number; open_claims: number;
  expected_payout: Record<Coverage, Record<string, number>>; expected_payout_total: Record<string, number>; pattern_source: Record<Coverage, string>;
  paid_by_accident_month: ({ accident_month: string; total: number } & Record<Coverage, number>)[]; inflation_assumed_annual: Record<string, number>; note: string;
};
export const monthlyReport = (month?: string): Promise<MonthlyReport> => get(`/reports/monthly${month ? `?month=${month}` : ""}`);

export type MethodPeriod = {
  accident_period: string; age_months: number; earned_premium_minor: number; paid_minor: number; incurred_minor: number; case_outstanding_minor: number; cdf: number; elr: number; elr_source: string;
  chain_ladder_ultimate_minor: number; elr_ultimate_minor: number; bf_ultimate_minor: number; selected_method: string; selection_is_default: boolean; selected_by: string | null; selected_at: string | null;
  selected_ultimate_minor: number; reserve_minor: number; ibnr_minor: number; ultimate_loss_ratio: number | null;
};
export type MethodsReport = { coverage: Coverage; as_of: string; periods: MethodPeriod[]; paid_factors: (number | null)[]; paid_cdf: number[]; totals: Record<string, number>; restated: boolean };
export const methodsReport = (coverage: Coverage, restate = true): Promise<MethodsReport> => get(`/reports/methods?coverage=${coverage}&restate=${restate}`);
export type TriangleView = { coverage: Coverage; kind: string; as_of: string; origins: string[]; max_dev: number; cumulative: Record<string, (number | null)[]>; factors: (number | null)[]; cdf: number[]; restated: boolean };
export const triangle = (coverage: Coverage, kind: "paid" | "incurred", restate = true): Promise<TriangleView> => get(`/reports/triangles?coverage=${coverage}&kind=${kind}&restate=${restate}`);
export const selectMethod = (b: { user_id: string; accident_period: string; coverage: Coverage; method: string }) => send("POST", "/selection", b);
export const setElr = (b: { user_id: string; accident_period: string; coverage: Coverage; elr: number }) => send("POST", "/elr", b);

export type DriftRow = { z: number; se: number; weighted_deviation: number; flag: "HIGH" | "LOW" | null; claims: number; earned_premium_minor: number; incurred_loss_ratio: number; developed_loss_ratio: number };
export type MonitoringReport = {
  as_of: string; long_run_ratio: number; method_note: string; flagged_months: string[]; flagged_segments: string[];
  months: (DriftRow & { accident_month: string })[]; segments: (DriftRow & { segment: string; dimension: string })[];
};
export const monitoring = (): Promise<MonitoringReport> => get("/reports/monitoring");
export type AdequacyReport = {
  as_of: string; note: string;
  tests: Record<Coverage, { lag_months: number; estimated_as_of: string; estimated_reserve_minor: number; actual_paid_since_minor: number; still_outstanding_minor: number; ratio: number | null; verdict: string | null }[]>;
  snapshots: { coverage: Coverage; snapshot_as_of: string; estimated_reserve_minor: number; paid_since_minor: number; still_outstanding_minor: number; ratio: number | null; verdict: string | null }[];
};
export const adequacy = (): Promise<AdequacyReport> => get("/reports/adequacy");
export const takeSnapshot = (user_id: string) => send("POST", "/snapshots", { user_id });

export const getConfig = (): Promise<{ config: Record<string, { value: any; updated_by: string | null; updated_at: string }> }> => get("/config");
export const putConfig = (key: string, user_id: string, value: unknown) => send("PUT", `/config/${key}`, { user_id, value });
export const getInflation = (): Promise<{ indices: Record<string, Record<string, number>>; assumed_annual: Record<string, number> }> => get("/inflation");
export const setInflationIndex = (b: { user_id: string; kind: string; month: string; index_value: number }) => send("POST", "/inflation", b);
export const importPremiumCsv = (user_id: string, csv: string): Promise<{ rows: number }> => send("POST", "/premium/import", { user_id, csv });
export const getAudit = (): Promise<{ audit: { id: number; user_id: string; action: string; target: string | null; old_value: string | null; new_value: string | null; created_at: string }[] }> => get("/audit");
export const seedSample = (user_id: string) => send("POST", "/seed-sample-data", { user_id });
