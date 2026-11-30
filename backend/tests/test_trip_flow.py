"""docs/TRIP_FLOW.md section 3: tests 1-14 against the pure engine (fixed IST clocks), plus the
engine-purity check, the spoken-Hindi helpers and the /api/trips endpoints on an in-memory runtime.
Fully offline: no network, no real clocks in the engine tests, no calls."""
from __future__ import annotations

import ast
import os
from datetime import datetime, timedelta
from typing import List, Optional

import pytest

from app import config as C
from app import main as M
from app.config import Settings
from app.engine import (
    ACTIVE, ENDED, PLANNED, FIRST_CALL, CHECK_IN, SILENCE_CALLBACK, PROMISED_STOP_FOLLOWUP, PRIMARY, NOT_ANSWERING,
    T_FIRST_CALL, T_CHECK_IN, T_SILENCE_RETRY, T_PROMISED_STOP, T_QUIET_RETURN,
    AlertContact, CallResult, CallStarted, CancelTimer, PlaceCall, ScheduleTimer, Signal, Timer,
    TripCreated, TripEnded, TripStarted, TripState, TruckUpdate,
    decide, first_call_time, meal_window, minutes_since_last_rest, parse_rest_confirmed, rest_due,
)
from app.sarvam import hindi_hours, initial_bot_message, meal_question, spoken_time
from app.seed import DEMO_DRIVER_ID, DEMO_TRIP_ID

IST = C.IST
HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(os.path.dirname(HERE), "app")


def at(hh: int, mm: int = 0, ss: int = 0, day: int = 23) -> datetime:
    """IST clock on the demo night: the trip starts on 22 Nov, past midnight is the 23rd."""
    return datetime(2026, 11, day, hh, mm, ss, tzinfo=IST)


def calls(actions) -> List[PlaceCall]:
    return [a for a in actions if isinstance(a, PlaceCall)]


def alerts(actions) -> List[AlertContact]:
    return [a for a in actions if isinstance(a, AlertContact)]


def timers(actions, kind: Optional[str] = None) -> List[ScheduleTimer]:
    return [a for a in actions if isinstance(a, ScheduleTimer) and (kind is None or a.kind == kind)]


def cancels(actions) -> List[str]:
    return [a.kind for a in actions if isinstance(a, CancelTimer)]


def truck(moving: bool = True, stop_type: Optional[str] = None, name: Optional[str] = None,
          gps_age_s: int = 10, **kw) -> TruckUpdate:
    return TruckUpdate(moving=moving, stopped_at_type=stop_type, stopped_at_name=name, gps_age_s=gps_age_s, **kw)


def connected_ok(end_state: str, now: datetime, reason: str = FIRST_CALL) -> CallResult:
    return CallResult(status="connected", end_state=end_state, log_status_at=now - timedelta(seconds=5),
                      ended_at=now, reason=reason)


def started_trip(start: datetime, dark_offsets=(), eta_min: Optional[float] = None) -> TripState:
    """A fresh Nagpur -> Jhansi trip that the admin started at `start` (T2)."""
    st = TripState(trip_id="trip-t", driver_name="Raju", trip_started_at=None, moving=True, last_gps_at=start)
    st, _ = decide(st, TripCreated("Nagpur", "Jhansi", planned_start=start, dark_offsets=dark_offsets, eta_min=eta_min), start)
    st, _ = decide(st, TripStarted(started_at=start), start)
    assert st.trip_status == ACTIVE and T_FIRST_CALL in st.pending_timers
    return st


def first_call_placed(start: datetime = at(19, 0, day=22)) -> TripState:
    """Trip started at `start`, truck moving, first call just placed at its T3 time."""
    st = started_trip(start)
    st, _ = decide(st, truck(moving=True), st.first_call_at)
    st, a = decide(st, Timer(T_FIRST_CALL), st.first_call_at)
    assert calls(a) == [PlaceCall(FIRST_CALL, 0)]
    return st


