import { forwardRef, ImgHTMLAttributes, VideoHTMLAttributes } from "react";
import { useAuthBlobUrl } from "@/lib/protectedFiles";

/**
 * Evidence files (photos, documents, simulation videos) are protected: an <img src>, <video src> or <a href> cannot send
 * the Authorization header, so the file is fetched through the authenticated API client and shown from an object URL.
 */

type MediaProps = { path: string };

/** Drop-in for <img src={apiUrl}>: `<AuthImage path={photoFilePath(p)} alt=... />`. Forwards its ref. */
export const AuthImage = forwardRef<HTMLImageElement, MediaProps & Omit<ImgHTMLAttributes<HTMLImageElement>, "src">>(
  function AuthImage({ path, alt, className, ...rest }, ref) {
    const { src, error, loading } = useAuthBlobUrl(path);
    if (src) return <img ref={ref} src={src} alt={alt} className={className} {...rest} />;
    return (
      <div className={`${className ?? ""} flex items-center justify-center bg-muted/40 text-muted-foreground text-[11px] min-h-16 min-w-16`} role={error ? "alert" : "status"}>
        {error ? "Couldn't load image" : loading ? "Loading…" : ""}
      </div>
    );
  },
);

/** Drop-in for <video src={apiUrl}>. The whole file is downloaded before playback (these clips are a few MB). */
export function AuthVideo({ path, className, ...rest }: MediaProps & Omit<VideoHTMLAttributes<HTMLVideoElement>, "src">) {
  const { src, error, loading } = useAuthBlobUrl(path);
  if (src) return <video src={src} className={className} {...rest} />;
  return (
    <div className={`${className ?? ""} flex items-center justify-center bg-muted/40 text-muted-foreground text-xs min-h-32`} role={error ? "alert" : "status"}>
      {error ? `Couldn't load video: ${error}` : loading ? "Loading video…" : ""}
    </div>
  );
}
