"""
Planar two-vehicle impact dynamics.

The older timeline generator slid each vehicle along its pre-impact heading
after the crash, so a car could never rotate -- an offset hit (the corner of
one car catching the corner of another) always ended with both vehicles still
pointing the way they were driving. That cannot reproduce what is seen at a
real scene, where the struck/striking vehicle is often left turned across the
road.

This integrates two rigid rectangles in the horizontal plane:
  * contact: penalty (spring + damper) force along the contact normal with
    Coulomb friction between the two bodies, so a car that clips the corner of
    another is turned about that corner;
  * road: Coulomb friction at each wheel (locked wheels -- both drivers were
    braking), so sliding and spinning die away and the vehicles come to rest.

Frame conventions match multi_vehicle_simulation.py: world x east, y north,
heading is the usual math angle (radians, counter-clockwise from +x); a body's
local x runs forward and local y to its left.
"""
import itertools
import math
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

G = 9.81


@dataclass
class Body:
    name: str
    mass: float
    length: float
    width: float
    x: float
    y: float
    theta: float
    vx: float = 0.0
    vy: float = 0.0
    omega: float = 0.0
    locked: bool = True          # wheels locked / braking -> road friction acts at full mu
    brake_fraction: float = 1.0  # fraction of mu available (free-rolling car resists sliding sideways only)

    @property
    def inertia(self) -> float:
        # Yaw inertia of a uniform rectangle, scaled for a real car (mass
        # concentrated toward the ends: engine + boot) -- radius of gyration ~ 0.28*L is typical.
        return self.mass * (0.28 * self.length) ** 2 * 1.0 + self.mass * (self.width ** 2) / 12.0

    def corners(self) -> List[Tuple[float, float]]:
        c, s = math.cos(self.theta), math.sin(self.theta)
        hl, hw = self.length / 2, self.width / 2
        out = []
        for lx, ly in ((hl, hw), (hl, -hw), (-hl, -hw), (-hl, hw)):   # FL, FR, RR, RL
            out.append((self.x + lx * c - ly * s, self.y + lx * s + ly * c))
        return out

    def wheels(self) -> List[Tuple[float, float, float, float]]:
        """(world offset rx, ry from CG, local lx, ly) for four wheel contact patches."""
        c, s = math.cos(self.theta), math.sin(self.theta)
        hl, hw = self.length * 0.32, self.width * 0.42
        out = []
        for lx, ly in ((hl, hw), (hl, -hw), (-hl, hw), (-hl, -hw)):
            out.append((lx * c - ly * s, lx * s + ly * c))
        return out

    def point_velocity(self, rx: float, ry: float) -> Tuple[float, float]:
        return self.vx - self.omega * ry, self.vy + self.omega * rx


def _point_in_body(px: float, py: float, b: Body) -> Optional[Tuple[float, float, float]]:
    """If the point is inside the rectangle, returns (penetration depth, nx, ny)
    where n is the outward face normal (world) of the nearest face."""
    c, s = math.cos(b.theta), math.sin(b.theta)
    dx, dy = px - b.x, py - b.y
    lx, ly = dx * c + dy * s, -dx * s + dy * c
    hl, hw = b.length / 2, b.width / 2
    if abs(lx) >= hl or abs(ly) >= hw:
        return None
    d_front, d_rear = hl - lx, lx + hl
    d_left, d_right = hw - ly, ly + hw
    m = min(d_front, d_rear, d_left, d_right)
    if m == d_front:   nl = (1.0, 0.0)
    elif m == d_rear:  nl = (-1.0, 0.0)
    elif m == d_left:  nl = (0.0, 1.0)
    else:              nl = (0.0, -1.0)
    return m, nl[0] * c - nl[1] * s, nl[0] * s + nl[1] * c


