"""
Authentication core (Phase 2): local users, bcrypt passwords, short-lived JWT access tokens,
rotating refresh tokens, account lockout and one-time WebSocket tickets.

Design notes
* Identity key is (role, ref_id): the id the portals already use (MEM-D01, ANL001, ASS001, SIU001,
  SHP..., a reserving user id, ADMIN001). A person who holds two roles gets two accounts, which keeps
  every token single-role and avoids privilege confusion.
* Everything downstream depends only on `Principal` and `verify_access_token()`. To move to Old Mutual's
  SSO later, implement `OIDCProvider.authenticate` and swap the verifier for RS256/JWKS validation; route
  protection (access_control.py) does not change.
* Secrets: AUTH_JWT_SECRET (>= 32 chars). If it is missing an ephemeral random secret is used and a
  CRITICAL line is logged: safe, but tokens die on restart and break with >1 worker.
"""
import hashlib
import logging
import os
import secrets
import sqlite3
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Dict, Optional, Protocol, Tuple

import bcrypt
import jwt

from database import db_manager

logger = logging.getLogger(__name__)

ROLES = ("member", "analyst", "assessor", "siu", "admin", "repair_shop", "actuary")
ISSUER = "om-claims-api"
AUDIENCE = "om-claims-portals"
MAX_PASSWORD_BYTES = 72  # bcrypt's hard limit
MIN_PASSWORD_LEN = 10


class AuthError(Exception):
    """Raised for any authentication failure. `public` is safe to show the caller."""

    def __init__(self, public: str = "Invalid credentials", status_code: int = 401, retry_after: Optional[int] = None):
        super().__init__(public)
        self.public = public
        self.status_code = status_code
        self.retry_after = retry_after


@dataclass(frozen=True)
class Principal:
    user_id: str          # "role:REF"
    role: str
    ref_id: str
    name: str = ""
    must_change_password: bool = False


# ── configuration (read at call time so tests / env changes take effect) ───────────────
_EPHEMERAL_SECRET: Optional[str] = None


def _secret() -> str:
    global _EPHEMERAL_SECRET
    s = os.environ.get("AUTH_JWT_SECRET", "")
    if s:
        if len(s) < 32:
            raise RuntimeError("AUTH_JWT_SECRET must be at least 32 characters")
        return s
    if _EPHEMERAL_SECRET is None:
        _EPHEMERAL_SECRET = secrets.token_urlsafe(48)
        logger.critical("AUTH_JWT_SECRET is not set: using an EPHEMERAL secret. All sessions end on restart and "
                        "this will not work with more than one worker. Set AUTH_JWT_SECRET (see .env.example).")
    return _EPHEMERAL_SECRET


