// Not in Figr: built plainly from design tokens
// Active trips list (/trips), docs/TRIP_FLOW.md section 2. Desktop, for the admin or fleet desk.
// Rule 4: the fleet sees trip status, rest events and alerts, never calls or transcripts.
// Rule 8: every row is demo data and the screen says so.
import { Link } from "react-router-dom";
import { CalendarClock, Plus, Route, Square } from "lucide-react";
import { STATUS_LABEL, fmtClock, type TripStatus } from "../demo/trip";
import { endStoredTrip, nextPlannedCall, startStoredTrip, useTrips, type StoredTrip } from "../trips/store";

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink";

const STATUS_CHIP: Record<TripStatus, string> = {
  PLANNED: "border-line-strong bg-raised text-ink-muted",
  ACTIVE: "border-safe/50 bg-safe-deep text-safe",
  ENDED: "border-line-strong bg-raised text-ink-faint",
};

export default function Trips() {
  const trips = useTrips();
  const active = trips.filter((t) => t.status === "ACTIVE").length;
  return (
    <div className="flex min-h-screen flex-col bg-night text-ink">
      <header className="flex h-[76px] shrink-0 items-center justify-between gap-8 border-b border-line bg-panel px-6">
        <div className="flex items-baseline gap-3">
          <span className="text-2xl font-bold tracking-tight text-magenta">Khalasi</span>
          <span className="text-lg text-ink-muted">· Trips</span>
          <DemoChip />
        </div>
        <nav className="flex items-center gap-3 text-base">
          <Link to="/ops" className={`rounded-control border border-line px-4 py-2 text-ink-muted hover:border-line-strong hover:text-ink ${focusRing}`}>
            Night operations
          </Link>
          <Link
            to="/trips/new"
            className={`flex h-11 items-center gap-2 rounded-control bg-ink px-5 text-lg font-semibold text-night hover:bg-ink-muted ${focusRing}`}
          >
            <Plus size={20} strokeWidth={2} />
            New trip
          </Link>
        </nav>
      </header>

      <main className="flex flex-1 flex-col gap-4 p-5">
        <section aria-label="Active trips" className="flex min-w-0 flex-col rounded-panel border border-line bg-panel">
          <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-4">
            <div className="leading-tight">
              <h1 className="text-lg font-semibold">Active trips</h1>
              <p lang="hi" className="text-base text-ink-muted">
                Chal rahe safar
              </p>
            </div>
            <div className="flex items-center gap-2 text-sm">
              <span className="rounded-md border border-safe/50 bg-safe-deep px-2 py-0.5 font-medium text-safe">
                {active} active
              </span>
              <DemoChip small />
            </div>
          </div>
          {trips.length === 0 ? (
            <p className="px-5 py-8 text-base text-ink-muted">No trips yet. Set one up with New trip.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-base">
                <thead>
                  <tr className="text-sm tracking-wide text-ink-faint uppercase">
                    <Th en="Driver" hi="Driver" />
                    <Th en="From → To" hi="Kahan se kahan tak" />
                    <Th en="Status" hi="Sthiti" />
                    <Th en="Started at" hi="Nikle" />
                    <Th en="Next planned call" hi="Agli call" />
                    <Th en="Rest events · alerts" hi="Aaram · alert" />
                    <Th en="" hi="" />
                  </tr>
                </thead>
                <tbody>
                  {trips.map((t) => (
                    <TripRow key={t.id} t={t} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
        <p className="text-sm text-ink-faint">
          Fleets see trip status, rest events and alerts only. No calls, no transcripts. Times in IST. Demo data.
        </p>
      </main>
    </div>
  );
}

function Th({ en, hi }: { en: string; hi: string }) {
  return (
    <th scope="col" className="px-4 py-3 font-medium">
      <div>{en}</div>
      {hi && (
        <div lang="hi" className="text-xs font-normal normal-case text-ink-faint">
          {hi}
        </div>
      )}
    </th>
  );
}

function TripRow({ t }: { t: StoredTrip }) {
  const status = STATUS_LABEL[t.status];
  return (
    <tr className="border-t border-line/60">
      <td className="px-4 py-3 align-top">
        <div className="font-semibold">{t.driver.name}</div>
        <div className="font-mono text-sm text-ink-faint">{t.vehicleNumber ?? t.driver.truck}</div>
      </td>
      <td className="px-4 py-3 align-top text-ink-muted">
        <span className="inline-flex items-center gap-1.5">
          <Route size={14} strokeWidth={2} className="text-ink-faint" />
          NH-44 · {t.origin} → {t.destination}
        </span>
        <div className="text-sm text-ink-faint">
          {t.plan.distanceKm} km · ETA {fmtClock(t.plan.etaSec)}
        </div>
      </td>
      <td className="px-4 py-3 align-top">
        <span className={`inline-flex rounded-md border px-2 py-1 text-sm font-medium whitespace-nowrap ${STATUS_CHIP[t.status]}`}>
          {t.status}
        </span>
        <div lang="hi" className="mt-1 text-xs text-ink-faint">
          {status.hi}
        </div>
      </td>
      <td className="px-4 py-3 align-top font-mono text-sm whitespace-nowrap text-ink-muted tabular-nums">
        {t.startedAtSec !== null ? `${fmtClock(t.startedAtSec)} IST` : `planned ${fmtClock(t.startSec)}`}
      </td>
      <td className="px-4 py-3 align-top text-sm text-ink-muted">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <CalendarClock size={14} strokeWidth={2} className="text-ink-faint" />
          {nextPlannedCall(t)}
        </span>
      </td>
      <td className="px-4 py-3 align-top font-mono text-sm text-ink-muted tabular-nums">
        {t.restEvents} · {t.alerts}
      </td>
      <td className="px-4 py-3 align-top text-right">
        {t.status === "PLANNED" && (
          <button
            type="button"
            onClick={() => void startStoredTrip(t.id)}
            className={`mr-2 rounded-control border border-line px-3 py-1.5 text-sm font-medium text-ink hover:border-line-strong hover:bg-raised ${focusRing}`}
          >
            Start trip
          </button>
        )}
        {t.status !== "ENDED" ? (
          <button
            type="button"
            onClick={() => void endStoredTrip(t.id)}
            className={`inline-flex items-center gap-1.5 rounded-control border border-danger/60 bg-danger-deep px-3 py-1.5 text-sm font-medium text-danger hover:border-danger ${focusRing}`}
          >
            <Square size={14} strokeWidth={2} />
            End trip
          </button>
        ) : (
          <span className="text-sm text-ink-faint">ended {t.endedAtSec !== null ? fmtClock(t.endedAtSec) : ""}</span>
        )}
      </td>
    </tr>
  );
}

export function DemoChip({ small = false }: { small?: boolean }) {
  return (
    <span
      className={`self-center rounded-md border border-warn/50 bg-warn-deep font-medium text-warn ${
        small ? "px-2 py-0.5 text-sm" : "px-2.5 py-1 text-base"
      }`}
    >
      Demo
    </span>
  );
}
