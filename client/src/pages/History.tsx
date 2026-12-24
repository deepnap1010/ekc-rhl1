// client/src/pages/History.tsx — the operational HISTORY LOG.
// Default mode is the EVENT ARCHIVE: meaningful operational events across the
// fleet (state sessions + production increments from /events — the same source
// downtime uses, so the two never disagree), filterable by machine / range /
// event type, with summary counters and filtered CSV export.
// "Raw readings" mode keeps the full per-reading telemetry browser (complete
// telemetry stays available; it just no longer masquerades as history).
import { useState, useEffect, Fragment, type ReactNode } from 'react';
import { useQuery, keepPreviousData, useQueryClient } from '@tanstack/react-query';
import type { LucideIcon } from 'lucide-react';
import {
  Download, History as HistoryIcon, BarChart3, ListTree, Database,
  Play, Pause, CircleSlash, Power, Factory, RotateCcw,
} from 'lucide-react';
import { machineApi, eventsApi } from '../api/endpoints';
import { Spinner, StatusPill, FreshnessPill } from '../components/ui';
import Sparkline from '../components/Sparkline';
import PageHeader from '../components/PageHeader';
import RangeFilter from '../components/RangeFilter';
import Pager, { DEFAULT_PAGE_SIZE } from '../components/Pager';
import { useRangeFilter } from '../hooks/useRangeFilter';
import { fmtTime, prettyKey, fmtNum, fmtMetric, fmtDuration, prettyType } from '../lib/format';
import { effectiveStatus } from '../lib/machineStatus';
import { isFault, isRegisterKey, isMetaKey } from '../lib/metrics';
import type { ApiMeta, MetricStat, MetricValue, MachineEventRow } from '../types/api';
import { useMachineName, useMachineTitle } from '../lib/machineName';
import { useAuthStore } from '../store/auth';
import { useAppConfig } from '../hooks/useAppConfig';
import { useNotifyMode } from '../hooks/useNotifyMode';
import { classColor } from '../components/ProductionClassPopup';
import { ReclassifyModal } from '../components/ProductionHistory';


export default function History() {
  const [mode, setMode] = useState<'events' | 'raw'>('events');
  return (
    <div>
      <PageHeader
        title="History Log"
        subtitle={mode === 'events' ? 'Operational event archive' : 'Full telemetry archive'}
        right={(
          <div className="flex rounded-xl border border-line overflow-hidden">
            <button onClick={() => setMode('events')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors ${mode === 'events' ? 'bg-accent text-white' : 'bg-base text-steel hover:text-primary'}`}>
              <ListTree size={13} /> Events
            </button>
            <button onClick={() => setMode('raw')}
              className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors ${mode === 'raw' ? 'bg-accent text-white' : 'bg-base text-steel hover:text-primary'}`}>
              <Database size={13} /> Raw readings
            </button>
          </div>
        )}
      />
      {mode === 'events' ? <EventsArchive /> : <RawArchive />}
    </div>
  );
}

// ─── Events archive (default) ────────────────────────────────────────────────
const EVENT_TYPES = [
  { value: '', label: 'All events' },
  { value: 'state:', label: 'All state changes' },
  { value: 'state:running', label: 'Running' },
  { value: 'state:idle', label: 'Idle' },
  { value: 'state:stopped', label: 'Stopped' },
  { value: 'state:offline', label: 'Offline' },
  { value: 'production:', label: 'Production' },
];

const STATE_META: Record<string, { icon: LucideIcon; color: string; verb: string }> = {
  running: { icon: Play, color: '#0D9488', verb: 'Started running' },
  idle:    { icon: Pause, color: '#D97706', verb: 'Became idle' },
  stopped: { icon: CircleSlash, color: '#DC2626', verb: 'Stopped' },
  offline: { icon: Power, color: '#94A3B8', verb: 'Went offline' },
};

