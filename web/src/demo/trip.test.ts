// The 14 scenarios of docs/TRIP_FLOW.md section 3, in order, on fixed times.
// Mirrors backend/tests for the trip flow; both sides must give the same answers.
import { describe, expect, it } from "vitest";
import {
  FAMILY_ALERT_S,
  SILENCE_CALLBACK_S,
  SILENCE_RETRY_S,
  advanceTrip,
  callVariables,
  createTrip,
  firstCallTime,
  hhmm,
  mealWindow,
  planTrip,
  sinceLastRestSec,
  tripDecide,
  type Action,
  type RouteData,
  type Town,
  type TripConfig,
  type TripState,
  NH44_ROUTE,
} from "./trip";

const T = (text: string, day = 0) => hhmm(text, day);

function started(startText: string, config?: Partial<TripConfig>, origin: Town = "Nagpur", destination: Town = "Jhansi"): TripState {
  const st = createTrip({ origin, destination, startSec: T(startText), config });
  return tripDecide(st, { type: "TRIP_STARTED" }, T(startText)).state;
}
function placed(actions: Action[]) {
  return actions.filter((a): a is Extract<Action, { type: "place_call" }> => a.type === "place_call");
}
function firstCallPlaced(startText: string, config?: Partial<TripConfig>) {
  const st = started(startText, config);
  const d = advanceTrip(st, st.plan.firstCall.at);
  return { state: d.state, calls: placed(d.actions), actions: d.actions };
}

