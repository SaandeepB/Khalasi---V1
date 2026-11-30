// Khalasi trip flow, browser mirror of backend/app/engine.py (docs/TRIP_FLOW.md section 3).
// Pure functions, no React: createTrip / planTrip / tripDecide(state, event, now) -> { state, actions }.
// Rule 1: every call and timer here is plain, tested code; no LLM output can cancel a timer.
// Time model: seconds on a timeline whose day 0 starts at 00:00 IST of the trip's start day.

/* ---------- Constants (config.py mirror) ---------- */

export const FIRST_CALL_H = 5;
export const NIGHT_FIRST_CALL_H = 3; // set to 5 to turn the night rule off
export const DARK_STRETCH_LEAD_MIN = 20;
export const NIGHT_START_H = 0;
export const NIGHT_END_H = 6;
export const DEMO_SPEED_KMPH = 50;
export const REST_RESET_MIN = 30;
export const PROMISE_FOLLOWUP_MIN = 10;
export const RECENT_CALL_MIN = 20;
export const RECENT_CALL_WATCH_MIN = 10;
export const INTERVAL_ATE_MIN = 45;
export const INTERVAL_WATCH_MIN = 15;
export const INTERVAL_NIGHT_MIN = 30;
export const INTERVAL_DEFAULT_MIN = 60;
export const ARRIVAL_KM = 2;
export const ARRIVAL_PARKED_MIN = 15;
// R5 silence steps after an unanswered scheduled call while moving (same stones as the console).
export const SILENCE_CALLBACK_S = 45;
export const SILENCE_RETRY_S = 90;
export const FAMILY_ALERT_S = 150;
// Assumption, documented: T6 puts 00:00 in "late night", but tests 1 and 11 and section 5 need the
// 00:00 first call and a 00:40 second call to share the dinner window. Dinner therefore runs to
// 00:59 and late night starts at 01:00. Set LATE_NIGHT_START_H = 0 for the literal T6 table.
export const LATE_NIGHT_START_H = 1;

export type TripConfig = {
  firstCallH: number;
  nightFirstCallH: number;
  darkStretchLeadMin: number;
  lateNightStartH: number;
  speedKmph: number;
};
export const DEFAULT_CONFIG: TripConfig = {
  firstCallH: FIRST_CALL_H,
  nightFirstCallH: NIGHT_FIRST_CALL_H,
  darkStretchLeadMin: DARK_STRETCH_LEAD_MIN,
  lateNightStartH: LATE_NIGHT_START_H,
  speedKmph: DEMO_SPEED_KMPH,
};

/* ---------- Time helpers ---------- */

export const DAY_S = 86400;
const pad = (n: number) => n.toString().padStart(2, "0");

/** "19:00" -> seconds on the timeline (day 0 by default). */
export function hhmm(text: string, day = 0): number {
  const [h, m] = text.split(":").map((x) => parseInt(x, 10));
  return day * DAY_S + h * 3600 + (m || 0) * 60;
}
function secOfDay(sec: number): number {
  return ((Math.floor(sec) % DAY_S) + DAY_S) % DAY_S;
}
export function hourOf(sec: number): number {
  return Math.floor(secOfDay(sec) / 3600);
}
export function minuteOf(sec: number): number {
  return Math.floor((secOfDay(sec) % 3600) / 60);
}
/** 12-hour clock, "12:00 am". */
export function fmtClock(sec: number, withPeriod = true): string {
  const h24 = hourOf(sec);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const period = h24 < 12 ? "am" : "pm";
  return `${h12}:${pad(minuteOf(sec))}${withPeriod ? ` ${period}` : ""}`;
}
/** 24-hour "HH:MM" for form inputs. */
export function fmt24(sec: number): string {
  return `${pad(hourOf(sec))}:${pad(minuteOf(sec))}`;
}
export function fmtDuration(sec: number): string {
  const min = Math.max(0, Math.round(sec / 60));
  const h = Math.floor(min / 60);
  return h ? `${h} h ${pad(min % 60)} min` : `${min} min`;
}
/** Times the way people say them: "shaam 7 baje", "raat ke 12:10". Needs a native-speaker pass. */
export function spokenTime(sec: number): string {
  const h24 = hourOf(sec);
  const m = minuteOf(sec);
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const period = h24 < 4 ? "raat" : h24 < 12 ? "subah" : h24 < 16 ? "dopahar" : h24 < 20 ? "shaam" : "raat";
  return m === 0 ? `${period} ${h12} baje` : `${period} ke ${h12}:${pad(m)}`;
}
const HINDI_NUMBERS = ["zero", "ek", "do", "teen", "chaar", "paanch", "chhah", "saat", "aath", "nau", "das", "gyarah", "baarah"];
export function hindiNumber(n: number): string {
  return HINDI_NUMBERS[n] ?? String(n);
}
function isNight(sec: number): boolean {
  const h = hourOf(sec);
  return h >= NIGHT_START_H && h < NIGHT_END_H;
}

