// Khalasi demo engine. Mirrors khalasi-night-call-states.mermaid plus the trip flow (trip.ts).
// All times are simulated seconds since t = 0; the clock reads `clockBase + t` on the trip timeline
// (seconds since 00:00 IST of the start day). A fresh sim puts t = 0 at the planned trip start.
import {
  MEAL_LABEL,
  MEAL_QUESTION,
  advanceTrip,
  createTrip,
  fmtClock,
  hhmm,
  kmFromStartAt,
  mealWindow,
  nextCallDelayMin,
  nextSafeStop,
  nextTimer,
  tripDecide,
  type Action,
  type CallReason,
  type CallVariables,
  type TimerKind,
  type Town,
  type TripEvent,
  type TripState,
  type TripStatus,
} from "./trip";

export type Speaker = "khalasi" | "raju";
export type Flag = { label: string; at: number };
export type Line = {
  id: number;
  at: number;
  /** Seconds into the call the line belongs to (what the transcript shows). */
  callT: number;
  speaker: Speaker;
  hi: string;
  en: string;
  flags?: Flag[];
};
export type LogKind =
  | "call"
  | "stop"
  | "nudge"
  | "callback"
  | "alert"
  | "schedule"
  | "resolve"
  | "info";
export type Tone = "neutral" | "amber" | "red" | "green";
export type LogEntry = {
  id: number;
  at: number;
  kind: LogKind;
  text: string;
  tone: Tone;
};
export type Mode =
  | "idle"
  | "talking"
  | "sleepy"
  | "pitch"
  | "promised"
  | "resting"
  | "darkBrief"
  | "darkStretch"
  | "quiet"
  | "escalating"
  | "alert"
  | "safe";
export type Truck = "moving" | "dhaba" | "highway";
export type EscKind = "noAnswer" | "unreachable";
export type Esc = { kind: EscKind; start: number; fired: number[] };
type Beat = { at: number; run: (s: Sim) => Sim };

export type TripSetup = { origin: Town; destination: Town; startSec: number };
export const DEFAULT_SETUP: TripSetup = { origin: "Nagpur", destination: "Jhansi", startSec: hhmm("19:00") };

export type Sim = {
  t: number;
  started: boolean;
  mode: Mode;
  truck: Truck;
  lines: Line[];
  log: LogEntry[];
  queue: Beat[];
  esc: Esc | null;
  signs: number;
  onCall: boolean;
  nextCallAt: number | null;
  restStart: number | null;
  lastRestAt: number;
  promiseAt: number | null;
  promiseFollowed: boolean;
  stop: string;
  seq: number;
  /** Trip flow (TRIP_FLOW section 3), the pure mirror of the backend engine. */
  trip: TripState;
  setup: TripSetup;
  /** Trip-timeline seconds at t = 0. */
  clockBase: number;
  /** t when the current (or last) call began. */
  callStartT: number;
};

export const MILESTONES = [
  { at: 15, label: "Nudge" },
  { at: 45, label: "Call-back" },
  { at: 90, label: "Second try" },
  { at: 150, label: "Sunita alerted" },
] as const;
export const ALERT_AT = 150;

// Legacy anchor: the Figr scenes start at Raju's missed call, 12:10 am, 5 h 10 min after a 7:00 pm start.
const LEGACY_BASE_SEC = 10 * 60;
const INBOUND_SCENE_OFFSET_S = (5 * 60 + 10) * 60;

