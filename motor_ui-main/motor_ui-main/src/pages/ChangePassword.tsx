import { FormEvent, useState } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { changePassword } from "@/lib/authApi";
import { ROLE_HOME, ROLE_LABEL } from "@/lib/roles";
import { logout } from "@/lib/session";
import { useSession } from "@/lib/useSession";

const MIN_LEN = 10;

/**
 * Change-password screen. Shown automatically when the account is flagged must_change_password (first sign-in with a
 * temporary password, or after an administrator reset), and reachable by any signed-in user.
 */
export default function ChangePassword() {
  const session = useSession();
  const navigate = useNavigate();
  const location = useLocation();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  if (session.status === "loading") {
    return <div className="min-h-screen flex items-center justify-center" role="status"><div className="size-10 rounded-full border-4 border-primary/30 border-t-primary animate-spin" /></div>;
  }
  if (session.status !== "authenticated" || !session.user) return <Navigate to="/" replace />;
  const user = session.user;
  const forced = user.must_change_password;
  const from = (location.state as { from?: string } | null)?.from;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError("");
    if (next.length < MIN_LEN) return setError(`The new password must be at least ${MIN_LEN} characters.`);
    if (new TextEncoder().encode(next).length > 72) return setError("The new password is too long (72 bytes at most).");
    if (next === current) return setError("The new password must be different from the current one.");
    if (next.toLowerCase() === user.id.toLowerCase()) return setError("The new password must not be your user ID.");
    if (next !== confirm) return setError("The two new passwords don't match.");
    setBusy(true);
    try {
      await changePassword(current, next);
      navigate(from && !from.startsWith("/change-password") ? from : ROLE_HOME[user.role], { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the password.");
    } finally {
      setBusy(false);
    }
  };

  const field = "w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm outline-none focus:ring-2 focus:ring-primary/30";
  return (
    <div className="flex min-h-screen w-full items-center justify-center bg-background p-4">
      <div className="w-full max-w-md bg-card rounded-xl shadow-xl shadow-primary/5 border border-primary/10 p-8">
        <div className="size-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mb-4"><span className="material-symbols-outlined text-3xl">lock_reset</span></div>
        <h1 className="text-2xl font-bold text-foreground">{forced ? "Set a new password" : "Change password"}</h1>
        <p className="text-sm text-muted-foreground mt-1 mb-5">
          {forced
            ? "For your security you need to replace the temporary password before continuing."
            : "Choose a new password. You'll stay signed in on this device; other sessions are signed out."}
          {" "}Signed in as <span className="font-semibold text-foreground">{user.name || user.id}</span> ({ROLE_LABEL[user.role]}).
        </p>
        <form onSubmit={submit} className="space-y-4" noValidate>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="cp-current" className="text-sm font-semibold text-foreground">{forced ? "Temporary password" : "Current password"}</label>
            <input id="cp-current" type={show ? "text" : "password"} value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" className={field} />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="cp-new" className="text-sm font-semibold text-foreground">New password</label>
            <input id="cp-new" type={show ? "text" : "password"} value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" className={field} />
            <span className="text-[11px] text-muted-foreground">At least {MIN_LEN} characters.</span>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="cp-confirm" className="text-sm font-semibold text-foreground">Confirm new password</label>
            <input id="cp-confirm" type={show ? "text" : "password"} value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" className={field} />
          </div>
          <label className="flex items-center gap-2 text-xs text-muted-foreground"><input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Show passwords</label>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          <button type="submit" disabled={busy} className="w-full px-4 py-3 rounded-lg bg-primary text-primary-foreground text-sm font-bold disabled:opacity-50">
            {busy ? "Saving..." : "Change password"}
          </button>
        </form>
        <div className="mt-4 flex justify-between text-xs">
          {!forced && <button onClick={() => navigate(ROLE_HOME[user.role])} className="text-muted-foreground hover:text-primary">Cancel</button>}
          <button onClick={() => logout().then(() => navigate("/", { replace: true }))} className="text-muted-foreground hover:text-destructive ml-auto">Sign out</button>
        </div>
      </div>
    </div>
  );
}
