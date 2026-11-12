"""
Repair-shop hub: directory + nearest-shop suggestions, inspection appointments,
and the live analyst <-> repair shop conversation (WebSocket) with notifications.

Roles on the wire: "analyst", "repair_shop", "assessor". Identity is the id the
portal stored at login (as for the rest of this app -- there is no token auth),
so every REST call and the socket carry role + id explicitly.
"""
import asyncio
import json
import logging
import sqlite3
import uuid
from datetime import datetime
from typing import Dict, List, Optional, Set, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketDisconnect, status
from pydantic import BaseModel

import auth
import http_hardening as hh
from access_control import enforcement_mode
from auth import AuthError
from database import db_manager, ensure_indexes
import repair_shop_seed as seed

logger = logging.getLogger(__name__)
hub_router = APIRouter(prefix="/api/hub", tags=["Repair shop hub"])

NEARBY_KM = 25.0


# ── schema + seed ──────────────────────────────────────────────────────────
def init_hub() -> None:
    with db_manager.get_connection() as conn:
        c = conn.cursor()
        c.execute("""CREATE TABLE IF NOT EXISTS repair_shops (
            shop_id TEXT PRIMARY KEY, name TEXT, location TEXT, phone TEXT,
            total_claims INTEGER DEFAULT 0, avg_claim_amount REAL DEFAULT 0,
            fraud_flag_count INTEGER DEFAULT 0, fraud_score REAL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)""")
        for col, typ in [
            ("town", "TEXT"), ("area", "TEXT"), ("latitude", "REAL"), ("longitude", "REAL"), ("email", "TEXT"),
            ("availability", "TEXT DEFAULT 'available'"), ("services", "TEXT"), ("source", "TEXT"),
            ("source_url", "TEXT"), ("active", "INTEGER DEFAULT 1"),
        ]:
            try:
                c.execute(f"ALTER TABLE repair_shops ADD COLUMN {col} {typ}")
            except sqlite3.OperationalError:
                pass
        c.executescript("""
        CREATE TABLE IF NOT EXISTS repair_shop_appointments (
            appt_id TEXT PRIMARY KEY,
            claim_id TEXT NOT NULL,
            shop_id TEXT NOT NULL,
            analyst_id TEXT NOT NULL,
            assessor_id TEXT,
            thread_id TEXT,
            status TEXT NOT NULL DEFAULT 'awaiting_shop',  -- awaiting_shop | negotiating | scheduled | cancelled
            date TEXT, start_time TEXT, end_time TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS chat_threads (
            thread_id TEXT PRIMARY KEY,
            claim_id TEXT NOT NULL,
            shop_id TEXT NOT NULL,
            analyst_id TEXT NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (claim_id, shop_id, analyst_id)
        );
        CREATE TABLE IF NOT EXISTS chat_messages (
            msg_id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT NOT NULL,
            sender_role TEXT NOT NULL,
            sender_id TEXT,
            sender_name TEXT,
            kind TEXT NOT NULL DEFAULT 'text',
            body TEXT NOT NULL,
            meta TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            read_at TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages(thread_id, msg_id);
        CREATE TABLE IF NOT EXISTS hub_notifications (
            notif_id INTEGER PRIMARY KEY AUTOINCREMENT,
            recipient_role TEXT NOT NULL,
            recipient_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT,
            link TEXT,
            claim_id TEXT,
            thread_id TEXT,
            meta TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            read_at TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_hub_notif ON hub_notifications(recipient_role, recipient_id, read_at);
        """)
        try:
            c.execute("ALTER TABLE chat_threads ADD COLUMN kind TEXT DEFAULT 'repair_shop'")
        except sqlite3.OperationalError:
            pass
        c.execute("""CREATE TABLE IF NOT EXISTS siu_team (
            member_id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT, active INTEGER DEFAULT 1)""")
        for mid, name, email in (("SIU001", "Esther Wairimu", "esther.siu@yopmail.com"),
                                 ("SIU002", "Brian Ochieng", "brian.siu@yopmail.com"),
                                 ("SIU003", "Fatuma Hussein", "fatuma.siu@yopmail.com")):
            c.execute("INSERT OR IGNORE INTO siu_team (member_id, name, email) VALUES (?,?,?)", (mid, name, email))
        # Directory seed. The original demo rows (SHP00x) were placeholders, so
        # they're hidden from the picker rather than deleted (claims may point at them).
        c.execute("UPDATE repair_shops SET active = 0 WHERE shop_id LIKE 'SHP%'")
        for r in seed.build_seed_rows():
            exists = c.execute("SELECT 1 FROM repair_shops WHERE shop_id = ?", (r["shop_id"],)).fetchone()
            if exists:
                continue
            c.execute(
                """INSERT INTO repair_shops (shop_id, name, location, phone, town, area, latitude, longitude,
                       availability, services, source, source_url, active)
                   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1)""",
                (r["shop_id"], r["name"], r["location"], r["phone"], r["town"], r["area"], r["latitude"],
                 r["longitude"], "available", "Accident repair, panel beating and spray painting", r["source"], r["source_url"]),
            )
        ensure_indexes(conn, [("chat_threads", ("analyst_id",)), ("chat_threads", ("claim_id",)),
                              ("repair_shop_appointments", ("thread_id",)), ("repair_shop_appointments", ("claim_id",))])
        conn.commit()