export function clock(t: number, withPeriod = true, baseSec = LEGACY_BASE_SEC): string {
  return fmtClock(baseSec + t, withPeriod);
}
export function simClock(s: Sim, t = s.t, withPeriod = true): string {
  return clock(t, withPeriod, s.clockBase);
}
export function tripSec(s: Sim, t = s.t): number {
  return s.clockBase + t;
}
export function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, "0")}`;
}
export function hm(sec: number): string {
  const min = Math.max(0, Math.floor(sec / 60));
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}
const plain = (name: string) => name.replace(/ \(demo\)$/, "");

export function initialSim(setup: TripSetup = DEFAULT_SETUP): Sim {
  return {
    t: 0,
    started: false,
    mode: "idle",
    truck: "moving",
    lines: [],
    log: [],
    queue: [],
    esc: null,
    signs: 0,
    onCall: false,
    nextCallAt: null,
    restStart: null,
    lastRestAt: 0,
    promiseAt: null,
    promiseFollowed: false,
    stop: "Sharma Dhaba",
    seq: 1,
    trip: createTrip({ ...setup }),
    setup,
    clockBase: setup.startSec,
    callStartT: 0,
  };
}

function say(s: Sim, speaker: Speaker, hi: string, en: string, flags?: string[]): Sim {
  const line: Line = {
    id: s.seq,
    at: s.t,
    callT: s.t - s.callStartT,
    speaker,
    hi,
    en,
    flags: flags?.map((label) => ({ label, at: s.t - s.callStartT })),
  };
  return { ...s, seq: s.seq + 1, lines: [...s.lines, line] };
}
function log(s: Sim, kind: LogKind, text: string, tone: Tone = "neutral"): Sim {
  return { ...s, seq: s.seq + 1, log: [...s.log, { id: s.seq, at: s.t, kind, text, tone }] };
}
function sign(s: Sim, count: number): Sim {
  const signs = s.signs + count;
  const mode = s.mode === "talking" ? "sleepy" : s.mode;
  // T5: a sleep sign puts the trip in watch mode (calls every 15 min until a 30-min rest).
  return feed({ ...s, signs, mode }, { type: "SIGNAL", signal: { type: "sleep_sign" } });
}
function schedule(s: Sim, steps: [number, (s: Sim) => Sim][]): Sim {
  const last = s.queue.length ? s.queue[s.queue.length - 1].at : s.t;
  const base = Math.max(s.t, last) + 0.5;
  return { ...s, queue: [...s.queue, ...steps.map(([d, run]) => ({ at: base + d, run }))] };
}

/* ---------- Trip flow bridge ---------- */

const TIMER_LABEL: Record<TimerKind, string> = {
  first_call: "Khalasi's first call",
  check_in: "Next call",
  promised_stop_followup: "Promised-stop follow-up",
  silence_callback: "Call-back",
  silence_retry: "Second try",
  family_alert: "Family alert",
};

function feed(s: Sim, event: TripEvent): Sim {
  const d = tripDecide(s.trip, event, tripSec(s));
  return applyActions({ ...s, trip: d.state }, d.actions);
}
function advance(s: Sim): Sim {
  const d = advanceTrip(s.trip, tripSec(s));
  if (!d.actions.length && d.state === s.trip) return s;
  return applyActions({ ...s, trip: d.state }, d.actions);
}

function applyActions(s: Sim, actions: Action[]): Sim {
  let n = s;
  const { origin, destination } = n.trip.plan;
  for (const a of actions) {
    switch (a.type) {
      case "trip_started":
        n = { ...n, started: true, lastRestAt: n.t };
        n = log(n, "info", `Trip started · ${origin} → ${destination} · left ${simClock(n)}`, "green");
        break;
      case "schedule": {
        const at = simClock(n, a.timer.at - n.clockBase);
        n = log(n, "schedule", a.timer.kind === "first_call" ? a.why : `${TIMER_LABEL[a.timer.kind]} at ${at} · ${a.why}`);
        break;
      }
      case "cancel_timers":
        n = log(n, "info", `Trip ended · ${a.count} timer${a.count === 1 ? "" : "s"} cancelled · no more calls`);
        break;
      case "wait_for_truck":
        n = log(n, "info", `${TIMER_LABEL[a.pending === "check_in" ? "check_in" : "first_call"]} due, but the truck is parked at ${n.stop} · Khalasi waits until it moves`, "green");
        break;
      case "skip_call":
        n = log(n, "info", `Call skipped · ${a.why}`);
        break;
      case "place_call":
        n = placeCall(n, a.reason, a.variables);
        break;
      case "answer_call":
        n = a.variables
          ? log(n, "call", `Missed call from Raju · Khalasi called back · trip ${origin} → ${destination}`)
          : log(n, "call", "Missed call from Raju · Khalasi called back · No active trip, answered without trip logic", "amber");
        break;
      case "alert_family":
        n = { ...n, mode: "alert" };
        n = log(n, "alert", "Sunita alerted · Raju hasn't answered for 2½ minutes", "red");
        break;
      case "rest_reset":
      case "no_rest_reset":
        break; // setTruck and restConfirmed already log these
      case "trip_ended":
        n = { ...n, mode: "idle", onCall: false, queue: [], esc: null, nextCallAt: null, promiseAt: null, promiseFollowed: false };
        break;
    }
  }
  return n;
}

function firstLineEn(v: CallVariables): string {
  const q = MEAL_QUESTION[v.meal].en;
  if (v.call_reason === "first_call" && v.ask_meal === "yes") {
    return `Ustaad! This is Khalasi. It's been ${hoursEn(v.hours_driven)} hours since you left ${v.origin}. ${q}`;
  }
  if (v.ask_meal === "yes") return `Ustaad! This is Khalasi. Just checking in. ${q}`;
  return "Ustaad! This is Khalasi. Just checking in. Where have you reached?";
}
function hoursEn(word: string): string {
  const map: Record<string, string> = { ek: "one", do: "two", teen: "three", chaar: "four", paanch: "five", chhah: "six", saat: "seven", aath: "eight", nau: "nine", das: "ten" };
  return map[word] ?? word;
}
function endCall(s: Sim): Sim {
  const n: Sim = { ...s, onCall: false, mode: s.mode === "alert" || s.mode === "escalating" ? s.mode : "idle" };
  return feed(n, { type: "CALL_ENDED" });
}