# --- 1-5: the first-call time (T3) and the meal (T6) ------------------------------------------
def test_tf_01_start_1900_first_call_0000_5h_meal_dinner():
    start = at(19, 0, day=22)
    call_at, reason = first_call_time(start)
    assert call_at == at(0, 0) and reason == "5 hours after start"
    assert meal_window(call_at) == "dinner"
    st = started_trip(start)
    t = timers_for(st, start)
    assert st.first_call_at == at(0, 0) and st.first_call_reason == "5 hours after start"
    assert start + timedelta(seconds=t) == at(0, 0)
    st, a = decide(st, Timer(T_FIRST_CALL), at(0, 0))
    assert calls(a) == [PlaceCall(FIRST_CALL, 0)]
    assert st.last_meal == "dinner" and st.last_ask_meal is True and st.calls_this_trip == 1
    assert st.first_call_done is True


def timers_for(st: TripState, start: datetime) -> int:
    """after_s of the first-call timer, recomputed from the state (the helper consumed the actions)."""
    return int((st.first_call_at - start).total_seconds())


def test_tf_02_start_2100_first_call_0000_night_rule_3h():
    call_at, reason = first_call_time(at(21, 0, day=22))
    assert call_at == at(0, 0)
    assert reason.startswith("night rule")
    st = started_trip(at(21, 0, day=22))
    assert st.first_call_at == at(0, 0)


def test_tf_03_start_2230_first_call_0130_night_rule_meal_late_night():
    call_at, reason = first_call_time(at(22, 30, day=22))
    assert call_at == at(1, 30) and reason.startswith("night rule")
    assert meal_window(call_at) == "late_night"
    st = first_call_placed(at(22, 30, day=22))
    assert st.last_meal == "late_night" and st.last_ask_meal is True


def test_tf_04_start_0800_first_call_1300_meal_lunch():
    call_at, reason = first_call_time(at(8, 0, day=22))
    assert call_at == at(13, 0, day=22) and reason == "5 hours after start"
    assert meal_window(call_at) == "lunch"
    st = first_call_placed(at(8, 0, day=22))
    assert st.last_meal == "lunch"


def test_tf_05_no_network_2350_to_0030_start_1900_first_call_2330():
    # the stretch starts 290 min after a 19:00 start (23:50) and lasts 40 min (to 00:30)
    call_at, reason = first_call_time(at(19, 0, day=22), dark_offsets=((290, 40),))
    assert call_at == at(23, 30, day=22)
    assert "no-network" in reason and "23:50" in reason
    st = started_trip(at(19, 0, day=22), dark_offsets=((290, 40),))
    assert st.first_call_at == at(23, 30, day=22)
    # a stretch that does not cover 00:00 changes nothing
    assert first_call_time(at(19, 0, day=22), dark_offsets=((180, 25),))[0] == at(0, 0)


# --- 6-7: T4 at the first-call time -----------------------------------------------------------
def test_tf_06_first_call_time_while_parked_at_dhaba_calls_when_truck_moves_again():
    st = started_trip(at(19, 0, day=22))
    # parked at the dhaba from 23:50; the runtime ticks the truck every 2 min and re-checks it before any
    # scheduled call (R14: GPS older than 5 min would count as moving)
    for minute in (50, 54, 58):
        st, _ = decide(st, truck(moving=False, stop_type="dhaba", name="Sharma Dhaba (demo)"), at(23, minute, day=22))
    st, _ = decide(st, truck(moving=False, stop_type="dhaba", name="Sharma Dhaba (demo)"), at(0, 0))
    st, a = decide(st, Timer(T_FIRST_CALL), at(0, 0))
    assert calls(a) == [] and st.first_call_wait_move is True and st.first_call_done is False
    # still parked (truck ticks every few minutes): nothing
    for minute in (4, 8, 12, 16, 20):
        st, a = decide(st, truck(moving=False, stop_type="dhaba", name="Sharma Dhaba (demo)"), at(0, minute))
        assert calls(a) == []
    # the truck moves again: first call now
    st, a = decide(st, truck(moving=True), at(0, 24))
    assert calls(a) == [PlaceCall(FIRST_CALL, 0)]
    assert st.first_call_done is True and st.first_call_wait_move is False
    assert st.last_rest_ended_at == at(0, 24)   # 34 min at a known stop also reset the 5-hour clock