# ── helpers ────────────────────────────────────────────────────────────────
def _rows(cur) -> List[dict]:
    return [dict(r) for r in cur.fetchall()]


def _now() -> str:
    return datetime.utcnow().strftime("%Y-%m-%d %H:%M:%S")


def _shop(conn, shop_id: str) -> Optional[dict]:
    r = conn.execute("SELECT * FROM repair_shops WHERE shop_id = ?", (shop_id,)).fetchone()
    return dict(r) if r else None


def _analyst_name(conn, analyst_id: str) -> str:
    r = conn.execute("SELECT name FROM analysts WHERE analyst_id = ?", (analyst_id,)).fetchone()
    return r["name"] if r else analyst_id


def _pretty_slot(date: str, start: str, end: str) -> str:
    try:
        d = datetime.strptime(date, "%Y-%m-%d").strftime("%A %d %B %Y")
    except Exception:
        d = date
    return f"{d}, {start} to {end}"


def _claim_place(conn, claim_id: str) -> Tuple[Optional[str], Optional[dict]]:
    r = conn.execute("SELECT location FROM claims WHERE claim_id = ?", (claim_id,)).fetchone()
    loc = r["location"] if r else None
    return loc, seed.resolve_location(loc)


# ── live connections ───────────────────────────────────────────────────────
class ConnectionManager:
    def __init__(self) -> None:
        self.conns: Dict[Tuple[str, str], Set[WebSocket]] = {}
        self.focus: Dict[WebSocket, Optional[str]] = {}

    async def connect(self, role: str, uid: str, ws: WebSocket) -> None:
        await ws.accept()
        self.conns.setdefault((role, uid), set()).add(ws)
        self.focus[ws] = None

    def disconnect(self, role: str, uid: str, ws: WebSocket) -> None:
        self.conns.get((role, uid), set()).discard(ws)
        if not self.conns.get((role, uid)):
            self.conns.pop((role, uid), None)
        self.focus.pop(ws, None)

    def online(self, role: str, uid: str) -> bool:
        return bool(self.conns.get((role, uid)))

    def viewing(self, role: str, uid: str, thread_id: str) -> bool:
        return any(self.focus.get(w) == thread_id for w in self.conns.get((role, uid), ()))

    async def send(self, role: str, uid: str, payload: dict) -> None:
        for ws in list(self.conns.get((role, uid), ())):
            try:
                await ws.send_json(payload)
            except Exception:
                self.disconnect(role, uid, ws)


manager = ConnectionManager()


def _message_dict(row) -> dict:
    d = dict(row)
    d["meta"] = json.loads(d["meta"]) if d.get("meta") else None
    return d


def _participants(conn, thread_id: str) -> Optional[dict]:
    r = conn.execute("SELECT * FROM chat_threads WHERE thread_id = ?", (thread_id,)).fetchone()
    return dict(r) if r else None


def _is_siu(t: dict) -> bool:
    return (t.get("kind") or "repair_shop") == "siu"


def _is_member(t: dict, role: str, uid: str) -> bool:
    if _is_siu(t):
        return (role == "analyst" and t["analyst_id"] == uid) or role == "siu"
    return (role == "analyst" and t["analyst_id"] == uid) or (role == "repair_shop" and t["shop_id"] == uid)


def _siu_ids(conn) -> List[str]:
    return [r["member_id"] for r in conn.execute("SELECT member_id FROM siu_team WHERE active = 1")]


def _siu_name(conn, member_id: str) -> str:
    r = conn.execute("SELECT name FROM siu_team WHERE member_id = ?", (member_id,)).fetchone()
    return r["name"] if r else member_id


def _all_parties(conn, t: dict) -> List[Tuple[str, str]]:
    if _is_siu(t):
        return [("analyst", t["analyst_id"])] + [("siu", m) for m in _siu_ids(conn)]
    return [("analyst", t["analyst_id"]), ("repair_shop", t["shop_id"])]


def _senders_read_by(role: str) -> Tuple[str, ...]:
    """Roles whose messages `role` reads (and so marks read when the thread is open)."""
    return ("repair_shop", "siu") if role == "analyst" else ("analyst",)


def _thread_link(role: str, thread_id: str) -> str:
    return {"repair_shop": "/repair-shop/messages/", "siu": "/siu/messages/"}.get(role, "/analyst/messages/") + thread_id