function placeCall(s: Sim, reason: CallReason, v: CallVariables): Sim {
  const plan = s.trip.plan;
  const km = kmFromStartAt(plan, tripSec(s));
  const stop = nextSafeStop(plan, km);
  const stopName = stop ? plain(stop.name) : "agla petrol pump";
  const aheadKm = stop?.aheadKm ?? 10;
  let n: Sim = { ...s, started: true, onCall: true, mode: "talking", callStartT: s.t, queue: [], stop: stopName };

  if (reason === "first_call") {
    n = log(n, "call", `Khalasi calling Raju · first call of the trip · ${MEAL_LABEL[v.meal].en} window · ask_meal ${v.ask_meal}`);
    return schedule(n, [
      [0.5, (x) => say(x, "khalasi", v.first_line, firstLineEn(v))],
      [
        6,
        (x) => {
          let m = say(x, "raju", "Nahi Ustaad, abhi tak nahi khaya.", "No, I haven't eaten yet.");
          m = feed(m, { type: "SIGNAL", signal: { type: "meal", detail: "not_eaten" } });
          return log(m, "info", "Signal · meal = not_eaten");
        },
      ],
      [
        11,
        (x) => {
          let m: Sim = { ...x, mode: "pitch" };
          m = say(
            m,
            "khalasi",
            `Aage ${stopName} ${aheadKm} km pe hai. Wahan khaana aur aadha ghanta aaram?`,
            `${stopName} is ${aheadKm} km ahead. A meal there and a half-hour rest?`,
          );
          return log(m, "stop", `Rest stop suggested · ${stop?.name ?? stopName}, ${aheadKm} km · meal and 30-minute rest`, "amber");
        },
      ],
      [
        18,
        (x) => {
          let m = say(x, "raju", `Theek hai, ${stopName} pe rukta hoon.`, `Okay, I'll stop at ${stopName}.`);
          m = { ...m, mode: "promised", promiseAt: m.t, promiseFollowed: false };
          return log(m, "schedule", `Promised stop · follow-up at ${simClock(m, m.t + 600)} if still moving`);
        },
      ],
      [23, (x) => say(x, "khalasi", "Badhiya. Aaram se khaana khao, aadha ghanta aaram karo.", "Good. Eat in peace and rest for half an hour.")],
    ]);
  }

  if (reason === "stopped_check") {
    n = log(n, "call", "Khalasi calling Raju · truck stopped on the highway (stopped_check)", "amber");
    return schedule(n, [
      [0.5, (x) => say(x, "khalasi", "Ustaad, gaadi side mein hai? Sab theek?", "Ustaad, is the truck on the side? All okay?")],
      [5, (x) => say(x, "raju", "Haan, bas paanch minute ruka hoon.", "Yes, I've just stopped for five minutes.")],
      [9, (x) => say(x, "khalasi", `Parking light aur indicator on rakho. Aage ${stopName} ${aheadKm} km pe hai.`, `Keep the parking lights and indicators on. ${stopName} is ${aheadKm} km ahead.`)],
      [13, (x) => endCall(log(x, "info", "Call ended · log_status parked_resting"))],
    ]);
  }

  if (reason === "promised_stop_followup") {
    n = log(n, "call", "Khalasi calling Raju · promised stop, still moving", "amber");
    return schedule(n, [
      [0.5, (x) => say(x, "khalasi", "Ustaad, dhaba nahi aaya?", "Ustaad, no dhaba yet?")],
      [5, (x) => say(x, "raju", `Bas aa gaya, ${stopName} saamne hai.`, `Almost there, ${stopName} is just ahead.`)],
      [9, (x) => endCall(log(x, "info", "Call ended · log_status driving_alert"))],
    ]);
  }

  if (reason === "silence_callback") {
    return log(n, "callback", "Call-back · silence while moving", "amber");
  }

  // check_in and anything else: a short scheduled call that ends on its own (T5 then schedules the next).
  n = log(n, "call", `Khalasi calling Raju · check-in · ${MEAL_LABEL[v.meal].en} window · ask_meal ${v.ask_meal}`);
  const town = nearestTown(plan.origin, plan.destination, km);
  return schedule(n, [
    [0.5, (x) => say(x, "khalasi", v.first_line, firstLineEn(v))],
    [5, (x) => say(x, "raju", `Sab theek Ustaad. ${town} ke paas hoon.`, `All fine, Ustaad. I'm near ${town}.`)],
    [9, (x) => say(x, "khalasi", "Badhiya. Neend aaye toh turant phone karna.", "Good. Call me at once if you feel sleepy.")],
    [12, (x) => endCall(log(x, "info", "Call ended · log_status driving_alert"))],
  ]);
}

