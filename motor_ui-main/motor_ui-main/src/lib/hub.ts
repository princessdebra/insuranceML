import { BASE_URL } from "@/lib/api";
import { apiFetch } from "@/lib/apiClient";

export type HubRole = "analyst" | "repair_shop" | "assessor" | "siu";

export type RepairShop = {
  shop_id: string; name: string; location: string; phone: string | null; town: string | null; area: string | null;
  latitude: number; longitude: number; availability: "available" | "busy"; services: string | null;
  source: string | null; source_url: string | null; distance_km: number | null; nearby: boolean | null;
};

export type Appointment = {
  appt_id: string; claim_id: string; shop_id: string; analyst_id: string; assessor_id: string | null; thread_id: string;
  status: "awaiting_shop" | "negotiating" | "scheduled" | "cancelled";
  date: string; start_time: string; end_time: string;
  shop_name?: string; shop_location?: string; shop_phone?: string | null; shop_availability?: string;
};

export type ChatMessage = {
  msg_id: number; thread_id: string; sender_role: "analyst" | "repair_shop" | "siu" | "system"; sender_id: string | null;
  sender_name: string | null; kind: "text" | "availability_request" | "callback_request" | "system" | "proposal" | "escalation";
  body: string; meta: Record<string, any> | null; created_at: string; read_at: string | null;
};

export type ThreadSummary = {
  thread_id: string; claim_id: string; shop_id: string; analyst_id: string; kind?: "repair_shop" | "siu";
  counterpart: string; counterpart_sub: string; shop_availability: string | null; shop_phone: string | null;
  last_message: ChatMessage | null; unread: number; online: boolean;
  appointment: { status: Appointment["status"]; date: string; start_time: string; end_time: string; appt_id: string } | null;
};

export type HubNotification = {
  notif_id: number; kind: string; title: string; body: string | null; link: string | null;
  claim_id: string | null; thread_id: string | null; meta: Record<string, any> | null; created_at: string; read_at: string | null;
};

const j = async (res: Response) => {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.detail || `Request failed (${res.status})`);
  return data;
};
const post = (path: string, body: unknown) =>
  apiFetch(`${BASE_URL}/api/hub${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(j);
const get = (path: string) => apiFetch(`${BASE_URL}/api/hub${path}`).then(j);

/** WebSocket URL. `ticket` is the one-time value from POST /auth/ws-ticket (browsers can't send an Authorization header on a socket). */
export const hubWsUrl = (role: HubRole, id: string, ticket?: string) =>
  `${BASE_URL.replace(/^http/, "ws")}/api/hub/ws/${role}/${encodeURIComponent(id)}${ticket ? `?ticket=${encodeURIComponent(ticket)}` : ""}`;

export const listShops = (claimId?: string, opts: { q?: string; limit?: number } = {}): Promise<{ shops: RepairShop[]; total: number; accident_location: string | null; resolved: { town: string; matched: string; precision: string } | null }> => {
  const p = new URLSearchParams();
  if (claimId) p.set("claim_id", claimId);
  if (opts.q) p.set("q", opts.q);
  if (opts.limit) p.set("limit", String(opts.limit));
  const qs = p.toString();
  return get(`/shops${qs ? `?${qs}` : ""}`);
};
export const getShop = (id: string): Promise<{ shop: RepairShop }> => get(`/shops/${id}`);
export const setShopAvailability = (id: string, availability: "available" | "busy") =>
  apiFetch(`${BASE_URL}/api/hub/shops/${id}/availability`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ availability }) }).then(j);

export const createAppointment = (b: { claim_id: string; shop_id: string; analyst_id: string; date: string; start_time: string; end_time: string }): Promise<{ appointment: Appointment; thread_id: string }> =>
  post("/appointments", b);
export const listAppointments = (q: { claim_id?: string; shop_id?: string; analyst_id?: string }): Promise<{ appointments: Appointment[] }> =>
  get(`/appointments?${new URLSearchParams(q as Record<string, string>).toString()}`);
export const scheduleAppointment = (id: string, b: { by_role: "analyst" | "repair_shop"; by_id: string; date?: string; start_time?: string; end_time?: string }) =>
  post(`/appointments/${id}/schedule`, b);
export const negotiateAppointment = (id: string, by_id: string, note?: string) => post(`/appointments/${id}/negotiate`, { by_id, note });
export const openThread = (b: { claim_id: string; shop_id: string; analyst_id: string }): Promise<{ thread_id: string }> => post("/threads/open", b);
export const requestCallback = (b: { claim_id: string; shop_id: string; analyst_id: string; note?: string }): Promise<{ thread_id: string }> => post("/threads/callback", b);
export const listThreads = (role: HubRole, userId: string): Promise<{ threads: ThreadSummary[] }> => get(`/threads?role=${role}&user_id=${encodeURIComponent(userId)}`);
export const getThread = (threadId: string, role: HubRole, userId: string): Promise<{
  thread: ThreadSummary; messages: ChatMessage[]; shop: RepairShop; analyst_name: string; appointment: Appointment | null;
}> => get(`/threads/${threadId}/messages?role=${role}&user_id=${encodeURIComponent(userId)}`);
export const listNotifications = (role: HubRole, userId: string): Promise<{ notifications: HubNotification[]; unread: number }> =>
  get(`/notifications?role=${role}&user_id=${encodeURIComponent(userId)}`);
export const markNotificationsRead = (role: HubRole, userId: string, ids?: number[]) =>
  post("/notifications/read", { role, user_id: userId, notif_ids: ids });

export const formatSlot = (date: string, start: string, end: string) => {
  const d = new Date(`${date}T00:00:00`);
  const day = isNaN(d.getTime()) ? date : d.toLocaleDateString("en-KE", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  return `${day}, ${start}–${end}`;
};

export const proposeSlot = (threadId: string, b: { by_role: "analyst" | "repair_shop"; by_id: string; date: string; start_time: string; end_time: string; note?: string }) =>
  post(`/threads/${threadId}/proposal`, b);

export const sendMessageHttp = (threadId: string, role: "analyst" | "repair_shop" | "siu", userId: string, body: string): Promise<{ message: ChatMessage }> =>
  post(`/threads/${threadId}/messages`, { role, user_id: userId, body });

export type SiuMember = { member_id: string; name: string; email: string | null };
export const getSiuTeam = (): Promise<{ members: SiuMember[] }> => get("/siu/team");
export const escalateToSiu = (b: { claim_id: string; analyst_id: string; reasons: { severity?: string; source?: string; message: string }[]; note?: string }): Promise<{ thread_id: string }> =>
  post("/siu/escalate", b);