/* ---------- Seeded NH-44 route (all demo data, rule 3: only these places are ever named) ---------- */

export type Town = "Nagpur" | "Seoni" | "Lakhnadon" | "Sagar" | "Lalitpur" | "Jhansi";
export type RouteTown = { name: Town; km: number };
export type StopType = "dhaba" | "petrol_pump" | "lay_by" | "apna_ghar";
export type SafeStop = { name: string; type: StopType; km: number };
export type DarkStretch = { id: string; name: string; startKm: number; lastsMin: number };
export type RouteData = { label: "demo"; highway: string; towns: RouteTown[]; stops: SafeStop[]; stretches: DarkStretch[] };

// Approximate cumulative km from Nagpur along NH-44.
export const ROUTE_TOWNS: RouteTown[] = [
  { name: "Nagpur", km: 0 },
  { name: "Seoni", km: 130 },
  { name: "Lakhnadon", km: 195 },
  { name: "Sagar", km: 390 },
  { name: "Lalitpur", km: 500 },
  { name: "Jhansi", km: 600 },
];
export const SAFE_STOPS: SafeStop[] = [
  { name: "HP Petrol Pump Seoni (demo)", type: "petrol_pump", km: 128 },
  { name: "Lakhnadon Truck Lay-by (demo)", type: "lay_by", km: 198 },
  // 12 km ahead of the 19:00 trip's 5-hour mark (km 250), so the first call can name it (Appendix B).
  { name: "Sharma Dhaba (demo)", type: "dhaba", km: 262 },
  { name: "Apna Ghar (demo)", type: "apna_ghar", km: 400 },
  { name: "Indian Oil Pump Lalitpur (demo)", type: "petrol_pump", km: 498 },
  { name: "Yadav Dhaba (demo)", type: "dhaba", km: 560 },
];
export const DARK_STRETCHES: DarkStretch[] = [
  // km 160, not 150: at 50 km/h, km 150 is exactly the 3-hour night-rule mark (tests 2 and 3).
  { id: "ds-demo-1", name: "Seoni–Lakhnadon ghat (demo)", startKm: 160, lastsMin: 25 },
  { id: "ds-demo-2", name: "Sagar–Lalitpur forest (demo)", startKm: 410, lastsMin: 40 },
];
export const NH44_ROUTE: RouteData = {
  label: "demo",
  highway: "NH-44",
  towns: ROUTE_TOWNS,
  stops: SAFE_STOPS,
  stretches: DARK_STRETCHES,
};
export const TOWN_NAMES: Town[] = ROUTE_TOWNS.map((t) => t.name);

export function townKm(name: Town, route: RouteData = NH44_ROUTE): number {
  const t = route.towns.find((x) => x.name === name);
  if (!t) throw new Error(`Unknown town ${name}`);
  return t.km;
}
export function isBefore(a: Town, b: Town, route: RouteData = NH44_ROUTE): boolean {
  return townKm(a, route) < townKm(b, route);
}

/* ---------- Plan (T3) ---------- */