describe("TRIP_FLOW section 3", () => {
  it("tf_01 start 19:00 → first call 00:00 (5 h), meal dinner", () => {
    const st = started("19:00");
    expect(st.status).toBe("ACTIVE");
    expect(st.plan.firstCall.at).toBe(T("00:00", 1));
    expect(st.plan.firstCall.reason).toBe("default");
    expect(st.plan.firstCall.line).toBe("Khalasi's first call: 12:00 am (5 hours after start)");
    expect(st.timers).toEqual([{ kind: "first_call", at: T("00:00", 1) }]);
    const { calls } = firstCallPlaced("19:00");
    expect(calls).toHaveLength(1);
    expect(calls[0].reason).toBe("first_call");
    expect(calls[0].variables.meal).toBe("dinner");
    expect(calls[0].variables.ask_meal).toBe("yes");
    expect(calls[0].variables.first_call_of_trip).toBe("yes");
    expect(calls[0].variables.hours_driven).toBe("paanch");
    expect(calls[0].variables.trip_started_at).toBe("shaam 7 baje");
    expect(calls[0].variables.first_line).toBe(
      "Ustaad! Khalasi bol raha hoon. Nagpur se nikle paanch ghante ho gaye. Raat ka khaana hua?",
    );
  });

  it("tf_02 start 21:00 → first call 00:00 (night rule, 3 h)", () => {
    const st = started("21:00");
    expect(st.plan.firstCall.at).toBe(T("00:00", 1));
    expect(st.plan.firstCall.reason).toBe("night");
  });

  it("tf_03 start 22:30 → first call 01:30 (night rule), meal late night", () => {
    const st = started("22:30");
    expect(st.plan.firstCall.at).toBe(T("01:30", 1));
    expect(st.plan.firstCall.reason).toBe("night");
    const { calls } = firstCallPlaced("22:30");
    expect(calls[0].variables.meal).toBe("late_night");
    expect(calls[0].variables.first_line).toContain("Khaana hua? Ek chai ka time ho gaya.");
    expect(mealWindow(T("01:30", 1))).toBe("late_night");
  });

  it("tf_04 start 08:00 → first call 13:00, meal lunch", () => {
    const st = started("08:00");
    expect(st.plan.firstCall.at).toBe(T("13:00"));
    expect(st.plan.firstCall.reason).toBe("default");
    const { calls } = firstCallPlaced("08:00");
    expect(calls[0].variables.meal).toBe("lunch");
    expect(calls[0].variables.first_line).toContain("Dopahar ka khaana hua?");
  });

  it("tf_05 no-network stretch 23:50–00:30, start 19:00 → first call 23:30", () => {
    const fc = firstCallTime(T("19:00"), T("07:00", 1), [{ startSec: T("23:50"), endSec: T("00:30", 1) }]);
    expect(fc.at).toBe(T("23:30"));
    expect(fc.reason).toBe("no_network");
    // The same through planTrip: a demo route whose stretch begins 4 h 50 min from Nagpur at 50 km/h.
    const route: RouteData = {
      ...NH44_ROUTE,
      stretches: [{ id: "ds-test", name: "Test forest (demo)", startKm: (4 + 50 / 60) * 50, lastsMin: 40 }],
    };
    const plan = planTrip({ origin: "Nagpur", destination: "Jhansi", startSec: T("19:00"), route });
    expect(plan.stretches[0].startSec).toBe(T("23:50"));
    expect(plan.stretches[0].endSec).toBe(T("00:30", 1));
    expect(plan.firstCall.at).toBe(T("23:30"));
    expect(plan.firstCall.reason).toBe("no_network");
    expect(plan.firstCall.line).toContain("20 min before the no-network stretch");
  });

  it("tf_06 first-call time while parked at a dhaba → no call; call when the truck moves again", () => {
    let st = started("19:00");
    st = tripDecide(st, { type: "TRUCK_UPDATE", where: "safe_stop" }, T("23:30")).state;
    const due = advanceTrip(st, T("00:00", 1));
    expect(placed(due.actions)).toHaveLength(0);
    expect(due.actions.map((a) => a.type)).toContain("wait_for_truck");
    expect(due.state.pendingCall).toBe("first_call");
    expect(due.state.timers).toEqual([]);
    const moving = tripDecide(due.state, { type: "TRUCK_UPDATE", where: "moving" }, T("00:20", 1));
    const calls = placed(moving.actions);
    expect(calls).toHaveLength(1);
    expect(calls[0].reason).toBe("first_call");
    expect(moving.state.pendingCall).toBeNull();
  });

  it("tf_07 first call unanswered while moving → silence_callback → retry → family alert by ~2:30", () => {
    const t0 = T("00:00", 1);
    const { state } = firstCallPlaced("19:00");
    const un = tripDecide(state, { type: "CALL_UNANSWERED" }, t0);
    expect(un.state.timers.map((t) => [t.kind, t.at - t0])).toEqual([
      ["silence_callback", SILENCE_CALLBACK_S],
      ["silence_retry", SILENCE_RETRY_S],
      ["family_alert", FAMILY_ALERT_S],
    ]);
    const cb = advanceTrip(un.state, t0 + SILENCE_CALLBACK_S);
    expect(placed(cb.actions).map((c) => c.reason)).toEqual(["silence_callback"]);
    const retry = advanceTrip(cb.state, t0 + SILENCE_RETRY_S);
    expect(placed(retry.actions).map((c) => c.reason)).toEqual(["silence_callback"]);
    const alert = advanceTrip(retry.state, t0 + FAMILY_ALERT_S);
    expect(alert.actions).toContainEqual({ type: "alert_family", reason: "not_answering" });
    expect(FAMILY_ALERT_S).toBe(150);
    expect(alert.state.timers).toEqual([]);
  });

  it("tf_08 meal = not_eaten and he agrees to stop → promised-stop follow-up after 10 min", () => {
    const { state } = firstCallPlaced("19:00");
    let s = tripDecide(state, { type: "SIGNAL", signal: { type: "meal", detail: "not_eaten" } }, T("00:01", 1)).state;
    const d = tripDecide(s, { type: "SIGNAL", signal: { type: "promised_stop" } }, T("00:03", 1));
    s = d.state;
    expect(s.timers).toContainEqual({ kind: "promised_stop_followup", at: T("00:13", 1) });
    const fired = advanceTrip(s, T("00:13", 1));
    expect(placed(fired.actions).map((c) => c.reason)).toEqual(["promised_stop_followup"]);
  });

  it("tf_09 meal = ate_recently → next call in 45 min", () => {
    const { state } = firstCallPlaced("19:00");
    const s = tripDecide(state, { type: "SIGNAL", signal: { type: "meal", detail: "ate_recently" } }, T("00:02", 1)).state;
    const ended = tripDecide(s, { type: "CALL_ENDED" }, T("00:05", 1));
    expect(ended.state.timers).toEqual([{ kind: "check_in", at: T("00:50", 1) }]);
    const sched = ended.actions.find((a) => a.type === "schedule");
    expect(sched && sched.type === "schedule" ? sched.why : "").toContain("ate recently");
  });

  it("tf_10 rest_confirmed 40 min → 5-hour clock reset; 15 min → no reset", () => {
    const st = started("19:00");
    expect(sinceLastRestSec(st, T("22:00"))).toBe(3 * 3600);
    const reset = tripDecide(st, { type: "SIGNAL", signal: { type: "rest_confirmed", minutes: 40, agoMin: 10 } }, T("22:00"));
    expect(reset.state.lastRestEndSec).toBe(T("21:50"));
    expect(reset.actions).toContainEqual({ type: "rest_reset", minutes: 40 });
    expect(sinceLastRestSec(reset.state, T("22:00"))).toBe(10 * 60);
    const none = tripDecide(st, { type: "SIGNAL", signal: { type: "rest_confirmed", minutes: 15, agoMin: 10 } }, T("22:00"));
    expect(none.state.lastRestEndSec).toBe(T("19:00"));
    expect(none.actions).toContainEqual({ type: "no_rest_reset", minutes: 15 });
  });

  it("tf_11 each meal window asks once: a second call at 00:40 → ask_meal = no", () => {
    const { state, calls } = firstCallPlaced("19:00");
    expect(calls[0].variables.ask_meal).toBe("yes");
    expect(state.mealAsked).toEqual(["dinner"]);
    const second = callVariables(state, "check_in", T("00:40", 1));
    expect(second.meal).toBe("dinner");
    expect(second.ask_meal).toBe("no");
    expect(second.first_call_of_trip).toBe("no");
    expect(second.first_line).toBe("Ustaad! Khalasi bol raha hoon. Bas haal-chaal poochne ke liye. Kahan pahunche?");
    // A new window asks again.
    const later = callVariables(state, "check_in", T("01:30", 1));
    expect(later.meal).toBe("late_night");
    expect(later.ask_meal).toBe("yes");
  });

  it("tf_12 trip ended → every timer cancelled; nothing fires", () => {
    const { state } = firstCallPlaced("19:00");
    let s = tripDecide(state, { type: "SIGNAL", signal: { type: "promised_stop" } }, T("00:03", 1)).state;
    s = tripDecide(s, { type: "CALL_ENDED" }, T("00:05", 1)).state;
    expect(s.timers.length).toBeGreaterThanOrEqual(2);
    const ended = tripDecide(s, { type: "TRIP_ENDED" }, T("00:06", 1));
    expect(ended.state.status).toBe("ENDED");
    expect(ended.state.timers).toEqual([]);
    expect(ended.actions).toContainEqual({ type: "cancel_timers", count: s.timers.length });
    expect(advanceTrip(ended.state, T("09:00", 1)).actions).toEqual([]);
    expect(tripDecide(ended.state, { type: "TIMER_FIRED", kind: "check_in" }, T("09:00", 1)).actions).toEqual([]);
    expect(tripDecide(ended.state, { type: "CALL_ENDED" }, T("09:00", 1)).state.timers).toEqual([]);
  });

  it("tf_13 no calls for a PLANNED trip; an inbound call still works", () => {
    const st = createTrip({ origin: "Nagpur", destination: "Jhansi", startSec: T("19:00") });
    expect(st.status).toBe("PLANNED");
    expect(st.timers).toEqual([]);
    expect(advanceTrip(st, T("00:00", 1)).actions).toEqual([]);
    const inbound = tripDecide(st, { type: "INBOUND_CALL" }, T("20:00"));
    expect(inbound.actions).toEqual([{ type: "answer_call", reason: "inbound", variables: null }]);
    expect(inbound.state.status).toBe("PLANNED");
    expect(inbound.state.timers).toEqual([]);
    // With an active trip the same call uses the trip's variables.
    const active = tripDecide(started("19:00"), { type: "INBOUND_CALL", missed: true }, T("00:10", 1));
    const answer = active.actions.find((a) => a.type === "answer_call");
    expect(answer && answer.type === "answer_call" ? answer.variables?.origin : null).toBe("Nagpur");
  });

  it("tf_14 NIGHT_FIRST_CALL_H = 5 → test 2 gives 02:00", () => {
    const st = started("21:00", { nightFirstCallH: 5 });
    expect(st.plan.firstCall.at).toBe(T("02:00", 1));
    expect(st.plan.firstCall.reason).toBe("default");
  });
});
