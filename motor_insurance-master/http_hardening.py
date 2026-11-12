"""
Shared HTTP hardening (Phase 1): env-driven CORS/host allow-lists, request IDs,
a central error handler that never leaks internals, and in-app rate limiting.

Why a hand-rolled limiter instead of slowapi: slowapi's decorator needs a `request: Request`
parameter on every endpoint signature (intrusive across ~130 routes). This module exposes
the same idea as a FastAPI dependency (`Depends(rate_limit("llm"))`) plus one ASGI
middleware for a coarse per-IP default. State is in-process, which is correct while the app
runs a single worker; Phase 3 (multiple workers) must move it to Redis -- see TODO below.
"""
import contextvars
import logging
import os
import re
import threading
import time
import uuid
from collections import deque
from typing import Deque, Dict, List, Optional, Tuple

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

logger = logging.getLogger(__name__)

GENERIC_500 = "An internal error occurred. Quote the request ID when contacting support."

_request_id: contextvars.ContextVar[str] = contextvars.ContextVar("request_id", default="-")


def current_request_id() -> str:
    return _request_id.get()


# ── env helpers ────────────────────────────────────────────────────────────
def env_list(name: str, default: str) -> List[str]:
    raw = os.environ.get(name, default)
    return [p.strip() for p in raw.split(",") if p.strip()]


def env_bool(name: str, default: bool = False) -> bool:
    v = os.environ.get(name)
    return default if v is None else v.strip().lower() in ("1", "true", "yes", "on")


def cors_origins() -> List[str]:
    origins = env_list(
        "CORS_ALLOW_ORIGINS",
        "https://motorinsurance.xeai.uk,http://localhost:5173,http://localhost:8080",
    )
    # A wildcard can't be combined with credentials; refuse it rather than silently allow everything.
    return [o for o in origins if o != "*"]


def allowed_hosts() -> List[str]:
    return [h for h in env_list("ALLOWED_HOSTS", "motorinsurance.xeai.uk,localhost,127.0.0.1") if h != "*"]


def docs_enabled() -> bool:
    return env_bool("ENABLE_API_DOCS", False)


# ── request IDs (pure ASGI: no BaseHTTPMiddleware pitfalls with background tasks) ──
class RequestIdMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        rid = uuid.uuid4().hex[:12]
        token = _request_id.set(rid)
        scope.setdefault("state", {})["request_id"] = rid

        async def send_with_id(message):
            if message["type"] == "http.response.start":
                headers = list(message.get("headers", []))
                if not any(k.lower() == b"x-request-id" for k, _ in headers):  # error handlers may already set it
                    headers.append((b"x-request-id", rid.encode()))
                message["headers"] = headers
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        finally:
            _request_id.reset(token)


# ── central error handling ────────────────────────────────────────────────
def internal_error(exc: BaseException, *, shape: str = "detail", status_code: int = 500) -> JSONResponse:
    """Log the real exception server-side and return a generic body with the request ID.

    shape="detail"  -> {"detail": ..., "request_id": ...}                (FastAPI default style)
    shape="success" -> {"success": False, "error": ..., "request_id": ...} (legacy portal style: the
                       frontend reads `.success`/`.error` from res.json() without checking res.ok)
    """
    rid = current_request_id()
    logger.error("[%s] internal error: %s", rid, exc, exc_info=(type(exc), exc, exc.__traceback__))
    if shape == "success":
        body = {"success": False, "error": GENERIC_500, "request_id": rid}
    else:
        body = {"detail": GENERIC_500, "request_id": rid}
    return JSONResponse(status_code=status_code, content=body, headers={"X-Request-ID": rid})


def install_error_handlers(app) -> None:
    @app.exception_handler(StarletteHTTPException)
    async def _http_exception(request: Request, exc: StarletteHTTPException):
        rid = getattr(request.state, "request_id", None) or current_request_id()
        if exc.status_code >= 500:
            # Routes do `raise HTTPException(500, detail=str(e))`; never forward that text.
            logger.error("[%s] %s %s -> %s: %s", rid, request.method, request.url.path, exc.status_code, exc.detail)
            detail = GENERIC_500
        else:
            detail = exc.detail
        headers = dict(exc.headers or {})
        headers["X-Request-ID"] = rid
        return JSONResponse(status_code=exc.status_code, content={"detail": detail, "request_id": rid}, headers=headers)

    @app.exception_handler(ValueError)
    async def _value_error(request: Request, exc: ValueError):
        rid = getattr(request.state, "request_id", None) or current_request_id()
        logger.warning("[%s] %s %s -> 400 ValueError: %s", rid, request.method, request.url.path, exc)
        return JSONResponse(
            status_code=400,
            content={"error": "validation_error", "message": "Invalid request", "request_id": rid},
            headers={"X-Request-ID": rid},
        )

    @app.exception_handler(Exception)
    async def _unhandled(request: Request, exc: Exception):
        rid = getattr(request.state, "request_id", None) or current_request_id()
        logger.error("[%s] unhandled %s %s: %s", rid, request.method, request.url.path, exc,
                     exc_info=(type(exc), exc, exc.__traceback__))
        return JSONResponse(
            status_code=500,
            content={"error": "internal_server_error", "message": GENERIC_500, "request_id": rid},
            headers={"X-Request-ID": rid},
        )


# ── rate limiting ─────────────────────────────────────────────────────────
_PERIODS = {"second": 1, "minute": 60, "hour": 3600}


