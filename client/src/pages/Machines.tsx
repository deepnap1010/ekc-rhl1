// client/src/pages/Machines.tsx
import { useEffect, useReducer, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { Search, Filter, Layers, Activity, Pause, Square, ArrowRight, Calendar, X, Pencil, Eye, Ruler, Waypoints, Wrench, Hash, PlusCircle, Trash2, type LucideIcon } from 'lucide-react';
import { machineApi , productionApi } from '../api/endpoints';
import { StatusPill, TimeStat } from '../components/ui';
import Sparkline from '../components/Sparkline';
import Freshness from '../components/Freshness';
import PageHeader from '../components/PageHeader';
import { fmtCompact, fmtNum, fmtDuration, prettyKey, prettyType, fmtTime } from '../lib/format';
import { paramLabel, isRawAddress, flattenParams } from '../lib/params';
import { productionValue, borrowedFrom } from '../lib/production';
import { windowNetMs, targetUnits, typedScore, achievementPct, pctOfTarget, fmtTarget, secToMinPerPc } from '../lib/targets';
import { useAuthStore } from '../store/auth';
import { AssignDiaModal, useDiaControl } from '../components/machine/AssignDia';
import DiaTraceModal from '../components/machine/DiaTraceModal';
import CorrectionModal from '../components/machine/CorrectionModal';
import { AddMachineModal, ManualProductionModal, DeleteMachineModal, ShiftTimes, useCanAddProduction } from '../components/machine/ManualMachine';
import { isFurnaceRef, temperatureNow } from '../lib/temperature';
import { flowCompare } from '../lib/machineOrder';
import { statusCounts, liveStatus, isStale, collectorNote, linkUnstable, liveRecent } from '../lib/machineStatus';
import { computeHeadline, type Headline } from '../lib/headline';
import { useDashboardLive } from '../hooks/useLive';
import { useAppConfig } from '../hooks/useAppConfig';
import { resolveRange, todayWindow, clampToNow } from '../store/filters';
import { currentShift } from '../lib/settings';
import { useMachineName, useMachineTitle, hasCustomName, useAdoptLocalNames } from '../lib/machineName';
import ParametersModal from '../components/machine/MachineParameters';
import type { Machine, MachineTick, MachineActivityRow, MachineAssignment } from '../types/api';
import { toast } from '../store/toast';

const TEAL = '#0D9488';
const AMBER = '#D97706';
const RED = '#DC2626';
const HEADLINE_TONE: Record<string, string> = { good: TEAL, warn: AMBER, bad: RED, neutral: '#1E293B' };
const STATUS_OPTIONS = [
  { value: 'all', label: 'All Statuses' },
  { value: 'running', label: 'Running' },
  { value: 'idle', label: 'Idle' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'network', label: 'Signal Lost' },
  { value: 'offline', label: 'Offline' },
  { value: 'manual', label: 'Manual' },
];

const SORT_OPTIONS = [
  { value: 'process', label: 'Sort: Process order' },
  { value: 'name', label: 'Sort: Name (fixed order)' },
  { value: 'status', label: 'Sort: Status (running first)' },
  { value: 'production', label: 'Sort: Production ↓' },
  { value: 'efficiency', label: 'Sort: Efficiency ↑' },
];

// Numeric values whose (non-raw) key matches — same matching idea as headline.ts:
// separators normalized to spaces so \b patterns work on keys like "part_count".
function metricVals(params: Record<string, unknown>, re: RegExp): number[] {
  const out: number[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (isRawAddress(k)) continue;
    const n = Number(v);
    if (Number.isFinite(n) && re.test(paramLabel(k).toLowerCase().replace(/[._/\-]+/g, ' '))) out.push(n);
  }
  return out;
}

// Card ordering: running+live → running → idle+live → idle → stopped → offline
// (within each status, machines with fresh data come first).
const STATUS_RANK: Record<string, number> = { running: 0, idle: 1, stopped: 2, network: 3, offline: 4 };
const rank = (status: string, live: boolean) => (STATUS_RANK[status] ?? 3) * 2 + (live ? 0 : 1);

function tallyActivity(rows: MachineActivityRow[]) {
  const c = { total: rows.length, running: 0, idle: 0, stopped: 0, offline: 0 };
  for (const r of rows) {
    if (r.status === 'running') c.running += 1;
    else if (r.status === 'idle') c.idle += 1;
    else if (r.status === 'stopped') c.stopped += 1;
    else if (!r.manual) c.offline += 1;
  }
  return c;
}

export default function Machines() {
  useAdoptLocalNames(useAuthStore((st) => st.can)('machines', 'admin'));
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [sortBy, setSortBy] = useState('process');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  // Parameters open as a modal RIGHT HERE — no navigation to the machine page.
  const [paramsFor, setParamsFor] = useState<Machine | null>(null);
  const live = useDashboardLive();
  const rangeActive = !!from && !!to && new Date(from) < new Date(to);

  const { data, isLoading } = useQuery({
    queryKey: ['machines', search],
    queryFn: () => machineApi.list({ search, limit: 100 }),
    refetchInterval: 10000,
  });

  // Historical range view — read-only reconstruction from telemetry + downtime.
  const { data: actData, isLoading: actLoading } = useQuery({
    queryKey: ['machine-activity', from, to],
    queryFn: () => machineApi.activity({ from: new Date(from).toISOString(), to: new Date(to).toISOString() }),
    enabled: rangeActive,
  });

  // ── The window every card answers for ────────────────────────────────────
  // It defaults to the shift ON THE FLOOR, not the calendar day. A board read at
  // 08:00 against a full day averages the shift in progress with two that have
  // not run yet, and every machine looks like it is failing. The default follows
  // the clock across a handover; picking a shift by hand pins it, and "Full day"
  // is the old behaviour, still one click away.
  //
  // Whatever it resolves to, ONE window drives the whole card — the
  // uptime/idle/stopped/downtime tiles AND the produced-vs-target line — and it
  // is the same window the machine's own page uses, so a card and the page it
  // opens can never disagree.
  const { shifts: cfgShifts, breaks: cfgBreaks, defaultWindow, machineOrder } = useAppConfig();
  // A machine with no collector is REGISTERED here, not discovered — so the
  // button lives beside the list it adds to.
  const canAddMachine = useAuthStore((s) => s.can)('machines', 'admin');
  const [addOpen, setAddOpen] = useState(false);
  const [shiftName, setShiftName] = useState('');
  const [shiftPicked, setShiftPicked] = useState(false);
  const runningShift = defaultWindow === 'shift' ? currentShift(cfgShifts) : null;
  useEffect(() => {
    if (!shiftPicked) setShiftName(runningShift?.name || '');
  }, [runningShift?.name, shiftPicked]);

  const day = clampToNow(
    resolveRange({ preset: 'today', shiftName, customFrom: '', customTo: '' }, cfgShifts)
    ?? todayWindow(cfgShifts),
  );
  const dayFromISO = day.from.toISOString();
  const dayToISO = day.to.toISOString();
  const winLabel = shiftName || 'Today';
  const { data: dayAct } = useQuery({
    queryKey: ['machine-activity-today', dayFromISO, dayToISO],
    queryFn: () => machineApi.activity({ from: dayFromISO, to: dayToISO }),
    placeholderData: keepPreviousData,
    refetchInterval: 60000,
  });
  const actBy = new Map((dayAct?.data || []).map((r) => [r.code, r]));

  // Current DIA assignment per machine — one fetch for the whole grid. The card
  // turns TODAY's production into produced-vs-target the moment one exists.
  const canProd = useAuthStore((s) => s.can)('production', 'view');
  const { data: asgData } = useQuery({
    queryKey: ['assignments', 'current'],
    queryFn: () => productionApi.currentAssignments().then((r) => r.data),
    enabled: canProd,
    staleTime: 30_000,
    refetchInterval: 60_000,
    retry: false,
  });
  const asgBy = new Map((asgData || []).map((a) => [a.machineRef.toUpperCase(), a]));

  const allMachines = data?.data || [];

  // Staleness is a function of wall-clock time; re-render every 30s so machines that
  // stop reporting actually lose their "live" rank even when no data/tick arrives.
  const [, tick] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const t = setInterval(tick, 30_000);
    return () => clearInterval(t);
  }, []);

  // Filter, sort, and the card's pill all read the same tick-aware status.
  const displayStatus = (m: Machine) => liveStatus(m, live[m.code || m._id]);
  const machineRank = (m: Machine) =>
    rank(displayStatus(m), !isStale(live[m.code || m._id]?.lastReadingAt || m.lastReadingAt));

  // Sort comparators. Machines missing the metric sink to the bottom in both directions.
  const paramsOf = (m: Machine) => {
    const cp = live[m.code || m._id]?.currentParameters || m.currentParameters || {};
    // currentParameters arrives raw/nested from ingest + socket — flatten so
    // dotted signals (named.*, active.*) are actually seen.
    return flattenParams(Object.keys(cp).length ? cp : m.latestData || {});
  };
  // ONE most-specific counter via the shared picker — never a sum (cycle +
  // workpiece is not production), matching the card headline exactly.
  const productionOf = (m: Machine) => {
    // A dark machine's parameters are frozen at whatever its register last read
    // — its card shows a dated last-day figure, so ranking that register among
    // machines producing NOW put SPG02's three-day-old 49 above live counts.
    // It sinks with the no-metric machines instead.
    if (displayStatus(m) === 'network' || displayStatus(m) === 'offline') return -1;
    // No register at all: the pieces typed in for the window are its headline.
    if (displayStatus(m) === 'manual') return actBy.get(m.code || m.machineId || '')?.production ?? -1;
    const v = productionValue(paramsOf(m));
    return v != null ? v : (typeof m.totalOutput === 'number' ? m.totalOutput : -1);
  };
  const efficiencyOf = (m: Machine) => {
    const v = metricVals(paramsOf(m), /efficiency|oee/);
    return v.length ? v[0] : (typeof m.oee === 'number' ? m.oee : Number.POSITIVE_INFINITY);
  };
  const SORTS: Record<string, (a: Machine, b: Machine) => number> = {
    // The plant's sequence (Settings → Machine groups); production-flow
    // order — cutting → SPG → furnaces → the rest — where nothing is pinned.
    process: flowCompare(machineOrder),
    status: (a, b) => machineRank(a) - machineRank(b),
    name: (a, b) => String(a.code || a.machineId || a.name || '').localeCompare(String(b.code || b.machineId || b.name || '')),
    production: (a, b) => productionOf(b) - productionOf(a), // ↓ highest first
    efficiency: (a, b) => efficiencyOf(a) - efficiencyOf(b), // ↑ lowest first
  };
  const machines = (status === 'all' ? allMachines : allMachines.filter((m) => displayStatus(m) === status))
    .slice()
    .sort(SORTS[sortBy] || SORTS.status);



  const q = search.trim().toLowerCase();
  // Only machines that actually EXISTED in the range (sent data, had recorded
  // spans, or had production typed in) — a machine registered later must not
  // pad the table with dashes.
  const rawRangeRows = actData?.data || [];
  const activeRangeRows = rawRangeRows.filter((r) => r.live || r.runningMs + r.idleMs + r.stoppedMs + r.offlineMs > 0 || (r.manual && r.production != null));
  const inactiveInRange = rawRangeRows.length - activeRangeRows.length;
  const activityRows = activeRangeRows
    .filter((r) => status === 'all' || r.status === status)
    .filter((r) => !q || r.code.toLowerCase().includes(q) || r.name.toLowerCase().includes(q) || (r.type || '').toLowerCase().includes(q))
    .slice()
    .sort(sortBy === 'name'
      ? (a, b) => a.code.localeCompare(b.code)
      : sortBy === 'production'
        ? (a, b) => (b.production ?? -1) - (a.production ?? -1)
        : (a, b) => rank(a.status, a.live) - rank(b.status, b.live));

  // While the range reconstruction is in flight, keep the live counts up instead of
  // flashing a zero-machine factory.
  const counts = rangeActive && actData ? tallyActivity(activeRangeRows) : statusCounts(allMachines);

  return (
    <div>
      <PageHeader
        title="Machines"
        subtitle={rangeActive
          ? `${counts.total} machines · ${fmtTime(from)} → ${fmtTime(to)}`
          : `${counts.total} registered · ${winLabel}${shiftName && !shiftPicked ? ' (running now)' : ''}`}
        live={Object.keys(live).length}
        right={canAddMachine ? (
          <button onClick={() => setAddOpen(true)}
            title="Register a machine with no collector on it"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-steel hover:text-accent border border-line hover:border-accent/40 rounded-lg px-2.5 py-1.5">
            <PlusCircle size={14} /> Add machine
          </button>
        ) : undefined}
      />

      {addOpen && <AddMachineModal onClose={() => setAddOpen(false)} />}

      {paramsFor && (
        <ParametersModal
          machine={paramsFor}
          code={String(paramsFor.code || paramsFor.machineId || paramsFor._id)}
          onClose={() => setParamsFor(null)}
        />
      )}

      <div className="px-4 sm:px-6 pb-8 space-y-5 pt-5">
        {/* KPI tiles */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <Kpi label="Total"   value={counts.total}   sub="All machines"   color={TEAL}  icon={Layers} />
          <Kpi label="Running" value={counts.running} sub="Active now"     color={TEAL}  icon={Activity} />
          <Kpi label="Idle"    value={counts.idle}    sub="No activity"    color={AMBER} icon={Pause} />
          <Kpi label="Stopped" value={counts.stopped} sub="Not operational" color={RED}  icon={Square} />
        </div>

        {/* Search + filter bar */}
        <div className="panel p-2.5 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 bg-base border border-line rounded-xl px-3.5 py-2.5 flex-1 min-w-[240px]">
            <Search size={16} className="text-steel" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search machine, code, type…"
              className="bg-transparent outline-none text-sm flex-1 text-primary placeholder:text-steel/60"
            />
          </div>
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className={`rounded-xl border px-3 py-2.5 text-sm outline-none cursor-pointer transition-colors hover:border-accent/40 ${
              status !== 'all' ? 'border-accent/40 bg-accent/5 text-accent font-medium' : 'border-line bg-base text-primary'
            }`}
            title="Filter by status"
          >
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value)}
            className="rounded-xl border border-line bg-base px-3 py-2.5 text-sm text-primary outline-none cursor-pointer transition-colors hover:border-accent/40"
            title="Sort machines"
          >
            {SORT_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>{o.label}</option>
            ))}
          </select>
          {/* Which window the cards answer for. Defaults to the running shift and
              keeps following the clock until someone picks one by hand. */}
          <select
            value={shiftName}
            onChange={(e) => { setShiftName(e.target.value); setShiftPicked(true); }}
            className={`rounded-xl border px-3 py-2.5 text-sm outline-none cursor-pointer transition-colors hover:border-accent/40 ${
              shiftName ? 'border-accent/40 bg-accent/5 text-accent font-medium' : 'border-line bg-base text-primary'
            }`}
            title="The window every card counts over"
          >
            <option value="">Full day</option>
            {cfgShifts.map((sh) => (
              <option key={sh.name} value={sh.name}>{sh.name} · {sh.start}–{sh.end}</option>
            ))}
          </select>
          {/* Date/time range — switches the page to a historical "who was running when" view */}
          <div className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 ${rangeActive ? 'border-accent/40 bg-accent/5' : 'border-line bg-base'}`}>
            <Calendar size={14} className={rangeActive ? 'text-accent' : 'text-steel'} />
            <input
              type="datetime-local"
              value={from}
              max={to || undefined}
              onChange={(e) => setFrom(e.target.value)}
              className="bg-transparent outline-none text-xs text-primary"
              title="From"
            />
            <span className="text-steel text-xs">→</span>
            <input
              type="datetime-local"
              value={to}
              min={from || undefined}
              onChange={(e) => setTo(e.target.value)}
              className="bg-transparent outline-none text-xs text-primary"
              title="To"
            />
            {(from || to) && (
              <button onClick={() => { setFrom(''); setTo(''); }} title="Clear range" className="text-steel hover:text-accent transition-colors">
                <X size={13} />
              </button>
            )}
          </div>
          <button
            onClick={() => { setSearch(''); setStatus('all'); setSortBy('process'); setFrom(''); setTo(''); }}
            title="Reset filters"
            className="w-10 h-10 flex items-center justify-center rounded-xl border border-line text-steel hover:text-accent hover:border-accent/40 transition-colors shrink-0"
          >
            <Filter size={16} />
          </button>
        </div>

        {rangeActive ? (
          actLoading ? (
            <div className="panel p-12 text-center text-sm text-steel">Reconstructing machine states for the selected range…</div>
          ) : activityRows.length === 0 ? (
            <div className="panel p-12 text-center">
              <Layers size={28} className="text-steel/40 mx-auto mb-3" />
              <div className="text-sm text-steel">No machines match the current filter in this range.</div>
            </div>
          ) : (
            <>
            <div className="panel overflow-x-auto">
              <table className="w-full text-sm min-w-[860px]">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-wide text-steel border-b border-line">
                    <th className="px-4 py-3">Machine</th>
                    <th className="px-4 py-3">State in range</th>
                    <th className="px-4 py-3">Data</th>
                    <th className="px-4 py-3">Production</th>
                    <th className="px-4 py-3">Running</th>
                    <th className="px-4 py-3">Idle</th>
                    <th className="px-4 py-3">Stopped</th>
                    {/* No signal-lost column: it is in the machine page's small print. */}
                    <th className="px-4 py-3" />
                  </tr>
                </thead>
                <tbody>
                  {activityRows.map((r) => (
                    <tr key={r.code} className="border-b border-line/60 last:border-0 hover:bg-base/60 transition-colors">
                      <td className="px-4 py-3">
                        <Link to={`/machines/${r.code}`} title={mTitle(r.code)} className="data font-bold text-xs text-primary hover:text-accent transition-colors">
                          {mName(r.code)}
                        </Link>
                        {r.name.toUpperCase() !== r.code.toUpperCase() && (
                          <div className="text-[10px] text-steel truncate max-w-[180px]">{r.name}</div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <StatusPill status={r.status} />
                          {r.corrected && !r.manual && (
                            <span className="pill bg-idle/10 text-idle !text-[9px]" title="A correction from the error-correction book overlaps this range">corrected</span>
                          )}
                          {r.live && (
                            <span className="inline-flex items-center gap-1 text-[10px] text-accent font-medium">
                              <span className="w-1.5 h-1.5 rounded-full bg-accent" /> Live data
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {r.readings > 0 ? (
                          <>
                            <span className="data font-semibold text-primary">{fmtCompact(r.readings)}</span>
                            <span className="text-steel"> readings</span>
                            <div className="text-[10px] text-steel/80">{fmtTime(r.firstSeen)} → {fmtTime(r.lastSeen)}</div>
                          </>
                        ) : (
                          <span className="text-steel">{r.manual ? 'entered by hand' : 'No data'}</span>
                        )}
                      </td>
                      {/* Production made WITHIN the range = counter delta (first→last reading) */}
                      <td className="px-4 py-3 text-xs">
                        {r.production != null ? (
                          <>
                            <span className="data font-semibold text-running">{fmtNum(r.production)}</span>
                            <span className="text-steel"> pcs</span>
                            {(borrowedFrom(r) || r.productionKey) && (
                              <div className="text-[10px] text-steel/80 truncate max-w-[120px]">
                                {borrowedFrom(r) ?? prettyKey(r.productionKey as string)}
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="text-steel">—</span>
                        )}
                      </td>
                      {/* fmtDuration rounds to whole minutes — below 30s it would print a confusing "0m" */}
                      <td className="px-4 py-3 data text-xs text-primary">{r.runningMs >= 30_000 ? fmtDuration(r.runningMs) : '—'}</td>
                      <td className="px-4 py-3 data text-xs text-primary">{r.idleMs >= 30_000 ? fmtDuration(r.idleMs) : '—'}</td>
                      <td className="px-4 py-3 data text-xs text-primary">{r.stoppedMs >= 30_000 ? fmtDuration(r.stoppedMs) : '—'}</td>
                      <td className="px-4 py-3 text-right">
                        <Link
                          to={`/machines/${r.code}${r.manual ? '' : '?tab=history'}`}
                          className="text-[10px] text-accent/80 hover:text-accent font-medium inline-flex items-center gap-0.5 transition-colors"
                        >
                          {r.manual ? 'Open' : 'History'} <ArrowRight size={11} />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {inactiveInRange > 0 && (
              <div className="text-[11px] text-steel px-1">
                {inactiveInRange} machine{inactiveInRange === 1 ? '' : 's'} had no data or activity in this range and {inactiveInRange === 1 ? 'is' : 'are'} hidden.
              </div>
            )}
            </>
          )
        ) : isLoading ? (
          <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4">
            {Array.from({ length: 6 }).map((_, i) => <CardSkeleton key={i} />)}
          </div>
        ) : machines.length === 0 ? (
          <div className="panel p-12 text-center">
            <Layers size={28} className="text-steel/40 mx-auto mb-3" />
            <div className="text-sm text-steel">No machines match the current filter.</div>
          </div>
        ) : (
          <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-4">
            {machines.map((m) => {
              const ref = m.code || m.machineId || '';
              return (
                <MachineCard key={m.code || m._id} machine={m} liveTick={live[m.code || m._id]}
                  activity={actBy.get(ref)}
                  assignment={asgBy.get(String(ref).toUpperCase())}
                  dayFrom={dayFromISO} dayTo={dayToISO} breaks={cfgBreaks} winLabel={winLabel}
                  onParams={() => setParamsFor(m)} />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function Kpi({ label, value, sub, color, icon: Icon }: { label: string; value: number; sub: string; color: string; icon: LucideIcon }) {
  return (
    <div className="card p-4 flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="label">{label}</div>
        <div className="data text-3xl font-bold mt-1 leading-none" style={{ color }}>{value}</div>
        <div className="text-[11px] text-steel mt-1.5">{sub}</div>
      </div>
      <span className="w-11 h-11 rounded-xl flex items-center justify-center shrink-0" style={{ background: `${color}1a`, color }}>
        <Icon size={22} />
      </span>
    </div>
  );
}

interface MachineCardProps {
  machine: Machine;
  liveTick?: MachineTick;
  activity?: MachineActivityRow;        // rolling 24h uptime/downtime/idle
  assignment?: MachineAssignment;       // current DIA + frozen processing time
  dayFrom?: string;                     // the window `activity` covers — a shift, or the production day
  dayTo?: string;
  winLabel?: string;                    // what to call it: "Shift A", "Today"
  breaks?: { name: string; start: string; end: string }[];   // planned pauses — off the target
  onParams: () => void;                 // open the parameters modal IN PLACE
}

function MachineCard({ machine, liveTick, activity: liveActivity, assignment, dayFrom, dayTo, breaks, winLabel = 'Today', onParams }: MachineCardProps) {
  const nav       = useNavigate();
  const cp        = liveTick?.currentParameters || machine.currentParameters || {};
  // Flatten — raw/nested socket payloads must not reach the card unflattened.
  const own       = flattenParams(Object.keys(cp).length ? cp : (machine.latestData || {}));
  const params    = own;
  const status    = liveStatus(machine, liveTick);
  // The collector's sentence about its own link to the machine, when it posts one.
  const note      = collectorNote(params);
  // The SAME steady signal the pill uses, not the latest sample. The note used
  // to read `note.linkDown` — one reading — so while the pill held Signal Lost
  // for two minutes the sentence under it blinked out every time a good
  // reading slipped through, and the card explained nothing at the moment it
  // most needed to.
  const blind     = linkUnstable(machine.linkLastSilentAt) && !liveRecent(machine.lastLiveReadingAt);
  // Its own words when the latest reading really is a blind one; otherwise a
  // plain sentence. Never the reason off a GOOD reading — "activity 1s ago"
  // printed under a Signal Lost pill would be worse than saying nothing.
  const blindWhy  = note.linkDown && note.text ? note.text : 'PLC unreachable';
  const lastSeen  = liveTick?.lastReadingAt || machine.lastReadingAt;

  // ── The card answers for the shift on the floor, dark or not ─────────────
  // A machine that lost signal reads the CURRENT window like every card beside
  // it: the pieces counted since the shift began — 0 when nothing was heard —
  // under the Signal-lost badge and the time it went quiet. Showing the last
  // shift it was heard in, dated, was tried: at handover a supervisor read
  // "189 pcs" on a machine that had made nothing this shift. That figure is
  // History's, not the board's.
  const dark = status === 'network' || status === 'offline';
  // Every figure below — headline, target bar, the four tiles — reads THIS.
  const activity = liveActivity;
  const id        = machine.code || machine._id;
  const code      = machine.code || machine.machineId || machine.name || '—';
  const nameLabel = machine.name || machine.machineName;
  const showName  = !!nameLabel && String(nameLabel).toUpperCase() !== String(code).toUpperCase();
  const typeLabel = machine.type || machine.machineType;
  const prettyT   = typeLabel && typeLabel !== 'UNKNOWN' ? prettyType(typeLabel) : null;

  // Custom (user-editable) display name — local presentation layer, same store the
  // Configure tab uses. The machine-sent code stays visible in small font below,
  // since that identity can't be changed from here.
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const customName = hasCustomName(String(code)) ? mName(String(code)) : '';
  const [editing, setEditing] = useState(false);
  const [diaOpen, setDiaOpen] = useState(false);          // Assign-DIA modal, right from the card
  const [traceOpen, setTraceOpen] = useState(false);      // this machine's dia trail
  // The error-correction book — its own RBAC module, nobody's until ticked.
  // Any of its permissions opens the book; the modal itself knows which.
  const [correctOpen, setCorrectOpen] = useState(false);
  const canOf = useAuthStore((st) => st.can);
  // Registered by hand, and still nothing but: once a collector has posted for
  // it, it is a machine like any other and its card is an ordinary card.
  const isManual = status === 'manual';
  const canAddProduction = useCanAddProduction();
  // …but a window from before that collector was still typed in, and has no
  // time in it to show.
  const handWindow = isManual || !!activity?.manual;
  // Only offered where it can actually work. Ingest upserts a document for
  // every id that posts, so deleting a machine that is still reporting brings
  // it straight back — the server refuses that, and the button does not
  // pretend otherwise by appearing. A hand-made machine has no collector to
  // outlive it; a Signal Lost one has been silent past the same 10 minutes
  // the server measures.
  const [deleteOpen, setDeleteOpen] = useState(false);
  const canRemove = canOf('machines', 'admin')
    && (!!machine.manual || status === 'network' || !machine.lastReadingAt);
  const canWriteCorrection = canOf('corrections', 'create');
  const canCorrect = canWriteCorrection || canOf('corrections', 'view') || canOf('corrections', 'delete');
  const canSetDia = useDiaControl().any;   // assign now, or schedule — the modal knows which
  // Renaming is an admin act: one name reaches every user, so one person owns it.
  const canRename = useAuthStore((st) => st.can)('machines', 'admin');
  const qc = useQueryClient();
  const [draft, setDraft] = useState('');
  const startEdit = (e: React.MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    setDraft(customName); setEditing(true);
  };
  // The rename is saved for EVERYONE — it is a server-side label, not a note in
  // this browser. Only an admin can write one; the server enforces it too.
  const renameMut = useMutation({
    mutationFn: (name: string) => machineApi.setLabel(String(code), name),
    onSuccess: (_r, name) => {
      qc.invalidateQueries({ queryKey: ['machine-labels'] });
      toast.success(name ? `Renamed to ${name} — everyone sees it` : 'Custom name removed');
    },
    onError: (e: unknown) => toast.error(e instanceof Error ? e.message : 'Could not rename'),
  });
  const commitEdit = () => {
    const name = draft.trim();
    setEditing(false);
    if (name !== customName) renameMut.mutate(name);
  };

  const title = customName || String(code).toUpperCase();
  // Only real values — no "UNKNOWN · —" placeholder; the line appears once data arrives.
  const subtitle  = [
    customName ? String(code).toUpperCase() : (showName ? nameLabel : null),
    prettyT,
  ].filter(Boolean).join(' · ');

  // How many signals the collector posts — only the fallback hero reads it.
  const sigTotal = Object.keys(params).filter((k) => k.toLowerCase() !== 'status').length;

  // A furnace makes heat, not pieces: its live work-zone temperature IS the
  // headline, and it must win over computeHeadline's generic rules — those skip
  // T1…T4 as S7 timer addresses, which is right everywhere EXCEPT a furnace.
  // `params` is the live socket reading, so this number moves with the furnace.
  //
  // A furnace ALWAYS shows Temperature, even with nothing to show. Falling back
  // to the generic "Signals Tracked · 356 unmapped raw signals" answers a
  // question nobody asked and hides the one that matters: this furnace is not
  // reporting a temperature. "—" says that; a signal count does not.
  // (One entered by hand has no probe: it is pieces, like every hand-entered one.)
  const furnace = !isManual && isFurnaceRef(code);
  const liveTemp = furnace ? temperatureNow(params, code) : null;
  const headline: Headline | null = furnace
    ? {
      label: 'Temperature',
      value: liveTemp != null ? fmtNum(liveTemp) : '—',
      unit: liveTemp != null ? '°C' : undefined,
      sub: liveTemp != null ? undefined : 'no temperature signal from the PLC',
      tone: 'neutral',
    }
    : computeHeadline(params);
  const hero: Headline = headline ?? {
    label: 'Signals Tracked',
    value: fmtCompact(sigTotal),
    tone: 'neutral',
    sub: 'unmapped raw signals',
  };

  // What a supervisor walks up to the board for is THIS SHIFT, not the lifetime
  // counter: "made 19 this shift" is the answer, "the counter reads 25" is
  // trivia — and on a machine whose counter resets each shift, the big number
  // was the reset value anyway. So the window's pieces are the headline and the
  // raw counter drops to the sub-line. Furnaces keep their live temperature:
  // heat now is the thing you act on, and their average already sits below it.
  // A register machine nobody heard this shift made nothing anyone counted:
  // that is 0 pcs under the Signal-lost badge, not a "Last known" register —
  // SPG05 went quiet in Shift A and at handover still read Shift A's 189.
  const counterNow = furnace ? null : productionValue(params);
  const madeToday = furnace ? null
    : activity?.production ?? (counterNow != null ? 0 : null);
  const dayHero: Headline | null = handWindow ? {
    label: `Production · ${winLabel}`,
    value: activity?.production != null ? fmtNum(activity.production) : '—',
    unit: activity?.production != null ? 'pcs' : undefined,
    tone: activity?.production ? 'good' : 'neutral',
    sub: activity?.production != null ? 'entered by hand' : 'nothing entered yet',
  } : madeToday == null ? null : {
    label: `Production · ${winLabel}`,
    value: fmtNum(madeToday),
    unit: 'pcs',
    tone: dark ? 'neutral' : madeToday > 0 ? 'good' : 'neutral',
    // Dark: the window's own count — say when it stopped growing, and keep the
    // register beside it, where its scale cannot be mistaken for this shift's
    // output. Live: a borrowed count says so instead of quoting a counter this
    // machine doesn't have; a derived count has no register to quote, so the
    // sub-line names the signal the server counted edges of.
    sub: dark
      // "signal lost 7:16 pm" when 7:16 pm is NOW reads as the signal having
      // just dropped. It had not: this machine never stopped sending, it
      // stopped being able to see its own PLC, and the two want different
      // words.
      ? `${counterNow != null ? `counter reads ${fmtNum(counterNow)} · ` : ''}${blind ? blindWhy : `signal lost ${fmtTime(lastSeen)}`}`
      : borrowedFrom(activity)
      ?? (counterNow != null ? `counter reads ${fmtNum(counterNow)}`
        : `counted from ${(activity?.productionKey || 'signal').replace(/_/g, ' ')} cycles`),
  };
  // A dark machine with no counter at all still must not pass off a frozen
  // signal as the present: its fallback hero goes out as "Last known", with
  // the time.
  const base = dayHero ?? hero;
  const show = dark && !dayHero
    ? { ...base, label: `Last known · ${base.label}`, tone: 'neutral' as const, sub: `as of ${fmtTime(lastSeen)}` }
    : base;

  // Per-card trends: [0] drives the hero sparkline, [1] the secondary progress bar.
  const statKey = machine.code || machine.machineId || machine._id;
  const { data: cardStats } = useQuery({
    queryKey: ['machine-stats', statKey],
    queryFn: () => machineApi.stats(statKey).then((r) => r.data),
    enabled: !!statKey && !isManual,
    staleTime: 15000,
    refetchInterval: 20000,
  });
  const trend = cardStats?.metrics?.[0];

  // Produced vs target, once there is a dia. Target = the DIA's rate over the
  // card's whole day window (net of breaks) — when it was assigned is irrelevant
  // to the quota. Entered by hand, it is the dias typed with the pieces, over the
  // hours typed for them.
  const typed = handWindow ? typedScore(activity?.products) : null;
  const score = ((): { stage: string; sec: number | null; made: number; target: number; pct: number | null } | null => {
    if (typed) return { stage: typed.stage, sec: typed.sec, made: typed.pieces, target: typed.target, pct: pctOfTarget(typed.pieces, typed.target) };
    if (handWindow || furnace || dark || !assignment || !dayFrom || !dayTo || activity?.production == null) return null;
    const { stageName: stage, processingSec: sec } = assignment.snapshot;
    const ms = windowNetMs(new Date(dayFrom).getTime(), Math.min(new Date(dayTo).getTime(), Date.now()), breaks);
    const target = targetUnits(sec, ms);
    return target > 0 ? { stage, sec, made: activity.production, target, pct: achievementPct(activity.production, sec, ms) } : null;
  })();

  return (
    <>
    <Link
      to={`/machines/${id}`}
      className="card p-4 flex flex-col transition-all hover:shadow-md hover:border-accent/30 hover:-translate-y-0.5 group"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2 mb-3">
        <div className="min-w-0">
          {editing ? (
            <input
              autoFocus
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
              onBlur={commitEdit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitEdit();
                if (e.key === 'Escape') setEditing(false);
              }}
              placeholder={String(code).toUpperCase()}
              className="data font-bold text-sm text-primary bg-base border border-accent/40 rounded px-1.5 py-0.5 outline-none w-full max-w-[180px]"
            />
          ) : (
            <div className="flex items-center gap-1.5 min-w-0">
              <div className="data font-bold text-sm text-primary group-hover:text-accent transition-colors truncate" title={mTitle(String(code))}>
                {title}
              </div>
              {canRename && (
                <button onClick={startEdit} title="Rename this machine for everyone — the machine keeps its own code"
                  className="shrink-0 text-steel/40 hover:text-accent transition-colors opacity-0 group-hover:opacity-100">
                  <Pencil size={12} />
                </button>
              )}
            </div>
          )}
          {subtitle && <div className="text-[11px] text-steel mt-0.5 truncate">{subtitle}</div>}
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          {/* The collector's own words for why it has nothing, when it sends
              them — otherwise a flapping "Stopped" is all the floor sees. */}
          <StatusPill status={status} title={blind ? blindWhy : (note.text || undefined)} />
          {!isManual && <Freshness lastReadingAt={lastSeen} blind={blind} />}
          {blind && (
            <div className="text-[10px] text-idle text-right max-w-[140px] leading-tight"
              title="The collector is sending, but it cannot see the machine">{blindWhy}</div>
          )}
        </div>
      </div>

      {/* Dia row — the dia the machine is set up for; the Ruler button
          assigns/changes it right here. (The "N/N mapped · N live" signal
          strip that used to sit on the left was collector bookkeeping, not
          production — nobody on the floor could act on it.) */}
      <div className="flex items-center gap-2 mb-3 flex-wrap">
        <span className="ml-auto inline-flex items-center gap-1.5">
          {typed || assignment
            ? <span className="pill bg-accent/10 text-accent data !text-[10px] max-w-[110px] truncate" title={typed ? `${typed.dia} · ${typed.stage}` : `${assignment?.snapshot.diaName} · ${assignment?.snapshot.stageName}`}>{typed?.dia ?? assignment?.snapshot.diaName}</span>
            : <span className="text-[10px] text-steel/60">no dia</span>}
          {canSetDia && (
            <button
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setDiaOpen(true); }}
              title={assignment ? `Change dia (currently ${assignment.snapshot.diaName})` : 'Assign dia — which product this machine is set up to make'}
              className={`w-6 h-6 rounded-md border flex items-center justify-center transition-colors ${assignment ? 'border-accent/40 text-accent hover:bg-accent/10' : 'border-line text-steel hover:text-accent hover:border-accent/40'}`}
            >
              <Ruler size={12} />
            </button>
          )}
          <button
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); setTraceOpen(true); }}
            title="Trace dia — every dia this machine has run, with its pieces"
            className="w-6 h-6 rounded-md border border-line text-steel hover:text-accent hover:border-accent/40 flex items-center justify-center transition-colors"
          >
            <Waypoints size={12} />
          </button>
        </span>
      </div>

      {/* Hero metric + inline sparkline */}
      <div className="mb-3 rounded-xl border border-line bg-base px-3.5 py-3 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-[10px] uppercase tracking-wide text-steel flex items-center gap-1.5">
            {show.label}
            {activity?.corrected && !handWindow && (
              <span className="pill bg-idle/10 text-idle normal-case tracking-normal !text-[9px]" title="A correction from the error-correction book overlaps this window: part of these figures is what a person recorded, not what the machine sent">corrected</span>
            )}
          </div>
          <div className="flex items-baseline gap-1">
            <span className="data text-2xl font-bold leading-none" style={{ color: HEADLINE_TONE[show.tone] }}>{show.value}</span>
            {show.unit && <span className="text-sm font-medium text-steel">{show.unit}</span>}
          </div>
          {show.sub && <div className="text-[10px] text-steel mt-0.5 truncate">{show.sub}</div>}
          {/* On a furnace the day-average sits under the live reading. */}
          {furnace && activity?.avgTemp != null && (
            <div className="text-[10px] mt-1">
              <span className="text-steel">today avg </span>
              <span className="data font-bold text-idle">{fmtNum(activity.avgTemp)}</span>
              <span className="text-steel"> °C</span>
            </div>
          )}
          {/* A borrowed-count machine still measures something of its own —
              BOTTOMMILLING03's feed speed rides under the upstream count. */}
          {!furnace && activity?.productionFrom && headline && (
            <div className="text-[10px] mt-1">
              <span className="text-steel">{headline.label.toLowerCase()} </span>
              <span className="data font-bold text-primary">{headline.value}</span>
              {headline.unit && <span className="text-steel"> {headline.unit}</span>}
            </div>
          )}
        </div>
        {trend && trend.spark.length > 1 && (
          <div className="w-28 h-12 shrink-0 self-center"><Sparkline data={trend.spark} height={48} color={TEAL} /></div>
        )}
      </div>

      {score && (
        <div className="mb-3 -mt-1">
          <div className="flex items-center justify-between gap-2 text-[10px] mb-1">
            <span className="text-steel truncate">{score.stage}{score.sec ? ` · ${secToMinPerPc(score.sec)} min/pc` : ''}</span>
            <span className="data font-bold text-primary shrink-0">
              {fmtNum(score.made)} / {fmtTarget(score.target)}{score.pct != null ? ` · ${Math.round(score.pct)}%` : ''}
            </span>
          </div>
          <div className="h-1.5 bg-line rounded-full overflow-hidden">
            <div className="h-full rounded-full transition-all" style={{
              width: `${Math.min(score.pct ?? 0, 100)}%`, background: '#1E293B',
            }} />
          </div>
        </div>
      )}

      {/* TODAY's breakdown: uptime, idle, stopped, and the downtime TOTAL
          (idle + stopped). A machine entered by hand has none of the four —
          only the shift its pieces were entered for, and on pipe cutting the
          downtime that was typed in. */}
      <div className="mt-auto">
      {handWindow ? <ShiftTimes from={dayFrom} to={dayTo} downMs={activity?.stoppedMs} /> : (
      <div className="grid grid-cols-4 gap-1.5">
        <TimeStat label="Uptime" ms={activity?.runningMs} color={TEAL} />
        <TimeStat label="Idle" ms={activity?.idleMs} color={AMBER} />
        <TimeStat label="Stopped" ms={activity?.stoppedMs} color={RED} />
        <TimeStat label="Downtime" ms={activity ? activity.idleMs + activity.stoppedMs : undefined} color="#991B1B" />
      </div>
      )}
      {/* The window the four tiles do NOT cover. Neither figure is the
          machine's fault and neither belongs in a tile, but a card whose
          numbers come to 91 of 196 minutes with nothing saying why is worse
          than a line of small print that admits it. */}
      {!!activity && (activity.offlineMs >= 60_000 || (activity.unaccountedMs ?? 0) >= 60_000) && (
        <div className="text-[10px] text-steel/70 mt-1 text-center truncate">
          {activity.offlineMs >= 60_000 && (
            <span title="Minutes with no data from the machine - the network or its collector, not the machine itself">signal lost {fmtDuration(activity.offlineMs)}</span>
          )}
          {activity.offlineMs >= 60_000 && (activity.unaccountedMs ?? 0) >= 60_000 && ' · '}
          {(activity.unaccountedMs ?? 0) >= 60_000 && (
            <span title="Window time the machine's own run / idle / stopped counters never claimed - they do not tick while its motors are off or it is in manual mode">{fmtDuration(activity.unaccountedMs as number)} in no state</span>
          )}
        </div>
      )}
      </div>

      {/* Footer — the card is a summary; deep views live behind these links.
          The links wrap inside the card: a removable machine has one more than
          a three-across card has room for, and the row used to run out through
          the card's edge instead. The time gives way first, as it always has. */}
      <div className="mt-2.5 pt-2.5 border-t border-line flex items-center justify-between text-[10px]">
        <span className="text-steel/70 truncate">{isManual ? 'entered by hand' : fmtTime(lastSeen)}</span>
        <span className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1.5 shrink-0 max-w-full pl-2">
          {/* The change log and the parameters are both read off the collector. */}
          {!isManual && <span
            role="link" tabIndex={0}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); nav(`/machines/${id}?tab=history`); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); nav(`/machines/${id}?tab=history`); } }}
            className="inline-flex items-center gap-0.5 text-accent/80 font-medium group-hover:text-accent transition-colors cursor-pointer"
          >
            View History <ArrowRight size={11} className="transition-transform group-hover:translate-x-0.5" />
          </span>}
          {/* A hand-made machine has nothing recorded to CORRECT — the entry
              IS the record. Same book underneath, but a form with one field,
              because runtime and idle are not things anybody can answer for a
              machine with no signal on it. */}
          {canCorrect && (
            <span
              role="button" tabIndex={0}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setCorrectOpen(true); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setCorrectOpen(true); } }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line text-steel hover:text-accent hover:border-accent/40 font-medium transition-colors cursor-pointer"
              title={isManual
                ? 'Enter what this machine made, a shift at a time'
                : (canWriteCorrection ? 'Correct what this machine really did over a period' : 'The error-correction book for this machine')}
            >
              {isManual
                ? (canAddProduction ? <><PlusCircle size={11} /> Add production</> : <><Hash size={11} /> Entries</>)
                : <><Wrench size={11} /> {canWriteCorrection ? 'Correct' : 'Corrections'}</>}
            </span>
          )}
          {!isManual && <span
            role="button" tabIndex={0}
            onClick={(e) => { e.preventDefault(); e.stopPropagation(); onParams(); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onParams(); } }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line text-steel hover:text-accent hover:border-accent/40 font-medium transition-colors cursor-pointer"
            title="View parameters (opens here)"
          >
            <Eye size={11} /> Parameters
          </span>}
          {canRemove && (
            <span
              role="button" tabIndex={0}
              onClick={(e) => { e.preventDefault(); e.stopPropagation(); setDeleteOpen(true); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); setDeleteOpen(true); } }}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-line text-steel hover:text-stopped hover:border-stopped/40 font-medium transition-colors cursor-pointer"
              title={machine.manual
                ? 'Remove this hand-made machine'
                : 'Remove this machine — it has been silent long enough that nothing will re-create it'}
            >
              <Trash2 size={11} /> Remove
            </span>
          )}
        </span>
      </div>
    </Link>
    {deleteOpen && (
      <DeleteMachineModal code={String(code)} name={String(customName || nameLabel || code)}
        onClose={() => setDeleteOpen(false)} />
    )}
    {diaOpen && <AssignDiaModal code={String(code).toUpperCase()} current={assignment ?? null} onClose={() => setDiaOpen(false)} />}
    {traceOpen && <DiaTraceModal code={String(code).toUpperCase()} onClose={() => setTraceOpen(false)} />}
    {correctOpen && (isManual
      ? <ManualProductionModal code={String(code)} name={String(customName || nameLabel || code)}
          from={dayFrom} to={dayTo} onClose={() => setCorrectOpen(false)} />
      : <CorrectionModal code={String(code)} name={String(customName || nameLabel || code)}
          from={dayFrom || new Date(new Date().setHours(0, 0, 0, 0)).toISOString()} to={dayTo || new Date().toISOString()}
          onClose={() => setCorrectOpen(false)} />
    )}
    </>
  );
}

function CardSkeleton() {
  return (
    <div className="card p-4 animate-pulse">
      <div className="flex justify-between mb-3">
        <div className="space-y-2"><div className="h-3.5 w-28 bg-line rounded" /><div className="h-2.5 w-20 bg-line/70 rounded" /></div>
        <div className="h-5 w-16 bg-line rounded-full" />
      </div>
      <div className="h-16 bg-line/50 rounded-xl mb-3" />
      <div className="h-1.5 bg-line/50 rounded-full mb-3" />
      <div className="grid grid-cols-3 gap-1.5">
        {Array.from({ length: 6 }).map((_, i) => <div key={i} className="h-9 bg-line/40 rounded-md" />)}
      </div>
    </div>
  );
}