def _int_env(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


def access_ttl() -> timedelta:
    return timedelta(minutes=_int_env("AUTH_ACCESS_TTL_MIN", 15))


def refresh_ttl() -> timedelta:
    return timedelta(days=_int_env("AUTH_REFRESH_TTL_DAYS", 7))


def ws_ticket_ttl() -> timedelta:
    return timedelta(seconds=_int_env("AUTH_WS_TICKET_TTL_S", 60))


def max_failed_attempts() -> int:
    return _int_env("AUTH_MAX_FAILED_ATTEMPTS", 5)


def lockout_minutes() -> int:
    return _int_env("AUTH_LOCKOUT_MIN", 15)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%d %H:%M:%S")


def _parse(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    return datetime.strptime(ts, "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


# ── schema ─────────────────────────────────────────────────────────────────────────────
def init_auth() -> None:
    """Idempotent, additive schema for authentication."""
    with db_manager.get_connection() as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS auth_users (
                user_id TEXT PRIMARY KEY,
                role TEXT NOT NULL,
                ref_id TEXT NOT NULL,
                display_name TEXT,
                password_hash TEXT NOT NULL,
                active INTEGER NOT NULL DEFAULT 1,
                failed_attempts INTEGER NOT NULL DEFAULT 0,
                locked_until TEXT,
                must_change_password INTEGER NOT NULL DEFAULT 0,
                token_version INTEGER NOT NULL DEFAULT 0,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP,
                last_login_at TEXT,
                UNIQUE (role, ref_id)
            );
            CREATE TABLE IF NOT EXISTS auth_refresh_tokens (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                family_id TEXT NOT NULL,
                issued_at TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                revoked_at TEXT,
                replaced_by TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_auth_refresh_user ON auth_refresh_tokens (user_id);
            CREATE INDEX IF NOT EXISTS idx_auth_refresh_family ON auth_refresh_tokens (family_id);
            CREATE TABLE IF NOT EXISTS auth_ws_tickets (
                ticket_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                expires_at TEXT NOT NULL,
                used_at TEXT
            );
        """)
        conn.commit()


# ── passwords ──────────────────────────────────────────────────────────────────────────
def _rounds() -> int:
    return _int_env("AUTH_BCRYPT_ROUNDS", 12)


def validate_password_strength(password: str, ref_id: str = "") -> None:
    if not isinstance(password, str) or len(password) < MIN_PASSWORD_LEN:
        raise AuthError(f"Password must be at least {MIN_PASSWORD_LEN} characters", 400)
    if len(password.encode()) > MAX_PASSWORD_BYTES:
        raise AuthError(f"Password must be at most {MAX_PASSWORD_BYTES} bytes", 400)
    if ref_id and password.lower() == ref_id.lower():
        raise AuthError("Password must not equal your user ID", 400)


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode()[:MAX_PASSWORD_BYTES], bcrypt.gensalt(_rounds())).decode()


def _check_password(password: str, stored_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode()[:MAX_PASSWORD_BYTES], stored_hash.encode())
    except ValueError:
        return False


_DUMMY_HASH: Optional[str] = None


def _burn_time(password: str) -> None:
    """Spend the same time as a real check so unknown users aren't distinguishable by latency."""
    global _DUMMY_HASH
    if _DUMMY_HASH is None:
        _DUMMY_HASH = hash_password(secrets.token_urlsafe(12))
    _check_password(password, _DUMMY_HASH)


def generate_password(length: int = 16) -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"
    return "".join(secrets.choice(alphabet) for _ in range(length))


# ── users ──────────────────────────────────────────────────────────────────────────────
def _user_id(role: str, ref_id: str) -> str:
    return f"{role}:{ref_id.strip().upper()}"


def create_user(role: str, ref_id: str, password: str, display_name: str = "", must_change: bool = False,
                conn: Optional[sqlite3.Connection] = None) -> str:
    if role not in ROLES:
        raise AuthError("Unknown role", 400)
    ref = ref_id.strip().upper()
    if not ref:
        raise AuthError("user id is required", 400)
    validate_password_strength(password, ref)
    uid = _user_id(role, ref)

    def _do(c: sqlite3.Connection):
        try:
            c.execute("INSERT INTO auth_users (user_id, role, ref_id, display_name, password_hash, must_change_password) "
                      "VALUES (?,?,?,?,?,?)", (uid, role, ref, display_name, hash_password(password), int(must_change)))
        except sqlite3.IntegrityError:
            raise AuthError("That account already exists", 409)
        c.commit()

    if conn is not None:
        _do(conn)
    else:
        with db_manager.get_connection() as c:
            _do(c)
    return uid


def _row_to_principal(row) -> Principal:
    return Principal(user_id=row["user_id"], role=row["role"], ref_id=row["ref_id"],
                     name=row["display_name"] or "", must_change_password=bool(row["must_change_password"]))


def authenticate_password(role: str, ref_id: str, password: str) -> Principal:
    """Verify credentials with lockout. Every failure looks identical to the caller."""
    generic = AuthError("Invalid credentials")
    if role not in ROLES or not isinstance(password, str) or not password or not ref_id:
        _burn_time(password if isinstance(password, str) else "")
        raise generic
    uid = _user_id(role, ref_id)
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE user_id = ?", (uid,)).fetchone()
        if row is None or not row["active"]:
            _burn_time(password)
            raise generic
        locked = _parse(row["locked_until"])
        if locked and locked > _now():
            _burn_time(password)
            raise AuthError("Invalid credentials or account temporarily locked", 401,
                            retry_after=max(1, int((locked - _now()).total_seconds())))
        if not _check_password(password, row["password_hash"]):
            attempts = row["failed_attempts"] + 1
            if attempts >= max_failed_attempts():
                conn.execute("UPDATE auth_users SET failed_attempts = 0, locked_until = ? WHERE user_id = ?",
                             (_iso(_now() + timedelta(minutes=lockout_minutes())), uid))
                logger.warning("auth: account %s locked after %s failed attempts", uid, attempts)
            else:
                conn.execute("UPDATE auth_users SET failed_attempts = ? WHERE user_id = ?", (attempts, uid))
            conn.commit()
            raise generic
        conn.execute("UPDATE auth_users SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE user_id = ?",
                     (_iso(_now()), uid))
        conn.commit()
        return _row_to_principal(row)


# ── tokens ─────────────────────────────────────────────────────────────────────────────
def _token_version(conn, uid: str) -> Optional[int]:
    r = conn.execute("SELECT token_version, active FROM auth_users WHERE user_id = ?", (uid,)).fetchone()
    return r["token_version"] if r and r["active"] else None


def issue_access_token(p: Principal) -> Tuple[str, int]:
    now = _now()
    with db_manager.get_connection() as conn:
        ver = _token_version(conn, p.user_id)
    if ver is None:
        raise AuthError("Account disabled", 401)
    ttl = access_ttl()
    payload = {"iss": ISSUER, "aud": AUDIENCE, "sub": p.user_id, "role": p.role, "ref": p.ref_id, "name": p.name,
               "mcp": p.must_change_password, "ver": ver, "iat": int(now.timestamp()),
               "exp": int((now + ttl).timestamp()), "jti": uuid.uuid4().hex, "typ": "access"}
    return jwt.encode(payload, _secret(), algorithm="HS256"), int(ttl.total_seconds())


def verify_access_token(token: str) -> Principal:
    """Validate signature, expiry, issuer/audience, and that the account is still active with the same token version."""
    try:
        claims = jwt.decode(token, _secret(), algorithms=["HS256"], audience=AUDIENCE, issuer=ISSUER,
                            options={"require": ["exp", "iat", "sub", "role", "ref", "ver"]})
    except jwt.ExpiredSignatureError:
        raise AuthError("Token expired")
    except jwt.PyJWTError:
        raise AuthError("Invalid token")
    if claims.get("typ") != "access" or claims.get("role") not in ROLES:
        raise AuthError("Invalid token")
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT * FROM auth_users WHERE user_id = ?", (claims["sub"],)).fetchone()
    if row is None or not row["active"] or row["token_version"] != claims["ver"]:
        raise AuthError("Invalid token")
    return _row_to_principal(row)


def _new_refresh(conn, user_id: str, family_id: Optional[str] = None) -> str:
    raw = secrets.token_urlsafe(48)
    now = _now()
    conn.execute("INSERT INTO auth_refresh_tokens (token_hash, user_id, family_id, issued_at, expires_at) VALUES (?,?,?,?,?)",
                 (_sha(raw), user_id, family_id or uuid.uuid4().hex, _iso(now), _iso(now + refresh_ttl())))
    return raw


def issue_session(p: Principal) -> Dict:
    access, expires_in = issue_access_token(p)
    with db_manager.get_connection() as conn:
        refresh = _new_refresh(conn, p.user_id)
        conn.commit()
    return {"access_token": access, "token_type": "bearer", "expires_in": expires_in, "refresh_token": refresh,
            "user": {"user_id": p.user_id, "role": p.role, "id": p.ref_id, "name": p.name,
                     "must_change_password": p.must_change_password}}


def rotate_refresh(refresh_token: str) -> Dict:
    """Exchange a refresh token for a new session. Presenting an already-used token revokes its whole family."""
    h = _sha(refresh_token or "")
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT * FROM auth_refresh_tokens WHERE token_hash = ?", (h,)).fetchone()
        if row is None:
            raise AuthError("Invalid refresh token")
        if row["revoked_at"]:
            conn.execute("UPDATE auth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?",
                         (_iso(_now()), row["family_id"]))
            conn.commit()
            logger.warning("auth: refresh token reuse detected for %s; family revoked", row["user_id"])
            raise AuthError("Invalid refresh token")
        if _parse(row["expires_at"]) < _now():
            raise AuthError("Refresh token expired")
        user = conn.execute("SELECT * FROM auth_users WHERE user_id = ?", (row["user_id"],)).fetchone()
        if user is None or not user["active"]:
            raise AuthError("Invalid refresh token")
        new_raw = _new_refresh(conn, row["user_id"], row["family_id"])
        conn.execute("UPDATE auth_refresh_tokens SET revoked_at = ?, replaced_by = ? WHERE token_hash = ?",
                     (_iso(_now()), _sha(new_raw), h))
        conn.commit()
        principal = _row_to_principal(user)
    access, expires_in = issue_access_token(principal)
    return {"access_token": access, "token_type": "bearer", "expires_in": expires_in, "refresh_token": new_raw,
            "user": {"user_id": principal.user_id, "role": principal.role, "id": principal.ref_id, "name": principal.name,
                     "must_change_password": principal.must_change_password}}


def revoke_refresh(refresh_token: str) -> None:
    """Logout: revoke the token's whole family (idempotent, never reveals whether the token existed)."""
    h = _sha(refresh_token or "")
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT family_id FROM auth_refresh_tokens WHERE token_hash = ?", (h,)).fetchone()
        if row:
            conn.execute("UPDATE auth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?",
                         (_iso(_now()), row["family_id"]))
            conn.commit()


def revoke_all_sessions(user_id: str, conn: Optional[sqlite3.Connection] = None) -> None:
    def _do(c):
        c.execute("UPDATE auth_refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE user_id = ?", (_iso(_now()), user_id))
        c.execute("UPDATE auth_users SET token_version = token_version + 1 WHERE user_id = ?", (user_id,))
        c.commit()
    if conn is not None:
        _do(conn)
    else:
        with db_manager.get_connection() as c:
            _do(c)


def change_password(p: Principal, current_password: str, new_password: str) -> Dict:
    authenticate_password(p.role, p.ref_id, current_password)  # also applies lockout rules
    validate_password_strength(new_password, p.ref_id)
    if new_password == current_password:
        raise AuthError("New password must differ from the current one", 400)
    with db_manager.get_connection() as conn:
        conn.execute("UPDATE auth_users SET password_hash = ?, must_change_password = 0 WHERE user_id = ?",
                     (hash_password(new_password), p.user_id))
        conn.commit()
        revoke_all_sessions(p.user_id, conn)
        row = conn.execute("SELECT * FROM auth_users WHERE user_id = ?", (p.user_id,)).fetchone()
    return issue_session(_row_to_principal(row))


def admin_reset_password(role: str, ref_id: str, new_password: Optional[str] = None) -> str:
    uid = _user_id(role, ref_id)
    pw = new_password or generate_password()
    validate_password_strength(pw, ref_id)
    with db_manager.get_connection() as conn:
        cur = conn.execute("UPDATE auth_users SET password_hash = ?, must_change_password = 1, failed_attempts = 0, locked_until = NULL "
                           "WHERE user_id = ?", (hash_password(pw), uid))
        if cur.rowcount == 0:
            raise AuthError("No such account", 404)
        conn.commit()
        revoke_all_sessions(uid, conn)
    return pw


# ── websocket tickets ──────────────────────────────────────────────────────────────────
def issue_ws_ticket(p: Principal) -> Tuple[str, int]:
    raw = secrets.token_urlsafe(32)
    ttl = ws_ticket_ttl()
    with db_manager.get_connection() as conn:
        conn.execute("DELETE FROM auth_ws_tickets WHERE expires_at < ?", (_iso(_now()),))  # opportunistic cleanup
        conn.execute("INSERT INTO auth_ws_tickets (ticket_hash, user_id, expires_at) VALUES (?,?,?)",
                     (_sha(raw), p.user_id, _iso(_now() + ttl)))
        conn.commit()
    return raw, int(ttl.total_seconds())


def consume_ws_ticket(ticket: str) -> Principal:
    """Single use. Returns the principal the ticket was issued to, or raises AuthError."""
    h = _sha(ticket or "")
    with db_manager.get_connection() as conn:
        row = conn.execute("SELECT * FROM auth_ws_tickets WHERE ticket_hash = ?", (h,)).fetchone()
        if row is None or row["used_at"] or _parse(row["expires_at"]) < _now():
            raise AuthError("Invalid ticket")
        conn.execute("UPDATE auth_ws_tickets SET used_at = ? WHERE ticket_hash = ?", (_iso(_now()), h))
        user = conn.execute("SELECT * FROM auth_users WHERE user_id = ?", (row["user_id"],)).fetchone()
        conn.commit()
    if user is None or not user["active"]:
        raise AuthError("Invalid ticket")
    return _row_to_principal(user)


# ── identity-provider seam (OIDC-ready) ───────────────────────────────────────────────
class IdentityProvider(Protocol):
    def authenticate(self, role: str, ref_id: str, secret: str) -> Principal: ...


class LocalPasswordProvider:
    def authenticate(self, role: str, ref_id: str, secret: str) -> Principal:
        return authenticate_password(role, ref_id, secret)


class OIDCProvider:
    """Placeholder for Old Mutual SSO. Needs: issuer URL, client id/secret, redirect URI, and a mapping from
    the IdP's group/role claims to ROLES + the ref_id each portal expects. Implement `authenticate` by exchanging the
    authorization code, validating the ID token against the issuer's JWKS, and returning a Principal; then replace
    `verify_access_token` with RS256/JWKS validation. Nothing in access_control.py needs to change."""

    def authenticate(self, role: str, ref_id: str, secret: str) -> Principal:
        raise NotImplementedError("OIDC provider is not configured")


def get_identity_provider() -> IdentityProvider:
    return OIDCProvider() if os.environ.get("AUTH_PROVIDER", "local").lower() == "oidc" else LocalPasswordProvider()