function nearestTown(origin: Town, destination: Town, kmFromStart: number): string {
  // Towns between origin and destination on the seeded route, nearest by km.
  const towns = [
    { name: "Nagpur", km: 0 },
    { name: "Seoni", km: 130 },
    { name: "Lakhnadon", km: 195 },
    { name: "Sagar", km: 390 },
    { name: "Lalitpur", km: 500 },
    { name: "Jhansi", km: 600 },
  ];
  const fromKm = towns.find((t) => t.name === origin)?.km ?? 0;
  const toKm = towns.find((t) => t.name === destination)?.km ?? 600;
  const abs = fromKm + kmFromStart;
  return towns
    .filter((t) => t.km >= fromKm && t.km <= toKm)
    .reduce((a, b) => (Math.abs(a.km - abs) <= Math.abs(b.km - abs) ? a : b)).name;
}

/* ---------- Scene 0: trip setup ---------- */

/** Change From / To / Start while the trip is still planned. */
export function setTripSetup(s: Sim, setup: TripSetup): Sim {
  if (s.trip.status !== "PLANNED" || s.started) return s;
  return initialSim(setup);
}

/** Admin presses Start (T2). */
export function startTrip(s: Sim): Sim {
  if (s.trip.status !== "PLANNED") return s;
  return feed(s, { type: "TRIP_STARTED" });
}

/** Admin presses End (T8): every timer is cancelled, no more calls. */
export function endTrip(s: Sim): Sim {
  if (s.trip.status === "ENDED") return s;
  return feed(s, { type: "TRIP_ENDED" });
}

/** Jump the clock to the first-call time and let T4 decide what happens. */
export function skipToFirstCall(s: Sim): Sim {
  const timer = s.trip.timers.find((t) => t.kind === "first_call");
  if (!timer || s.trip.status !== "ACTIVE" || s.onCall) return s;
  const target = timer.at - s.clockBase;
  let n: Sim = { ...s, started: true, t: Math.max(s.t, target) };
  n = log(n, "info", `Clock moved to ${simClock(n)} · first-call time`);
  return advance(n);
}

/** Raju reports a rest on the call (T7): 30+ min resets the 5-hour clock. */
export function restConfirmed(s: Sim, minutes: number): Sim {
  const reset = minutes >= 30;
  let n = say(s, "raju", `Haan, ${minutes} minute so liya tha abhi.`, `Yes, I just slept for ${minutes} minutes.`);
  n = feed(n, { type: "SIGNAL", signal: { type: "rest_confirmed", minutes, agoMin: 0 } });
  if (reset) n = { ...n, lastRestAt: n.t, mode: n.mode === "sleepy" ? "talking" : n.mode };
  n = say(n, "khalasi", reset ? "Badhiya, phir toh aap fresh ho." : "Thoda kam hai. Agle dhabe pe aadha ghanta aaram karna.", reset ? "Good, then you're fresh." : "That's a bit short. Rest half an hour at the next dhaba.");
  return log(n, "info", reset ? `Rest confirmed · ${minutes} min · 5-hour clock reset` : `Rest confirmed · ${minutes} min · under 30 min, clock not reset`, reset ? "green" : "neutral");
}