export type StretchWindow = DarkStretch & { kmFromStart: number; startSec: number; endSec: number };
export type PlanStop = SafeStop & { kmFromStart: number; etaSec: number };
export type FirstCallReason = "default" | "night" | "no_network";
export type FirstCall = {
  at: number;
  reason: FirstCallReason;
  /** One line, English: "Khalasi's first call: 12:00 am (5 hours after start)". */
  line: string;
  /** Same line in Hindi, shown below. */
  lineHi: string;
  afterArrival: boolean;
  stretch?: StretchWindow;
};
export type TripPlan = {
  label: "demo";
  origin: Town;
  destination: Town;
  startSec: number;
  speedKmph: number;
  distanceKm: number;
  durationSec: number;
  etaSec: number;
  stops: PlanStop[];
  stretches: StretchWindow[];
  firstCall: FirstCall;
};
export type PlanInput = {
  origin: Town;
  destination: Town;
  startSec: number;
  route?: RouteData;
  config?: Partial<TripConfig>;
};

/** First moment at or after `fromSec` that is inside 00:00–06:00 and before the ETA, else null. */
function firstNightMoment(fromSec: number, etaSec: number): number | null {
  let at: number;
  if (isNight(fromSec)) at = fromSec;
  else {
    const dayStart = fromSec - secOfDay(fromSec);
    at = dayStart + DAY_S + NIGHT_START_H * 3600;
  }
  return at < etaSec ? at : null;
}

/** T3. `stretches` are time windows on the timeline. Returns the time and the rule that set it. */
export function firstCallTime(
  startSec: number,
  etaSec: number,
  stretches: { startSec: number; endSec: number }[],
  config: Partial<TripConfig> = {},
): { at: number; reason: FirstCallReason; stretch?: { startSec: number; endSec: number } } {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  let at = startSec + cfg.firstCallH * 3600;
  let reason: FirstCallReason = "default";
  const nightAt = firstNightMoment(startSec + cfg.nightFirstCallH * 3600, etaSec);
  if (nightAt !== null && nightAt < at) {
    at = nightAt;
    reason = "night";
  }
  const inside = stretches.find((w) => at >= w.startSec && at < w.endSec);
  if (inside) return { at: inside.startSec - cfg.darkStretchLeadMin * 60, reason: "no_network", stretch: inside };
  return { at, reason };
}

export function planTrip(input: PlanInput): TripPlan {
  const route = input.route ?? NH44_ROUTE;
  const cfg = { ...DEFAULT_CONFIG, ...(input.config ?? {}) };
  const fromKm = townKm(input.origin, route);
  const toKm = townKm(input.destination, route);
  if (toKm <= fromKm) throw new Error("From must come before To on the route");
  const distanceKm = toKm - fromKm;
  const kmToSec = (km: number) => (km / cfg.speedKmph) * 3600;
  const durationSec = Math.round(kmToSec(distanceKm));
  const etaSec = input.startSec + durationSec;
  const stops: PlanStop[] = route.stops
    .filter((s) => s.km > fromKm && s.km <= toKm)
    .map((s) => ({ ...s, kmFromStart: s.km - fromKm, etaSec: input.startSec + Math.round(kmToSec(s.km - fromKm)) }));
  const stretches: StretchWindow[] = route.stretches
    .filter((d) => d.startKm >= fromKm && d.startKm < toKm)
    .map((d) => {
      const startSec = input.startSec + Math.round(kmToSec(d.startKm - fromKm));
      return { ...d, kmFromStart: d.startKm - fromKm, startSec, endSec: startSec + d.lastsMin * 60 };
    });
  const fc = firstCallTime(input.startSec, etaSec, stretches, cfg);
  const stretch = fc.stretch ? stretches.find((w) => w.startSec === fc.stretch!.startSec) : undefined;
  const when = fmtClock(fc.at);
  const whenHi = spokenTime(fc.at);
  let line: string;
  let lineHi: string;
  if (fc.reason === "night") {
    line = `Khalasi's first call: ${when} (night rule: ${cfg.nightFirstCallH} hours after start, as he would be driving after midnight)`;
    lineHi = `Khalasi ki pehli call: ${whenHi} (raat ka niyam: nikalne ke ${hindiNumber(cfg.nightFirstCallH)} ghante baad)`;
  } else if (fc.reason === "no_network" && stretch) {
    line = `Khalasi's first call: ${when} (${cfg.darkStretchLeadMin} min before the no-network stretch, ${stretch.name}, at ${fmtClock(stretch.startSec)})`;
    lineHi = `Khalasi ki pehli call: ${whenHi} (network-band ilaake se ${cfg.darkStretchLeadMin} minute pehle)`;
  } else {
    line = `Khalasi's first call: ${when} (${cfg.firstCallH} hours after start)`;
    lineHi = `Khalasi ki pehli call: ${whenHi} (nikalne ke ${hindiNumber(cfg.firstCallH)} ghante baad)`;
  }
  return {
    label: "demo",
    origin: input.origin,
    destination: input.destination,
    startSec: input.startSec,
    speedKmph: cfg.speedKmph,
    distanceKm,
    durationSec,
    etaSec,
    stops,
    stretches,
    firstCall: { at: fc.at, reason: fc.reason, line, lineHi, afterArrival: fc.at >= etaSec, stretch },
  };
}

