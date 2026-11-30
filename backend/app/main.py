"""Khalasi FastAPI layer: the thinnest wiring around the pure engine.

Tools answer from in-memory state; the engine's actions are executed by the
scheduler (SQLite timers) and the outbound client. In virtual mode (DEMO_MODE
!= live, the default) calls are logged, never placed. Trip setup (docs/TRIP_FLOW.md)
lives under /api/trips. Python 3.9 compatible.
"""
from __future__ import annotations

import asyncio
import json
import logging
import secrets
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse

from . import config as C
from . import engine as E
from .config import Settings, mask_phone
from .db import Database, purge_old_records
from .sarvam import OutboundClient, hindi_hours, initial_bot_message, parse_webhook, spoken_time, verify_signature
from .scheduler import Scheduler, TimerStore
from .seed import DEMO_DRIVER_ID, DEMO_TRIP_ID, seed
from .sim import ROUTE_TOWNS, TruckSim, canonical_town, dark_offsets, town_km
from .sim import plan as route_plan

log = logging.getLogger("khalasi")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")

T_PURGE = "purge"
T_TICK = "truck_tick"       # per ACTIVE trip: feed the simulated truck every TICK_S so R14 (GPS stale after 5 min)
TICK_S = 120                # does not hide a parked truck, and T8 arrival can be noticed between calls
SIGNAL_TYPES = ("sleep_sign", "escalation", "promised_stop", "stop_refused", "quiet_requested", "care", "driver_swap",
                "meal", "rest_confirmed")


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def ist(dt: datetime) -> datetime:
    return dt.astimezone(C.IST)


def hhmm(dt: Optional[datetime]) -> Optional[str]:
    return ist(dt).strftime("%H:%M") if dt is not None else None


def iso_ist(dt: Optional[datetime]) -> Optional[str]:
    return ist(dt).isoformat() if dt is not None else None


def parse_start(raw: str, now: datetime) -> datetime:
    """Trip start: "now", "HH:MM" today (IST), or an ISO 8601 datetime."""
    text = (raw or "").strip()
    if not text or text.lower() == "now":
        return now
    if len(text) <= 5 and ":" in text:
        try:
            hh, mm = [int(p) for p in text.split(":", 1)]
            if not (0 <= hh < 24 and 0 <= mm < 60):
                raise ValueError
        except ValueError:
            raise HTTPException(status_code=422, detail="start must be 'now' or a time today like 19:00")
        local = ist(now).replace(hour=hh, minute=mm, second=0, microsecond=0)
        return local.astimezone(timezone.utc)
    try:
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(status_code=422, detail="start must be 'now', a time today like 19:00, or ISO 8601")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=C.IST)
    return dt.astimezone(timezone.utc)