/* ---------- Scripts ---------- */

/** "Driver calls in": Raju's missed call, answered with the trip's variables (T9). */
export function startCall(s: Sim): Sim {
  let n: Sim = s;
  if (n.trip.status === "PLANNED" && !n.started) {
    // Demo shortcut for the Figr scenes: the trip starts at its planned time (t = 0) and the clock
    // jumps to Raju's missed call 5 h 10 min later (12:10 am for a 7:00 pm start). His own call is the
    // trip's first contact, so the first call that was due at 5 h is dropped.
    n = feed(n, { type: "TRIP_STARTED" });
    n = { ...n, t: n.t + INBOUND_SCENE_OFFSET_S, trip: { ...n.trip, timers: n.trip.timers.filter((t) => t.kind !== "first_call") } };
  }
  n = feed(n, { type: "INBOUND_CALL", missed: true });
  n = { ...n, started: true, onCall: true, mode: "talking", callStartT: n.t, queue: [], stop: "Sharma Dhaba" };
  return schedule(n, [
    [0.5, (x) => say(x, "khalasi", "Ustaad, chai pi aapne?", "Ustaad, have you had chai?")],
    [6, (x) => say(x, "raju", "Haan, Seoni mein pi thi.", "Yes, I had it at Seoni.")],
    [11, (x) => say(x, "khalasi", "Aaj Jhansi tak jaana hai na?", "You're going all the way to Jhansi today, right?")],
    [
      18,
      (x) => sign(say(x, "raju", "Haan… Jhansi.", "Yes… Jhansi.", ["Slow reply 4.2 s"]), 1),
    ],
    [25, (x) => say(x, "khalasi", "Ghar pe Sunita ji se baat hui aaj?", "Did you talk to Sunita at home today?")],
    [
      32,
      (x) =>
        sign(
          say(x, "raju", "Hmm… (jamhai) …kya poocha?", "Hmm… (yawns) …what did you ask?", [
            "Yawn",
            "Confused answer",
          ]),
          2,
        ),
    ],
    [
      38,
      (x) => {
        let n = { ...x, mode: "pitch" as Mode, stop: "Sharma Dhaba" };
        n = say(n, "khalasi", "Ustaad, agle dhabe pe truck lagao.", "Ustaad, pull over at the next dhaba.");
        return log(n, "stop", "Rest stop suggested · Sharma Dhaba, 6 km", "amber");
      },
    ],
    [42, (x) => say(x, "khalasi", "20 minute so jao.", "Sleep for 20 minutes.")],
    [
      49,
      (x) => {
        let n = say(x, "raju", "Theek hai, Sharma Dhaba pe rukta hoon.", "Okay, I'll stop at Sharma Dhaba.");
        n = { ...n, mode: "promised", promiseAt: n.t, promiseFollowed: false };
        return log(n, "schedule", `Promised stop · follow-up at ${simClock(n, n.t + 600)} if still moving`);
      },
    ],
    [
      55,
      (x) => say(x, "khalasi", "Badhiya, Sharma Dhaba 6 km pe hai.", "Good, Sharma Dhaba is 6 km away."),
    ],
  ]);
}

