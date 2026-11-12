"""HTTP API for authentication: /auth/..."""
import logging
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

import auth
import http_hardening as hh
from auth import AuthError, Principal

logger = logging.getLogger(__name__)
auth_router = APIRouter(prefix="/auth", tags=["Authentication"])


def _raise(e: AuthError):
    headers = {"WWW-Authenticate": "Bearer"} if e.status_code == 401 else {}
    if e.retry_after:
        headers["Retry-After"] = str(e.retry_after)
    raise HTTPException(status_code=e.status_code, detail=e.public, headers=headers)


def _principal(request: Request) -> Principal:
    p = getattr(request.state, "principal", None)
    if p is None:  # only reachable if the access-control dependency was bypassed
        raise HTTPException(status_code=401, detail="Not authenticated", headers={"WWW-Authenticate": "Bearer"})
    return p


class LoginBody(BaseModel):
    role: str
    user_id: str = Field(..., description="The id the portal uses: MEM-D01, ANL001, ASS001, SIU001, a shop id, ...")
    password: str


class RefreshBody(BaseModel):
    refresh_token: str


class ChangePasswordBody(BaseModel):
    current_password: str
    new_password: str


class CreateUserBody(BaseModel):
    role: str
    user_id: str
    display_name: str = ""
    password: Optional[str] = None  # omitted -> a random one is generated and returned ONCE


class ResetPasswordBody(BaseModel):
    role: str
    user_id: str
    new_password: Optional[str] = None


@auth_router.post("/login", dependencies=[Depends(hh.rate_limit("lookup"))])
async def login(body: LoginBody):
    try:
        principal = auth.get_identity_provider().authenticate(body.role, body.user_id, body.password)
        return auth.issue_session(principal)
    except AuthError as e:
        logger.info("auth: failed login for role=%s id=%s", body.role[:20], body.user_id[:40])
        _raise(e)


@auth_router.post("/refresh", dependencies=[Depends(hh.rate_limit("lookup"))])
async def refresh(body: RefreshBody):
    try:
        return auth.rotate_refresh(body.refresh_token)
    except AuthError as e:
        _raise(e)


@auth_router.post("/logout")
async def logout(body: RefreshBody):
    auth.revoke_refresh(body.refresh_token)
    return {"success": True}


@auth_router.get("/me")
async def me(request: Request):
    p = _principal(request)
    return {"user_id": p.user_id, "role": p.role, "id": p.ref_id, "name": p.name, "must_change_password": p.must_change_password}


@auth_router.post("/change-password")
async def change_password(body: ChangePasswordBody, request: Request):
    p = _principal(request)
    try:
        return auth.change_password(p, body.current_password, body.new_password)
    except AuthError as e:
        _raise(e)


@auth_router.post("/ws-ticket")
async def ws_ticket(request: Request):
    p = _principal(request)
    ticket, ttl = auth.issue_ws_ticket(p)
    return {"ticket": ticket, "expires_in": ttl}


@auth_router.post("/admin/users")
async def admin_create_user(body: CreateUserBody):
    pw = body.password or auth.generate_password()
    try:
        uid = auth.create_user(body.role, body.user_id, pw, body.display_name, must_change=body.password is None)
    except AuthError as e:
        _raise(e)
    out = {"success": True, "user_id": uid}
    if body.password is None:
        out["temporary_password"] = pw  # shown once; the user must change it at first login
    return out


@auth_router.post("/admin/reset-password")
async def admin_reset_password(body: ResetPasswordBody):
    try:
        pw = auth.admin_reset_password(body.role, body.user_id, body.new_password)
    except AuthError as e:
        _raise(e)
    return {"success": True, "temporary_password": pw}
