"""
Upload validation shared by every endpoint that accepts files (Phase 1, finding S7).

    content, safe_name = await read_upload(file, kinds=("image",))

* reads in chunks and stops as soon as the size limit is exceeded (no unbounded .read()),
* checks the file's magic bytes against an allow-list instead of trusting Content-Type or the
  extension (both are client-controlled),
* returns a sanitised filename (basename only, safe characters, bounded length). Wording such as
  "edited"/"copy" in the original name is preserved on purpose: photo forensics in
  service.py flags those words.
"""
import os
import re
from typing import Iterable, Optional, Tuple

from fastapi import HTTPException, UploadFile

_CHUNK = 1024 * 1024

KIND_TYPES = {
    "image": {"jpeg", "png", "webp", "gif", "bmp", "heic"},
    "pdf": {"pdf"},
    "video": {"mp4"},
    "audio": {"webm", "ogg", "wav", "mp3", "mp4"},
    "text": {"text"},  # CSV/log exports: no magic bytes, so validated as UTF-8 text without NULs
}

_HEIC_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1", b"heif"}


def detect_type(head: bytes) -> Optional[str]:
    """Best-effort type from the leading bytes; None if unrecognised."""
    if head.startswith(b"\xff\xd8\xff"):
        return "jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if head.startswith(b"%PDF-"):
        return "pdf"
    if head.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if head.startswith(b"BM") and len(head) > 14:
        return "bmp"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    if head[:4] == b"RIFF" and head[8:12] == b"WAVE":
        return "wav"
    if head.startswith(b"\x1aE\xdf\xa3"):
        return "webm"
    if head.startswith(b"OggS"):
        return "ogg"
    if head.startswith(b"ID3") or head[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2"):
        return "mp3"
    if head[4:8] == b"ftyp":
        return "heic" if head[8:12] in _HEIC_BRANDS else "mp4"
    return None


def sanitise_filename(name: Optional[str], default: str = "upload") -> str:
    base = os.path.basename((name or "").replace("\\", "/"))
    base = re.sub(r"[^A-Za-z0-9._ ()\-]", "_", base).strip(" .")
    if not base:
        return default
    if len(base) > 100:
        stem, ext = os.path.splitext(base)
        base = stem[: 100 - len(ext)] + ext
    return base


def _max_bytes(kinds: Iterable[str], max_mb: Optional[float]) -> int:
    if max_mb is not None:
        return int(max_mb * 1024 * 1024)
    media = any(k in ("video", "audio") for k in kinds)
    env = "MAX_UPLOAD_MB_MEDIA" if media else "MAX_UPLOAD_MB"
    return int(float(os.environ.get(env, "100" if media else "15")) * 1024 * 1024)


async def read_upload(file: UploadFile, kinds: Iterable[str] = ("image",), max_mb: Optional[float] = None) -> Tuple[bytes, str]:
    kinds = tuple(kinds)
    allowed = set().union(*(KIND_TYPES[k] for k in kinds))
    limit = _max_bytes(kinds, max_mb)
    safe_name = sanitise_filename(file.filename)

    buf = bytearray()
    while True:
        chunk = await file.read(_CHUNK)
        if not chunk:
            break
        buf.extend(chunk)
        if len(buf) > limit:
            raise HTTPException(status_code=413, detail=f"{safe_name} exceeds the {limit // (1024 * 1024)}MB limit")
    content = bytes(buf)
    if not content:
        raise HTTPException(status_code=400, detail=f"{safe_name} is empty")

    detected = detect_type(content[:16])
    if detected not in allowed and "text" in allowed:
        if b"\x00" in content[:4096]:
            raise HTTPException(status_code=415, detail=f"{safe_name} is not a text file")
        try:
            content[:65536].decode("utf-8")
        except UnicodeDecodeError:
            raise HTTPException(status_code=415, detail=f"{safe_name} is not UTF-8 text")
        detected = "text"
    if detected not in allowed:
        raise HTTPException(status_code=415, detail=f"{safe_name}: unsupported file type (allowed: {', '.join(kinds)})")
    return content, safe_name