/** Demo position: km from the start if the truck has moved at the plan's speed since the start. */
export function kmFromStartAt(plan: TripPlan, nowSec: number): number {
  const km = ((nowSec - plan.startSec) / 3600) * plan.speedKmph;
  return Math.max(0, Math.min(plan.distanceKm, km));
}
export function nextSafeStop(plan: TripPlan, kmFromStart: number): (PlanStop & { aheadKm: number }) | null {
  const ahead = plan.stops.filter((s) => s.kmFromStart >= kmFromStart - 0.5);
  if (!ahead.length) return null;
  const s = ahead.reduce((a, b) => (a.kmFromStart <= b.kmFromStart ? a : b));
  return { ...s, aheadKm: Math.max(0, Math.round(s.kmFromStart - kmFromStart)) };
}

/* ---------- Meals (T6) ---------- */

export type MealWindow = "breakfast" | "lunch" | "chai" | "dinner" | "late_night";
export type MealAnswer = "not_eaten" | "ate_recently" | "ate_earlier" | "eating_soon";

export function mealWindow(sec: number, config: Partial<TripConfig> = {}): MealWindow {
  const lateNightStart = config.lateNightStartH ?? DEFAULT_CONFIG.lateNightStartH;
  const h = hourOf(sec);
  if (h >= 5 && h < 11) return "breakfast";
  if (h >= 11 && h < 16) return "lunch";
  if (h >= 16 && h < 19) return "chai";
  if (h >= 19 || h < lateNightStart) return "dinner";
  return "late_night";
}
export const MEAL_LABEL: Record<MealWindow, { en: string; hi: string }> = {
  breakfast: { en: "Breakfast", hi: "Nashta" },
  lunch: { en: "Lunch", hi: "Dopahar ka khaana" },
  chai: { en: "Chai", hi: "Chai-paani" },
  dinner: { en: "Dinner", hi: "Raat ka khaana" },
  late_night: { en: "Late night", hi: "Der raat" },
};
export const MEAL_QUESTION: Record<MealWindow, { hi: string; en: string }> = {
  breakfast: { hi: "Nashta hua?", en: "Have you had breakfast?" },
  lunch: { hi: "Dopahar ka khaana hua?", en: "Have you had lunch?" },
  chai: { hi: "Chai-paani hua?", en: "Have you had chai?" },
  dinner: { hi: "Raat ka khaana hua?", en: "Have you had dinner?" },
  late_night: { hi: "Khaana hua? Ek chai ka time ho gaya.", en: "Have you eaten? It's time for a chai." },
};

/* ---------- State, events, actions ---------- */

export type TripStatus = "PLANNED" | "ACTIVE" | "ENDED";
export type TruckWhere = "moving" | "safe_stop" | "highway";
export type TimerKind = "first_call" | "check_in" | "promised_stop_followup" | "silence_callback" | "silence_retry" | "family_alert";
export type Timer = { kind: TimerKind; at: number };
export type CallReason =
  | "first_call"
  | "check_in"
  | "inbound"
  | "callback"
  | "silence_callback"
  | "stopped_check"
  | "promised_stop_followup";