def simulate(a: Body, b: Body, mu_road: float, mu_contact: float = 0.35, stiffness: float = 1.6e6,
             damping: float = 6.0e3, duration: float = 4.0, dt: float = 4e-4, record_dt: float = 0.05,
             rest_speed: float = 0.05) -> Dict[str, List[dict]]:
    """Integrates both bodies until they are at rest (or `duration`). Returns per-body frame lists
    sampled every `record_dt` seconds from impact (t=0)."""
    frames = {a.name: [], b.name: []}
    t = 0.0
    next_rec = 0.0
    still_for = 0.0
    n = int(duration / dt)
    for step in range(n):
        if t >= next_rec - 1e-9:
            for body in (a, b):
                frames[body.name].append({
                    "t": round(t, 3), "x": body.x, "y": body.y, "theta": body.theta,
                    "speed": math.hypot(body.vx, body.vy), "omega": body.omega,
                })
            next_rec += record_dt
        fa = [0.0, 0.0, 0.0]   # fx, fy, torque
        fb = [0.0, 0.0, 0.0]

        # ---- contact between the two vehicles --------------------------
        for px, py, depth, nx, ny in _contacts_oriented(a, b):
            rax, ray = px - a.x, py - a.y
            rbx, rby = px - b.x, py - b.y
            vax, vay = a.point_velocity(rax, ray)
            vbx, vby = b.point_velocity(rbx, rby)
            rvx, rvy = vax - vbx, vay - vby
            vn = rvx * nx + rvy * ny
            fn = stiffness * depth - (damping * vn if vn < 0 else 0.0)
            if fn < 0:
                fn = 0.0
            tx, ty = -ny, nx
            vt = rvx * tx + rvy * ty
            ft = -max(-mu_contact * fn, min(mu_contact * fn, vt * 4.0e3))
            fx, fy = fn * nx + ft * tx, fn * ny + ft * ty
            fa[0] += fx; fa[1] += fy; fa[2] += rax * fy - ray * fx
            fb[0] -= fx; fb[1] -= fy; fb[2] -= rbx * fy - rby * fx

        # ---- road friction at the wheels ---------------------------------
        for body, f in ((a, fa), (b, fb)):
            n_w = 4
            load = body.mass * G / n_w
            for rx, ry in body.wheels():
                wx, wy = body.point_velocity(rx, ry)
                sp = math.hypot(wx, wy)
                if sp < 1e-6:
                    continue
                reg = min(1.0, sp / 0.15)           # smooth through zero so rest is stable
                fmax = mu_road * load * (body.brake_fraction if body.locked else 0.35)
                if not body.locked:
                    # rolling wheel: strong lateral grip, little longitudinal drag
                    c, s = math.cos(body.theta), math.sin(body.theta)
                    wl = wx * c + wy * s
                    wt = -wx * s + wy * c
                    fl = -0.08 * mu_road * load * (wl / (abs(wl) + 1e-6)) * min(1.0, abs(wl) / 0.15)
                    ft_ = -mu_road * load * (wt / (abs(wt) + 1e-6)) * min(1.0, abs(wt) / 0.15)
                    fx = fl * c - ft_ * s
                    fy = fl * s + ft_ * c
                else:
                    fx, fy = -fmax * reg * wx / sp, -fmax * reg * wy / sp
                f[0] += fx; f[1] += fy; f[2] += rx * fy - ry * fx

        for body, f in ((a, fa), (b, fb)):
            body.vx += f[0] / body.mass * dt
            body.vy += f[1] / body.mass * dt
            body.omega += f[2] / body.inertia * dt
            body.x += body.vx * dt
            body.y += body.vy * dt
            body.theta += body.omega * dt

        t += dt
        moving = max(math.hypot(a.vx, a.vy), math.hypot(b.vx, b.vy), abs(a.omega) * 1.0, abs(b.omega) * 1.0)
        still_for = still_for + dt if moving < rest_speed else 0.0
        if still_for > 0.4:
            break
    for body in (a, b):
        frames[body.name].append({"t": round(t, 3), "x": body.x, "y": body.y, "theta": body.theta,
                                  "speed": math.hypot(body.vx, body.vy), "omega": body.omega})
    return frames


def _contacts_oriented(a: Body, b: Body):
    """Contacts as (px, py, depth, nx, ny) with n = push direction ON a (away from b's surface)."""
    out = []
    for px, py in a.corners():                      # a's corner inside b: b's face normal points out of b = onto a
        hit = _point_in_body(px, py, b)
        if hit:
            d, nx, ny = hit
            out.append((px, py, d, nx, ny))
    for px, py in b.corners():                      # b's corner inside a: a's face normal points out of a = onto b -> push on a is the opposite
        hit = _point_in_body(px, py, a)
        if hit:
            d, nx, ny = hit
            out.append((px, py, d, -nx, -ny))
    return out


def _yaw_deg(theta: float) -> float:
    d = math.degrees(theta - math.pi / 2)
    return (d + 180.0) % 360.0 - 180.0


def _run_once(striker: dict, struck: dict, speed_kmh: float, mu_road: float, mu_contact: float,
              overlap: float, s_corner: Optional[str], r_corner: Optional[str], yaw0_deg: float = 0.0):
    """yaw0_deg: how far the striker is already turned from straight-ahead when it makes contact, e.g. from
    a late swerve (positive = turned right / clockwise, negative = turned left). The striker is placed with the stated corner on the contact
    point and moves along its own heading."""
    w1, w2 = striker["width"], struck["width"]
    l1, l2 = striker["length"], struck["length"]
    if r_corner and r_corner.endswith("left"):
        xc = -w2 / 2 + overlap
    elif r_corner and r_corner.endswith("right"):
        xc = w2 / 2 - overlap
    else:
        xc = 0.0
    theta1 = math.pi / 2 - math.radians(yaw0_deg)
    c, s_ = math.cos(theta1), math.sin(theta1)
    if s_corner and s_corner.endswith("left"):
        ly = w1 / 2
    elif s_corner and s_corner.endswith("right"):
        ly = -w1 / 2
    else:
        ly = 0.0
    lx = l1 / 2
    # CG such that the corner sits on the contact point, backed off 2 cm along the travel direction
    x1 = xc - (lx * c - ly * s_) - 0.02 * c
    y1 = -l2 / 2 - (lx * s_ + ly * c) - 0.02 * s_
    v = speed_kmh / 3.6
    v2 = struck.get("speed_kmh", 0.0) / 3.6
    b1 = Body("v1", striker["mass"], l1, w1, x1, y1, theta1, vx=v * c, vy=v * s_)
    b2 = Body("v2", struck["mass"], l2, w2, 0.0, 0.0, math.pi / 2, vy=v2)
    start = {"v1": (b1.x, b1.y, theta1), "v2": (b2.x, b2.y, math.pi / 2), "contact": (xc, -l2 / 2)}
    frames = simulate(b1, b2, mu_road, mu_contact, duration=5.0)
    return frames, start


