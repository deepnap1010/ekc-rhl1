// client/src/lib/metrics.ts
// Client mirror of the server's telemetry intelligence. The list + stats endpoints
// classify/cap server-side, but the History tab + live socket readings receive RAW
// telemetry, so they need the same rules to pick columns, flag faulty sensor values,
// and separate named metrics from raw PLC registers.
import type { MetricValue, MachineActivityRow } from '../types/api';

const REGISTER_RE = /^(IW|QW|IB|QB|MB|MW|MD|SM|SD|D|M|X|Y|T|C|R|L|V|Z|B|W|F|S|I|Q)\d+$/;
const DB_BLOCK_RE = /^DB\d+\.[A-Z]+\d+(\.\d+)?$/i;
const BIT_ADDR_RE = /^[IQM]\d+\.\d+$/;
const META_KEYS = new Set(['status', 'named', 'name', 'machineId', 'machineName', 'machineType', 'timestamp', 'receivedAt', 'eventId']);
const SENTINELS = new Set([-32768, -32767, 32767, 65535, -2147483648, 2147483647]);

export const isRegisterKey = (k: string): boolean => REGISTER_RE.test(k) || DB_BLOCK_RE.test(k) || BIT_ADDR_RE.test(k);
export const isMetaKey = (k: string): boolean => META_KEYS.has(k);
export const isNumeric = (v: unknown): boolean =>
  v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v));
export const isFault = (v: unknown): boolean => isNumeric(v) && SENTINELS.has(Number(v));

export interface NamedMetric { key: string; value: MetricValue; numeric: boolean; fault: boolean; }

export function classifyKeys(data: Record<string, unknown> = {}): { named: string[]; registers: string[] } {
  const named: string[] = []; const registers: string[] = [];
  for (const k of Object.keys(data || {})) {
    if (isMetaKey(k)) continue;
    if (isRegisterKey(k)) registers.push(k); else named.push(k);
  }
  return { named, registers };
}

// Expand a raw telemetry `data` map into ranked named metrics (value + flags),
// excluding raw registers + meta — used to render live values when a socket reading lands.
export function namedMetrics(data: Record<string, unknown> = {}): NamedMetric[] {
  const out: NamedMetric[] = [];
  for (const [key, value] of Object.entries(data || {})) {
    if (isMetaKey(key) || isRegisterKey(key)) continue;
    out.push({ key, value: value as MetricValue, numeric: isNumeric(value), fault: isFault(value) });
  }
  const tier = (m: NamedMetric): number => (m.numeric && !m.fault ? 0 : m.numeric ? 1 : 2);
  return out.sort((a, b) => tier(a) - tier(b) || a.key.localeCompare(b.key));
}

const isObjLike = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

// Flatten the three payload conventions (flat / data.named.{inputs,outputs} / data.active.*)
// into { named, registers } value maps; digital I/O surfaces as 0/1 so it can be plotted.
export function flattenReading(data: Record<string, unknown> = {}): { named: Record<string, MetricValue>; registers: Record<string, MetricValue> } {
  const named: Record<string, MetricValue> = {};
  const registers: Record<string, MetricValue> = {};
  const ioVal = (v: unknown): number => (v === 1 || v === true || v === '1' || v === 'on' || v === 'ON' ? 1 : 0);
  const putScalar = (k: string, v: unknown): void => {
    if (isMetaKey(k)) return;
    if (isRegisterKey(k)) registers[k] = v as MetricValue; else named[k] = v as MetricValue;
  };
  for (const [key, value] of Object.entries(data || {})) {
    if (key === 'named' && isObjLike(value)) {
      if (isObjLike(value.inputs)) for (const [k, v] of Object.entries(value.inputs)) named[k] = ioVal(v);
      if (isObjLike(value.outputs)) for (const [k, v] of Object.entries(value.outputs)) named[k] = ioVal(v);
      for (const [k, v] of Object.entries(value)) {
        if (k === 'inputs' || k === 'outputs' || isObjLike(v)) continue;
        putScalar(k, v);
      }
      continue;
    }
    if (key === 'active' && isObjLike(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (isObjLike(v)) continue;
        if (/^I\d+\.\d+$/.test(k) || /^Q\d+\.\d+$/.test(k)) named[k] = ioVal(v);
        else putScalar(k, v);
      }
      continue;
    }
    if (isObjLike(value)) continue;
    putScalar(key, value);
  }
  return { named, registers };
}

