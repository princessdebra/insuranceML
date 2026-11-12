import { ReactNode, useEffect } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import { toast } from "sonner";
import { CHANGE_PASSWORD_PATH, ROLE_HOME, ROLE_LOGIN, type Role } from "@/lib/roles";
import { useSession } from "@/lib/useSession";

/**
 * Route guard. Wrap a portal's routes: `<Route element={<RequireRole role="analyst" />}> ...children... </Route>`.
 *   - session still being restored (page reload)      -> spinner, never a flash of the wrong page
 *   - signed out / session ended                       -> that portal's login page (and back here afterwards)
 *   - signed in with a different role                  -> their own portal home, with a short explanation
 *   - account must change its password first           -> the change-password screen
 * It only decides what to SHOW; the server enforces access on every request regardless.
 */
export default function RequireRole({ role, children }: { role: Role; children?: ReactNode }) {
  const session = useSession();
  const location = useLocation();
  const wrongRole = session.status === "authenticated" && session.user && session.user.role !== role;

  useEffect(() => {
    if (wrongRole) toast.error("That area is for a different kind of account.", { id: "wrong-role" });
  }, [wrongRole]);

  if (session.status === "loading") {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background" role="status" aria-label="Restoring your session">
        <div className="size-10 rounded-full border-4 border-primary/30 border-t-primary animate-spin" />
      </div>
    );
  }
  if (session.status !== "authenticated" || !session.user) {
    return <Navigate to={ROLE_LOGIN[role]} replace state={{ from: location.pathname + location.search, expired: session.reason === "expired" }} />;
  }
  if (session.user.must_change_password) {
    return <Navigate to={CHANGE_PASSWORD_PATH} replace state={{ from: location.pathname + location.search }} />;
  }
  if (session.user.role !== role) {
    return <Navigate to={ROLE_HOME[session.user.role]} replace />;
  }
  return <>{children ?? <Outlet />}</>;
}
