// Not in Figr: built plainly from design tokens
// Trip setup form (/trips/new), docs/TRIP_FLOW.md section 2. Labels in English with Hindi below.
// From and To are restricted to the seeded NH-44 towns (free-text places need a maps API, see
// docs/open-questions.md). The plan preview shows before saving. Demo data throughout (rule 8).
import { useMemo, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { CalendarClock, MapPin, PhoneCall, WifiOff } from "lucide-react";
import {
  TOWN_NAMES,
  fmt24,
  fmtClock,
  fmtDuration,
  isBefore,
  planTrip,
  type Town,
} from "../demo/trip";
import { DEMO_DRIVERS, createStoredTrip, nowIstSec, resolveStartSec } from "../trips/store";
import { DemoChip } from "./Trips";

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink";
const field =
  "h-12 w-full rounded-control border border-line bg-night px-3 text-lg text-ink placeholder:text-ink-faint hover:border-line-strong " + focusRing;

export default function TripNew() {
  const navigate = useNavigate();
  const [driverId, setDriverId] = useState(DEMO_DRIVERS[0].id);
  const [origin, setOrigin] = useState<Town>("Nagpur");
  const [destination, setDestination] = useState<Town>("Jhansi");
  const [startMode, setStartMode] = useState<"now" | "time">("now");
  const [startTime, setStartTime] = useState(() => fmt24(nowIstSec()));
  const [vehicleNumber, setVehicleNumber] = useState("");
  const [coDriverName, setCoDriverName] = useState("");
  const [coDriverPhone, setCoDriverPhone] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const routeOk = isBefore(origin, destination);
  const start: "now" | string = startMode === "now" ? "now" : startTime;
  const plan = useMemo(() => {
    if (!routeOk) return null;
    try {
      return planTrip({ origin, destination, startSec: resolveStartSec(start) });
    } catch {
      return null;
    }
  }, [origin, destination, start, routeOk]);

  const submit = async () => {
    if (!plan || saving) return;
    setSaving(true);
    setError(null);
    try {
      await createStoredTrip({ driverId, origin, destination, start, vehicleNumber, coDriverName, coDriverPhone });
      navigate("/trips");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the trip");
      setSaving(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-night text-ink">
      <header className="flex h-[76px] shrink-0 items-center justify-between gap-8 border-b border-line bg-panel px-6">
        <div className="flex items-baseline gap-3">
          <span className="text-2xl font-bold tracking-tight text-magenta">Khalasi</span>
          <span className="text-lg text-ink-muted">· New trip</span>
          <DemoChip />
        </div>
        <Link to="/trips" className={`rounded-control border border-line px-4 py-2 text-base text-ink-muted hover:border-line-strong hover:text-ink ${focusRing}`}>
          Back to trips
        </Link>
      </header>

      <main className="grid flex-1 grid-cols-1 gap-4 p-5 lg:grid-cols-[minmax(0,560px)_minmax(0,1fr)]">
        <form
          aria-label="Trip setup"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
          className="flex flex-col gap-5 rounded-panel border border-line bg-panel p-5"
        >
          <div className="leading-tight">
            <h1 className="text-xl font-semibold">Trip setup</h1>
            <p lang="hi" className="text-base text-ink-muted">
              Safar ki jaankari
            </p>
          </div>

          <Field id="driver" en="Driver" hi="Driver (registered drivers only)">
            <select id="driver" value={driverId} onChange={(e) => setDriverId(e.target.value)} className={field}>
              {DEMO_DRIVERS.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} · {d.truck} · {d.language}
                </option>
              ))}
            </select>
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field id="from" en="From" hi="Kahan se">
              <select id="from" value={origin} onChange={(e) => setOrigin(e.target.value as Town)} className={field}>
                {TOWN_NAMES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
            <Field id="to" en="To" hi="Kahan tak">
              <select id="to" value={destination} onChange={(e) => setDestination(e.target.value as Town)} className={field}>
                {TOWN_NAMES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {!routeOk && (
            <p role="alert" className="-mt-2 text-base text-danger">
              From must come before To on NH-44 (Nagpur → Seoni → Lakhnadon → Sagar → Lalitpur → Jhansi).
            </p>
          )}

          <Field id="start" en="Start" hi="Kab niklenge">
            <div role="radiogroup" aria-label="Start" className="grid grid-cols-[1fr_1fr_1.4fr] gap-2">
              {(["now", "time"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={startMode === m}
                  onClick={() => setStartMode(m)}
                  className={`h-12 rounded-control border px-3 text-base ${focusRing} ${
                    startMode === m ? "border-ink bg-raised font-semibold text-ink" : "border-line text-ink-muted hover:border-line-strong hover:text-ink"
                  }`}
                >
                  {m === "now" ? "Now · Abhi" : "A time today · Aaj"}
                </button>
              ))}
              <input
                id="start"
                type="time"
                value={startTime}
                disabled={startMode !== "time"}
                onChange={(e) => setStartTime(e.target.value)}
                className={`${field} font-mono disabled:opacity-50`}
              />
            </div>
          </Field>

          <details className="rounded-control border border-line p-3">
            <summary className="cursor-pointer text-base text-ink-muted">
              Optional · vehicle number, co-driver <span lang="hi">· Gaadi number, saathi driver</span>
            </summary>
            <div className="mt-3 flex flex-col gap-3">
              <Field id="vehicle" en="Vehicle number" hi="Gaadi number">
                <input id="vehicle" value={vehicleNumber} onChange={(e) => setVehicleNumber(e.target.value)} placeholder="MH 12 AB 1234" className={`${field} font-mono uppercase`} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field id="codriver" en="Co-driver name" hi="Saathi driver ka naam">
                  <input id="codriver" value={coDriverName} onChange={(e) => setCoDriverName(e.target.value)} className={field} />
                </Field>
                <Field id="codriver-phone" en="Co-driver phone" hi="Saathi driver ka phone">
                  <input id="codriver-phone" type="tel" value={coDriverPhone} onChange={(e) => setCoDriverPhone(e.target.value)} placeholder="+91" className={`${field} font-mono`} />
                </Field>
              </div>
            </div>
          </details>

          {error && (
            <p role="alert" className="text-base text-danger">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={!plan || saving}
            className={`flex h-14 items-center justify-center gap-2 rounded-control bg-ink px-5 text-lg font-semibold text-night hover:bg-ink-muted disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`}
          >
            <PhoneCall size={20} strokeWidth={2} />
            <span className="flex flex-col items-center leading-tight">
              <span>{startMode === "now" ? "Start trip" : "Schedule"}</span>
              <span lang="hi" className="text-sm font-medium opacity-80">
                {startMode === "now" ? "Safar shuru karein" : "Samay tay karein"}
              </span>
            </span>
          </button>
          <p className="text-sm text-ink-faint">
            {import.meta.env.VITE_API_BASE ? "Saved to the backend, with a local fallback." : "Saved in this browser only (no backend configured). Demo."}
          </p>
        </form>

        <section aria-label="Plan preview" className="flex flex-col gap-4 rounded-panel border border-line bg-panel p-5">
          <div className="flex items-center justify-between">
            <div className="leading-tight">
              <h2 className="text-xl font-semibold">Plan</h2>
              <p lang="hi" className="text-base text-ink-muted">
                Yojana
              </p>
            </div>
            <DemoChip small />
          </div>
          {!plan ? (
            <p className="text-base text-ink-muted">Pick a From and a To on the route to see the plan.</p>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-3">
                <Stat label="Distance" hi="Doori" value={`${plan.distanceKm} km`} />
                <Stat label="Driving time" hi="Samay" value={fmtDuration(plan.durationSec)} />
                <Stat label="ETA" hi="Pahunchne ka samay" value={`${fmtClock(plan.etaSec)} IST`} />
              </div>

              <div className={`rounded-control border p-4 ${plan.firstCall.afterArrival ? "border-line" : "border-magenta/50"}`}>
                <div className="flex items-center gap-2 text-lg font-semibold text-magenta">
                  <CalendarClock size={20} strokeWidth={2} />
                  {plan.firstCall.afterArrival ? "No Khalasi call before arrival" : plan.firstCall.line}
                </div>
                <p lang="hi" className="mt-1 text-base text-ink-muted">
                  {plan.firstCall.afterArrival ? "Pahunchne se pehle koi call nahi" : plan.firstCall.lineHi}
                </p>
              </div>

              <div>
                <h3 className="text-base font-semibold">
                  Safe stops on the way <span lang="hi" className="font-normal text-ink-muted">· Raaste ke surakshit padaav</span>
                </h3>
                {plan.stops.length === 0 ? (
                  <p className="mt-2 text-base text-ink-muted">None on this stretch.</p>
                ) : (
                  <ul className="mt-2 flex flex-col divide-y divide-line/60">
                    {plan.stops.map((s) => (
                      <li key={s.name} className="flex items-center justify-between gap-3 py-2 text-base">
                        <span className="inline-flex items-center gap-2">
                          <MapPin size={16} strokeWidth={2} className="shrink-0 text-teal" />
                          {s.name}
                        </span>
                        <span className="font-mono text-sm text-ink-muted tabular-nums">
                          {s.kmFromStart} km · {fmtClock(s.etaSec)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div>
                <h3 className="text-base font-semibold">
                  No-network stretches <span lang="hi" className="font-normal text-ink-muted">· Bina network ke ilaake</span>
                </h3>
                {plan.stretches.length === 0 ? (
                  <p className="mt-2 text-base text-ink-muted">None on this stretch.</p>
                ) : (
                  <ul className="mt-2 flex flex-col divide-y divide-line/60">
                    {plan.stretches.map((d) => (
                      <li key={d.id} className="flex items-center justify-between gap-3 py-2 text-base">
                        <span className="inline-flex items-center gap-2">
                          <WifiOff size={16} strokeWidth={2} className="shrink-0 text-warn" />
                          {d.name}
                        </span>
                        <span className="font-mono text-sm text-ink-muted tabular-nums">
                          {fmtClock(d.startSec)}–{fmtClock(d.endSec)} · {d.lastsMin} min
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}

function Field({ id, en, hi, children }: { id: string; en: string; hi: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="leading-tight">
        <span className="block text-base font-medium">{en}</span>
        <span lang="hi" className="block text-sm text-ink-muted">
          {hi}
        </span>
      </label>
      {children}
    </div>
  );
}

function Stat({ label, hi, value }: { label: string; hi: string; value: string }) {
  return (
    <div className="rounded-control border border-line bg-night p-3 leading-tight">
      <div className="text-sm text-ink-muted">{label}</div>
      <div lang="hi" className="text-xs text-ink-faint">
        {hi}
      </div>
      <div className="mt-1 font-mono text-lg font-medium tabular-nums">{value}</div>
    </div>
  );
}