export function darkStretchAhead(s: Sim): Sim {
  let n: Sim = { ...s, mode: "darkBrief", stop: "Apna Ghar" };
  n = log(n, "info", "Dark stretch in 18 min · 5h+ since last rest", "amber");
  return schedule(n, [
    [
      0.5,
      (x) =>
        say(
          x,
          "khalasi",
          `Ustaad, aap shaam 7 baje nikle the, ab raat ke ${simClock(x, x.t, false)} ho gaye.`,
          `Ustaad, you left at 7 in the evening, and now it's ${simClock(x, x.t, false)} at night.`,
        ),
    ],
    [6, (x) => say(x, "khalasi", "Paanch ghante se zyada ho gaye bina ruke.", "That's more than five hours without a stop.")],
    [11, (x) => say(x, "raju", "Haan, pata hai.", "Yes, I know.")],
    [
      15,
      (x) =>
        say(
          x,
          "khalasi",
          "Aage lagbhag 40 minute network nahi milega, aur Jhansi abhi 3 ghante door hai.",
          "There's no network for about 40 minutes ahead, and Jhansi is still 3 hours away.",
        ),
    ],
    [22, (x) => say(x, "khalasi", "8 km pe Apna Ghar hai.", "There's an Apna Ghar at 8 km.")],
    [26, (x) => say(x, "khalasi", "Wahan aadha ghanta ruk jao?", "Will you stop there for half an hour?")],
    [32, (x) => say(x, "raju", "Nahi, subah tak Jhansi pahunchna hai.", "No, I have to reach Jhansi by morning.")],
    [37, (x) => say(x, "khalasi", "Network aate hi main phone karunga", "I'll call you as soon as there's network")],
    [
      40,
      (x) => {
        let n: Sim = { ...x, mode: "darkStretch", onCall: false, nextCallAt: x.t + 2400 };
        n = feed(n, { type: "SIGNAL", signal: { type: "stop_refused" } });
        n = log(n, "info", "Stop refused · rest clock not reset · watch mode");
        return log(n, "schedule", `Call ended · call scheduled for stretch exit, about ${simClock(x, x.t + 2400)}`);
      },
    ],
  ]);
}

export function driverSaysChup(s: Sim): Sim {
  return schedule(s, [
    [0.5, (x) => say(x, "raju", "Chup karo yaar, thodi der shanti chahiye.", "Quiet, yaar, I need some peace for a while.")],
    [4, (x) => say(x, "khalasi", "Theek hai, 10 minute baad baat karte hain", "Okay, let's talk in 10 minutes")],
    [
      7,
      (x) => {
        const n: Sim = { ...x, mode: "quiet", onCall: false, nextCallAt: x.t + 600 };
        return log(n, "schedule", `Quiet mode · call ended, call-back at ${simClock(x, x.t + 600)}`);
      },
    ],
  ]);
}

export function noAnswer(s: Sim): Sim {
  if (s.truck === "dhaba") {
    const n: Sim = { ...s, mode: "resting", restStart: s.restStart ?? s.t };
    return log(n, "info", "Raju silent, truck stopped at dhaba · no escalation", "green");
  }
  // The console's kilometre stones are the R5 ladder; trip.ts carries the same ladder for the tests.
  const n: Sim = { ...s, queue: [], mode: "escalating", esc: { kind: "noAnswer", start: s.t, fired: [] } };
  return log(n, "info", "Raju stopped answering · truck moving", "amber");
}

export function phoneUnreachable(s: Sim): Sim {
  if (s.mode === "darkStretch") {
    return log(s, "info", "Phone unreachable inside known dark stretch · holding until it ends");
  }
  const n: Sim = {
    ...s,
    queue: [],
    onCall: false,
    mode: "escalating",
    esc: { kind: "unreachable", start: s.t, fired: [] },
  };
  return log(n, "info", "Call dropped · phone off or out of coverage", "amber");
}

export function rajuAnswers(s: Sim): Sim {
  const wasAlert = s.mode === "alert";
  let n: Sim = { ...s, esc: null, onCall: true, mode: wasAlert ? "safe" : "talking", callStartT: s.onCall ? s.callStartT : s.t };
  n = say(n, "raju", "Haan haan, sun raha hoon.", "Yes, yes, I'm listening.");
  n = log(n, "resolve", wasAlert ? "Raju answered · Sunita told he's safe" : "Raju answered · escalation stopped", "green");
  if (wasAlert) n = schedule(n, [[4, (x) => ({ ...x, mode: "talking" })]]);
  return n;
}

export function sunitaMarksSafe(s: Sim): Sim {
  let n: Sim = { ...s, esc: null, mode: "safe" };
  n = log(n, "resolve", "Sunita marked Raju safe · asked if it was a false alarm", "green");
  return schedule(n, [
    [
      3,
      (x) => {
        let m: Sim = { ...x, onCall: true, callStartT: x.t };
        m = log(m, "call", "Khalasi calling Raju back");
        return say(m, "khalasi", "Ustaad, Sunita ji ne bataya aap theek ho.", "Ustaad, Sunita told us you're okay.");
      },
    ],
    [7, (x) => ({ ...x, mode: "talking" })],
  ]);
}

