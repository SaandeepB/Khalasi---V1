// Not in Figr: built plainly from design tokens
// Client-side trip store for /trips and /trips/new (docs/TRIP_FLOW.md section 2). Demo data.
// If VITE_API_BASE is set the same body is POSTed to the backend; on failure we fall back to local.
// Rule 4: this store carries status, rest events and alerts only, never calls or transcripts.
import { useSyncExternalStore } from "react";
import { DAY_S, fmtClock, hhmm, planTrip, type Town, type TripPlan, type TripStatus } from "../demo/trip";

export type DemoDriver = { id: string; name: string; truck: string; language: string };
// Registered demo drivers (the night desk rows that run NH-44 Nagpur–Jhansi). Simulated.
export const DEMO_DRIVERS: DemoDriver[] = [
  { id: "drv-raju", name: "Raju Yadav", truck: "MH 12 AB 1234", language: "Hindi" },
  { id: "drv-gurpreet", name: "Gurpreet Singh", truck: "PB 10 CD 3390", language: "Punjabi" },
  { id: "drv-mahesh", name: "Mahesh Patil", truck: "MH 14 EF 2210", language: "Marathi" },
  { id: "drv-ravi", name: "Ravi Verma", truck: "UP 32 GH 9087", language: "Hindi" },
];

export type NewTripInput = {
  driverId: string;
  origin: Town;
  destination: Town;
  /** "now" or "HH:MM" today (IST). */
  start: "now" | string;
  vehicleNumber?: string;
  coDriverName?: string;
  coDriverPhone?: string;
};

export type StoredTrip = {
  id: string;
  driver: DemoDriver;
  origin: Town;
  destination: Town;
  /** Seconds since IST midnight of the start day. */
  startSec: number;
  plan: TripPlan;
  status: TripStatus;
  startedAtSec: number | null;
  endedAtSec: number | null;
  vehicleNumber?: string;
  coDriverName?: string;
  coDriverPhone?: string;
  restEvents: number;
  alerts: number;
  source: "local" | "api";
  label: "demo";
};

/* ---------- IST clock ---------- */

const IST_PARTS = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
/** Seconds since IST midnight, on the trip timeline's day 0. */
export function nowIstSec(date = new Date()): number {
  const parts = IST_PARTS.formatToParts(date);
  const get = (t: string) => parseInt(parts.find((p) => p.type === t)?.value ?? "0", 10) % 60;
  const h = parseInt(parts.find((p) => p.type === "hour")?.value ?? "0", 10) % 24;
  return h * 3600 + get("minute") * 60 + get("second");
}

/* ---------- Store ---------- */

let trips: StoredTrip[] = [];
let seq = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => listeners.delete(l);
}
export function useTrips(): StoredTrip[] {
  return useSyncExternalStore(subscribe, () => trips, () => trips);
}
export function getTrips(): StoredTrip[] {
  return trips;
}

function build(input: NewTripInput, id: string, startSec: number, startNow: boolean): StoredTrip {
  const driver = DEMO_DRIVERS.find((d) => d.id === input.driverId) ?? DEMO_DRIVERS[0];
  const plan = planTrip({ origin: input.origin, destination: input.destination, startSec });
  return {
    id,
    driver,
    origin: input.origin,
    destination: input.destination,
    startSec,
    plan,
    status: startNow ? "ACTIVE" : "PLANNED",
    startedAtSec: startNow ? startSec : null,
    endedAtSec: null,
    vehicleNumber: input.vehicleNumber?.trim() || undefined,
    coDriverName: input.coDriverName?.trim() || undefined,
    coDriverPhone: input.coDriverPhone?.trim() || undefined,
    restEvents: 0,
    alerts: 0,
    source: "local",
    label: "demo",
  };
}

/** Resolve the start time: "now" is the IST clock; "HH:MM" is today (tomorrow if already past). */
export function resolveStartSec(start: "now" | string, now = nowIstSec()): number {
  if (start === "now") return now;
  const sec = hhmm(start);
  return sec < now - 60 ? sec + DAY_S : sec;
}

// VITE_API_BASE: empty = local only; "/" = same origin (Docker: nginx proxies /api to the backend); else a full URL.
const RAW_API_BASE = ((import.meta.env.VITE_API_BASE as string | undefined) ?? "").trim();
const API_ENABLED = RAW_API_BASE !== "";
const API_BASE = RAW_API_BASE === "/" ? "" : RAW_API_BASE.replace(/\/$/, "");

async function post(path: string, body: unknown): Promise<Record<string, unknown> | null> {
  if (!API_ENABLED) return null;
  try {
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null; // fall back to local
  }
}

/** Create the trip; "now" also starts it (T1/T2). Returns the stored trip. */
export async function createStoredTrip(input: NewTripInput): Promise<StoredTrip> {
  const startNow = input.start === "now";
  const startSec = resolveStartSec(input.start);
  const driver = DEMO_DRIVERS.find((d) => d.id === input.driverId) ?? DEMO_DRIVERS[0];
  const body = {
    driver_id: driver.id,
    driver_name: driver.name,
    origin: input.origin,
    destination: input.destination,
    start: startNow ? "now" : input.start,
    vehicle_number: input.vehicleNumber || null,
    co_driver_name: input.coDriverName || null,
    co_driver_phone: input.coDriverPhone || null,
  };
  const res = await post("/api/trips", body);
  const id = typeof res?.trip_id === "string" ? res.trip_id : `trip-${seq++}`;
  const trip = build(input, id, startSec, startNow);
  if (res) {
    trip.source = "api";
    if (startNow) await post(`/api/trips/${id}/start`, {});
  }
  trips = [trip, ...trips];
  emit();
  return trip;
}

export async function startStoredTrip(id: string): Promise<void> {
  const now = nowIstSec();
  trips = trips.map((t) => (t.id === id && t.status === "PLANNED" ? { ...t, status: "ACTIVE", startedAtSec: now } : t));
  emit();
  await post(`/api/trips/${id}/start`, {});
}

export async function endStoredTrip(id: string): Promise<void> {
  const now = nowIstSec();
  trips = trips.map((t) => (t.id === id && t.status !== "ENDED" ? { ...t, status: "ENDED", endedAtSec: now } : t));
  emit();
  await post(`/api/trips/${id}/end`, {});
}

/** Next planned call text for the list (T3 before the first call; "—" once the trip ended). */
export function nextPlannedCall(t: StoredTrip): string {
  if (t.status === "ENDED") return "—";
  const fc = t.plan.firstCall;
  if (fc.afterArrival) return "none before arrival";
  const when = fmtClock(fc.at);
  if (t.status === "PLANNED") return `${when} after start`;
  return when;
}

// Seed: Raju's tonight trip, as in the backend seed (Nagpur → Jhansi, 19:00). Simulated.
if (trips.length === 0) {
  const seed = build(
    { driverId: "drv-raju", origin: "Nagpur", destination: "Jhansi", start: "19:00", vehicleNumber: "MH 12 AB 1234" },
    "trip-demo",
    hhmm("19:00"),
    true,
  );
  trips = [{ ...seed, restEvents: 1 }];
}