async def _notify(role: str, uid: str, kind: str, title: str, body: str, link: str,
                  claim_id: Optional[str] = None, thread_id: Optional[str] = None, meta: Optional[dict] = None) -> None:
    with db_manager.get_connection() as conn:
        cur = conn.execute(
            """INSERT INTO hub_notifications (recipient_role, recipient_id, kind, title, body, link, claim_id, thread_id, meta)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (role, uid, kind, title, body, link, claim_id, thread_id, json.dumps(meta) if meta else None),
        )
        conn.commit()
        row = conn.execute("SELECT * FROM hub_notifications WHERE notif_id = ?", (cur.lastrowid,)).fetchone()
    n = dict(row)
    n["meta"] = json.loads(n["meta"]) if n.get("meta") else None
    await manager.send(role, uid, {"type": "notification", "notification": n})


async def post_message(thread_id: str, role: str, uid: str, body: str, kind: str = "text",
                       meta: Optional[dict] = None) -> dict:
    body = (body or "").strip()
    if not body:
        raise HTTPException(status_code=400, detail="Empty message")
    with db_manager.get_connection() as conn:
        t = _participants(conn, thread_id)
        if not t:
            raise HTTPException(status_code=404, detail="Thread not found")
        if role != "system" and not _is_member(t, role, uid):
            raise HTTPException(status_code=403, detail="Not part of this conversation")
        if role == "analyst":
            name = _analyst_name(conn, uid)
        elif role == "repair_shop":
            name = (_shop(conn, uid) or {}).get("name", uid)
        elif role == "siu":
            name = _siu_name(conn, uid)
        else:
            name = "System"
        cur = conn.execute(
            "INSERT INTO chat_messages (thread_id, sender_role, sender_id, sender_name, kind, body, meta) VALUES (?,?,?,?,?,?,?)",
            (thread_id, role, uid, name, kind, body[:4000], json.dumps(meta) if meta else None),
        )
        conn.commit()
        msg = _message_dict(conn.execute("SELECT * FROM chat_messages WHERE msg_id = ?", (cur.lastrowid,)).fetchone())
        parties = _all_parties(conn, t)

    for prole, pid in parties:
        await manager.send(prole, pid, {"type": "message", "message": msg})
    # Anyone who isn't looking at this thread right now gets a bell/toast.
    if role in ("analyst", "repair_shop", "siu"):
        for orole, oid in parties:
            if (orole, oid) == (role, uid):
                continue
            if manager.viewing(orole, oid, thread_id):
                if role in _senders_read_by(orole):
                    _mark_read(thread_id, orole, oid)
                    await manager.send(role, uid, {"type": "read", "thread_id": thread_id, "by_role": orole, "upto": msg["msg_id"]})
            else:
                if kind == "escalation":
                    title = f"Claim {t['claim_id']} escalated to SIU"
                else:
                    title = f"New message from {name}"
                await _notify(orole, oid, "escalation" if kind == "escalation" else "message", title, body[:140],
                              _thread_link(orole, thread_id), t["claim_id"], thread_id)
    return msg


def _mark_read(thread_id: str, role: str, uid: str) -> int:
    """Marks messages from the other side as read; returns highest id marked (0 if none)."""
    senders = _senders_read_by(role)
    q = ",".join("?" * len(senders))
    with db_manager.get_connection() as conn:
        top = conn.execute(
            f"SELECT MAX(msg_id) m FROM chat_messages WHERE thread_id = ? AND sender_role IN ({q}) AND read_at IS NULL",
            (thread_id, *senders),
        ).fetchone()["m"]
        if top:
            conn.execute(
                f"UPDATE chat_messages SET read_at = ? WHERE thread_id = ? AND sender_role IN ({q}) AND read_at IS NULL",
                (_now(), thread_id, *senders),
            )
        conn.execute(
            "UPDATE hub_notifications SET read_at = ? WHERE recipient_role = ? AND recipient_id = ? AND thread_id = ? AND read_at IS NULL",
            (_now(), role, uid, thread_id),
        )
        conn.commit()
    return top or 0


async def _read_and_broadcast(thread_id: str, role: str, uid: str) -> None:
    top = _mark_read(thread_id, role, uid)
    if not top:
        return
    with db_manager.get_connection() as conn:
        t = _participants(conn, thread_id)
        parties = _all_parties(conn, t) if t else []
    for orole, oid in parties:
        if (orole, oid) != (role, uid):
            await manager.send(orole, oid, {"type": "read", "thread_id": thread_id, "by_role": role, "upto": top})


def _get_or_create_thread(conn, claim_id: str, shop_id: str, analyst_id: str, kind: str = "repair_shop") -> str:
    r = conn.execute(
        "SELECT thread_id FROM chat_threads WHERE claim_id = ? AND shop_id = ? AND analyst_id = ?",
        (claim_id, shop_id, analyst_id),
    ).fetchone()
    if r:
        return r["thread_id"]
    tid = f"THR-{uuid.uuid4().hex[:10].upper()}"
    conn.execute("INSERT INTO chat_threads (thread_id, claim_id, shop_id, analyst_id, kind) VALUES (?,?,?,?,?)",
                 (tid, claim_id, shop_id, analyst_id, kind))
    conn.commit()
    return tid


# ── directory ──────────────────────────────────────────────────────────────
@hub_router.get("/shops", dependencies=[Depends(hh.rate_limit("lookup"))])
async def list_shops(claim_id: Optional[str] = None, q: Optional[str] = None, town: Optional[str] = None, limit: Optional[int] = None):
    """Active repair shops. With claim_id they're ranked by distance from where that accident happened."""
    with db_manager.get_connection() as conn:
        shops = _rows(conn.execute("SELECT * FROM repair_shops WHERE active = 1 AND latitude IS NOT NULL"))
        place_text, place = (None, None)
        if claim_id:
            place_text, place = _claim_place(conn, claim_id)
    if q and q.strip():
        # Names that START with what was typed come first; only if none do, fall back to a contains match.
        ql = q.strip().lower()
        starts = [s for s in shops if (s["name"] or "").lower().startswith(ql)]
        shops = starts or [s for s in shops if ql in (s["name"] or "").lower() or ql in (s["location"] or "").lower()]
    if town:
        shops = [s for s in shops if (s["town"] or "").lower() == town.lower()]
    for s in shops:
        s["distance_km"] = None
        if place:
            s["distance_km"] = round(seed.haversine_km(place["lat"], place["lng"], s["latitude"], s["longitude"]), 1)
            s["nearby"] = s["distance_km"] <= NEARBY_KM or (s["town"] or "") == place["town"]
        else:
            s["nearby"] = None
    if place:
        shops.sort(key=lambda s: s["distance_km"])
    else:
        shops.sort(key=lambda s: ((s["town"] or ""), s["name"]))
    total = len(shops)
    if limit:
        shops = shops[:max(1, min(limit, 100))]
    return {
        "success": True,
        "total": total,
        "accident_location": place_text,
        "resolved": ({"town": place["town"], "matched": place["matched"], "precision": place["precision"]} if place else None),
        "shops": shops,
    }


class AvailabilityBody(BaseModel):
    availability: str


@hub_router.patch("/shops/{shop_id}/availability")
async def set_availability(shop_id: str, body: AvailabilityBody):
    if body.availability not in ("available", "busy"):
        raise HTTPException(status_code=400, detail="availability must be 'available' or 'busy'")
    with db_manager.get_connection() as conn:
        if not _shop(conn, shop_id):
            raise HTTPException(status_code=404, detail="Repair shop not found")
        conn.execute("UPDATE repair_shops SET availability = ? WHERE shop_id = ?", (body.availability, shop_id))
        conn.commit()
    return {"success": True, "availability": body.availability}


@hub_router.get("/shops/{shop_id}")
async def get_shop(shop_id: str):
    with db_manager.get_connection() as conn:
        s = _shop(conn, shop_id)
    if not s:
        raise HTTPException(status_code=404, detail="Repair shop not found")
    return {"success": True, "shop": s}


# ── appointments ───────────────────────────────────────────────────────────
class AppointmentBody(BaseModel):
    claim_id: str
    shop_id: str
    analyst_id: str
    date: str          # YYYY-MM-DD
    start_time: str    # HH:MM
    end_time: str


def _appt(conn, appt_id: str) -> Optional[dict]:
    r = conn.execute(
        """SELECT a.*, s.name AS shop_name, s.location AS shop_location, s.phone AS shop_phone, s.availability AS shop_availability
           FROM repair_shop_appointments a LEFT JOIN repair_shops s ON s.shop_id = a.shop_id WHERE a.appt_id = ?""",
        (appt_id,),
    ).fetchone()
    return dict(r) if r else None


@hub_router.post("/appointments")
async def create_appointment(body: AppointmentBody):
    try:
        datetime.strptime(body.date, "%Y-%m-%d")
        datetime.strptime(body.start_time, "%H:%M"); datetime.strptime(body.end_time, "%H:%M")
    except ValueError:
        raise HTTPException(status_code=400, detail="Use date YYYY-MM-DD and times HH:MM")
    if body.end_time <= body.start_time:
        raise HTTPException(status_code=400, detail="End time must be after start time")
    with db_manager.get_connection() as conn:
        shop = _shop(conn, body.shop_id)
        if not shop:
            raise HTTPException(status_code=404, detail="Repair shop not found")
        if not conn.execute("SELECT 1 FROM claims WHERE claim_id = ?", (body.claim_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Claim not found")
        open_one = conn.execute(
            "SELECT appt_id FROM repair_shop_appointments WHERE claim_id = ? AND status IN ('awaiting_shop','negotiating','scheduled')",
            (body.claim_id,),
        ).fetchone()
        if open_one:
            conn.execute("UPDATE repair_shop_appointments SET status='cancelled', updated_at=? WHERE appt_id=?", (_now(), open_one["appt_id"]))
        assessor = conn.execute(
            "SELECT assessor_id FROM claim_assignments WHERE claim_id = ? ORDER BY assigned_at DESC LIMIT 1", (body.claim_id,)
        ).fetchone()
        thread_id = _get_or_create_thread(conn, body.claim_id, body.shop_id, body.analyst_id)
        appt_id = f"APT-{uuid.uuid4().hex[:8].upper()}"
        conn.execute(
            """INSERT INTO repair_shop_appointments (appt_id, claim_id, shop_id, analyst_id, assessor_id, thread_id, status, date, start_time, end_time)
               VALUES (?,?,?,?,?,?, 'awaiting_shop', ?,?,?)""",
            (appt_id, body.claim_id, body.shop_id, body.analyst_id, assessor["assessor_id"] if assessor else None,
             thread_id, body.date, body.start_time, body.end_time),
        )
        conn.commit()
        appt = _appt(conn, appt_id)
        analyst_name = _analyst_name(conn, body.analyst_id)

    slot = _pretty_slot(body.date, body.start_time, body.end_time)
    msg = await post_message(
        thread_id, "analyst", body.analyst_id,
        f"Hello {shop['name']}. We have a claim ({body.claim_id}) and would like an assessor to inspect the vehicle at your "
        f"workshop. Will you be free on {slot}? If that works, please confirm; if not, tell us what suits you.",
        kind="availability_request", meta={"appt_id": appt_id, "date": body.date, "start": body.start_time, "end": body.end_time},
    )
    await _notify("repair_shop", body.shop_id, "availability_request", f"Availability request for claim {body.claim_id}",
                  f"{analyst_name} asks if you are free {slot}.", f"/repair-shop/messages/{thread_id}", body.claim_id, thread_id,
                  {"appt_id": appt_id})
    await manager.send("analyst", body.analyst_id, {"type": "appointment", "appointment": appt})
    return {"success": True, "appointment": appt, "thread_id": thread_id, "message": msg}


@hub_router.get("/appointments")
async def list_appointments(claim_id: Optional[str] = None, shop_id: Optional[str] = None, analyst_id: Optional[str] = None):
    sql = """SELECT a.*, s.name AS shop_name, s.location AS shop_location, s.phone AS shop_phone, s.availability AS shop_availability
             FROM repair_shop_appointments a LEFT JOIN repair_shops s ON s.shop_id = a.shop_id WHERE 1=1"""
    args: list = []
    for col, val in (("a.claim_id", claim_id), ("a.shop_id", shop_id), ("a.analyst_id", analyst_id)):
        if val:
            sql += f" AND {col} = ?"; args.append(val)
    sql += " ORDER BY a.created_at DESC"
    with db_manager.get_connection() as conn:
        rows = _rows(conn.execute(sql, args))
    return {"success": True, "appointments": rows}


class ScheduleBody(BaseModel):
    by_role: str
    by_id: str
    date: Optional[str] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None


@hub_router.post("/appointments/{appt_id}/schedule")
async def schedule_appointment(appt_id: str, body: ScheduleBody):
    """Locks the slot in. The shop confirming 'I'm free', or the analyst accepting a counter-proposal."""
    if body.by_role not in ("analyst", "repair_shop"):
        raise HTTPException(status_code=400, detail="by_role must be analyst or repair_shop")
    with db_manager.get_connection() as conn:
        a = _appt(conn, appt_id)
        if not a:
            raise HTTPException(status_code=404, detail="Appointment not found")
        if a["status"] == "cancelled":
            raise HTTPException(status_code=409, detail="This appointment was cancelled")
        if (body.by_role == "analyst" and a["analyst_id"] != body.by_id) or (body.by_role == "repair_shop" and a["shop_id"] != body.by_id):
            raise HTTPException(status_code=403, detail="Not your appointment")
        d, s, e = body.date or a["date"], body.start_time or a["start_time"], body.end_time or a["end_time"]
        try:
            datetime.strptime(d, "%Y-%m-%d"); datetime.strptime(s, "%H:%M"); datetime.strptime(e, "%H:%M")
        except (ValueError, TypeError):
            raise HTTPException(status_code=400, detail="Use date YYYY-MM-DD and times HH:MM")
        if e <= s:
            raise HTTPException(status_code=400, detail="End time must be after start time")
        conn.execute(
            "UPDATE repair_shop_appointments SET status='scheduled', date=?, start_time=?, end_time=?, updated_at=? WHERE appt_id=?",
            (d, s, e, _now(), appt_id),
        )
        # Carry the schedule onto the claim: the shop is where the assessor goes.
        conn.execute("UPDATE claims SET repair_shop_id = ? WHERE claim_id = ?", (a["shop_id"], a["claim_id"]))
        slot = _pretty_slot(d, s, e)
        where = f"{a['shop_name']} ({a['shop_location']})"
        if a["assessor_id"]:
            conn.execute(
                "UPDATE claim_assignments SET inspection_date = ?, inspection_location = ? WHERE claim_id = ? AND assessor_id = ?",
                (f"{d} {s}-{e}", where, a["claim_id"], a["assessor_id"]),
            )
        conn.commit()
        a = _appt(conn, appt_id)
        who = _analyst_name(conn, a["analyst_id"]) if body.by_role == "analyst" else a["shop_name"]

    await post_message(a["thread_id"], "system", "system",
                       f"Inspection scheduled: {slot} at {a['shop_name']}. Confirmed by {who}.", kind="system",
                       meta={"appt_id": appt_id, "status": "scheduled"})
    if a["assessor_id"]:
        await _notify("assessor", a["assessor_id"], "inspection_assigned",
                      f"Go to {a['shop_name']} to assess claim {a['claim_id']}",
                      f"{slot}. Location: {where}." + (f" Phone: {a['shop_phone']}." if a["shop_phone"] else ""),
                      f"/assessor/claim/{a['claim_id']}", a["claim_id"], a["thread_id"],
                      {"appt_id": appt_id, "shop_name": a["shop_name"], "shop_location": a["shop_location"],
                       "date": d, "start": s, "end": e})
    else:
        await _notify("analyst", a["analyst_id"], "no_assessor", f"No assessor assigned to claim {a['claim_id']}",
                      f"The inspection at {a['shop_name']} is scheduled for {slot}, but no assessor has been assigned yet.",
                      f"/analyst/claim/{a['claim_id']}", a["claim_id"], a["thread_id"])
    for prole, pid in (("analyst", a["analyst_id"]), ("repair_shop", a["shop_id"])):
        await manager.send(prole, pid, {"type": "appointment", "appointment": a})
    return {"success": True, "appointment": a}


class DeclineBody(BaseModel):
    by_id: str
    note: Optional[str] = None


@hub_router.post("/appointments/{appt_id}/negotiate")
async def mark_negotiating(appt_id: str, body: DeclineBody):
    """The shop can't do the proposed slot -- moves the appointment to 'negotiating' and tells the analyst."""
    with db_manager.get_connection() as conn:
        a = _appt(conn, appt_id)
        if not a or a["shop_id"] != body.by_id:
            raise HTTPException(status_code=404, detail="Appointment not found")
        conn.execute("UPDATE repair_shop_appointments SET status='negotiating', updated_at=? WHERE appt_id=?", (_now(), appt_id))
        conn.commit()
        a = _appt(conn, appt_id)
    await post_message(a["thread_id"], "repair_shop", a["shop_id"],
                       body.note or "We won't be free at that time. Let's agree another slot.", kind="text",
                       meta={"appt_id": appt_id, "status": "negotiating"})
    for prole, pid in (("analyst", a["analyst_id"]), ("repair_shop", a["shop_id"])):
        await manager.send(prole, pid, {"type": "appointment", "appointment": a})
    return {"success": True, "appointment": a}


class ProposalBody(BaseModel):
    by_role: str
    by_id: str
    date: str
    start_time: str
    end_time: str
    note: Optional[str] = None


@hub_router.post("/threads/{thread_id}/proposal")
async def propose_slot(thread_id: str, body: ProposalBody):
    """Either side suggests a different slot; the other side can accept it with one tap."""
    try:
        datetime.strptime(body.date, "%Y-%m-%d"); datetime.strptime(body.start_time, "%H:%M"); datetime.strptime(body.end_time, "%H:%M")
    except ValueError:
        raise HTTPException(status_code=400, detail="Use date YYYY-MM-DD and times HH:MM")
    if body.end_time <= body.start_time:
        raise HTTPException(status_code=400, detail="End time must be after start time")
    with db_manager.get_connection() as conn:
        t = _participants(conn, thread_id)
        if not t or not _is_member(t, body.by_role, body.by_id):
            raise HTTPException(status_code=404, detail="Conversation not found")
        a = conn.execute(
            "SELECT appt_id FROM repair_shop_appointments WHERE thread_id = ? AND status IN ('awaiting_shop','negotiating') ORDER BY created_at DESC LIMIT 1",
            (thread_id,),
        ).fetchone()
        if not a:
            raise HTTPException(status_code=409, detail="There is no open appointment to reschedule")
        conn.execute("UPDATE repair_shop_appointments SET status='negotiating', updated_at=? WHERE appt_id=?", (_now(), a["appt_id"]))
        conn.commit()
        appt = _appt(conn, a["appt_id"])
    slot = _pretty_slot(body.date, body.start_time, body.end_time)
    msg = await post_message(
        thread_id, body.by_role, body.by_id,
        (body.note + " " if body.note else "") + f"How about {slot}?",
        kind="proposal", meta={"appt_id": a["appt_id"], "date": body.date, "start": body.start_time, "end": body.end_time},
    )
    for prole, pid in (("analyst", t["analyst_id"]), ("repair_shop", t["shop_id"])):
        await manager.send(prole, pid, {"type": "appointment", "appointment": appt})
    return {"success": True, "message": msg, "appointment": appt}


class CallbackBody(BaseModel):
    claim_id: str
    shop_id: str
    analyst_id: str
    note: Optional[str] = None


@hub_router.post("/threads/callback")
async def request_callback(body: CallbackBody):
    """For a shop marked busy: leaves a callback request in the thread and rings the shop's bell."""
    with db_manager.get_connection() as conn:
        shop = _shop(conn, body.shop_id)
        if not shop:
            raise HTTPException(status_code=404, detail="Repair shop not found")
        tid = _get_or_create_thread(conn, body.claim_id, body.shop_id, body.analyst_id)
        name = _analyst_name(conn, body.analyst_id)
    msg = await post_message(tid, "analyst", body.analyst_id,
                             body.note or f"{name} requests a callback about claim {body.claim_id} when you have a moment.",
                             kind="callback_request", meta={"claim_id": body.claim_id})
    await _notify("repair_shop", body.shop_id, "callback_request", f"Callback requested for claim {body.claim_id}",
                  f"{name} asks you to call back.", f"/repair-shop/messages/{tid}", body.claim_id, tid)
    return {"success": True, "thread_id": tid, "message": msg}


# ── threads ────────────────────────────────────────────────────────────────
class OpenThreadBody(BaseModel):
    claim_id: str
    shop_id: str
    analyst_id: str


@hub_router.post("/threads/open")
async def open_thread(body: OpenThreadBody):
    """'Chat now': gets or creates the thread for this claim + shop."""
    with db_manager.get_connection() as conn:
        if not _shop(conn, body.shop_id):
            raise HTTPException(status_code=404, detail="Repair shop not found")
        if not conn.execute("SELECT 1 FROM claims WHERE claim_id = ?", (body.claim_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Claim not found")
        tid = _get_or_create_thread(conn, body.claim_id, body.shop_id, body.analyst_id)
    return {"success": True, "thread_id": tid}


@hub_router.get("/threads")
async def list_threads(role: str, user_id: str):
    if role not in ("analyst", "repair_shop", "siu"):
        raise HTTPException(status_code=400, detail="role must be analyst, repair_shop or siu")
    senders = _senders_read_by(role)
    q = ",".join("?" * len(senders))
    with db_manager.get_connection() as conn:
        if role == "analyst":
            threads = _rows(conn.execute("SELECT * FROM chat_threads WHERE analyst_id = ?", (user_id,)))
        elif role == "repair_shop":
            threads = _rows(conn.execute("SELECT * FROM chat_threads WHERE shop_id = ? AND COALESCE(kind,'repair_shop') = 'repair_shop'", (user_id,)))
        else:
            threads = _rows(conn.execute("SELECT * FROM chat_threads WHERE kind = 'siu'"))
        out = []
        for t in threads:
            last = conn.execute("SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY msg_id DESC LIMIT 1", (t["thread_id"],)).fetchone()
            unread = conn.execute(
                f"SELECT COUNT(*) n FROM chat_messages WHERE thread_id = ? AND sender_role IN ({q}) AND read_at IS NULL",
                (t["thread_id"], *senders),
            ).fetchone()["n"]
            siu = _is_siu(t)
            shop = {} if siu else (_shop(conn, t["shop_id"]) or {})
            appt = None if siu else conn.execute(
                "SELECT status, date, start_time, end_time, appt_id FROM repair_shop_appointments WHERE thread_id = ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 1",
                (t["thread_id"],),
            ).fetchone()
            if siu:
                counterpart = "SIU team" if role == "analyst" else _analyst_name(conn, t["analyst_id"])
                sub = f"Claim {t['claim_id']}"
                online = (any(manager.online("siu", m) for m in _siu_ids(conn)) if role == "analyst" else manager.online("analyst", t["analyst_id"]))
            else:
                counterpart = shop.get("name") if role == "analyst" else _analyst_name(conn, t["analyst_id"])
                sub = shop.get("location") if role == "analyst" else f"Claim {t['claim_id']}"
                online = manager.online("repair_shop" if role == "analyst" else "analyst", t["shop_id"] if role == "analyst" else t["analyst_id"])
            t.update({
                "kind": t.get("kind") or "repair_shop",
                "counterpart": counterpart,
                "counterpart_sub": sub,
                "shop_availability": shop.get("availability"),
                "shop_phone": shop.get("phone"),
                "last_message": _message_dict(last) if last else None,
                "unread": unread,
                "appointment": dict(appt) if appt else None,
                "online": online,
            })
            out.append(t)
    out.sort(key=lambda t: (t["last_message"] or {}).get("created_at") or t["created_at"], reverse=True)
    return {"success": True, "threads": out}


class SendBody(BaseModel):
    role: str
    user_id: str
    body: str


@hub_router.post("/threads/{thread_id}/messages")
async def send_message_http(thread_id: str, b: SendBody):
    """Fallback for when the live socket is down; delivery to the other side is still pushed over their socket."""
    if b.role not in ("analyst", "repair_shop", "siu"):
        raise HTTPException(status_code=400, detail="role must be analyst, repair_shop or siu")
    return {"success": True, "message": await post_message(thread_id, b.role, b.user_id, b.body)}


@hub_router.get("/threads/{thread_id}/messages")
async def thread_messages(thread_id: str, role: str, user_id: str):
    with db_manager.get_connection() as conn:
        t = _participants(conn, thread_id)
        if not t:
            raise HTTPException(status_code=404, detail="Thread not found")
        if not _is_member(t, role, user_id):
            raise HTTPException(status_code=403, detail="Not part of this conversation")
        msgs = [_message_dict(r) for r in conn.execute("SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY msg_id", (thread_id,))]
        siu = _is_siu(t)
        shop = {} if siu else (_shop(conn, t["shop_id"]) or {})
        appt = None if siu else conn.execute(
            """SELECT a.*, s.name AS shop_name, s.location AS shop_location, s.phone AS shop_phone, s.availability AS shop_availability
               FROM repair_shop_appointments a LEFT JOIN repair_shops s ON s.shop_id = a.shop_id
               WHERE a.thread_id = ? AND a.status != 'cancelled' ORDER BY a.created_at DESC LIMIT 1""", (thread_id,)).fetchone()
        analyst_name = _analyst_name(conn, t["analyst_id"])
    await _read_and_broadcast(thread_id, role, user_id)
    return {"success": True, "thread": t, "messages": msgs, "shop": shop, "analyst_name": analyst_name,
            "appointment": dict(appt) if appt else None}


# ── notifications ──────────────────────────────────────────────────────────
@hub_router.get("/notifications")
async def list_notifications(role: str, user_id: str, unread_only: bool = False, limit: int = 40):
    sql = "SELECT * FROM hub_notifications WHERE recipient_role = ? AND recipient_id = ?"
    if unread_only:
        sql += " AND read_at IS NULL"
    sql += " ORDER BY notif_id DESC LIMIT ?"
    with db_manager.get_connection() as conn:
        rows = _rows(conn.execute(sql, (role, user_id, limit)))
        unread = conn.execute(
            "SELECT COUNT(*) n FROM hub_notifications WHERE recipient_role = ? AND recipient_id = ? AND read_at IS NULL",
            (role, user_id),
        ).fetchone()["n"]
    for r in rows:
        r["meta"] = json.loads(r["meta"]) if r.get("meta") else None
    return {"success": True, "notifications": rows, "unread": unread}


class MarkReadBody(BaseModel):
    role: str
    user_id: str
    notif_ids: Optional[List[int]] = None


@hub_router.post("/notifications/read")
async def mark_notifications_read(body: MarkReadBody):
    with db_manager.get_connection() as conn:
        if body.notif_ids:
            if len(body.notif_ids) > 500:
                raise HTTPException(status_code=400, detail="Too many notification ids (max 500)")
            ids = [int(i) for i in body.notif_ids]  # ids are interpolated only as "?" placeholders, values stay bound
            q = ",".join("?" * len(ids))
            conn.execute(f"UPDATE hub_notifications SET read_at = ? WHERE recipient_role = ? AND recipient_id = ? AND notif_id IN ({q})",
                         [_now(), body.role, body.user_id, *ids])
        else:
            conn.execute("UPDATE hub_notifications SET read_at = ? WHERE recipient_role = ? AND recipient_id = ? AND read_at IS NULL",
                         (_now(), body.role, body.user_id))
        conn.commit()
    return {"success": True}


# ── websocket ──────────────────────────────────────────────────────────────
def _ws_is_member(thread_id: str, role: str, uid: str) -> bool:
    with db_manager.get_connection() as conn:
        t = _participants(conn, thread_id or "")
        return bool(t) and _is_member(t, role, uid)


@hub_router.websocket("/ws/{role}/{user_id}")
async def hub_socket(ws: WebSocket, role: str, user_id: str, ticket: Optional[str] = Query(None)):
    if role not in ("analyst", "repair_shop", "assessor", "siu"):
        await ws.close(code=4400)
        return
    # Identity comes from a one-time ticket (POST /auth/ws-ticket), never from the URL: the URL's role/user_id
    # must match what the ticket was issued to, otherwise anyone could connect as any analyst or shop.
    try:
        principal = auth.consume_ws_ticket(ticket or "")
        if principal.role != role or principal.ref_id.upper() != user_id.upper():
            raise AuthError("Ticket does not match this identity")
        user_id = principal.ref_id
    except AuthError as e:
        if enforcement_mode() == "report":
            logger.warning("ws[report-only]: unauthenticated socket for %s/%s: %s", role, user_id, e.public)
        else:
            logger.warning("ws: rejected socket for %s/%s: %s", role, user_id, e.public)
            await ws.close(code=4401)
            return
    await manager.connect(role, user_id, ws)
    try:
        while True:
            data = await ws.receive_json()
            kind = data.get("type")
            if kind == "ping":
                await ws.send_json({"type": "pong"})
            elif kind == "focus":
                tid = data.get("thread_id")
                if tid and not _ws_is_member(tid, role, user_id):
                    await ws.send_json({"type": "error", "detail": "Not part of this conversation"})
                    continue
                manager.focus[ws] = tid
                if tid and role in ("analyst", "repair_shop", "siu"):
                    await _read_and_broadcast(tid, role, user_id)
            elif kind == "send" and role in ("analyst", "repair_shop", "siu"):
                try:
                    msg = await post_message(data.get("thread_id", ""), role, user_id, data.get("body", ""))
                    await ws.send_json({"type": "ack", "client_id": data.get("client_id"), "message": msg})
                except HTTPException as e:
                    await ws.send_json({"type": "error", "client_id": data.get("client_id"), "detail": e.detail})
            elif kind == "typing" and role in ("analyst", "repair_shop", "siu"):
                with db_manager.get_connection() as conn:
                    t = _participants(conn, data.get("thread_id", ""))
                    parties = _all_parties(conn, t) if t else []
                if t and _is_member(t, role, user_id):
                    for orole, oid in parties:
                        if (orole, oid) != (role, user_id):
                            await manager.send(orole, oid, {"type": "typing", "thread_id": t["thread_id"], "from_role": role,
                                                             "typing": bool(data.get("typing", True))})
            elif kind == "read" and role in ("analyst", "repair_shop", "siu"):
                if not _ws_is_member(data.get("thread_id", ""), role, user_id):
                    await ws.send_json({"type": "error", "detail": "Not part of this conversation"})
                    continue
                await _read_and_broadcast(data.get("thread_id", ""), role, user_id)
    except WebSocketDisconnect:
        pass
    except Exception as e:  # noqa: BLE001
        logger.warning("hub socket closed: %s", e)
    finally:
        manager.disconnect(role, user_id, ws)


# ── SIU escalation ─────────────────────────────────────────────────────────
@hub_router.get("/siu/team", dependencies=[Depends(hh.rate_limit("lookup"))])
async def siu_team():
    with db_manager.get_connection() as conn:
        return {"success": True, "members": _rows(conn.execute("SELECT member_id, name, email FROM siu_team WHERE active = 1 ORDER BY member_id"))}


class EscalateBody(BaseModel):
    claim_id: str
    analyst_id: str
    reasons: List[dict] = []
    note: Optional[str] = None


@hub_router.post("/siu/escalate")
async def escalate_to_siu(body: EscalateBody):
    """Opens (or reuses) the SIU conversation for this claim and posts the escalation, with the reasons, to the team."""
    with db_manager.get_connection() as conn:
        if not conn.execute("SELECT 1 FROM claims WHERE claim_id = ?", (body.claim_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Claim not found")
        tid = _get_or_create_thread(conn, body.claim_id, "SIU", body.analyst_id, kind="siu")
        analyst = _analyst_name(conn, body.analyst_id)
    lines = [f"Claim {body.claim_id} is being escalated to SIU by {analyst} because of the following reasons:"]
    for i, r in enumerate(body.reasons[:12], start=1):
        sev = (r.get("severity") or "").upper()
        src = r.get("source") or ""
        lines.append(f"{i}. [{sev}] {src}: {r.get('message', '')}".replace("[]", "").replace(":  ", ": ").strip())
    if not body.reasons:
        lines.append("No specific indicators were listed; escalated on the analyst's judgement.")
    if body.note:
        lines.append(f"Analyst note: {body.note}")
    msg = await post_message(tid, "analyst", body.analyst_id, "\n".join(lines), kind="escalation",
                             meta={"claim_id": body.claim_id, "reasons": body.reasons[:12]})
    return {"success": True, "thread_id": tid, "message": msg}