def test_tf_07_first_call_unanswered_while_moving_silence_callback_retry_family_alert_by_230():
    st = first_call_placed()
    t0 = at(0, 0)
    noans1 = t0 + timedelta(seconds=C.SIM_RING_TIME_S)                        # 0:25 ring, no answer
    st, a = decide(st, CallResult("no_answer", reason=FIRST_CALL), noans1)
    cb = calls(a)
    assert len(cb) == 1 and cb[0].reason == SILENCE_CALLBACK and cb[0].delay_s <= C.CALLBACK_DELAY_S
    placed = noans1 + timedelta(seconds=cb[0].delay_s)                         # 0:30
    noans2 = placed + timedelta(seconds=C.SIM_RING_TIME_S)                     # 0:55
    st, a = decide(st, CallResult("no_answer", reason=SILENCE_CALLBACK), noans2)
    retry = timers(a, T_SILENCE_RETRY)
    assert len(retry) == 1 and alerts(a) == []
    fire = noans2 + timedelta(seconds=retry[0].after_s)                        # 1:25
    st, a = decide(st, Timer(T_SILENCE_RETRY), fire)
    assert calls(a) == [PlaceCall(SILENCE_CALLBACK, 0)]
    noans3 = fire + timedelta(seconds=C.SIM_RING_TIME_S)                       # 1:50
    st, a = decide(st, CallResult("no_answer", reason=SILENCE_CALLBACK), noans3)
    assert alerts(a) == [AlertContact(PRIMARY, NOT_ANSWERING)]
    assert (noans3 - t0).total_seconds() <= C.FAMILY_ALERT_TARGET_S


# --- 8-9: answers on the first call (T5, R10) ---------------------------------------------------
def test_tf_08_meal_not_eaten_and_agrees_to_stop_promised_stop_followup_after_10_min():
    st = first_call_placed()
    st, a = decide(st, Signal("meal", "not_eaten"), at(0, 1))
    assert st.meal_answer == "not_eaten" and calls(a) == []
    st, a = decide(st, Signal("promised_stop", "Sharma Dhaba (demo)"), at(0, 2))
    t = timers(a, T_PROMISED_STOP)
    assert len(t) == 1 and t[0].after_s == C.PROMISE_CHECK_MIN * 60
    st, a = decide(st, connected_ok("driving_alert", at(0, 3)), at(0, 3))      # call ends, still driving
    st, _ = decide(st, truck(moving=True), at(0, 12))
    st, a = decide(st, Timer(T_PROMISED_STOP), at(0, 12))
    assert calls(a) == [PlaceCall(PROMISED_STOP_FOLLOWUP, 0)]


def test_tf_09_meal_ate_recently_next_call_in_45_min():
    st = first_call_placed()
    st, _ = decide(st, Signal("meal", "ate_recently"), at(0, 1))
    st, a = decide(st, connected_ok("driving_alert", at(0, 4)), at(0, 4))
    t = timers(a, T_CHECK_IN)
    assert len(t) == 1 and t[0].after_s == C.NEXT_CALL_AFTER_MEAL_MIN * 60
    assert st.meal_answer is None                      # the answer shaped one interval only
    # T5 without a meal answer: 30 min at night, 60 min by day (replaces R12)
    st2 = first_call_placed()
    st2, a = decide(st2, connected_ok("driving_alert", at(0, 4)), at(0, 4))
    assert timers(a, T_CHECK_IN)[0].after_s == C.NEXT_CALL_NIGHT_MIN * 60
    st3 = first_call_placed(at(8, 0, day=22))
    st3, a = decide(st3, connected_ok("driving_alert", at(13, 4, day=22)), at(13, 4, day=22))
    assert timers(a, T_CHECK_IN)[0].after_s == C.NEXT_CALL_DAY_MIN * 60
    # watch mode: a sleep sign makes it 15 min until a 30-min rest
    st4 = first_call_placed()
    st4, _ = decide(st4, Signal("sleep_sign", "yawning"), at(0, 2))
    st4, a = decide(st4, connected_ok("driving_alert", at(0, 4)), at(0, 4))
    assert st4.watch_mode is True and timers(a, T_CHECK_IN)[0].after_s == C.NEXT_CALL_WATCH_MIN * 60


