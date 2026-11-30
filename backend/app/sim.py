"""Truck simulator: Nagpur -> Jhansi on NH-44 (Appendix C). All demo data.

Route table with approximate cumulative distances (demo), demo safe stops "(demo)", two demo
dark stretches (25 and 40 min), trip plans between two route towns (distance, ETA at the demo
average speed, safe stops and dark stretches on the way), a settable truck mode, and
truck_status(trip_id) returning the section 6 JSON shape plus `nearest_town`. Python 3.9 compatible.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

from . import config as C
from .models import DarkStretch, SafeStop

# (name, lat, lon, km from Nagpur along NH-44) -- approximate, demo
ROUTE: List[Tuple[str, float, float, float]] = [
    ("Nagpur", 21.1458, 79.0882, 0.0),
    ("Seoni", 22.0869, 79.5431, 130.0),
    ("Lakhnadon", 22.6010, 79.6010, 195.0),
    ("Sagar", 23.8388, 78.7378, 390.0),
    ("Lalitpur", 24.6877, 78.4117, 500.0),
    ("Jhansi", 25.4484, 78.5685, 600.0),
]
ROUTE_TOWNS: Tuple[str, ...] = tuple(r[0] for r in ROUTE)
ROUTE_LABEL = "NH-44 Nagpur-Jhansi (demo: approximate distances)"

SAFE_STOPS: List[SafeStop] = [
    SafeStop("Sharma Dhaba (demo)", "dhaba", 95.0, 21.85, 79.42),
    SafeStop("HP Petrol Pump Seoni (demo)", "petrol_pump", 128.0, 22.08, 79.54),
    SafeStop("Lakhnadon Truck Lay-by (demo)", "lay_by", 198.0, 22.61, 79.60),
    SafeStop("Gupta Dhaba (demo)", "dhaba", 260.0, 23.05, 79.30),
    SafeStop("Apna Ghar (demo)", "apna_ghar", 398.0, 23.86, 78.72),
    SafeStop("Indian Oil Pump Lalitpur (demo)", "petrol_pump", 498.0, 24.68, 78.41),
    SafeStop("Yadav Dhaba (demo)", "dhaba", 560.0, 25.10, 78.50),
]

DARK_STRETCHES: List[DarkStretch] = [
    DarkStretch("ds-demo-1", "Seoni-Lakhnadon ghat (demo)", 150.0, 25),
    DarkStretch("ds-demo-2", "Sagar-Lalitpur forest (demo)", 410.0, 40),
]

MODES = ("moving", "stopped_dhaba", "stopped_highway")
ARRIVED = "arrived"     # internal: parked at the destination (auto_arrive sims only)


def canonical_town(name: Optional[str]) -> Optional[str]:
    key = (name or "").strip().lower()
    for town in ROUTE_TOWNS:
        if town.lower() == key:
            return town
    return None


def town_km(name: Optional[str]) -> Optional[float]:
    town = canonical_town(name)
    if town is None:
        return None
    for n, _, _, km in ROUTE:
        if n == town:
            return km
    return None


def _hhmm(dt: datetime) -> str:
    return (dt.astimezone(C.IST) if dt.tzinfo else dt).strftime("%H:%M")


def plan(origin: str, destination: str, start: datetime, speed_kmph: float = C.DEMO_SPEED_KMPH) -> Dict[str, Any]:
    """Trip plan between two route towns (From before To): distance, ETA at the demo speed,
    safe stops and dark stretches on the way with their clock times from `start`. Demo data."""
    o_km, d_km = town_km(origin), town_km(destination)
    if o_km is None or d_km is None:
        raise ValueError("From and To must be route towns: %s" % ", ".join(ROUTE_TOWNS))
    if d_km <= o_km:
        raise ValueError("From must come before To on the route (%s)" % " > ".join(ROUTE_TOWNS))
    speed = speed_kmph if speed_kmph > 0 else C.DEMO_SPEED_KMPH
    distance = d_km - o_km
    eta_min = int(round(distance / speed * 60.0))
    stops = []
    for s in SAFE_STOPS:
        if o_km <= s.route_km <= d_km:
            km_from_origin = s.route_km - o_km
            stops.append({"name": s.name, "type": s.type, "km_from_origin": int(round(km_from_origin)),
                          "eta_at": _hhmm(start + timedelta(hours=km_from_origin / speed))})
    dark = []
    for ds in DARK_STRETCHES:
        if o_km <= ds.start_km < d_km:
            offset_min = (ds.start_km - o_km) / speed * 60.0
            starts_at = start + timedelta(minutes=offset_min)
            dark.append({"id": ds.id, "name": ds.name, "km_from_origin": int(round(ds.start_km - o_km)),
                         "starts_in_min": int(round(offset_min)), "lasts_min": ds.lasts_min,
                         "starts_at": _hhmm(starts_at), "ends_at": _hhmm(starts_at + timedelta(minutes=ds.lasts_min)),
                         "note": ds.note})
    return {
        "origin": canonical_town(origin), "destination": canonical_town(destination), "route": ROUTE_LABEL,
        "distance_km": int(round(distance)), "speed_kmph": int(round(speed)),
        "eta_min": eta_min, "eta_at": _hhmm(start + timedelta(minutes=eta_min)),
        "safe_stops": stops, "dark_stretches": dark, "demo": True,
    }


def dark_offsets(trip_plan: Dict[str, Any]) -> Tuple[Tuple[float, float], ...]:
    """Dark stretches of a plan as the engine wants them: (minutes after start, lasts min)."""
    return tuple((float(d["starts_in_min"]), float(d["lasts_min"])) for d in trip_plan.get("dark_stretches", []))


@dataclass
class TruckSim:
    trip_id: str = "trip-demo"
    destination: str = "Jhansi"
    speed_kmph: float = C.DEMO_SPEED_KMPH
    mode: str = "moving"
    km: float = 340.0                       # start the demo past Sagar-ish
    trip_started_at: Optional[datetime] = None
    last_rest_ended_at: Optional[datetime] = None
    last_tick: Optional[datetime] = None
    gps_age_sec: int = 20
    stopped_stop: Optional[SafeStop] = None
    forced_dark_stretch: Optional[Tuple[int, int]] = None   # (starts_in_min, lasts_min) demo override
    origin: str = "Nagpur"
    origin_km: float = 0.0
    dest_km: float = 600.0
    auto_arrive: bool = False               # park at the destination when reached (trips created via the API)

    @classmethod
    def for_trip(cls, trip_id: str, origin: str, destination: str, started_at: Optional[datetime] = None,
                 speed_kmph: float = C.DEMO_SPEED_KMPH, now: Optional[datetime] = None) -> "TruckSim":
        """A truck that leaves `origin` at `started_at` and drives toward `destination`."""
        o_km = town_km(origin)
        d_km = town_km(destination)
        if o_km is None or d_km is None:
            raise ValueError("unknown route town")
        sim = cls(trip_id=trip_id, destination=canonical_town(destination) or destination, speed_kmph=speed_kmph,
                  mode="moving", km=o_km, trip_started_at=started_at, origin=canonical_town(origin) or origin,
                  origin_km=o_km, dest_km=d_km, auto_arrive=True)
        if started_at is not None:
            sim.last_tick = started_at          # position follows the clock from the start
            if now is not None:
                sim.tick(now)
        return sim

    def set_mode(self, mode: str, now: datetime) -> Dict[str, Any]:
        if mode not in MODES:
            raise ValueError("mode must be one of %s" % (MODES,))
        self.tick(now)
        self.mode = mode
        if mode == "stopped_dhaba":
            self.stopped_stop = self.nearest_stop()
        else:
            self.stopped_stop = None
        return self.update_dict(now)

    def set_gps_age(self, seconds: int) -> None:
        self.gps_age_sec = max(0, int(seconds))

    def force_dark_stretch(self, starts_in_min: int = 15, lasts_min: int = 40) -> None:
        self.forced_dark_stretch = (starts_in_min, lasts_min)

    def tick(self, now: datetime) -> None:
        if self.last_tick is not None and self.mode == "moving":
            hours = (now - self.last_tick).total_seconds() / 3600.0
            self.km = min(self.dest_km, self.km + self.speed_kmph * max(0.0, hours))
            if self.auto_arrive and self.km >= self.dest_km - 1e-9:
                self.mode = ARRIVED
        self.last_tick = now

    # geography ------------------------------------------------------------------
    def position(self) -> Tuple[float, float]:
        for (n1, la1, lo1, k1), (n2, la2, lo2, k2) in zip(ROUTE, ROUTE[1:]):
            if k1 <= self.km <= k2:
                f = (self.km - k1) / (k2 - k1) if k2 > k1 else 0.0
                return (la1 + (la2 - la1) * f, lo1 + (lo2 - lo1) * f)
        return (ROUTE[-1][1], ROUTE[-1][2])

    def nearest_town(self) -> str:
        return min(ROUTE, key=lambda r: abs(r[3] - self.km))[0]

    def location_text(self) -> str:
        return "NH-44, %s ke paas" % self.nearest_town()

    def km_to_destination(self) -> float:
        return max(0.0, self.dest_km - self.km)

    def nearest_stop(self) -> SafeStop:
        return min(SAFE_STOPS, key=lambda s: abs(s.route_km - self.km))

    def next_safe_stop(self) -> Optional[Dict[str, Any]]:
        ahead = [s for s in SAFE_STOPS if self.km - 0.5 <= s.route_km <= self.dest_km]
        if not ahead:
            return None
        s = min(ahead, key=lambda x: x.route_km)
        return {"name": s.name, "type": s.type, "km": int(round(max(0.0, s.route_km - self.km)))}

    def dark_stretch(self) -> Optional[Dict[str, Any]]:
        if self.forced_dark_stretch is not None:
            starts_in, lasts = self.forced_dark_stretch
            return {"starts_in_min": int(starts_in), "lasts_min": int(lasts)}
        speed = self.speed_kmph if self.speed_kmph > 0 else C.DEMO_SPEED_KMPH
        for ds in DARK_STRETCHES:
            if ds.start_km >= self.dest_km:
                continue
            end_km = ds.start_km + speed * ds.lasts_min / 60.0
            if self.km > end_km:
                continue
            starts_in = (ds.start_km - self.km) / speed * 60.0
            if starts_in <= 60:
                return {"starts_in_min": int(round(starts_in)), "lasts_min": ds.lasts_min}
        return None

    def dark_stretch_id(self) -> Optional[str]:
        if self.forced_dark_stretch is not None:
            return "ds-forced"
        d = self.dark_stretch()
        if d is None:
            return None
        speed = self.speed_kmph if self.speed_kmph > 0 else C.DEMO_SPEED_KMPH
        for ds in DARK_STRETCHES:
            if int(round((ds.start_km - self.km) / speed * 60.0)) == d["starts_in_min"]:
                return ds.id
        return None

    # status ----------------------------------------------------------------------
    def stopped_at(self) -> Optional[Dict[str, Any]]:
        if self.mode == "moving":
            return None
        if self.mode == "stopped_dhaba":
            s = self.stopped_stop or self.nearest_stop()
            return {"name": s.name, "type": s.type}
        if self.mode == ARRIVED:
            # Parked in the destination yard: a known, off-road stop (demo), so R3 presumes resting.
            return {"name": "%s (destination, demo)" % self.destination, "type": "lay_by"}
        return {"name": None, "type": "highway"}

    def minutes_since_last_rest(self, now: datetime) -> Optional[int]:
        anchor = self.last_rest_ended_at or self.trip_started_at
        if anchor is None:
            return None
        return int((now - anchor).total_seconds() // 60)

    def eta_min(self) -> int:
        speed = self.speed_kmph if self.speed_kmph > 0 else C.DEMO_SPEED_KMPH
        return int(round(self.km_to_destination() / speed * 60.0))

    def truck_status(self, trip_id: str, now: Optional[datetime] = None) -> Dict[str, Any]:
        now = now or datetime.now(timezone.utc)
        self.tick(now)
        local = now.astimezone(C.IST) if now.tzinfo else now
        moving = self.mode == "moving"
        mins = self.minutes_since_last_rest(now)
        ds = self.dark_stretch()
        risk = (0 <= local.hour < 6) or (mins is not None and mins >= C.REST_DUE_H * 60)
        return {
            "time_now": local.strftime("%H:%M"),
            "moving": moving,
            "speed_kmph": int(round(self.speed_kmph)) if moving else 0,
            "gps_age_sec": int(self.gps_age_sec),
            "stopped_at": self.stopped_at(),
            "location_text": self.location_text(),
            "nearest_town": self.nearest_town(),
            "trip_started_at": (self.trip_started_at.astimezone(C.IST).strftime("%H:%M")
                                if self.trip_started_at else "19:00"),
            "last_rest_ended_at": (self.last_rest_ended_at.astimezone(C.IST).strftime("%H:%M")
                                   if self.last_rest_ended_at else None),
            "minutes_since_last_rest": mins,
            "next_safe_stop": self.next_safe_stop(),
            "dark_stretch": ds,
            "origin": self.origin,
            "destination": self.destination,
            "km_to_destination": int(round(self.km_to_destination())),
            "eta_min": self.eta_min(),
            "risk_window": bool(risk),
        }

    def update_dict(self, now: datetime) -> Dict[str, Any]:
        """Fields for an engine TruckUpdate."""
        st = self.stopped_at()
        ds = self.dark_stretch()
        return {
            "moving": self.mode == "moving",
            "stopped_at_type": st["type"] if st else None,
            "stopped_at_name": st["name"] if st else None,
            "gps_age_s": int(self.gps_age_sec),
            "dark_stretch_id": self.dark_stretch_id(),
            "dark_stretch_starts_in_min": ds["starts_in_min"] if ds else None,
            "dark_stretch_lasts_min": ds["lasts_min"] if ds else None,
            "speed_kmph": self.speed_kmph if self.mode == "moving" else 0.0,
            "km_to_destination": self.km_to_destination(),
        }