export type TripState = {
  id: string;
  driver: string;
  plan: TripPlan;
  status: TripStatus;
  startedAtSec: number | null;
  endedAtSec: number | null;
  /** Anchor of the 5-hour clock; the trip start until a 30+ min rest. */
  lastRestEndSec: number | null;
  mealAsked: MealWindow[];
  calls: number;
  lastCallStartSec: number | null;
  lastCallEndSec: number | null;
  /** Watch mode: a sleep sign or a refused stop, until a 30-min rest (T5). */
  watch: boolean;
  lastMeal: MealAnswer | null;
  truck: TruckWhere;
  parkedSinceSec: number | null;
  kmFromDestination: number | null;
  /** A call that was due while parked at a safe stop; placed when the truck moves (T4). */
  pendingCall: CallReason | null;
  timers: Timer[];
  config: TripConfig;
};

export type Signal =
  | { type: "meal"; detail: MealAnswer }
  | { type: "promised_stop" }
  | { type: "stop_refused" }
  | { type: "sleep_sign" }
  | { type: "rest_confirmed"; minutes: number; agoMin?: number };

export type TripEvent =
  | { type: "TRIP_CREATED" }
  | { type: "TRIP_STARTED" }
  | { type: "TRIP_ENDED" }
  | { type: "TRUCK_UPDATE"; where: TruckWhere; kmFromDestination?: number }
  | { type: "TIMER_FIRED"; kind: TimerKind }
  | { type: "CALL_UNANSWERED" }
  | { type: "CALL_ENDED" }
  | { type: "INBOUND_CALL"; missed?: boolean }
  | { type: "SIGNAL"; signal: Signal };

export type CallVariables = {
  driver_name: string;
  origin: Town;
  destination: Town;
  trip_started_at: string;
  hours_driven: string;
  meal: MealWindow;
  ask_meal: "yes" | "no";
  first_call_of_trip: "yes" | "no";
  call_reason: CallReason;
  first_line: string;
};

export type Action =
  | { type: "place_call"; reason: CallReason; variables: CallVariables }
  | { type: "answer_call"; reason: "inbound" | "callback"; variables: CallVariables | null }
  | { type: "schedule"; timer: Timer; why: string }
  | { type: "cancel_timers"; count: number }
  | { type: "wait_for_truck"; pending: CallReason }
  | { type: "skip_call"; why: string }
  | { type: "alert_family"; reason: "not_answering" }
  | { type: "rest_reset"; minutes: number }
  | { type: "no_rest_reset"; minutes: number }
  | { type: "trip_started" }
  | { type: "trip_ended"; by: "admin" | "arrival" };

export type Decision = { state: TripState; actions: Action[] };

export function createTrip(input: PlanInput & { id?: string; driver?: string }): TripState {
  const plan = planTrip(input);
  return {
    id: input.id ?? "trip-demo",
    driver: input.driver ?? "Raju Yadav",
    plan,
    status: "PLANNED", // T1: no calls before the trip starts
    startedAtSec: null,
    endedAtSec: null,
    lastRestEndSec: null,
    mealAsked: [],
    calls: 0,
    lastCallStartSec: null,
    lastCallEndSec: null,
    watch: false,
    lastMeal: null,
    truck: "moving",
    parkedSinceSec: null,
    kmFromDestination: null,
    pendingCall: null,
    timers: [],
    config: { ...DEFAULT_CONFIG, ...(input.config ?? {}) },
  };
}

/* ---------- Derived ---------- */

export function hoursDriven(state: TripState, nowSec: number): number {
  if (state.startedAtSec === null) return 0;
  return Math.max(1, Math.round((nowSec - state.startedAtSec) / 3600));
}
export function sinceLastRestSec(state: TripState, nowSec: number): number {
  const anchor = state.lastRestEndSec ?? state.startedAtSec;
  return anchor === null ? 0 : nowSec - anchor;
}
export function nextTimer(state: TripState): Timer | null {
  if (!state.timers.length) return null;
  return state.timers.reduce((a, b) => (a.at <= b.at ? a : b));
}
export function dueTimers(state: TripState, nowSec: number): Timer[] {
  return state.timers.filter((t) => t.at <= nowSec).sort((a, b) => a.at - b.at);
}