# --- 10: T7 ----------------------------------------------------------------------------------
def test_tf_10_rest_confirmed_40_min_resets_clock_15_min_does_not():
    st = started_trip(at(19, 0, day=22))
    now = at(0, 0)
    assert rest_due(st, now)                                  # 5 h since 19:00
    st, a = decide(st, Signal("rest_confirmed", "40 min, 20 min ago"), now)
    assert st.last_rest_ended_at == now - timedelta(minutes=20)
    assert not rest_due(st, now) and int(minutes_since_last_rest(st, now)) == 20
    assert any("reset" in x.text for x in a if hasattr(x, "text"))
    st2 = started_trip(at(19, 0, day=22))
    st2, a = decide(st2, Signal("rest_confirmed", "15"), now)
    assert st2.last_rest_ended_at is None and rest_due(st2, now)
    assert parse_rest_confirmed("1 hour, 30 min ago") == (60, 30) and parse_rest_confirmed("") == (0, 0)


# --- 11: T6 asks once per window -----------------------------------------------------------------
def test_tf_11_each_meal_window_asks_once_second_call_at_0040_ask_meal_no():
    st = first_call_placed()                                  # 00:00, dinner window, ask_meal yes
    assert st.last_ask_meal is True and st.meal_windows_asked == ("dinner",)
    st, a = decide(st, connected_ok("driving_alert", at(0, 5)), at(0, 5))
    assert timers(a, T_CHECK_IN)
    st, _ = decide(st, truck(moving=True), at(0, 40))
    st, a = decide(st, Timer(T_CHECK_IN), at(0, 40))
    assert calls(a) == [PlaceCall(CHECK_IN, 0)]
    assert st.last_ask_meal is False and st.last_meal == "dinner"
    # the next window asks again
    st, _ = decide(st, connected_ok("driving_alert", at(0, 45), reason=CHECK_IN), at(0, 45))
    st, _ = decide(st, truck(moving=True), at(2, 0))
    st, a = decide(st, Timer(T_CHECK_IN), at(2, 0))
    assert calls(a) == [PlaceCall(CHECK_IN, 0)] and st.last_meal == "late_night" and st.last_ask_meal is True


# --- 12-13: T8 and T1/T9 -----------------------------------------------------------------------
def test_tf_12_trip_ended_every_timer_cancelled_nothing_fires():
    st = started_trip(at(19, 0, day=22))
    st, _ = decide(st, Signal("promised_stop", "Sharma Dhaba (demo)"), at(20, 0, day=22))
    st, _ = decide(st, Signal("quiet_requested"), at(20, 1, day=22))
    pending = set(st.pending_timers)
    assert pending == {T_FIRST_CALL, T_PROMISED_STOP, T_QUIET_RETURN}
    st, a = decide(st, TripEnded(by="admin"), at(20, 2, day=22))
    assert st.trip_status == ENDED and st.status == "ended"
    assert set(cancels(a)) == pending and st.pending_timers == ()
    assert calls(a) == [] and alerts(a) == []
    for ev in (Timer(T_FIRST_CALL), Timer(T_PROMISED_STOP), Timer(T_QUIET_RETURN), Timer(T_CHECK_IN),
               truck(moving=True), Signal("sleep_sign", "yawn"), CallStarted("inbound")):
        st, a = decide(st, ev, at(0, 0))
        assert calls(a) == [] and timers(a) == [] and alerts(a) == [], "%r after trip end" % (ev,)
    # arrival also ends the trip: within 2 km of the destination and parked 15+ min
    # (the runtime ticks the truck every 2 min, so the parked clock accumulates despite R14's 5-min GPS rule)
    st2 = started_trip(at(19, 0, day=22))
    parked = truck(moving=False, stop_type="lay_by", name="Jhansi (destination, demo)", km_to_destination=0.5)
    for minute in (0, 4, 8, 12, 14):
        st2, a = decide(st2, parked, at(7, minute))
        assert st2.trip_status == ACTIVE and cancels(a) == []
    st2, a = decide(st2, parked, at(7, 16))
    assert st2.trip_status == ENDED and T_FIRST_CALL in cancels(a) and st2.pending_timers == ()
    # 1 km out but only parked 10 min: still active
    st3 = started_trip(at(19, 0, day=22))
    for minute in (0, 4, 8, 10):
        st3, _ = decide(st3, parked, at(7, minute))
    assert st3.trip_status == ACTIVE