def parse_limit(spec: str) -> Tuple[int, int]:
    """'30/minute' -> (30, 60)."""
    m = re.fullmatch(r"\s*(\d+)\s*/\s*(second|minute|hour)\s*", spec or "")
    if not m:
        raise ValueError(f"Bad rate limit spec {spec!r}; use e.g. '30/minute'")
    return int(m.group(1)), _PERIODS[m.group(2)]


_DEFAULT_LIMITS = {"default": "600/minute", "llm": "30/minute", "lookup": "30/minute"}


def limit_for(bucket: str) -> Tuple[int, int]:
    env = {"default": "RATE_LIMIT_DEFAULT", "llm": "RATE_LIMIT_LLM", "lookup": "RATE_LIMIT_LOOKUP"}[bucket]
    return parse_limit(os.environ.get(env, _DEFAULT_LIMITS[bucket]))


def rate_limit_enabled() -> bool:
    return env_bool("RATE_LIMIT_ENABLED", True)


def client_ip(scope_or_request) -> str:
    """Peer IP, or the proxy-supplied one only when TRUST_PROXY_HEADERS is on.

    Behind nginx every request would otherwise share 127.0.0.1 (one bucket for everyone). With
    TRUST_PROXY_HEADERS=true we read the LAST X-Forwarded-For entry (the one our own proxy
    added), so configure nginx with `proxy_set_header X-Forwarded-For $remote_addr;` (overwrite,
    not append) so clients can't spoof it. See deploy/nginx-oldmutual.conf.
    """
    headers = scope_or_request.headers if hasattr(scope_or_request, "headers") and not isinstance(scope_or_request, dict) else None
    client = scope_or_request.client if hasattr(scope_or_request, "client") else scope_or_request.get("client")
    if headers is None:
        headers = {k.decode().lower(): v.decode() for k, v in scope_or_request.get("headers", [])}
    if env_bool("TRUST_PROXY_HEADERS", False):
        xff = headers.get("x-forwarded-for")
        if xff:
            return xff.split(",")[-1].strip()
    return client[0] if client else "unknown"


class _SlidingWindow:
    # TODO(phase-3): in-process state; replace with Redis before running more than one worker.
    def __init__(self):
        self._hits: Dict[Tuple[str, str], Deque[float]] = {}
        self._lock = threading.Lock()
        self._last_gc = time.monotonic()

    def hit(self, bucket: str, ip: str, limit: int, window: int) -> Optional[int]:
        """Record a hit. Returns None if allowed, else seconds until the next slot frees up."""
        now = time.monotonic()
        with self._lock:
            q = self._hits.setdefault((bucket, ip), deque())
            while q and now - q[0] >= window:
                q.popleft()
            if len(q) >= limit:
                return max(1, int(window - (now - q[0])) + 1)
            q.append(now)
            if now - self._last_gc > 300:  # bound memory: drop idle keys
                self._last_gc = now
                for k in [k for k, v in self._hits.items() if not v or now - v[-1] >= 3600]:
                    self._hits.pop(k, None)
            return None

    def reset(self):
        with self._lock:
            self._hits.clear()


limiter = _SlidingWindow()


def _too_many(retry_after: int):
    return HTTPException(status_code=429, detail="Too many requests. Please slow down and try again shortly.",
                         headers={"Retry-After": str(retry_after)})


def rate_limit(bucket: str):
    """FastAPI dependency: `@router.post(..., dependencies=[Depends(rate_limit("llm"))])`."""
    async def _dep(request: Request):
        if not rate_limit_enabled():
            return
        limit, window = limit_for(bucket)
        wait = limiter.hit(bucket, client_ip(request), limit, window)
        if wait is not None:
            logger.warning("[%s] rate limit '%s' hit by %s on %s", current_request_id(), bucket, client_ip(request), request.url.path)
            raise _too_many(wait)
    return _dep


class DefaultRateLimitMiddleware:
    """Coarse per-IP ceiling on all HTTP traffic (health checks exempt). WebSockets are not counted."""
    EXEMPT = ("/health", "/ready")

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not rate_limit_enabled() or scope.get("path") in self.EXEMPT:
            return await self.app(scope, receive, send)
        limit, window = limit_for("default")
        ip = client_ip(scope)
        wait = limiter.hit("default", ip, limit, window)
        if wait is None:
            return await self.app(scope, receive, send)
        rid = scope.get("state", {}).get("request_id") or current_request_id()
        resp = JSONResponse(status_code=429, content={"detail": "Too many requests. Please slow down and try again shortly.", "request_id": rid},
                            headers={"Retry-After": str(wait), "X-Request-ID": rid})
        await resp(scope, receive, send)


class MaxBodySizeMiddleware:
    """Reject oversized uploads from the Content-Length header before the body is read."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "http":
            max_bytes = int(float(os.environ.get("MAX_REQUEST_MB", "120")) * 1024 * 1024)
            for k, v in scope.get("headers", []):
                if k == b"content-length":
                    try:
                        too_big = int(v) > max_bytes
                    except ValueError:
                        too_big = False
                    if too_big:
                        rid = scope.get("state", {}).get("request_id") or current_request_id()
                        resp = JSONResponse(status_code=413, content={"detail": "Request body too large", "request_id": rid},
                                            headers={"X-Request-ID": rid})
                        return await resp(scope, receive, send)
                    break
        await self.app(scope, receive, send)