/** T5: when the next scheduled call comes after a call ends. Precedence: watch, ate recently, night, default. */
export function nextCallDelayMin(state: TripState, nowSec: number): { min: number; why: string } {
  if (state.watch) return { min: INTERVAL_WATCH_MIN, why: "sleep sign or refused stop · every 15 min until a 30-min rest" };
  if (state.lastMeal === "ate_recently") return { min: INTERVAL_ATE_MIN, why: "ate recently" };
  if (isNight(nowSec)) return { min: INTERVAL_NIGHT_MIN, why: "between midnight and 6 am" };
  return { min: INTERVAL_DEFAULT_MIN, why: "regular" };
}

export function callVariables(state: TripState, reason: CallReason, nowSec: number): CallVariables {
  const meal = mealWindow(nowSec, state.config);
  const first = state.calls === 0;
  const ask_meal: "yes" | "no" = first || !state.mealAsked.includes(meal) ? "yes" : "no";
  const hours = hoursDriven(state, nowSec);
  const hoursWord = hindiNumber(hours);
  const q = MEAL_QUESTION[meal].hi;
  let first_line: string;
  if (reason === "first_call") first_line = `Ustaad! Khalasi bol raha hoon. ${state.plan.origin} se nikle ${hoursWord} ghante ho gaye. ${q}`;
  else if (ask_meal === "yes") first_line = `Ustaad! Khalasi bol raha hoon. Bas haal-chaal. ${q}`;
  else first_line = "Ustaad! Khalasi bol raha hoon. Bas haal-chaal poochne ke liye. Kahan pahunche?";
  return {
    driver_name: state.driver,
    origin: state.plan.origin,
    destination: state.plan.destination,
    trip_started_at: spokenTime(state.startedAtSec ?? state.plan.startSec),
    hours_driven: hoursWord,
    meal,
    ask_meal,
    first_call_of_trip: first ? "yes" : "no",
    call_reason: reason,
    first_line,
  };
}

/* ---------- Decide ---------- */

function without(timers: Timer[], ...kinds: TimerKind[]): Timer[] {
  return timers.filter((t) => !kinds.includes(t.kind));
}

function startTrip(state: TripState, nowSec: number): Decision {
  const fc = state.plan.firstCall;
  const timers: Timer[] = fc.afterArrival ? [] : [{ kind: "first_call", at: fc.at }];
  const next: TripState = { ...state, status: "ACTIVE", startedAtSec: nowSec, lastRestEndSec: nowSec, timers, pendingCall: null };
  const actions: Action[] = [{ type: "trip_started" }];
  if (timers.length) actions.push({ type: "schedule", timer: timers[0], why: fc.line });
  return { state: next, actions };
}

function endTrip(state: TripState, nowSec: number, by: "admin" | "arrival"): Decision {
  const count = state.timers.length;
  const next: TripState = { ...state, status: "ENDED", endedAtSec: nowSec, timers: [], pendingCall: null };
  return { state: next, actions: [{ type: "cancel_timers", count }, { type: "trip_ended", by }] };
}

function placeCall(state: TripState, reason: CallReason, nowSec: number): Decision {
  const variables = callVariables(state, reason, nowSec);
  const mealAsked = variables.ask_meal === "yes" && !state.mealAsked.includes(variables.meal) ? [...state.mealAsked, variables.meal] : state.mealAsked;
  const next: TripState = {
    ...state,
    calls: state.calls + 1,
    lastCallStartSec: nowSec,
    lastMeal: null,
    mealAsked,
    pendingCall: null,
    timers: without(state.timers, "first_call", "silence_callback", "silence_retry", "family_alert"),
  };
  return { state: next, actions: [{ type: "place_call", reason, variables }] };
}

/** A scheduled call is due (T4 / T5 skip rules). */
function scheduledCallDue(state: TripState, reason: "first_call" | "check_in", nowSec: number): Decision {
  const timers = without(state.timers, reason);
  const base: TripState = { ...state, timers };
  if (state.truck === "safe_stop") {
    // He is eating or resting: wait and call when the truck moves again.
    return { state: { ...base, pendingCall: reason }, actions: [{ type: "wait_for_truck", pending: reason }] };
  }
  if (reason === "check_in" && state.lastCallEndSec !== null) {
    const window = (state.watch ? RECENT_CALL_WATCH_MIN : RECENT_CALL_MIN) * 60;
    if (nowSec - state.lastCallEndSec < window) {
      return { state: base, actions: [{ type: "skip_call", why: `a call ended ${Math.round((nowSec - state.lastCallEndSec) / 60)} min ago` }] };
    }
  }
  if (state.truck === "highway") return placeCall(base, "stopped_check", nowSec); // R3
  return placeCall(base, reason, nowSec);
}