export function setTruck(s: Sim, truck: Truck): Sim {
  if (truck === s.truck) return s;
  let n: Sim = { ...s, truck };
  const where = truck === "dhaba" ? "safe_stop" : truck;
  if (truck === "dhaba") {
    n = { ...n, queue: [], esc: null, mode: "resting", restStart: n.t, onCall: n.onCall };
    if (s.esc) n = log(n, "resolve", `Stopped at ${s.stop} · escalation stopped`, "green");
    else n = log(n, "stop", `Resting at ${s.stop} · rest clock resets after 30 min`, "green");
    return feed(n, { type: "TRUCK_UPDATE", where });
  }
  if (s.truck === "dhaba" && s.restStart !== null) {
    const rested = n.t - s.restStart;
    const reset = rested >= 1800;
    n = { ...n, restStart: null, lastRestAt: reset ? n.t : n.lastRestAt, mode: n.mode === "resting" ? (n.onCall ? "talking" : "idle") : n.mode };
    n = log(n, "info", reset ? "Back on the road · rest clock reset" : `Back on the road · rested ${mmss(rested)}, clock not reset`);
  }
  if (truck === "highway") {
    n = log(n, "info", "Stopped on highway · silence escalates as if moving", "amber");
  }
  return feed(n, { type: "TRUCK_UPDATE", where });
}

/* ---------- Tick ---------- */

function fireMilestone(s: Sim, m: number): Sim {
  const e = s.esc!;
  let n: Sim = { ...s, esc: { ...e, fired: [...e.fired, m] } };
  const unreachable = e.kind === "unreachable";
  if (m === 15) {
    if (unreachable) return n;
    n =
      s.truck === "highway"
        ? say(n, "khalasi", "Ustaad, gaadi side mein hai? Sab theek?", "Ustaad, is the truck on the side? All okay?")
        : say(n, "khalasi", "Ustaad, sun rahe ho?", "Ustaad, can you hear me?");
    return log(n, "nudge", "Nudge on the call", "amber");
  }
  if (m === 45) {
    n = { ...n, onCall: false };
    return log(n, "callback", unreachable ? "Call-back · phone unreachable" : "Call-back · rang, no answer", "amber");
  }
  if (m === 90) {
    return log(n, "callback", unreachable ? "Second try · phone unreachable" : "Second try · rang, no answer", "red");
  }
  n = { ...n, mode: "alert" };
  return log(
    n,
    "alert",
    unreachable
      ? "Sunita alerted · Raju's phone is unreachable. He may be in a no-network stretch."
      : "Sunita alerted · Raju hasn't answered for 2½ minutes",
    "red",
  );
}

export function tick(prev: Sim, dt: number): Sim {
  if (!prev.started) return prev;
  let s: Sim = { ...prev, t: prev.t + dt };

  while (s.queue.length && s.queue[0].at <= s.t) {
    const [beat, ...rest] = s.queue;
    s = beat.run({ ...s, queue: rest });
  }

  if (s.esc) {
    const elapsed = s.t - s.esc.start;
    for (const m of MILESTONES) {
      if (elapsed >= m.at && !s.esc!.fired.includes(m.at)) s = fireMilestone(s, m.at);
    }
  }

  if (s.mode === "promised" && s.promiseAt !== null && !s.promiseFollowed && s.t - s.promiseAt >= 600 && s.truck !== "dhaba") {
    s = { ...s, promiseFollowed: true };
    s = say(s, "khalasi", "Ustaad, dhaba nahi aaya?", "Ustaad, no dhaba yet?");
    s = log(s, "nudge", "Promise follow-up · still moving after 10 min", "amber");
  }

  if (s.mode === "quiet" && s.nextCallAt !== null && s.t >= s.nextCallAt) {
    s = { ...s, mode: "talking", onCall: true, nextCallAt: null, callStartT: s.t };
    s = log(s, "call", "Quiet mode over · Khalasi called Raju back");
    s = say(s, "khalasi", "Ustaad, ab baat karein?", "Ustaad, shall we talk now?");
  }

  // Trip timers (first call, check-ins): fire whatever is due on the trip timeline.
  if (!s.onCall && !s.esc) s = advance(s);

  return s;
}

export function runFor(s: Sim, seconds: number): Sim {
  let n = s;
  for (let i = 0; i < seconds * 4; i++) n = tick(n, 0.25);
  return n;
}

