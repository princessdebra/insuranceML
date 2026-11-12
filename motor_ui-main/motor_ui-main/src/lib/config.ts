// Overridable via VITE_API_BASE_URL in a .env.local file so the devserver
// deployment doesn't need this source-level value hand-patched (and
// silently reverted) every time this file gets synced from a local dev
// checkout. .env.local is gitignored/never synced -- set it once on the
// devserver and it survives every future api.ts upload.
export const BASE_URL: string = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8010";
