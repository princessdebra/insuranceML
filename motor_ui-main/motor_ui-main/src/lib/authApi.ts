import { apiFetch, describeResponse } from "./apiClient";
import { BASE_URL } from "./config";
import { adoptSession, type SessionResponse } from "./session";

/** POST /auth/change-password. On success the server returns a fresh session (old tokens are revoked) and we adopt it. */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await apiFetch(`${BASE_URL}/auth/change-password`, {
    method: "POST", headers: { "Content-Type": "application/json" }, silent: true,
    body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
  });
  if (!res.ok) {
    const d = await describeResponse(res);
    // 400 carries the backend's reason (too short, same as old, ...); 401 here means the current password was wrong.
    if (res.status === 401 && d.detail === "Invalid credentials") throw new Error("Your current password is incorrect.");
    throw new Error(d.detail && res.status === 400 ? d.detail : d.message);
  }
  adoptSession((await res.json()) as SessionResponse);
}

/** One-time ticket (valid ~60 s) used instead of an Authorization header on the WebSocket handshake. */
export async function fetchWsTicket(): Promise<string> {
  const res = await apiFetch(`${BASE_URL}/auth/ws-ticket`, { method: "POST", silent: true });
  if (!res.ok) throw new Error((await describeResponse(res)).message);
  const data = await res.json();
  return data.ticket as string;
}
