import { FormEvent, useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { CHANGE_PASSWORD_PATH, ROLE_HOME, type Role } from "./roles";
import { login, LoginError } from "./session";
import { useSession } from "./useSession";

/** Where to go after signing in: the page the user was trying to reach, if it belongs to this portal. */
const PORTAL_PREFIX: Record<Role, string> = {
  member: "/member", analyst: "/analyst", assessor: "/assessor", siu: "/siu", admin: "/admin", repair_shop: "/repair-shop", actuary: "/actuary",
};

/**
 * Shared sign-in logic for all seven login pages: id + password against /auth/login, a clear message for wrong
 * password / lockout / rate limit, then on to the requested page, the portal home, or the forced password change.
 */
export function useRoleLogin(role: Role) {
  const navigate = useNavigate();
  const location = useLocation();
  const session = useSession();
  const [id, setId] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const from = (location.state as { from?: string; expired?: boolean } | null)?.from;
  const expired = !!(location.state as { expired?: boolean } | null)?.expired;
  const notice = expired ? "Your session ended. Please sign in again." : "";

  const target = from && from.startsWith(PORTAL_PREFIX[role]) && !from.endsWith("/login") ? from : ROLE_HOME[role];

  // Someone who is already signed in to this portal doesn't need the form.
  useEffect(() => {
    if (session.status === "authenticated" && session.user?.role === role) {
      navigate(session.user.must_change_password ? CHANGE_PASSWORD_PATH : target, { replace: true });
    }
  }, [session.status, session.user, role, target, navigate]);

  const submit = async (e?: FormEvent) => {
    e?.preventDefault();
    if (loading) return;
    setError("");
    if (!id.trim() || !password) { setError("Enter your ID and password."); return; }
    setLoading(true);
    try {
      const user = await login(role, id, password);
      setPassword("");
      navigate(user.must_change_password ? CHANGE_PASSWORD_PATH : target, { replace: true, state: { from: target } });
    } catch (err) {
      setError(err instanceof LoginError ? err.message : "Sign-in failed. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return { id, setId, password, setPassword, loading, error, notice, submit };
}