def test_tf_13_no_calls_for_planned_trip_inbound_call_still_works():
    st = TripState(trip_id="trip-p", driver_name="Raju", trip_started_at=None, moving=False, last_gps_at=at(18, 0, day=22))
    st, a = decide(st, TripCreated("Nagpur", "Jhansi", planned_start=at(19, 0, day=22)), at(18, 0, day=22))
    assert st.trip_status == PLANNED and st.status == "planned"
    assert calls(a) == [] and timers(a) == []
    assert st.first_call_at == at(0, 0)                       # the plan preview
    for ev in (truck(moving=True), Timer(T_CHECK_IN), Timer(T_FIRST_CALL)):
        st, a = decide(st, ev, at(18, 30, day=22))            # before the planned start
        assert calls(a) == [] and timers(a) == [], "%r on a PLANNED trip" % (ev,)
    assert st.trip_status == PLANNED
    # T9: he calls in; the call works and counts as the first call of the trip
    st, a = decide(st, CallStarted("inbound"), at(18, 40, day=22))
    assert st.in_call and st.status == "talking" and st.last_ask_meal is True and st.calls_this_trip == 1
    st, a = decide(st, connected_ok("driving_alert", at(18, 45, day=22), reason="inbound"), at(18, 45, day=22))
    assert timers(a, T_CHECK_IN) == []                        # T1: no scheduled calls before the trip starts
    # T2: the GPS shows the truck moving after the planned start
    st, a = decide(st, truck(moving=True), at(19, 5, day=22))
    assert st.trip_status == ACTIVE and st.trip_started_at == at(19, 5, day=22)
    # T3 from the real start: 00:05 by default, but midnight comes first (night rule), so 00:00
    assert timers(a, T_FIRST_CALL) and st.first_call_at == at(0, 0) and st.first_call_reason.startswith("night rule")


def test_tf_14_night_first_call_h_5_turns_the_night_rule_off(monkeypatch):
    monkeypatch.setattr(C, "NIGHT_FIRST_CALL_H", 5)
    call_at, reason = first_call_time(at(21, 0, day=22))
    assert call_at == at(2, 0) and reason == "5 hours after start"
    st = started_trip(at(21, 0, day=22))
    assert st.first_call_at == at(2, 0)


# --- engine purity, Hindi helpers ------------------------------------------------------------------
def test_engine_stays_pure_no_io_imports():
    with open(os.path.join(APP, "engine.py"), encoding="utf-8") as fh:
        tree = ast.parse(fh.read())
    modules = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            modules.update(a.name for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            modules.add("." * node.level + (node.module or ""))
    allowed = {"__future__", "re", "dataclasses", "datetime", "typing", "."}
    assert modules <= allowed, "engine.py imports %s" % sorted(modules - allowed)
    for forbidden in ("os", "sys", "time", "random", "socket", "sqlite3", "httpx", "asyncio", "json", "logging"):
        assert forbidden not in modules
    called = {n.func.id for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name)}
    assert not ({"open", "print", "input", "exec", "eval"} & called)