interface HistoryRow { data?: Record<string, MetricValue> }
// Rank named keys (healthy numeric first) across sample rows — to choose History columns.
export function rankNamedKeys(rows: HistoryRow[], keys: string[]): string[] {
  const score = (k: string): number => {
    let numeric = false; let fault = false;
    for (const r of rows) {
      const v = r.data?.[k];
      if (v === undefined || v === null || v === '') continue;
      if (isNumeric(v)) { numeric = true; if (isFault(v)) fault = true; }
    }
    return numeric && !fault ? 0 : numeric ? 1 : 2;
  };
  return [...keys].sort((a, b) => score(a) - score(b) || a.localeCompare(b));
}

// ── Freshness (mirrors the 120s server offline window) ─────────────────────────
export interface Freshness { state: 'live' | 'recent' | 'idle' | 'stale' | 'unknown'; label: string; color: string; pulse: boolean; ageMs?: number; }
const LIVE_MS = 120_000;

export function freshness(lastSeenAt?: string | Date | null): Freshness {
  if (!lastSeenAt) return { state: 'unknown', label: 'No data', color: '#94A3B8', pulse: false };
  const age = Date.now() - new Date(lastSeenAt).getTime();
  if (Number.isNaN(age)) return { state: 'unknown', label: 'No data', color: '#94A3B8', pulse: false };
  if (age <= LIVE_MS) return { state: 'live', label: 'Live', color: '#0D9488', pulse: true, ageMs: age };
  if (age <= 30 * 60_000) return { state: 'recent', label: fmtAge(age), color: '#0D9488', pulse: false, ageMs: age };
  if (age <= 24 * 3600_000) return { state: 'idle', label: fmtAge(age), color: '#D97706', pulse: false, ageMs: age };
  return { state: 'stale', label: fmtAge(age), color: '#94A3B8', pulse: false, ageMs: age };
}

export function fmtAge(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

// ── Range roll-up ───────────────────────────────────────────────────────────
// Sum a set of reconstructed activity rows (a group, or the whole fleet) into the
// figures every card on the dashboard reads: output, the time split, and the
// observed status mix. ONE implementation, so a group's totals and the fleet
// header can never disagree.
export interface ActivitySum {
  machines: number; reported: number;
  manual: number;                                                     // of those, entered by hand: pieces, and of their time only the stops typed in
  running: number; idle: number; stopped: number; offline: number;   // machine COUNTS by observed state
  production: number; reportedProduction: number;                     // pcs, typed ones included (and how many machines reported a counter)
  avgTemp: number | null; reportedTemp: number;                       // degC, meaned over the machines that report one
  runningMs: number; idleMs: number; stoppedMs: number; offlineMs: number;
  downtimeMs: number;                                                 // idle + stopped (signal lost is NOT downtime)
  availabilityPct: number;                                            // running time / (window x machines whose time is measured)
}

export function sumActivity(rows: MachineActivityRow[], windowMs: number): ActivitySum {
  const s: ActivitySum = {
    machines: rows.length, reported: 0, manual: 0, running: 0, idle: 0, stopped: 0, offline: 0,
    production: 0, reportedProduction: 0,
    avgTemp: null, reportedTemp: 0,
    runningMs: 0, idleMs: 0, stoppedMs: 0, offlineMs: 0, downtimeMs: 0, availabilityPct: 0,
  };
  let tempSum = 0;
  for (const r of rows) {
    if (r.live) s.reported += 1;
    if (r.manual) s.manual += 1;
    else if (r.status === 'running') s.running += 1;
    else if (r.status === 'idle') s.idle += 1;
    else if (r.status === 'stopped') s.stopped += 1;
    else s.offline += 1;
    if (r.production != null) { s.production += r.production; if (!r.manual) s.reportedProduction += 1; }
    // Temperature is a MEAN, never a sum — two furnaces at 620 C are a 620 C
    // line, not a 1240 C one. Machines with no probe are left out entirely so
    // they can't pull the family's average down.
    if (r.avgTemp != null) { tempSum += r.avgTemp; s.reportedTemp += 1; }
    s.runningMs += r.runningMs; s.idleMs += r.idleMs; s.stoppedMs += r.stoppedMs; s.offlineMs += r.offlineMs;
  }
  s.avgTemp = s.reportedTemp ? Math.round((tempSum / s.reportedTemp) * 10) / 10 : null;
  // Signal lost is darkness, not downtime: we don't know what the machine was
  // doing, so folding it in would report a reporting outage as a production loss.
  // It stays visible as its own figure (s.offlineMs) next to this one.
  s.downtimeMs = s.idleMs + s.stoppedMs;
  // Divided by the machines whose time is known. A hand-entered one adds
  // nothing on top and would only drag the figure down from below.
  const timed = rows.length - s.manual;
  s.availabilityPct = windowMs && timed ? Math.round((s.runningMs / (windowMs * timed)) * 100) : 0;
  return s;
}
