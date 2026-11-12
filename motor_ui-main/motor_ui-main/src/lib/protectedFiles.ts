import { useEffect, useState } from "react";
import { toast } from "sonner";
import { fetchBlob } from "./apiClient";

/** Fetch `url` with the user's token and expose it as an object URL (revoked when it changes or the component unmounts). */
export function useAuthBlobUrl(url: string | null | undefined) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!url) { setSrc(null); setError(null); setLoading(false); return; }
    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError(null);
    setSrc(null);
    fetchBlob(url)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch((e: Error) => { if (!cancelled) setError(e.message || "Could not load the file."); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);

  return { src, error, loading };
}

/**
 * Open (or download) a protected file. Replaces `<a href={apiUrl} target="_blank">`.
 * The tab is opened synchronously from the click (so popup blockers allow it) and pointed at the blob when it arrives.
 */
export async function openProtectedFile(url: string, opts: { download?: string } = {}) {
  const win = opts.download ? null : window.open("", "_blank");
  try {
    const blob = await fetchBlob(url);
    const objectUrl = URL.createObjectURL(blob);
    if (opts.download) {
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = opts.download;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } else if (win) {
      win.location.href = objectUrl;
    } else {
      window.location.assign(objectUrl); // popup blocked: fall back to this tab
    }
    setTimeout(() => URL.revokeObjectURL(objectUrl), 120_000);
  } catch (e) {
    win?.close();
    toast.error(e instanceof Error ? e.message : "Could not open the file.", { id: "open-file" });
  }
}