def test_hindi_hours_and_spoken_time_helpers():
    words = ["ek", "do", "teen", "chaar", "paanch", "chhah", "saat", "aath", "nau", "das", "gyarah", "baarah"]
    assert [hindi_hours(n) for n in range(1, 13)] == words
    assert hindi_hours(0) == "ek se kam" and hindi_hours(13) == "13"
    assert spoken_time(at(19, 0, day=22)) == "shaam 7 baje"
    assert spoken_time(at(0, 10)) == "raat ke 12:10"
    assert spoken_time(at(8, 0, day=22)) == "subah 8 baje"
    assert spoken_time(at(13, 0, day=22)) == "dopahar 1 baje"
    assert spoken_time(at(22, 30, day=22)) == "raat ke 10:30"
    assert spoken_time(at(16, 0, day=22)) == "shaam 4 baje"
    assert meal_question("breakfast") == "Nashta hua?" and meal_question("late_night") == "Khaana hua? Ek chai ka time ho gaya."
    assert initial_bot_message("first_call", {"origin": "Nagpur", "hours_driven": "paanch", "meal": "dinner", "ask_meal": "yes"}) == \
        "Ustaad! Khalasi bol raha hoon. Nagpur se nikle paanch ghante ho gaye. Raat ka khaana hua?"
    assert initial_bot_message("check_in", {"meal": "lunch", "ask_meal": "yes"}) == \
        "Ustaad! Khalasi bol raha hoon. Bas haal-chaal. Dopahar ka khaana hua?"
    assert initial_bot_message("check_in", {"meal": "lunch", "ask_meal": "no"}) == \
        "Ustaad! Khalasi bol raha hoon. Bas haal-chaal poochne ke liye. Kahan pahunche?"
    assert initial_bot_message("stopped_check", {}).startswith("Ustaad! Khalasi.")


# --- /api/trips on an in-memory runtime (no calls, no network) ---------------------------------------
@pytest.fixture
def client(monkeypatch):
    from fastapi.testclient import TestClient

    settings = Settings(db_path=":memory:", tool_secret="t00l", driver_phone="+919999900001")
    rt = M.Runtime(settings, db_path=":memory:")
    monkeypatch.setattr(M, "runtime", rt)
    with TestClient(M.app) as c:
        c.rt = rt  # type: ignore[attr-defined]
        yield c