export function tripDecide(state: TripState, event: TripEvent, nowSec: number): Decision {
  switch (event.type) {
    case "TRIP_CREATED":
      return { state: { ...state, status: "PLANNED", timers: [] }, actions: [] };

    case "TRIP_STARTED":
      if (state.status !== "PLANNED") return { state, actions: [] };
      return startTrip(state, nowSec);

    case "TRIP_ENDED":
      if (state.status === "ENDED") return { state, actions: [] };
      return endTrip(state, nowSec, "admin");

    case "TRUCK_UPDATE": {
      let s: TripState = { ...state, truck: event.where, kmFromDestination: event.kmFromDestination ?? state.kmFromDestination };
      const actions: Action[] = [];
      // T2: the GPS shows the truck moving after the planned start.
      if (s.status === "PLANNED" && event.where === "moving" && nowSec >= s.plan.startSec) {
        const d = startTrip(s, nowSec);
        s = d.state;
        actions.push(...d.actions);
      }
      if (event.where === "moving") {
        if (state.truck !== "moving" && state.parkedSinceSec !== null) {
          const parked = nowSec - state.parkedSinceSec;
          if (state.truck === "safe_stop" && parked >= REST_RESET_MIN * 60) {
            s = { ...s, lastRestEndSec: nowSec, watch: false };
            actions.push({ type: "rest_reset", minutes: Math.round(parked / 60) });
          } else if (state.truck === "safe_stop") {
            actions.push({ type: "no_rest_reset", minutes: Math.round(parked / 60) });
          }
        }
        s = { ...s, parkedSinceSec: null };
        if (s.status === "ACTIVE" && s.pendingCall) {
          const d = placeCall(s, s.pendingCall, nowSec);
          s = d.state;
          actions.push(...d.actions);
        }
        return { state: s, actions };
      }
      // Parked.
      if (state.truck === "moving" || state.parkedSinceSec === null) s = { ...s, parkedSinceSec: nowSec };
      // T8: within 2 km of the destination and parked 15+ min.
      if (
        s.status === "ACTIVE" &&
        s.kmFromDestination !== null &&
        s.kmFromDestination <= ARRIVAL_KM &&
        s.parkedSinceSec !== null &&
        nowSec - s.parkedSinceSec >= ARRIVAL_PARKED_MIN * 60
      ) {
        const d = endTrip(s, nowSec, "arrival");
        return { state: d.state, actions: [...actions, ...d.actions] };
      }
      return { state: s, actions };
    }

    case "TIMER_FIRED": {
      const timer = state.timers.find((t) => t.kind === event.kind);
      if (!timer || state.status !== "ACTIVE") return { state: { ...state, timers: without(state.timers, event.kind) }, actions: [] };
      switch (event.kind) {
        case "first_call":
        case "check_in":
          return scheduledCallDue(state, event.kind, nowSec);
        case "promised_stop_followup": {
          const s = { ...state, timers: without(state.timers, "promised_stop_followup") };
          if (state.truck !== "moving") return { state: s, actions: [] };
          return placeCall(s, "promised_stop_followup", nowSec);
        }
        case "silence_callback":
        case "silence_retry": {
          const s = { ...state, timers: without(state.timers, event.kind) };
          const d = placeCall(s, "silence_callback", nowSec);
          // The ladder keeps running until he answers (CALL_ENDED cancels it).
          return { state: { ...d.state, timers: [...d.state.timers, ...without(s.timers, event.kind).filter((t) => t.kind === "silence_retry" || t.kind === "family_alert")] }, actions: d.actions };
        }
        case "family_alert": {
          const s = { ...state, timers: without(state.timers, "family_alert") };
          return { state: s, actions: [{ type: "alert_family", reason: "not_answering" }] };
        }
      }
      return { state, actions: [] };
    }

    case "CALL_UNANSWERED": {
      if (state.status !== "ACTIVE") return { state, actions: [] };
      if (state.truck === "safe_stop") return { state, actions: [{ type: "skip_call", why: "silent but parked at a safe stop · rest, not an emergency" }] };
      const timers: Timer[] = [
        ...without(state.timers, "silence_callback", "silence_retry", "family_alert"),
        { kind: "silence_callback", at: nowSec + SILENCE_CALLBACK_S },
        { kind: "silence_retry", at: nowSec + SILENCE_RETRY_S },
        { kind: "family_alert", at: nowSec + FAMILY_ALERT_S },
      ];
      return {
        state: { ...state, timers },
        actions: timers.slice(-3).map((t) => ({ type: "schedule", timer: t, why: "silence while moving (R5)" }) as Action),
      };
    }

    case "CALL_ENDED": {
      let s: TripState = { ...state, lastCallEndSec: nowSec, timers: without(state.timers, "silence_callback", "silence_retry", "family_alert", "check_in") };
      if (s.status !== "ACTIVE") return { state: s, actions: [] };
      const { min, why } = nextCallDelayMin(s, nowSec);
      const timer: Timer = { kind: "check_in", at: nowSec + min * 60 };
      s = { ...s, timers: [...s.timers, timer] };
      return { state: s, actions: [{ type: "schedule", timer, why: `next call in ${min} min · ${why}` }] };
    }

    case "INBOUND_CALL": {
      const reason = event.missed ? "callback" : "inbound";
      if (state.status !== "ACTIVE") {
        // T9: answered without trip logic; no timers for a PLANNED or ENDED trip.
        return { state, actions: [{ type: "answer_call", reason, variables: null }] };
      }
      const variables = callVariables(state, reason, nowSec);
      const mealAsked = variables.ask_meal === "yes" && !state.mealAsked.includes(variables.meal) ? [...state.mealAsked, variables.meal] : state.mealAsked;
      // The driver's own call counts as the trip's first contact, so a pending first call is dropped.
      const s: TripState = { ...state, calls: state.calls + 1, lastCallStartSec: nowSec, lastMeal: null, mealAsked, timers: without(state.timers, "first_call") };
      return { state: s, actions: [{ type: "answer_call", reason, variables }] };
    }

    case "SIGNAL": {
      const sig = event.signal;
      switch (sig.type) {
        case "meal":
          return { state: { ...state, lastMeal: sig.detail }, actions: [] };
        case "promised_stop": {
          const timer: Timer = { kind: "promised_stop_followup", at: nowSec + PROMISE_FOLLOWUP_MIN * 60 };
          return {
            state: { ...state, timers: [...without(state.timers, "promised_stop_followup"), timer] },
            actions: [{ type: "schedule", timer, why: "promised stop · follow-up if still moving" }],
          };
        }
        case "stop_refused":
        case "sleep_sign":
          return { state: { ...state, watch: true }, actions: [] };
        case "rest_confirmed": {
          if (sig.minutes >= REST_RESET_MIN) {
            const endedAt = nowSec - (sig.agoMin ?? 0) * 60;
            return { state: { ...state, lastRestEndSec: endedAt, watch: false }, actions: [{ type: "rest_reset", minutes: sig.minutes }] };
          }
          return { state, actions: [{ type: "no_rest_reset", minutes: sig.minutes }] };
        }
      }
      return { state, actions: [] };
    }
  }
}

/** Fire every due timer in time order (the scheduler loop). */
export function advanceTrip(state: TripState, nowSec: number): Decision {
  let s = state;
  const actions: Action[] = [];
  for (let guard = 0; guard < 20; guard++) {
    const due = dueTimers(s, nowSec);
    if (!due.length) break;
    const d = tripDecide(s, { type: "TIMER_FIRED", kind: due[0].kind }, Math.max(due[0].at, Math.min(nowSec, due[0].at)));
    s = d.state;
    actions.push(...d.actions);
  }
  return { state: s, actions };
}

/** Status text for the screens (never a transcript). */
export const STATUS_LABEL: Record<TripStatus, { en: string; hi: string }> = {
  PLANNED: { en: "Planned", hi: "Yojana mein" },
  ACTIVE: { en: "Active", hi: "Safar jaari" },
  ENDED: { en: "Ended", hi: "Safar poora" },
};