def reconstruct_offset_impact(striker: dict, struck: dict, mu_road: float, speed_kmh: float,
                              striker_corner: Optional[str] = None, struck_corner: Optional[str] = None,
                              target_yaw_deg: Optional[float] = None, speed_cap_kmh: Optional[float] = None) -> dict:
    """Same-direction collision (one vehicle runs into the back of another), with the real
    contact geometry. striker/struck: {mass, length, width, speed_kmh}. Returns frames for both
    bodies (world frame, struck vehicle initially at the origin facing north) plus a `fit`
    record of what was chosen and how close it came to the photographed final pose.

    With a target (the angle between the two vehicles' long axes seen in the photo) the free
    quantities -- how far the corners overlap, friction between the vehicles, road grip between
    80% and 100% of the surveyed value, and impact speed up to the highest the claimant's own
    account allows -- are searched for the combination that reproduces it. Without one, a single
    nominal run is used."""
    have_corners = bool(striker_corner and struck_corner)
    nominal = _run_once(striker, struck, speed_kmh, mu_road, 0.3, 0.25 if have_corners else 0.0, striker_corner, struck_corner, 0.0)
    fr, start = nominal
    chosen = dict(speed_kmh=speed_kmh, mu_road=mu_road, mu_contact=0.3, overlap=0.25 if have_corners else 0.0, impact_yaw_deg=0.0)
    achieved = abs(_yaw_deg(fr["v1"][-1]["theta"]) - _yaw_deg(fr["v2"][-1]["theta"]))
    searched = 0

    if have_corners and target_yaw_deg is not None:
        hi = max(speed_kmh, speed_cap_kmh or speed_kmh)
        speeds = sorted({round(speed_kmh, 1), round((speed_kmh + hi) / 2, 1), round(hi, 1)})
        best = None
        for sp in speeds:
            for mr in (mu_road, mu_road * 0.8):
                for ov, mc, yw in itertools.product((0.12, 0.25, 0.4, 0.6), (0.15, 0.4), (0.0, 15.0, 25.0, 35.0, -15.0, -25.0, -35.0)):
                    if True:
                        f, st = _run_once(striker, struck, sp, mr, mc, ov, striker_corner, struck_corner, yw)
                        searched += 1
                        y1 = _yaw_deg(f["v1"][-1]["theta"])
                        y2 = _yaw_deg(f["v2"][-1]["theta"])
                        rel = abs(y1 - y2)
                        # The striker's contacted corner is on the side nearest the struck vehicle, so it
                        # pivots TOWARD it (clockwise for a right corner, counter-clockwise for a left one).
                        wrong_way = (striker_corner.endswith("right") and y1 > 2.0) or (striker_corner.endswith("left") and y1 < -2.0)
                        cost = (abs(rel - target_yaw_deg) + 1.0 * max(0.0, abs(y2) - 12.0) + 0.15 * (sp - speed_kmh) + 0.25 * abs(yw)
                                + (200.0 if wrong_way else 0.0))
                        if best is None or cost < best[0]:
                            best = (cost, f, st, dict(speed_kmh=sp, mu_road=mr, mu_contact=mc, overlap=ov, impact_yaw_deg=yw), rel)
        _, fr, start, chosen, achieved = best

    # shift so the contact point is the origin
    cx, cy = start["contact"]
    for name in ("v1", "v2"):
        for fm in fr[name]:
            fm["x"] -= cx
            fm["y"] -= cy
    return {
        "frames": fr,
        "start": {"v1": (start["v1"][0] - cx, start["v1"][1] - cy, start["v1"][2]), "v2": (start["v2"][0] - cx, start["v2"][1] - cy, start["v2"][2])},
        "fit": {
            **chosen,
            "target_relative_yaw_deg": target_yaw_deg,
            "achieved_relative_yaw_deg": round(achieved, 1),
            "striker_final_yaw_deg": round(_yaw_deg(fr["v1"][-1]["theta"]), 1),
            "struck_final_yaw_deg": round(_yaw_deg(fr["v2"][-1]["theta"]), 1),
            "runs_searched": searched,
            "rest_time_s": fr["v1"][-1]["t"],
        },
    }