def test_api_create_trip_demo_driver_start_1900_plan_first_call_0000(client):
    r = client.post("/api/trips", json={"driver_id": DEMO_DRIVER_ID, "origin": "Nagpur", "destination": "Jhansi",
                                        "start": "19:00", "vehicle_number": "MH 31 AB 1234",
                                        "co_driver_name": "Mohan", "co_driver_phone": "+919876543210"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["status"] == "PLANNED" and body["demo"] is True and body["started_at"] is None
    assert body["first_call_at"] == "00:00" and body["first_call_reason"] == "5 hours after start"
    plan = body["plan"]
    assert plan["first_call_at"] == "00:00" and plan["first_call_reason"] == "5 hours after start"
    assert plan["distance_km"] == 600 and plan["eta_min"] == 720 and plan["demo"] is True
    assert [s["name"] for s in plan["safe_stops"]][0] == "Sharma Dhaba (demo)" and len(plan["safe_stops"]) == 7
    assert [d["id"] for d in plan["dark_stretches"]] == ["ds-demo-1", "ds-demo-2"]
    assert body["co_driver_phone"] == "******3210"        # masked
    assert body["next_call"] is None                      # T1: no calls before the trip starts
    trip_id = body["trip_id"]
    # the console never shows the full co-driver number
    assert not any("9876543210" in ev["text"] for ev in client.rt.events)
    assert client.get("/api/trips/%s" % trip_id).json()["status"] == "PLANNED"
    ids = [t["trip_id"] for t in client.get("/api/trips").json()["trips"]]
    assert trip_id in ids and DEMO_TRIP_ID in ids


def test_api_validation_rejects_unknown_driver_towns_and_order(client):
    base = {"driver_id": DEMO_DRIVER_ID, "origin": "Nagpur", "destination": "Jhansi", "start": "now"}
    assert client.post("/api/trips", json=dict(base, driver_id="nobody")).status_code == 422
    assert client.post("/api/trips", json=dict(base, origin="Gwalior")).status_code == 422
    assert client.post("/api/trips", json=dict(base, origin="Sagar", destination="Seoni")).status_code == 422
    assert client.post("/api/trips", json=dict(base, start="25:99")).status_code == 422


def test_api_start_and_end_trip_wire_the_engine_and_timers(client):
    r = client.post("/api/trips", json={"driver_id": DEMO_DRIVER_ID, "origin": "Seoni", "destination": "Sagar", "start": "19:00"})
    trip_id = r.json()["trip_id"]
    assert r.json()["plan"]["distance_km"] == 260
    r = client.post("/api/trips/%s/start" % trip_id)
    assert r.status_code == 200 and r.json()["status"] == "ACTIVE" and r.json()["started_at"]
    assert r.json()["next_call"]["kind"] == "first_call"
    assert client.rt.states[trip_id].trip_status == "ACTIVE"
    assert {t.kind for t in client.rt.timers.pending_for(trip_id)} == {"first_call", "truck_tick"}
    assert client.post("/api/trips/%s/start" % trip_id).status_code == 409
    # the on-start hook now serves this (newest) active trip with the trip variables
    hook = client.post("/hooks/on-start", json={"caller_number": "+919999900001"}).json()
    assert hook["trip_id"] == trip_id and hook["origin"] == "Seoni" and hook["destination"] == "Sagar"
    assert hook["first_call_of_trip"] == "yes" and hook["ask_meal"] == "yes" and hook["hours_driven"] == "ek se kam"
    assert set(hook) >= {"meal", "trip_started_at", "call_reason"}
    r = client.post("/api/trips/%s/end" % trip_id)
    assert r.status_code == 200 and r.json()["status"] == "ENDED" and r.json()["next_call"] is None
    assert client.rt.timers.pending_for(trip_id) == []
    assert client.post("/api/trips/%s/end" % trip_id).status_code == 409
    assert any(ev["kind"] == "trip" and ev["data"].get("trip_status") == "ENDED" for ev in client.rt.events)


def test_api_start_now_creates_active_trip_and_no_active_trip_hook(client):
    r = client.post("/api/trips", json={"driver_id": DEMO_DRIVER_ID, "origin": "Nagpur", "destination": "Sagar", "start": "now"})
    assert r.status_code == 201 and r.json()["status"] == "ACTIVE" and r.json()["next_call"]["kind"] == "first_call"
    trip_id = r.json()["trip_id"]
    # the demo trip's variables: started 19:00 -> "shaam 7 baje"
    demo = client.rt.agent_variables(DEMO_TRIP_ID, "check_in", M.utcnow())
    assert demo["trip_started_at"] == "shaam 7 baje" and demo["origin"] == "Nagpur" and demo["destination"] == "Jhansi"
    # T9: end every active trip of the driver -> inbound call answered without trip logic
    client.post("/api/trips/%s/end" % trip_id)
    client.post("/api/trips/%s/end" % DEMO_TRIP_ID)
    hook = client.post("/hooks/on-start", json={"caller_number": "+919999900001"}).json()
    assert hook["trip_id"] == "" and hook["origin"] == "" and hook["driver_name"] == "Raju"
    assert any("No active trip" in ev["text"] for ev in client.rt.events)
    r = client.post("/webhooks/missed-call", json={"caller_number": "+919999900001"})
    assert r.json().get("no_active_trip") is True


def test_api_admin_password_protects_trip_endpoints(client):
    client.rt.settings.admin_password = "s3cret"
    assert client.get("/api/trips").status_code == 401
    assert client.get("/api/trips", headers={"X-Admin-Password": "wrong"}).status_code == 401
    r = client.get("/api/trips", headers={"X-Admin-Password": "s3cret"})
    assert r.status_code == 200 and r.json()["demo"] is False


def test_api_report_signal_accepts_meal_and_rest_confirmed(client):
    h = {"Authorization": "Bearer t00l"}
    assert client.post("/tools/report-signal", json={"trip_id": DEMO_TRIP_ID, "type": "meal", "detail": "ate recently"}, headers=h).json() == {"ok": True}
    assert client.rt.states[DEMO_TRIP_ID].meal_answer == "ate_recently"
    assert client.post("/tools/report-signal", json={"trip_id": DEMO_TRIP_ID, "type": "rest_confirmed", "detail": "40, 10"}, headers=h).json() == {"ok": True}
    assert client.rt.states[DEMO_TRIP_ID].last_rest_ended_at is not None
    status = client.post("/tools/truck-status", json={"trip_id": DEMO_TRIP_ID}, headers=h).json()
    assert status["nearest_town"] in ("Sagar", "Lalitpur", "Jhansi") and status["trip_status"] == "ACTIVE"
    assert client.post("/tools/report-signal", json={"type": "lunch"}, headers=h).status_code == 422