class Runtime:
    """All mutable server state. One instance per process."""

    def __init__(self, settings: Optional[Settings] = None, db_path: Optional[str] = None) -> None:
        self.settings = settings or Settings.from_env()
        path = db_path or self.settings.db_path
        self.db = Database(path)
        self.timers = TimerStore(path if path == ":memory:" else path.replace(".db", "") + "-timers.db")
        self.client = OutboundClient(self.settings)   # virtual unless DEMO_MODE=live
        self.sims: Dict[str, TruckSim] = {DEMO_TRIP_ID: TruckSim(trip_id=DEMO_TRIP_ID)}
        self.states: Dict[str, E.TripState] = {}
        self.subscribers: List[asyncio.Queue] = []
        self.events: List[Dict[str, Any]] = []
        self.active_alert_token: Dict[str, str] = {}
        self.scheduler = Scheduler(self.timers, self.on_timer_fire)

    @property
    def sim(self) -> TruckSim:
        """The demo truck (trip-demo)."""
        return self.sims[DEMO_TRIP_ID]

    @property
    def admin_open(self) -> bool:
        return not self.settings.admin_password

    # --- bootstrap -----------------------------------------------------------
    def bootstrap(self) -> None:
        now = utcnow()
        info = seed(self.db, self.settings, now)
        started = datetime.fromisoformat(info["started_at"])
        self.sim.trip_started_at = started
        pending = self.timers.load_pending()
        self.states[DEMO_TRIP_ID] = E.TripState(
            trip_id=DEMO_TRIP_ID, driver_name="Raju", trip_started_at=started, moving=True, last_gps_at=now,
            pending_timers=tuple(t.kind for t in pending if t.trip_id == DEMO_TRIP_ID and t.kind not in (T_PURGE, T_TICK)),
        )
        self.arm_tick(DEMO_TRIP_ID, now)
        # The demo trip is ACTIVE from 19:00: T3 plans its first call (00:00, 5 hours after start)
        demo_plan = route_plan("Nagpur", "Jhansi", started)
        self.feed(DEMO_TRIP_ID, E.TripStarted(started_at=started, dark_offsets=dark_offsets(demo_plan),
                                              eta_min=demo_plan["eta_min"], origin="Nagpur", destination="Jhansi"), now)
        for row in self.db.trips():
            if row["id"] == DEMO_TRIP_ID or (row.get("status") or "ACTIVE") == "ENDED":
                continue
            self.restore_trip(row, pending, now)
        if pending:
            self.emit("timer", "re-armed %d pending timer(s) from SQLite after restart" % len(pending))
        if not any(t.kind == T_PURGE for t in pending):
            self.timers.schedule(T_PURGE, "system", self.next_purge_time(now))
        self.emit("system", "Khalasi backend up. mode=%s calls_enabled=%s speed=%sx admin=%s" % (
            self.settings.demo_mode, self.settings.calls_enabled, self.settings.demo_speed,
            "open (demo)" if self.admin_open else "password"))

    def restore_trip(self, row: Dict[str, Any], pending: List[Any], now: datetime) -> None:
        """Rebuild an API-created trip after a restart (timers come back from SQLite on their own)."""
        trip_id = row["id"]
        drv = self.db.driver(row["driver_id"]) or {"name": "Ustaad"}
        planned = datetime.fromisoformat(row["planned_start"] or row["started_at"])
        try:
            tp = route_plan(row["origin"], row["destination"], planned)
        except ValueError:
            return
        self.states[trip_id] = E.TripState(
            trip_id=trip_id, driver_name=drv["name"].split(" ")[0], trip_started_at=None, moving=False, last_gps_at=now,
            pending_timers=tuple(t.kind for t in pending if t.trip_id == trip_id and t.kind != T_TICK))
        self.feed(trip_id, E.TripCreated(row["origin"], row["destination"], planned, dark_offsets(tp), tp["eta_min"]), now)
        if (row.get("status") or "ACTIVE") == "ACTIVE":
            started = datetime.fromisoformat(row["started_at"])
            self.sims[trip_id] = TruckSim.for_trip(trip_id, row["origin"], row["destination"], started, now=now)
            self.feed(trip_id, E.TripStarted(started_at=started), now)
            self.arm_tick(trip_id, now)
        self.emit_trip(trip_id, "restored after restart")

    def arm_tick(self, trip_id: str, now: datetime) -> None:
        self.timers.schedule(T_TICK, trip_id, now + timedelta(seconds=TICK_S))

    @staticmethod
    def next_purge_time(now: datetime) -> datetime:
        local = ist(now)
        t = local.replace(hour=C.PURGE_HOUR, minute=C.PURGE_MINUTE, second=0, microsecond=0)
        if t <= local:
            t = t + timedelta(days=1)
        return t.astimezone(timezone.utc)

    # --- console stream ------------------------------------------------------
    def emit(self, kind: str, text: str, **data: Any) -> None:
        ev = {"kind": kind, "at": ist(utcnow()).strftime("%H:%M:%S"), "text": text, "data": data}
        self.events.append(ev)
        self.events = self.events[-500:]
        log.info("[%s] %s", kind, text)
        for q in list(self.subscribers):
            try:
                q.put_nowait(ev)
            except asyncio.QueueFull:
                pass

    def next_call(self, trip_id: str) -> Optional[Dict[str, Any]]:
        """The next planned call for a trip, from the persisted timers."""
        calls = [t for t in self.timers.pending_for(trip_id) if t.kind in E.CALL_TIMERS]
        if not calls:
            return None
        t = min(calls, key=lambda x: x.fire_at)
        return {"kind": t.kind, "at": hhmm(t.fire_at), "at_iso": iso_ist(t.fire_at)}

    def emit_trip(self, trip_id: str, text: str) -> None:
        """Trip status and the next planned call on the SSE console stream."""
        st = self.states.get(trip_id)
        nxt = self.next_call(trip_id)
        status = st.trip_status if st else "?"
        self.emit("trip", "trip %s %s: %s; next call %s" % (
            trip_id, status, text, ("%s at %s" % (nxt["kind"], nxt["at"])) if nxt else "none"),
            trip_id=trip_id, trip_status=status, driver_status=st.status if st else None, next_call=nxt,
            first_call_at=hhmm(st.first_call_at) if st else None,
            first_call_reason=st.first_call_reason if st else None)

    # --- engine plumbing -----------------------------------------------------
    def state(self, trip_id: str) -> E.TripState:
        if trip_id not in self.states:
            now = utcnow()
            st = E.TripState(trip_id=trip_id, trip_started_at=now, last_gps_at=now)
            row = self.db.trip(trip_id)
            if row:
                st.origin = row.get("origin") or st.origin
                st.destination = row.get("destination") or st.destination
                status = row.get("status") or "ACTIVE"
                if status == "ENDED":
                    st.trip_status, st.status = E.ENDED, E.ENDED_ST
                elif status == "PLANNED":
                    st.trip_status, st.status, st.trip_started_at = E.PLANNED, E.PLANNED_ST, None
            self.states[trip_id] = st
        return self.states[trip_id]

    def feed(self, trip_id: str, event: Any, now: Optional[datetime] = None) -> List[Any]:
        now = now or utcnow()
        state = self.state(trip_id)
        new_state, actions = E.decide(state, event, now)
        self.states[trip_id] = new_state
        self.apply_actions(trip_id, actions, now)
        if not actions and isinstance(event, E.TruckUpdate):
            return actions      # routine truck ticks stay off the console
        self.emit("engine", "%s -> %d action(s); status=%s trip=%s" % (
            type(event).__name__, len(actions), new_state.status, new_state.trip_status),
            event=_jsonable(event), status=new_state.status, trip_id=trip_id, trip_status=new_state.trip_status,
            next_call=self.next_call(trip_id))
        return actions

    def sim_for(self, trip_id: str) -> TruckSim:
        sim = self.sims.get(trip_id)
        if sim is None:
            row = self.db.trip(trip_id)
            now = utcnow()
            if row and canonical_town(row.get("origin")) and canonical_town(row.get("destination")):
                started = None
                if (row.get("status") or "ACTIVE") != "PLANNED" and row.get("started_at"):
                    started = datetime.fromisoformat(row["started_at"])
                sim = TruckSim.for_trip(trip_id, row["origin"], row["destination"], started, now=now)
            else:
                sim = TruckSim(trip_id=trip_id)
            self.sims[trip_id] = sim
        return sim

    def truck_update(self, trip_id: str, now: datetime) -> E.TruckUpdate:
        sim = self.sim_for(trip_id)
        sim.tick(now)
        return E.TruckUpdate(**sim.update_dict(now))

    def scaled(self, after_s: int) -> float:
        speed = self.settings.demo_speed if self.settings.virtual else 1.0
        return after_s / max(0.1, speed)

    def apply_actions(self, trip_id: str, actions: List[Any], now: datetime) -> None:
        for a in actions:
            if isinstance(a, E.LogEvent):
                self.emit("decision", a.text)
            elif isinstance(a, E.ConsoleFlag):
                self.emit("flag", a.name, flag=a.name)
            elif isinstance(a, E.ScheduleTimer):
                fire_at = now + timedelta(seconds=self.scaled(a.after_s))
                self.timers.schedule(a.kind, trip_id, fire_at)
                self.emit("timer", "scheduled %s in %ds (fires %s)" % (a.kind, int(self.scaled(a.after_s)),
                                                                        ist(fire_at).strftime("%H:%M:%S")),
                          timer=a.kind, trip_id=trip_id, fires_at=hhmm(fire_at))
            elif isinstance(a, E.CancelTimer):
                self.timers.cancel(a.kind, trip_id)
                self.emit("timer", "cancelled %s" % a.kind, timer=a.kind, trip_id=trip_id)
            elif isinstance(a, E.PlaceCall):
                self.place_driver_call(trip_id, a, now)
            elif isinstance(a, E.AlertContact):
                self.place_alert_call(trip_id, a, now)

    def driver_for_trip(self, trip_id: str) -> Dict[str, Any]:
        trip = self.db.trip(trip_id)
        drv = self.db.driver(trip["driver_id"]) if trip else None
        return drv or {"id": "unknown", "name": "Ustaad", "phone": "", "registered": 0}

    # --- agent variables (TRIP_FLOW section 4) -------------------------------------
    def agent_variables(self, trip_id: str, reason: str, now: datetime) -> Dict[str, str]:
        """Variables for a call on a trip: the trip's origin, destination, start, hours driven and meal."""
        drv = self.driver_for_trip(trip_id)
        st = self.state(trip_id)
        contacts = self.db.contacts_for(drv["id"])
        started = st.trip_started_at
        hours = int((now - started).total_seconds() // 3600) if started else 0
        return {
            "driver_name": st.driver_name or drv["name"].split(" ")[0],
            "alert_contact_name": contacts.get("primary", {}).get("name", "ghar"),
            "origin": st.origin,
            "destination": st.destination,
            "trip_started_at": spoken_time(started) if started else "",
            "hours_driven": hindi_hours(hours) if started else "",
            "meal": st.last_meal or E.meal_window(now),
            "ask_meal": "yes" if st.last_ask_meal else "no",
            "first_call_of_trip": "yes" if st.calls_this_trip <= 1 else "no",
            "call_reason": reason,
            "trip_id": trip_id,
        }

    def plain_variables(self, drv: Optional[Dict[str, Any]], reason: str, now: datetime) -> Dict[str, str]:
        """T9: a call with no active trip is answered without trip logic."""
        name = drv["name"].split(" ")[0] if drv else "Ustaad"
        contacts = self.db.contacts_for(drv["id"]) if drv else {}
        return {
            "driver_name": name, "alert_contact_name": contacts.get("primary", {}).get("name", ""),
            "origin": "", "destination": "", "trip_started_at": "", "hours_driven": "",
            "meal": E.meal_window(now), "ask_meal": "no", "first_call_of_trip": "no",
            "call_reason": reason, "trip_id": "",
        }

    def place_driver_call(self, trip_id: str, a: E.PlaceCall, now: datetime) -> None:
        drv = self.driver_for_trip(trip_id)
        st = self.state(trip_id)
        variables = self.agent_variables(trip_id, a.reason, now)
        first_line = initial_bot_message(a.reason, variables)
        if self.settings.virtual:
            self.emit("call", "virtual: would place %s to driver %s in %ds (no call placed); opener: %s" % (
                a.reason, mask_phone(drv["phone"]), a.delay_s, first_line),
                reason=a.reason, virtual=True, trip_id=trip_id, first_line=first_line,
                variables={k: v for k, v in variables.items() if k != "trip_id"})
            self.db.record_call(trip_id, "virtual-%d" % st.calls_placed, a.reason, "khalasi", now)
            return
        outcome = self.client.place_call(drv["phone"], a.reason, variables, is_alert=False, driver_key=drv["id"],
                                         first_line=first_line)
        self.db.record_call(trip_id, outcome.attempt_id, a.reason, "khalasi", now)
        self.emit("call", "%s %s -> %s%s" % ("placed" if outcome.placed else "blocked", a.reason,
                                              outcome.masked_number,
                                              "" if outcome.placed else " (%s)" % outcome.blocked_reason),
                  reason=a.reason, placed=outcome.placed, trip_id=trip_id, first_line=first_line)

    def place_plain_callback(self, drv: Dict[str, Any], now: datetime) -> None:
        """R16 with no active trip (T9): call back, no trip logic."""
        variables = self.plain_variables(drv, "callback", now)
        if self.settings.virtual:
            self.emit("call", "virtual: would call back %s (no active trip; no call placed)" % mask_phone(drv["phone"]),
                      reason="callback", virtual=True, no_active_trip=True)
            return
        outcome = self.client.place_call(drv["phone"], "callback", variables, is_alert=False, driver_key=drv["id"])
        self.emit("call", "%s callback -> %s (no active trip)" % ("placed" if outcome.placed else "blocked",
                                                                  outcome.masked_number), no_active_trip=True)

    def place_alert_call(self, trip_id: str, a: E.AlertContact, now: datetime) -> None:
        drv = self.driver_for_trip(trip_id)
        st = self.state(trip_id)
        sim = self.sim_for(trip_id)
        contacts = self.db.contacts_for(drv["id"])
        contact = contacts.get(a.step) or {"name": a.step, "phone": self.settings.fleet_desk_phone}
        token = self.active_alert_token.get(trip_id)
        if token is None or (self.db.alert(token) or {}).get("resolved"):
            token = secrets.token_urlsafe(16)
            self.active_alert_token[trip_id] = token
            self.db.create_alert(token, trip_id, a.step, a.reason, now, sim.location_text(),
                                 ist(st.last_gps_at or now).strftime("%H:%M"), E.effective_moving(st, now))
        else:
            self.db.update_alert_step(trip_id, a.step)
        link = (self.settings.public_base_url.rstrip("/") or "") + "/a/" + token
        variables = {
            "contact_name": contact["name"], "driver_name": st.driver_name, "alert_reason": a.reason,
            "last_location": sim.location_text(),
            "last_seen_time": ist(st.last_gps_at or now).strftime("%H:%M"),
            "is_fleet_desk": "yes" if a.step == "fleet_desk" else "no", "trip_id": trip_id, "alert_step": a.step,
        }
        self.emit("alert", "alert chain step %s (%s); alert page %s" % (a.step, a.reason, link),
                  step=a.step, reason=a.reason, link=link, token=token, trip_id=trip_id)
        if self.settings.virtual:
            self.emit("call", "virtual: would ring %s (%s) with Khalasi Alert; no call placed" % (
                contact["name"], mask_phone(contact.get("phone"))), virtual=True)
            return
        outcome = self.client.place_call(contact.get("phone", ""), "alert", variables, is_alert=True, driver_key=drv["id"])
        self.db.record_call(trip_id, outcome.attempt_id, "alert_" + a.step, "alert", now)
        self.emit("call", "%s alert -> %s" % ("placed" if outcome.placed else "blocked (%s)" % outcome.blocked_reason,
                                              outcome.masked_number))
        # SMS of the alert link: stub (no provider configured); link is shown on the console instead.

    # --- trips (T1, T2, T8) ----------------------------------------------------------
    def create_trip(self, drv: Dict[str, Any], origin: str, destination: str, planned: datetime, now: datetime,
                    vehicle_number: Optional[str], co_driver_name: Optional[str], co_driver_phone: Optional[str],
                    start_now: bool) -> Dict[str, Any]:
        trip_id = "trip-" + secrets.token_hex(4)
        tp = route_plan(origin, destination, planned)
        self.db.create_trip(trip_id, drv["id"], origin, destination, planned, now, vehicle_number, co_driver_name,
                            co_driver_phone, status="PLANNED")
        self.states[trip_id] = E.TripState(trip_id=trip_id, driver_name=drv["name"].split(" ")[0],
                                           trip_started_at=None, moving=False, last_gps_at=now)
        self.feed(trip_id, E.TripCreated(origin, destination, planned, dark_offsets(tp), tp["eta_min"]), now)
        self.emit("trip", "trip %s set up: %s -> %s for %s, driver %s%s" % (
            trip_id, origin, destination, hhmm(planned), drv["name"],
            (", co-driver %s %s" % (co_driver_name, mask_phone(co_driver_phone))) if co_driver_name else ""),
            trip_id=trip_id, trip_status="PLANNED")
        if start_now:
            self.start_trip(trip_id, now)
        else:
            self.emit_trip(trip_id, "planned for %s" % hhmm(planned))
        return self.trip_response(trip_id)

    def start_trip(self, trip_id: str, now: datetime) -> Dict[str, Any]:
        row = self.db.trip(trip_id)
        if row is None:
            raise HTTPException(status_code=404, detail="unknown trip")
        if (row.get("status") or "ACTIVE") != "PLANNED":
            raise HTTPException(status_code=409, detail="trip is %s, only a PLANNED trip can start" % row.get("status"))
        self.db.start_trip(trip_id, now)
        self.sims[trip_id] = TruckSim.for_trip(trip_id, row["origin"], row["destination"], now, now=now)
        self.feed(trip_id, E.TripStarted(started_at=now), now)
        self.arm_tick(trip_id, now)
        self.emit_trip(trip_id, "started at %s" % hhmm(now))
        return self.trip_response(trip_id)

    def end_trip(self, trip_id: str, now: datetime, by: str = "admin") -> Dict[str, Any]:
        row = self.db.trip(trip_id)
        if row is None:
            raise HTTPException(status_code=404, detail="unknown trip")
        if (row.get("status") or "ACTIVE") == "ENDED":
            raise HTTPException(status_code=409, detail="trip already ended")
        self.feed(trip_id, E.TripEnded(by=by), now)
        self.timers.cancel_all(trip_id)      # T8 belt and braces: the engine cancelled each timer it knew about
        self.db.end_trip(trip_id, now)
        self.emit_trip(trip_id, "ended by %s" % by)
        return self.trip_response(trip_id)

    def sync_trip_end(self, trip_id: str) -> None:
        """T8 by arrival: the engine ended the trip from a truck update; mirror it in the DB."""
        st = self.states.get(trip_id)
        row = self.db.trip(trip_id)
        if st and row and st.trip_status == E.ENDED and (row.get("status") or "ACTIVE") != "ENDED":
            self.timers.cancel_all(trip_id)
            self.db.end_trip(trip_id, st.ended_at or utcnow())
            self.emit_trip(trip_id, "ended on arrival")

    def trip_response(self, trip_id: str) -> Dict[str, Any]:
        row = self.db.trip(trip_id)
        if row is None:
            raise HTTPException(status_code=404, detail="unknown trip")
        view = Database.trip_view(row)
        st = self.states.get(trip_id)
        plan_start = (st.trip_started_at if st and st.trip_started_at else None) or datetime.fromisoformat(
            row.get("planned_start") or row["started_at"])
        try:
            tp = route_plan(row["origin"], row["destination"], plan_start)
        except ValueError:
            tp = {"origin": row["origin"], "destination": row["destination"], "distance_km": None, "eta_min": None,
                  "safe_stops": [], "dark_stretches": [], "demo": True}
        first_at = st.first_call_at if st else None
        tp["first_call_at"] = hhmm(first_at)
        tp["first_call_at_iso"] = iso_ist(first_at)
        tp["first_call_reason"] = st.first_call_reason if st else None
        drv = self.db.driver(row["driver_id"]) or {}
        view.update({
            "driver_name": drv.get("name"), "plan": tp,
            "first_call_at": tp["first_call_at"], "first_call_at_iso": tp["first_call_at_iso"],
            "first_call_reason": tp["first_call_reason"],
            "first_call_done": bool(st.first_call_done) if st else None,
            "driver_status": st.status if st else view["status"].lower(),
            "next_call": self.next_call(trip_id),
            "last_rest_ended_at": hhmm(st.last_rest_ended_at) if st and st.last_rest_ended_at else None,
            "demo": self.admin_open,
        })
        return view

    async def on_timer_fire(self, kind: str, trip_id: str) -> None:
        now = utcnow()
        if kind == T_PURGE:
            result = purge_old_records(self.db, now)
            self.emit("system", "R17 purge: %s" % result)
            self.timers.schedule(T_PURGE, "system", self.next_purge_time(now))
            return
        st = self.state(trip_id)
        if kind == T_TICK:
            if st.trip_status == E.ACTIVE:
                self.feed(trip_id, self.truck_update(trip_id, now), now)
                self.sync_trip_end(trip_id)
                if self.state(trip_id).trip_status == E.ACTIVE:
                    self.arm_tick(trip_id, now)
            return
        self.emit("timer", "fired %s" % kind, timer=kind, trip_id=trip_id)
        if st.trip_status == E.ENDED:
            self.emit("decision", "engine: T8 timer %s ignored, trip ended" % kind)
            return
        # before any scheduled call, re-check the truck
        self.feed(trip_id, self.truck_update(trip_id, now), now)
        self.sync_trip_end(trip_id)
        self.feed(trip_id, E.Timer(kind), now)
        self.emit_trip(trip_id, "after %s" % kind)


def _jsonable(obj: Any) -> Any:
    try:
        return json.loads(json.dumps(asdict(obj), default=str))
    except Exception:
        return str(obj)


runtime = Runtime()


@asynccontextmanager
async def lifespan(app: FastAPI):
    runtime.bootstrap()
    runtime.scheduler.start()
    try:
        yield
    finally:
        await runtime.scheduler.stop()


app = FastAPI(title="Khalasi backend", lifespan=lifespan)


# --- auth -------------------------------------------------------------------------
def require_tool_secret(authorization: Optional[str] = Header(default=None)) -> None:
    secret = runtime.settings.tool_secret
    if not secret:
        return  # dev mode: TOOL_SECRET unset -> open (stubbed; set TOOL_SECRET for the demo)
    if not authorization or not authorization.startswith("Bearer ") or authorization[7:].strip() != secret:
        raise HTTPException(status_code=401, detail="bad or missing bearer token")


def require_admin(x_admin_password: Optional[str] = Header(default=None, alias="X-Admin-Password")) -> None:
    """ADMIN_PASSWORD protects /api/trips when set; when unset the endpoints are open and labelled demo."""
    password = runtime.settings.admin_password
    if not password:
        return
    if not x_admin_password or not secrets.compare_digest(x_admin_password.strip(), password):
        raise HTTPException(status_code=401, detail="bad or missing X-Admin-Password")


async def body_json(request: Request) -> Dict[str, Any]:
    try:
        data = await request.json()
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


# --- Sarvam API tools (fast, in-memory) ---------------------------------------------
@app.post("/tools/truck-status", dependencies=[Depends(require_tool_secret)])
async def truck_status(request: Request):
    body = await body_json(request)
    trip_id = str(body.get("trip_id") or DEMO_TRIP_ID)
    now = utcnow()
    status = runtime.sim_for(trip_id).truck_status(trip_id, now)
    st = runtime.state(trip_id)
    if st.last_rest_ended_at:
        status["last_rest_ended_at"] = ist(st.last_rest_ended_at).strftime("%H:%M")
        status["minutes_since_last_rest"] = int(E.minutes_since_last_rest(st, now) or 0)
    if st.trip_started_at:
        status["trip_started_at"] = ist(st.trip_started_at).strftime("%H:%M")
    status["trip_status"] = st.trip_status
    runtime.emit("tool", "truck_status -> moving=%s stopped_at=%s near %s" % (
        status["moving"], status["stopped_at"], status["nearest_town"]), trip_id=trip_id)
    return status


@app.post("/tools/log-status", dependencies=[Depends(require_tool_secret)])
async def log_status(request: Request):
    body = await body_json(request)
    trip_id = str(body.get("trip_id") or DEMO_TRIP_ID)
    state = str(body.get("state") or "")
    if state not in ("parked_resting", "driving_alert"):
        raise HTTPException(status_code=422, detail="state must be parked_resting or driving_alert")
    now = utcnow()
    runtime.db.record_log_status(trip_id, state, now)
    runtime.emit("tool", "log_status %s" % state, state=state, trip_id=trip_id)
    return {"ok": True}


@app.post("/tools/report-signal", dependencies=[Depends(require_tool_secret)])
async def report_signal(request: Request):
    body = await body_json(request)
    trip_id = str(body.get("trip_id") or DEMO_TRIP_ID)
    type_ = str(body.get("type") or "").strip().lower()
    detail = str(body.get("detail") or "")
    if type_ not in SIGNAL_TYPES:
        raise HTTPException(status_code=422, detail="unknown signal type; one of %s" % ", ".join(SIGNAL_TYPES))
    if type_ == "meal":
        detail = detail.strip().lower().replace(" ", "_").replace("-", "_")
        if detail not in C.MEAL_ANSWERS:
            runtime.emit("tool", "meal detail %r not in %s; recorded as unknown" % (detail, C.MEAL_ANSWERS))
    now = utcnow()
    runtime.db.record_signal(trip_id, type_, detail, now)
    registered = None
    if type_ == "driver_swap":
        registered = runtime.db.driver_by_name(detail) is not None
    runtime.emit("signal", type_ if type_ == "care" else "%s %s" % (type_, detail), type=type_,
                 detail="" if type_ == "care" else detail, trip_id=trip_id)
    runtime.feed(trip_id, E.Signal(type_, detail, registered=registered), now)
    return {"ok": True}


# --- hooks and webhooks ---------------------------------------------------------------
@app.post("/hooks/on-start")
async def on_start(request: Request):
    body = await body_json(request)
    caller = str(body.get("caller_number") or body.get("from") or body.get("user_phone_number")
                 or body.get("phone") or "")
    drv = runtime.db.driver_by_phone(caller) if caller else None
    now = utcnow()
    if drv is None:
        runtime.emit("call", "inbound from unregistered caller %s" % mask_phone(caller), unregistered=True)
        runtime.emit("flag", "unregistered_caller", flag="unregistered_caller")
        return runtime.plain_variables(None, "inbound", now)
    trip = runtime.db.active_trip_for_driver(drv["id"])
    if trip is None:
        # T9: answered without trip logic
        runtime.emit("call", "inbound from %s: No active trip" % drv["name"].split(" ")[0], no_active_trip=True)
        runtime.emit("flag", "no_active_trip", flag="no_active_trip")
        return runtime.plain_variables(drv, "inbound", now)
    trip_id = trip["id"]
    runtime.feed(trip_id, E.CallStarted("inbound"), now)
    return runtime.agent_variables(trip_id, "inbound", now)


def _caller_from_payload(payload: Dict[str, Any]) -> str:
    uc = payload.get("user_config") if isinstance(payload.get("user_config"), dict) else {}
    for key in ("user_phone_number", "caller_number", "from", "phone"):
        val = payload.get(key) or uc.get(key)
        if val:
            return str(val)
    return ""


@app.post("/webhooks/sarvam")
async def sarvam_webhook(
    request: Request,
    sarvam_signature: Optional[str] = Header(default=None, alias="Sarvam-Signature"),
    sarvam_timestamp: Optional[str] = Header(default=None, alias="Sarvam-Timestamp"),
):
    raw = await request.body()
    if not verify_signature(runtime.settings.sarvam_webhook_secret, raw, sarvam_signature, sarvam_timestamp):
        raise HTTPException(status_code=401, detail="bad signature")
    try:
        payload = json.loads(raw.decode("utf-8") or "{}")
    except Exception:
        raise HTTPException(status_code=400, detail="invalid json")
    now = utcnow()
    parsed = parse_webhook(payload)
    runtime.db.store_webhook(parsed.attempt_id, payload, now)
    call = runtime.db.call_by_attempt(parsed.attempt_id) if parsed.attempt_id else None
    trip_id = parsed.trip_id or (call or {}).get("trip_id")
    if not trip_id:
        caller = _caller_from_payload(payload)
        drv = runtime.db.driver_by_phone(caller) if caller else None
        active = runtime.db.active_trip_for_driver(drv["id"]) if drv else None
        trip_id = active["id"] if active else DEMO_TRIP_ID
    reason = parsed.call_reason or (call or {}).get("reason")
    if parsed.transcript:
        runtime.db.store_transcript(trip_id, parsed.attempt_id, parsed.transcript, now)
    runtime.db.close_call(parsed.attempt_id, trip_id, parsed.status, now)
    # end time: the payload's end_datetime (ISO 8601 UTC); webhook arrival only as a fallback
    ended_at = parsed.end_datetime or now
    ls = runtime.db.last_log_status(trip_id)
    log_state, log_at = None, None
    if ls and ls.get("log_status_at"):
        log_at = datetime.fromisoformat(ls["log_status_at"])
        log_state = ls["log_status"]
    alert_step = parsed.metadata.get("alert_step") or None
    if parsed.metadata.get("kind") != "alert":
        alert_step = None
    ev = E.CallResult(status=parsed.status, end_state=log_state, ended_on_nudges=parsed.ended_on_nudges,
                      log_status_at=log_at, ended_at=ended_at, reason=reason, call_end_state=parsed.call_end_state,
                      alert_step=alert_step)
    runtime.emit("call", "webhook: %s%s" % (parsed.status, " (ends in nudges)" if parsed.ended_on_nudges else ""),
                 status=parsed.status, transcript=parsed.transcript, call_end_state=parsed.call_end_state, trip_id=trip_id)
    if runtime.state(trip_id).trip_status != E.ENDED:
        runtime.feed(trip_id, runtime.truck_update(trip_id, now), now)
        runtime.sync_trip_end(trip_id)
    runtime.feed(trip_id, ev, now)
    runtime.emit_trip(trip_id, "after call result")
    return {"ok": True}


@app.post("/webhooks/missed-call")
async def missed_call(request: Request):
    body = await body_json(request)
    caller = str(body.get("caller_number") or body.get("from") or body.get("phone") or "")
    drv = runtime.db.driver_by_phone(caller) if caller else None
    now = utcnow()
    runtime.emit("call", "missed call from %s" % mask_phone(caller))
    if drv is None:
        runtime.feed(DEMO_TRIP_ID, E.MissedCall(registered=False), now)
        return {"ok": True}
    trip = runtime.db.active_trip_for_driver(drv["id"])
    if trip is None:
        # T9: works any time; with no active trip, call back without trip logic
        runtime.emit("call", "missed call from %s: No active trip" % drv["name"].split(" ")[0], no_active_trip=True)
        runtime.emit("flag", "no_active_trip", flag="no_active_trip")
        runtime.place_plain_callback(drv, now)
        return {"ok": True, "no_active_trip": True}
    runtime.feed(trip["id"], E.MissedCall(registered=True), now)
    return {"ok": True}


# --- trips API (TRIP_FLOW section 2) -----------------------------------------------------
@app.get("/api/drivers", dependencies=[Depends(require_admin)])
async def list_drivers():
    rows = runtime.db.conn.execute("SELECT id, name, language, registered FROM drivers WHERE registered = 1").fetchall()
    return {"drivers": [dict(r) for r in rows], "demo": runtime.admin_open}


@app.post("/api/trips", dependencies=[Depends(require_admin)], status_code=201)
async def create_trip(request: Request):
    body = await body_json(request)
    driver_id = str(body.get("driver_id") or "")
    drv = runtime.db.driver(driver_id) if driver_id else None
    if drv is None and body.get("driver_phone"):
        drv = runtime.db.driver_by_phone(str(body["driver_phone"]))
    if drv is None or not drv.get("registered"):
        raise HTTPException(status_code=422, detail="driver must be a registered driver (driver_id)")
    origin = canonical_town(str(body.get("origin") or body.get("from") or ""))
    destination = canonical_town(str(body.get("destination") or body.get("to") or ""))
    if origin is None or destination is None:
        raise HTTPException(status_code=422, detail="From and To must be route towns: %s" % ", ".join(ROUTE_TOWNS))
    if (town_km(origin) or 0.0) >= (town_km(destination) or 0.0):
        raise HTTPException(status_code=422, detail="From must come before To on the route (%s)" % " > ".join(ROUTE_TOWNS))
    now = utcnow()
    start_raw = str(body.get("start") or "now")
    start_now = start_raw.strip().lower() in ("", "now")
    planned = parse_start(start_raw, now)
    vehicle = (str(body.get("vehicle_number") or "").strip()[:20]) or None
    co_name = (str(body.get("co_driver_name") or "").strip()[:60]) or None
    co_phone = (str(body.get("co_driver_phone") or "").strip()[:20]) or None
    resp = runtime.create_trip(drv, origin, destination, planned, now, vehicle, co_name, co_phone, start_now)
    return JSONResponse(status_code=201, content=resp)


@app.get("/api/trips", dependencies=[Depends(require_admin)])
async def list_trips(status: Optional[str] = None):
    rows = runtime.db.trips(status=status.upper() if status else None)
    return {"trips": [runtime.trip_response(r["id"]) for r in rows], "route_towns": list(ROUTE_TOWNS),
            "demo": runtime.admin_open}


@app.get("/api/trips/{trip_id}", dependencies=[Depends(require_admin)])
async def get_trip(trip_id: str):
    return runtime.trip_response(trip_id)


@app.post("/api/trips/{trip_id}/start", dependencies=[Depends(require_admin)])
async def start_trip(trip_id: str):
    return runtime.start_trip(trip_id, utcnow())


@app.post("/api/trips/{trip_id}/end", dependencies=[Depends(require_admin)])
async def end_trip(trip_id: str):
    return runtime.end_trip(trip_id, utcnow(), by="admin")


# --- console stream ---------------------------------------------------------------------
@app.get("/stream/console")
async def stream_console():
    q: asyncio.Queue = asyncio.Queue(maxsize=1000)
    runtime.subscribers.append(q)

    async def gen():
        try:
            for ev in runtime.events[-50:]:
                yield "data: %s\n\n" % json.dumps(ev, default=str)
            while True:
                try:
                    ev = await asyncio.wait_for(q.get(), timeout=15.0)
                    yield "data: %s\n\n" % json.dumps(ev, default=str)
                except asyncio.TimeoutError:
                    yield ": keepalive\n\n"
        finally:
            if q in runtime.subscribers:
                runtime.subscribers.remove(q)

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/state")
async def state_view():
    return {tid: dict(_jsonable(st), next_call=runtime.next_call(tid)) for tid, st in runtime.states.items()}


# --- alert page -----------------------------------------------------------------------
HEADLINES = {
    "not_answering": ("{d} ji dhai minute se jawab nahi de rahe", "{d} hasn't answered for 2½ minutes"),
    "unreachable": ("{d} ji ka phone nahi lag raha.", "{d}'s phone is unreachable."),
    "no_network": ("{d} ji ka phone nahi lag raha. Shayad network nahi hai.",
                   "{d}'s phone is unreachable. He may be in a no-network stretch."),
}


@app.get("/a/{token}")
async def alert_page(token: str):
    row = runtime.db.alert(token)
    if not row:
        raise HTTPException(status_code=404, detail="unknown alert")
    if datetime.fromisoformat(row["expires_at"]) < utcnow():
        raise HTTPException(status_code=410, detail="alert link expired")
    st = runtime.state(row["trip_id"])
    hi, en = HEADLINES.get(row["reason"], HEADLINES["not_answering"])
    drv = runtime.driver_for_trip(row["trip_id"])
    return {
        "token": token, "driver_name": st.driver_name, "reason": row["reason"], "step": row["step"],
        "headline_hi": hi.format(d=st.driver_name), "headline_en": en.format(d=st.driver_name),
        "last_location": row["last_location"], "last_seen_time": row["last_seen_time"], "moving": bool(row["moving"]),
        "resolved": bool(row["resolved"]), "false_alarm": None if row["false_alarm"] is None else bool(row["false_alarm"]),
        "expires_at": row["expires_at"], "call_driver": "tel:" + (drv.get("phone") or ""), "call_112": "tel:112",
        "simulated": runtime.settings.virtual,
    }


@app.post("/a/{token}/safe")
async def alert_safe(token: str, request: Request):
    body = await body_json(request)
    row = runtime.db.alert(token)
    if not row:
        raise HTTPException(status_code=404, detail="unknown alert")
    false_alarm = bool(body.get("false_alarm", False))
    runtime.db.resolve_alert(token, false_alarm)
    runtime.feed(row["trip_id"], E.AlertResolved(false_alarm=false_alarm), utcnow())
    return {"ok": True}


# --- demo controls (virtual mode) --------------------------------------------------------
DEMO_TRUCK_MODES = {"moving": "moving", "stopped_dhaba": "stopped_dhaba", "stopped_highway": "stopped_highway",
                    "dhaba": "stopped_dhaba", "highway": "stopped_highway"}


@app.post("/demo/truck")
async def demo_truck(request: Request):
    body = await body_json(request)
    trip_id = str(body.get("trip_id") or DEMO_TRIP_ID)
    mode = DEMO_TRUCK_MODES.get(str(body.get("mode") or ""))
    if mode is None:
        raise HTTPException(status_code=422, detail="mode must be moving | stopped_dhaba | stopped_highway")
    now = utcnow()
    sim = runtime.sim_for(trip_id)
    sim.set_mode(mode, now)
    if body.get("gps_age_s") is not None:
        sim.set_gps_age(int(body["gps_age_s"]))
    runtime.emit("truck", "truck -> %s" % mode, mode=mode, trip_id=trip_id)
    runtime.feed(trip_id, runtime.truck_update(trip_id, now), now)
    runtime.sync_trip_end(trip_id)
    return {"ok": True, "truck": sim.truck_status(trip_id, now), "trip_status": runtime.state(trip_id).trip_status}


@app.post("/demo/event")
async def demo_event(request: Request):
    body = await body_json(request)
    kind = str(body.get("kind") or "")
    trip_id = str(body.get("trip_id") or DEMO_TRIP_ID)
    now = utcnow()
    st = runtime.state(trip_id)
    reason = st.active_call_reason or "check_in"
    runtime.feed(trip_id, runtime.truck_update(trip_id, now), now)
    if kind == "silence":
        ev: Any = E.CallResult("connected", ended_on_nudges=True, ended_at=now, reason=reason)
    elif kind == "no_answer":
        ev = E.CallResult("no_answer", reason=reason)
    elif kind == "unreachable":
        ev = E.CallResult("failed", reason=reason)
    elif kind == "dark_stretch":
        runtime.sim_for(trip_id).force_dark_stretch(15, 40)
        ev = runtime.truck_update(trip_id, now)
    elif kind == "chup":
        runtime.feed(trip_id, E.Signal("quiet_requested"), now)
        ev = E.CallResult("connected", end_state="driving_alert", log_status_at=now, ended_at=now, reason=reason)
    elif kind in ("driving_alert", "parked_resting"):
        ev = E.CallResult("connected", end_state=kind, log_status_at=now, ended_at=now, reason=reason)
    elif kind == "alert_no_answer":
        ev = E.CallResult("no_answer", alert_step=st.alert_step or "primary")
    elif kind == "resolved":
        ev = E.AlertResolved(false_alarm=bool(body.get("false_alarm", False)))
    else:
        raise HTTPException(status_code=422, detail="kind must be silence | no_answer | unreachable | dark_stretch | chup"
                                                    " | driving_alert | parked_resting | alert_no_answer | resolved")
    runtime.emit("demo", "demo event %s" % kind, event_kind=kind, trip_id=trip_id)
    actions = runtime.feed(trip_id, ev, now)
    runtime.emit_trip(trip_id, "after demo event %s" % kind)
    return {"ok": True, "actions": [_jsonable(a) for a in actions], "status": runtime.state(trip_id).status,
            "trip_status": runtime.state(trip_id).trip_status, "next_call": runtime.next_call(trip_id)}


@app.post("/demo/fire-timer")
async def demo_fire_timer(request: Request):
    """"Skip to first call" for the backend demo: fire a pending timer now (virtual mode only)."""
    if not runtime.settings.virtual:
        raise HTTPException(status_code=409, detail="only in virtual mode")
    body = await body_json(request)
    trip_id = str(body.get("trip_id") or DEMO_TRIP_ID)
    kind = str(body.get("kind") or E.T_FIRST_CALL)
    pending = [t for t in runtime.timers.pending_for(trip_id) if t.kind == kind]
    if not pending:
        raise HTTPException(status_code=404, detail="no pending %s timer for %s" % (kind, trip_id))
    runtime.timers.mark_fired(pending[0].id)
    await runtime.on_timer_fire(kind, trip_id)
    st = runtime.state(trip_id)
    return {"ok": True, "status": st.status, "trip_status": st.trip_status, "next_call": runtime.next_call(trip_id),
            "events": runtime.events[-8:]}


@app.get("/health")
async def health():
    return {"ok": True, "mode": runtime.settings.demo_mode, "calls_enabled": runtime.settings.calls_enabled,
            "pending_timers": len(runtime.timers.load_pending()),
            "active_trips": len(runtime.db.trips(status="ACTIVE")), "admin": "open" if runtime.admin_open else "password"}