export function presetSim(preset?: string): Sim {
  if (!preset) return initialSim();
  let s = runFor(startCall(initialSim()), 58);
  if (preset === "sleep") return s;
  if (preset === "dark") return runFor(darkStretchAhead(s), 44);
  if (preset === "alert") return runFor(noAnswer(s), 158);
  if (preset === "unreachable") return runFor(phoneUnreachable(s), 158);
  return s;
}

/* ---------- Derived ---------- */

export type Level = "green" | "amber" | "red";
export function levelOf(s: Sim): Level {
  if (s.mode === "alert") return "red";
  if (s.mode === "escalating" && s.esc && s.t - s.esc.start >= 90) return "red";
  if (["sleepy", "pitch", "promised", "darkBrief", "darkStretch", "escalating"].includes(s.mode)) return "amber";
  return "green";
}

/** Small trip summary for the top bar: status, meal window, next planned call. */
export function tripSummary(s: Sim): { status: TripStatus; meal: string; nextCall: string } {
  const tr = s.trip;
  const now = tripSec(s);
  const meal = `${MEAL_LABEL[mealWindow(now, tr.config)].en} window`;
  let nextCall: string;
  if (tr.status === "PLANNED") nextCall = tr.plan.firstCall.afterArrival ? "no call before arrival" : `first call ${fmtClock(tr.plan.firstCall.at)} (after start)`;
  else if (tr.status === "ENDED") nextCall = "no more calls";
  else if (s.nextCallAt !== null) nextCall = `next call ${simClock(s, s.nextCallAt)}`;
  else {
    const nt = nextTimer({ ...tr, timers: tr.timers.filter((t) => t.kind === "first_call" || t.kind === "check_in") });
    if (nt) nextCall = `${nt.kind === "first_call" ? "first call" : "next call"} ${simClock(s, nt.at - s.clockBase)}`;
    else if (s.onCall) {
      const d = nextCallDelayMin(tr, now);
      nextCall = `next call ${d.min} min after this one`;
    } else if (tr.pendingCall) nextCall = "next call when the truck moves";
    else nextCall = "no call scheduled";
  }
  return { status: tr.status, meal, nextCall };
}

export function stateLabel(s: Sim): { title: string; detail: string } {
  switch (s.mode) {
    case "idle": {
      const tr = s.trip;
      if (tr.status === "PLANNED") return { title: "Trip planned", detail: `Raju is parked at ${tr.plan.origin} · starts ${simClock(s, tr.plan.startSec - s.clockBase)}` };
      if (tr.status === "ENDED") return { title: "Trip ended", detail: "Every timer cancelled · no more calls" };
      const nt = nextTimer(tr);
      return { title: "On the road", detail: nt ? `${TIMER_LABEL[nt.kind]} at ${simClock(s, nt.at - s.clockBase)}` : tr.pendingCall ? "Call waits until the truck moves" : "No call scheduled" };
    }
    case "talking":
      return { title: "Talking", detail: "Raju sounds alert" };
    case "sleepy":
      return { title: "Sleep signs heard", detail: "A rest stop is suggested at 2 signs" };
    case "pitch":
      return { title: "Suggesting a rest stop", detail: `${s.stop} ahead` };
    case "promised": {
      const left = s.promiseAt !== null ? 600 - (s.t - s.promiseAt) : 0;
      return {
        title: "Promised stop",
        detail: s.promiseFollowed ? "Followed up, still moving" : `Follow-up in ${mmss(left)} if still moving`,
      };
    }
    case "resting":
      return {
        title: `Resting at ${s.stop}`,
        detail: s.restStart !== null ? `Rested ${mmss(s.t - s.restStart)} · clock resets at 30:00` : "",
      };
    case "darkBrief":
      return { title: "Before the dark stretch", detail: "About 40 min with no network ahead" };
    case "darkStretch":
      return { title: "In dark stretch", detail: `Call scheduled for about ${simClock(s, s.nextCallAt ?? s.t)}` };
    case "quiet":
      return { title: "Quiet mode", detail: `Call-back at ${simClock(s, s.nextCallAt ?? s.t)}` };
    case "escalating":
      return {
        title: s.esc?.kind === "unreachable" ? "Phone unreachable" : "No answer",
        detail: s.truck === "highway" ? "Truck stopped on highway" : "Truck moving",
      };
    case "alert":
      return { title: "Sunita alerted", detail: "Backup contact is next" };
    case "safe":
      return { title: "Marked safe", detail: "Khalasi is calling Raju back" };
  }
}
