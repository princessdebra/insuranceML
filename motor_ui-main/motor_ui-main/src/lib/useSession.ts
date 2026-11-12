import { useSyncExternalStore } from "react";
import { getSnapshot, subscribe, type SessionState } from "./session";

/** Re-renders whenever the session changes (sign-in, refresh, sign-out, expiry). */
export const useSession = (): SessionState => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