function EventsArchive(): JSX.Element {
  const mName = useMachineName();
  const [machineId, setMachineId] = useState('');
  // The same window control the dashboard uses — presets plus a custom date+time
  // range — instead of two bare datetime boxes nobody could scan.
  const win = useRangeFilter('week');
  const [type, setType] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(DEFAULT_PAGE_SIZE);
  const qc = useQueryClient();

  const { data: machines } = useQuery({
    queryKey: ['machines', 'selector'],
    queryFn: () => machineApi.list({ limit: 200, sort: 'name' }).then((r) => r.data),
    staleTime: 60_000,
  });

  const [kind, state] = type ? type.split(':') : ['', ''];
  // The summary counters and the table always cover the SAME window.
  const from = win.fromISO;
  const to = win.toISO;
  const params = {
    machineId: machineId || undefined,
    from,
    to,
    kind: kind || undefined,
    state: state || undefined,
  };

  const { data: sum } = useQuery({
    queryKey: ['events-summary', 'global', machineId, from, to],
    queryFn: () => eventsApi.summary({ machineId: params.machineId, from: params.from, to: params.to }).then((r) => r.data),
    refetchInterval: 30000,
    placeholderData: keepPreviousData,
  });

  const eventsPage = (p: number) => ({
    queryKey: ['events', 'global', machineId, from, to, type, size, p],
    queryFn: () => eventsApi.list({ ...params, page: p, limit: size }),
  });
  const { data, isLoading, isFetching } = useQuery({
    ...eventsPage(page),
    refetchInterval: 30000,
    placeholderData: keepPreviousData,
  });

  const all = data?.data || [];
  // Free-text narrowing of the loaded page (machine / event / counter key).
  const ql = q.trim().toLowerCase();
  const events = ql
    ? all.filter((e) =>
        e.machineId.toLowerCase().includes(ql)
        || (e.state || '').includes(ql)
        || e.kind.includes(ql)
        || (e.paramKey || '').toLowerCase().includes(ql))
    : all;
  const total = data?.meta?.total || 0;
  const pageCount = Math.max(1, Math.ceil(total / size));

  // Fetch the next page while this one is being read, so Next paints instantly
  // instead of spinning over rows the server could have sent already.
  useEffect(() => {
    if (page < pageCount) qc.prefetchQuery({ ...eventsPage(page + 1), staleTime: 30_000 });
  }, [page, pageCount, machineId, from, to, type, size]);

  // CSV of the FILTERED dataset (not the whole database): walks the filter's
  // pages up to a sane cap.
  const [exporting, setExporting] = useState(false);
  const exportCsv = async () => {
    setExporting(true);
    try {
      const rows: MachineEventRow[] = [];
      for (let p = 1; p <= 10 && rows.length < 2000; p += 1) {
        const r = await eventsApi.list({ ...params, page: p, limit: 200 });
        rows.push(...(r.data || []));
        if ((r.data || []).length < 200) break;
      }
      const header = 'Timestamp,Machine,Event,Details,Previous,New,Duration,Classification';
      const lines = rows.map((e) => {
        const isProd = e.kind === 'production';
        const reset = !!(e.meta as { reset?: boolean } | undefined)?.reset;
        return [
          new Date(e.startedAt).toISOString(),
          e.machineId,
          isProd ? (reset ? 'Production counter reset' : 'Production increment') : `State: ${e.state}`,
          isProd ? (e.paramKey || '') : (e.prevState ? `from ${e.prevState}` : ''),
          isProd ? (e.prevValue ?? '') : (e.prevState ?? ''),
          isProd ? (e.newValue ?? '') : (e.state ?? ''),
          isProd ? '' : (e.durationMs ?? ''),
          isProd && !reset ? (e.classification || '') : '',
        ].join(',');
      });
      const blob = new Blob([[header, ...lines].join('\n')], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `events_${machineId || 'all'}.csv`; a.click();
      URL.revokeObjectURL(url);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="px-4 sm:px-6 pb-8 space-y-5">
      {/* Summary counters */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <Counter label="Running sessions" value={fmtNum(sum?.sessions.running || 0)} sub={fmtDuration(sum?.durations.runningMs || 0)} color="#0D9488" />
        <Counter label="Idle periods" value={fmtNum(sum?.sessions.idle || 0)} sub={fmtDuration(sum?.durations.idleMs || 0)} color="#D97706" />
        <Counter label="Stops" value={fmtNum(sum?.sessions.stopped || 0)} sub={fmtDuration(sum?.durations.stoppedMs || 0)} color="#DC2626" />
        <Counter label="Offline periods" value={fmtNum(sum?.sessions.offline || 0)} sub={fmtDuration(sum?.durations.offlineMs || 0)} color="#94A3B8" />
        <Counter label="Production events" value={fmtNum(sum?.production.events || 0)} sub={`${fmtNum(sum?.production.pieces || 0)} pcs`} color="#0D9488" />
        <Counter label="Total events" value={fmtNum(sum?.totalEvents || 0)} sub={machineId ? mName(machineId) : 'all machines'} color="#6366F1" />
      </div>

      {/* Filters — composable: machine + range + type + search */}
      <div className="panel p-4 grid sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div>
          <label className="label block mb-1.5">Machine</label>
          <select value={machineId} onChange={(e) => { setMachineId(e.target.value); setPage(1); }}
            className="w-full bg-base border border-line rounded-lg px-3 py-2 text-sm outline-none focus:border-accent">
            <option value="">All machines</option>
            {(machines || []).map((m) => {
              const c = m.code || m.machineId || m._id;
              return <option key={c} value={c}>{mName(c)} — {prettyType(m.type || m.machineType)}</option>;
            })}
          </select>
        </div>
        <div>
          <label className="label block mb-1.5">Window</label>
          <RangeFilter value={win.value} onChange={(v) => { win.setValue(v); setPage(1); }} range={win.range}
            className="w-full" title="Which period this archive covers" />
        </div>
        <div>
          <label className="label block mb-1.5">Event type</label>
          <select value={type} onChange={(e) => { setType(e.target.value); setPage(1); }}
            className="w-full bg-base border border-line rounded-lg px-3 py-2 text-sm outline-none focus:border-accent">
            {EVENT_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
        </div>
        <div>
          <label className="label block mb-1.5">Search</label>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter loaded events…"
            className="w-full bg-base border border-line rounded-lg px-3 py-2 text-sm outline-none focus:border-accent" />
        </div>
      </div>

      <div className="flex items-center justify-between text-xs text-steel">
        <span>{fmtNum(total)} event{total === 1 ? '' : 's'} match the filters — page {page} of {pageCount}</span>
        {total > 0 && (
          <button onClick={exportCsv} disabled={exporting}
            className="flex items-center gap-1.5 bg-accent/10 text-accent border border-accent/20 text-xs px-3 py-1.5 rounded-lg hover:bg-accent/20 disabled:opacity-50">
            <Download size={13} /> {exporting ? 'Exporting…' : 'Export CSV (filtered)'}
          </button>
        )}
      </div>

      {/* Event table */}
      <div className="panel overflow-x-auto">
        {isLoading ? (
          <div className="p-10"><Spinner label="Loading events" /></div>
        ) : events.length === 0 ? (
          <div className="p-10 text-center text-steel text-sm">
            No events match the selected filters.
            <div className="text-[11px] text-steel/60 mt-1">Events are recorded from state changes and production counts going forward — periods before the event engine went live have none.</div>
          </div>
        ) : (
          <table className="w-full text-sm whitespace-nowrap">
            <thead className="bg-base">
              <tr className="text-steel">
                <th className="text-left label px-4 py-3">Time</th>
                <th className="text-left label px-4 py-3">Machine</th>
                <th className="text-left label px-4 py-3">Event</th>
                <th className="text-left label px-4 py-3">Details</th>
                <th className="text-right label px-4 py-3">Change</th>
                <th className="text-right label px-4 py-3">Duration</th>
              </tr>
            </thead>
            <tbody>
              {events.map((e) => <GlobalEventRow key={e._id} e={e} />)}
            </tbody>
          </table>
        )}
      </div>

      {total > 0 && (
        <Pager page={page} size={size} onPage={setPage} onSize={setSize}
          total={total} loading={isFetching && !isLoading} noun="events" />
      )}
    </div>
  );
}

// The classification chip + (permissioned) correction, which asks for a
// reason. Correcting relabels the event; the counter change on the row never
// moves — only whether that piece counts as production.
function ClassCell({ e }: { e: MachineEventRow }): JSX.Element {
  const can = useAuthStore((s) => s.can);
  const user = useAuthStore((s) => s.user);
  const { prodClass } = useAppConfig();
  const [editing, setEditing] = useState(false);
  const opts = prodClass?.options || [];
  const opt = opts.find((o) => o.value === e.classification);
  const label = opt?.label || e.classification || '—';
  // The operator may correct their own machines' rows — the same person the
  // popup trusts, so the same rule: routed to the popup, and assigned.
  const popped = useNotifyMode('productionClass') === 'popup';
  const own = popped && (user?.assignedMachines || []).some((m) => m.toUpperCase() === e.machineId.toUpperCase());
  const canEdit = can('history', 'update') || (own && can('production', 'view'));
  const c = classColor(e.classification, opts);
  const who = e.classSource === 'operator' || e.classSource === 'edit' ? e.classifiedBy?.name : null;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span className="pill font-semibold" style={{ background: `${c}1A`, color: c }}
        title={`${e.classSource === 'edit' ? 'corrected' : e.classSource || 'before classification existed'}${who ? ` · by ${who}` : ''}${e.editReason ? ` · "${e.editReason}"` : ''}${e.operatorName ? ` · operator: ${e.operatorName}` : ''}${opt && !opt.counts ? ' · not counted as production' : ''}${e.paramKey ? ` · ${prettyKey(e.paramKey)}` : ''}`}>
        {label}
      </span>
      {canEdit && (
        <button onClick={() => setEditing(true)} title="Correct this classification" aria-label="Correct classification"
          className="text-[11px] border border-line rounded-md bg-base text-steel px-1.5 py-0.5 hover:text-accent">✎</button>
      )}
      {editing && <ReclassifyModal e={e} onClose={() => setEditing(false)} />}
    </span>
  );
}

function GlobalEventRow({ e }: { e: MachineEventRow }): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const isProd = e.kind === 'production';
  const reset = !!(e.meta as { reset?: boolean } | undefined)?.reset;
  const meta = isProd ? null : (STATE_META[e.state || 'offline'] || STATE_META.offline);
  const Icon = isProd ? (reset ? RotateCcw : Factory) : (meta as { icon: LucideIcon }).icon;
  const color = isProd ? (reset ? '#D97706' : '#0D9488') : (meta as { color: string }).color;
  const active = !isProd && e.endedAt == null;
  const durMs = active ? Date.now() - new Date(e.startedAt).getTime() : (e.durationMs || 0);

  return (
    <tr className="border-t border-line hover:bg-base/60">
      <td className="px-4 py-2.5 data text-xs">{fmtTime(e.startedAt)}</td>
      <td className="px-4 py-2.5 data text-xs font-semibold text-primary" title={mTitle(e.machineId)}>{mName(e.machineId)}</td>
      <td className="px-4 py-2.5">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium" style={{ color }}>
          <Icon size={13} />
          {isProd ? (reset ? 'Counter reset' : 'Production') : (meta as { verb: string }).verb}
          {active && <span className="pill !text-[9px] font-bold" style={{ background: `${color}1A`, color }}>ACTIVE</span>}
        </span>
      </td>
      <td className="px-4 py-2.5 text-xs text-steel">
        {isProd
          ? (reset ? (e.paramKey ? prettyKey(e.paramKey) : '—') : <ClassCell e={e} />)
          : (
            <>
              {e.prevState ? `from ${e.prevState}` : 'first observation'}
              {/* The operator's downtime reason — the same words the Downtime page shows. */}
              {e.reason && (
                <span className="ml-1.5 pill bg-line text-primary font-medium" title={e.reasonBy ? `Reason given by ${e.reasonBy}` : 'Reason given'}>
                  {e.reason}{e.reasonBy ? <span className="text-steel font-normal"> · {e.reasonBy}</span> : null}
                </span>
              )}
            </>
          )}
      </td>
      <td className="px-4 py-2.5 data text-xs text-right">
        {isProd
          ? (e.meta?.derived
            // Counted from a signal: no register values to show, only the piece.
            ? <span className="text-running font-semibold">+{fmtNum(e.delta || 0)}</span>
            : <span>{fmtNum(e.prevValue ?? 0)} → {fmtNum(e.newValue ?? 0)}{!reset && <span className="text-running font-semibold"> (+{fmtNum(e.delta || 0)})</span>}</span>)
          : <span className="text-steel">{e.prevState || '—'} → {e.state}</span>}
      </td>
      <td className="px-4 py-2.5 data text-xs text-right text-primary">
        {isProd ? '—' : (durMs >= 30_000 ? fmtDuration(durMs) : '<1m')}
      </td>
    </tr>
  );
}

function Counter({ label, value, sub, color }: { label: string; value: string; sub?: string; color: string }): JSX.Element {
  return (
    <div className="card p-3">
      <div className="label truncate">{label}</div>
      <div className="data text-lg font-bold mt-1" style={{ color }}>{value}</div>
      {sub && <div className="text-[10px] text-steel mt-0.5">{sub}</div>}
    </div>
  );
}

// ─── Raw telemetry archive (previous History page, preserved) ────────────────
function RawArchive(): JSX.Element {
  const mName = useMachineName();
  const [code, setCode] = useState('');
  const win = useRangeFilter('week');
  const from = win.fromISO || '';
  const to = win.toISO || '';
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(DEFAULT_PAGE_SIZE);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const qc = useQueryClient();

  const { data: machines } = useQuery({
    queryKey: ['machines', 'list-all'],
    queryFn: () => machineApi.list({ limit: 200, sort: 'name' }).then((r) => r.data),
  });

  useEffect(() => {
    if (!machines?.length) return;
    setCode((prev) => prev || machines[0].code || machines[0].machineId || machines[0]._id || '');
  }, [machines]);

  const { data: machine } = useQuery({
    queryKey: ['machine', code],
    queryFn: () => machineApi.get(code).then((r) => r.data),
    enabled: !!code,
  });

  const { data: stats } = useQuery({
    queryKey: ['machine-stats', code],
    queryFn: () => machineApi.stats(code, { window: 200 }).then((r) => r.data),
    enabled: !!code,
  });

  const historyPage = (p: number) => ({
    queryKey: ['history', code, from, to, size, p],
    queryFn: () => machineApi.history(code, { from: from || undefined, to: to || undefined, page: p, limit: size }),
  });
  const { data, isLoading, isFetching } = useQuery({
    ...historyPage(page),
    enabled: !!code,
    placeholderData: keepPreviousData,   // the table stays put while the next page loads
  });

  const records = data?.data || [];
  const meta = data?.meta ?? ({} as ApiMeta);
  // How many raw readings this page's changes were distilled from, whether the
  // scan hit its ceiling, and which columns are worth showing — all decided by
  // the server, which is the side that saw every reading.
  const rawMeta = data?.meta as (ApiMeta & {
    scanned?: number; scanCapped?: boolean; exact?: boolean; hasMore?: boolean; columns?: string[];
  }) | undefined;
  const scanned = rawMeta?.scanned ?? 0;
  const scanCapped = !!rawMeta?.scanCapped;
  const exact = rawMeta?.exact !== false;
  const hasMore = !!rawMeta?.hasMore;
  const metrics = stats?.metrics || [];
  // Columns come from the server (the keys that actually MOVE); the payload's
  // own key order is the fallback for an older response.
  const metricKeys = rawMeta?.columns?.length
    ? rawMeta.columns
    : Object.keys(records[0]?.data || {}).slice(0, 12);

  // Warm the next page while this one is being read.
  useEffect(() => {
    if (code && hasMore) qc.prefetchQuery({ ...historyPage(page + 1), staleTime: 30_000 });
  }, [code, from, to, size, page, hasMore]);

  const exportCsv = () => {
    if (!records.length) return;
    const header = ['Timestamp', ...metricKeys.map(prettyKey)].join(',');
    const rows = records.map((r) => [
      new Date(r.timestamp).toISOString(),
      ...metricKeys.map((k) => r.data?.[k] ?? ''),
    ].join(','));
    const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${code}_history.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="px-4 sm:px-6 pb-8 space-y-5">
      {/* Filters */}
      <div className="panel p-4 grid md:grid-cols-3 gap-3">
        <div>
          <label className="label block mb-1.5">Machine</label>
          <select
            value={code}
            onChange={(e) => { setCode(e.target.value); setPage(1); }}
            className="w-full bg-base border border-line rounded-lg px-3 py-2 text-sm outline-none focus:border-accent"
          >
            <option value="">Select a machine…</option>
            {(machines || []).map((m) => (
              <option key={m.code || m._id} value={m.code || m.machineId || m._id}>
                {mName(String(m.code || m.machineId || m._id || ''))} — {prettyType(m.type || m.machineType)}{m.plant?.name ? ` (${m.plant.name})` : ''}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label block mb-1.5">Window</label>
          <RangeFilter value={win.value} onChange={(v) => { win.setValue(v); setPage(1); }} range={win.range}
            className="w-full" title="Which period these readings cover" />
        </div>
      </div>

      {!code ? (
        <div className="panel p-10 flex flex-col items-center gap-3 text-center">
          <div className="w-12 h-12 rounded-xl bg-accent/10 flex items-center justify-center">
            <HistoryIcon size={24} className="text-accent" />
          </div>
          <p className="text-sm text-steel">Select a machine above to browse its telemetry history</p>
        </div>
      ) : isLoading ? <Spinner /> : (
        <>
          {/* Machine stat bar */}
          {machine && (
            <div className="panel p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
                <div className="flex flex-wrap items-center gap-3 min-w-0">
                  <div className="min-w-0">
                    <h3 className="font-semibold text-primary truncate">{mName(code)}</h3>
                    <div className="data text-[11px] text-steel truncate">{String(code).toUpperCase()}{machine.subtitle ? ` · ${machine.subtitle}` : ''}</div>
                  </div>
                  {machine.manual && !machine.lastReadingAt ? <StatusPill status="manual" title="Entered by hand — no collector posts readings for it" /> : (
                    <>
                      <StatusPill status={effectiveStatus({
                        status: machine.status,
                        lastReadingAt: (machine.latest?.ts || machine.lastSeenAt) ? new Date((machine.latest?.ts || machine.lastSeenAt) as string).toISOString() : null,
                      })} />
                      <FreshnessPill lastSeenAt={machine.lastSeenAt} />
                    </>
                  )}
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-2">
                  <Stat label="Total Readings" value={fmtNum(machine.telemetryCount || 0)} />
                  <Stat label="Live Metrics" value={fmtNum(machine.latest?.namedCount || 0)} />
                  <Stat label="Registers" value={fmtNum(machine.registerCount || 0)} />
                  <Stat label="First Seen" value={fmtTime(machine.registeredAt)} />
                  <Stat label="Last Reading" value={fmtTime(machine.latest?.ts || machine.lastSeenAt)} />
                </div>
              </div>
            </div>
          )}

          {/* Per-metric summary — current value + sparkline + min/avg/max */}
          {metrics.length > 0 && (
            <div className="panel p-4 sm:p-5">
              <div className="flex items-center gap-2 mb-3">
                <BarChart3 size={15} className="text-accent" />
                <h3 className="font-semibold text-sm text-primary flex-1">Metric Summary</h3>
                <span className="text-[11px] text-steel">{metrics.length} metric{metrics.length === 1 ? '' : 's'} · last {fmtNum(stats?.window || 0)} readings</span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                {metrics.slice(0, 12).map((m) => <MetricCard key={m.key} m={m} />)}
              </div>
            </div>
          )}


          {meta.total > 0 && (
            <div className="flex items-center justify-between text-xs text-steel">
              {/* The table lists CHANGES, so say so — "827 of 14,027" is the useful
                  fact, not a page count over rows that all said the same thing. */}
              <span>
                {exact ? '' : 'at least '}{fmtNum(meta.total)} change{meta.total === 1 ? '' : 's'}{from || to ? ' in range' : ''}
                {scanned > meta.total ? ` · ${fmtNum(scanned)} readings, repeats collapsed` : ''}
                {scanCapped ? ' · scanned as far back as the ceiling allows' : ''}
              </span>
              <span className="flex items-center gap-3">
                {isFetching && <span className="text-accent">Refreshing…</span>}
                {records.length > 0 && (
                  <button onClick={exportCsv} className="flex items-center gap-1.5 bg-accent/10 text-accent border border-accent/20 text-xs px-3 py-1.5 rounded-lg hover:bg-accent/20">
                    <Download size={13} /> Export CSV
                  </button>
                )}
              </span>
            </div>
          )}

          {/* Raw log — click a row to inspect the full payload */}
          <div className="panel overflow-x-auto">
            <table className="w-full text-sm whitespace-nowrap">
              <thead className="bg-base">
                <tr className="text-steel">
                  <th className="text-left label px-4 py-3 sticky left-0 bg-base">Timestamp</th>
                  {metricKeys.map((k) => (
                    <th key={k} className="text-right label px-4 py-3">{prettyKey(k)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {records.length === 0 ? (
                  <tr>
                    <td colSpan={metricKeys.length + 1} className="text-center text-steel py-10">No readings found for this range</td>
                  </tr>
                ) : records.map((r) => (
                  <Fragment key={r._id}>
                    <tr
                      onClick={() => setExpandedRow(expandedRow === r._id ? null : r._id)}
                      className="border-t border-line hover:bg-base/60 cursor-pointer"
                    >
                      <td className="px-4 py-2.5 data text-xs sticky left-0 bg-surface">{fmtTime(r.timestamp)}</td>
                      {metricKeys.map((k) => (
                        <td key={k} className="px-4 py-2.5 data text-xs text-right">{fmtMetric(r.data?.[k])}</td>
                      ))}
                    </tr>
                    {expandedRow === r._id && (
                      <tr className="bg-base">
                        <td colSpan={metricKeys.length + 1} className="border-t border-line p-0">
                          <ReadingDetail data={(r.data || {}) as Record<string, MetricValue>} timestamp={r.timestamp} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>

          {(meta.total || 0) > 0 && (
            <Pager page={page} size={size} onPage={setPage} onSize={setSize}
              total={meta.total} exact={exact} hasMore={hasMore}
              loading={isFetching && !isLoading} noun="changes" />
          )}
        </>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-wide text-steel">{label}</div>
      <div className="data text-sm font-bold text-primary mt-0.5">{value}</div>
    </div>
  );
}

// Expanded-row detail: the full reading as a clean signal grid (no raw JSON).
function ReadingDetail({ data, timestamp }: { data: Record<string, MetricValue>; timestamp: string | Date }) {
  const entries = Object.entries(data).filter(([k]) => !isMetaKey(k));
  const named = entries.filter(([k]) => !isRegisterKey(k));
  const registers = entries.filter(([k]) => isRegisterKey(k));
  const status = data.status;
  const faults = entries.filter(([, v]) => isFault(v)).length;

  return (
    <div className="p-4 space-y-3 bg-base/40">
      <div className="flex items-center gap-2 flex-wrap text-xs">
        <span className="label">Reading</span>
        <span className="data text-primary">{fmtTime(timestamp)}</span>
        {status != null && <StatusPill status={String(status)} />}
        {faults > 0 && <span className="pill bg-stopped/10 text-stopped !text-[10px]">{faults} fault{faults > 1 ? 's' : ''}</span>}
        <span className="ml-auto text-steel">{entries.length} signals</span>
      </div>
      <SignalGrid title="Named signals" entries={named} />
      <SignalGrid title="Raw registers" entries={registers} muted />
    </div>
  );
}

function SignalGrid({ title, entries, muted }: { title: string; entries: [string, MetricValue][]; muted?: boolean }) {
  if (!entries.length) return null;
  return (
    <div>
      <div className="label mb-1.5">{title} <span className="text-steel/50">({entries.length})</span></div>
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-1.5">
        {entries.map(([k, v]) => {
          const fault = isFault(v);
          return (
            <div key={k} className={`rounded-md border px-2 py-1.5 min-w-0 ${fault ? 'border-stopped/30 bg-stopped/5' : 'border-line bg-surface'}`}>
              <div className="data text-[10px] text-steel truncate" title={prettyKey(k)}>{prettyKey(k)}</div>
              <div className={`data text-sm font-semibold truncate ${fault ? 'text-stopped' : muted ? 'text-steel' : 'text-primary'}`}>{fault ? 'FAULT' : fmtMetric(v)}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// One metric's snapshot over the window: current value, trend sparkline, min/avg/max.
function MetricCard({ m }: { m: MetricStat }) {
  return (
    <div className="rounded-lg border border-line bg-base p-3">
      <div className="label truncate" title={prettyKey(m.key)}>{prettyKey(m.key)}</div>
      <div className={`data text-xl font-bold mt-0.5 truncate ${m.faultCount && m.last === null ? 'text-stopped' : 'text-primary'}`}>
        {m.last === null ? (m.faultCount ? 'FAULT' : '—') : fmtMetric(m.last)}
      </div>
      {(m.spark?.length ?? 0) > 1 && <div className="mt-1.5"><Sparkline data={m.spark} width={260} height={32} /></div>}
      <div className="flex justify-between gap-1 text-[10px] text-steel mt-2 pt-2 border-t border-line">
        <span>min <span className="data text-primary/70">{fmtMetric(m.min)}</span></span>
        <span>avg <span className="data text-primary/70">{fmtMetric(m.avg)}</span></span>
        <span>max <span className="data text-primary/70">{fmtMetric(m.max)}</span></span>
      </div>
    </div>
  );
}
