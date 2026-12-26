// server/src/services/activity.service.ts
// THE range-metrics engine. Reconstructs, for any [from, to] window, what every
// visible machine did: running/idle/stopped/offline time, whether it reported,
// and the production-counter delta. Read-only over `telemetries` (readings in
// range) + `downtime_reports` (overlapping spans) — nothing is written.
//
// Single source of truth shared by /machines/activity, the filtered dashboard,
// and the performance rankings, so those surfaces can never disagree.
import { Machine } from '../models/Machine.js';
import { Telemetry } from '../models/Telemetry.js';
import { DowntimeEvent } from '../models/DowntimeEvent.js';
import { flattenData } from '../utils/flatten.js';
import { pickProductionKey, pickRunKeys, type MachineBooks } from '../utils/production.js';
import { excludedPiecesBy, excludedTotal } from '../utils/prodclass.js';
import { pickTemperatureKeys, TEMP_MIN, TEMP_MAX } from '../utils/temperature.js';
import { isNumericValue } from '../utils/normalize.js';
import { cached } from '../utils/cache.js';
import { lineLinkFor, normRef } from '../config/lineLinks.js';
import { derivedCounterFor } from '../config/derivedCounters.js';
import { derivedEvents } from './derivedCounter.service.js';
import { counterKeyIn, counterKeys } from './counterKey.service.js';
import { loadCorrections, overlapOf, piecesWithin, timeSplitWithin, isTypedStop, heldTo, madeIn, byProduct, type MadeOf } from '../utils/corrections.js';
import { loadBreaks } from '../utils/breaks.js';
import { refCandidates } from '../utils/machineRef.js';
import { MachineAssignment } from '../models/MachineAssignment.js';

export interface ActivityRow {
  code: string;
  name: string;
  type: string | null;
  status: string;            // dominant state during the range — 'manual' on a row nobody measures
  // A hand-made machine (POST /machines) with nothing recorded about it in
  // this window: its pieces are typed in, a shift at a time, and its time is
  // not measured by anybody. Running, idle and signal lost are 0 because there
  // is nothing to say, NOT because it stood still — so every surface that
  // divides by time, ranks by it, or prints it leaves these rows out. `stoppedMs`
  // is the one that can be known: the stops somebody typed in (pipe cutting
  // only). It counts as downtime everywhere; 0 there still means "none entered".
  manual: boolean;
  live: boolean;             // machine actually sent data in the range
  readings: number;
  firstSeen: Date | null;
  lastSeen: Date | null;
  runningMs: number;
  idleMs: number;
  stoppedMs: number;
  offlineMs: number;
  // Window time the four buckets above do NOT cover: a silence too short to be
  // called signal lost, or a run flag that was off while nothing else was
  // recorded. The engine only ever trimmed an EXCESS; a shortfall went
  // unnoticed, leaving four tiles that could not be reconciled against the
  // window. Named here so a surface can show it instead of quietly losing it.
  // It is NOT where a slow counter's missing time goes any more — see fillBooks.
  unaccountedMs: number;
  production: number | null; // counter delta over the range
  // On a machine entered by hand, those pieces dia by dia, each against what the
  // hours typed for it should have made. Pieces typed without a dia are in
  // `production` and on no line here: they have no target.
  products?: MadeOf[];
  productionKey: string | null;
  // Set when this machine's count was made by the machine UPSTREAM of it: the
  // code that counted, and how far behind that count runs here (see
  // config/lineLinks). null on every machine that counts its own work.
  productionFrom: string | null;
  productionLagMs: number;
  // Mean MEASURED temperature over the range, averaged across the machine's work
  // zones. null = this machine reports no temperature (most of them don't) — a
  // furnace shows this where a press shows production.
  avgTemp: number | null;
  tempZones: number;         // how many zones that mean was taken over
  // True when a correction from the error-correction book overlaps the
  // window: some of these figures are what a person said, not what the
  // machine sent.
  corrected: boolean;
}

export interface ActivityResult {
  rows: ActivityRow[];
  windowMs: number;
  from: Date;
  to: Date;                  // clipped to now — future time never counts
}

// One bucket of a machine's window: its counters as read, and how many of the
// bucket's readings were in each state.
type Point = { t: Date; v: unknown; r: unknown; i: unknown; s: unknown; n: number } & TimeSplit;

type LeanM = { _id: unknown; code?: string; machineId?: string; name?: string; machineName?: string; type?: string; machineType?: string; manual?: boolean; lastReadingAt?: Date | null };
type TeleRow = {
  _id: string; readings: number; firstSeen: Date; lastSeen: Date;
  firstData?: Record<string, unknown>; lastData?: Record<string, unknown>;
};

// Consecutive reporting minutes up to this far apart bridge as continuous
// reporting — collectors post every few minutes / on change, so a 2-minute gap
// is not downtime. Silence beyond it is never credited as running time.
const GRACE_MS = 5 * 60_000;

const aliasMatch = (refs: string[]): Record<string, unknown> =>
  ({ $or: [{ code: { $in: refs } }, { machineId: { $in: refs } }] });

export type Span = { type: 'idle' | 'stopped' | 'offline'; s: number; e: number };

/** Collapse a machine's downtime spans into a NON-OVERLAPPING timeline.
 *
 *  The span log can't be trusted to be clean: while two server instances swept
 *  the same database they wrote overlapping rows — and some backwards ones
 *  (endedAt before startedAt) — for the same minutes. Summing those raw reported
 *  more downtime than the window contains, which drove runtime to 0 on machines
 *  that were demonstrably running. Each span is clipped to start after the
 *  previous one ends, so overlapping time is counted ONCE (earliest writer wins)
 *  and the total can never exceed the span of the input. */
/** Pieces (or seconds) a counter ADDED across a series of samples.
 *
 *  A value only moves the high-water mark once the NEXT sample confirms it,
 *  which is what separates the three things a PLC counter does: a real climb, a
 *  shift RESET (a drop the next sample agrees with), and a single garbage
 *  sample. Both kinds of garbage are in this fleet's data — CNCLATHE04 once
 *  reported 0 against a true 440, SPG02 once reported 507 against a true 51 —
 *  and unconfirmed, each would have fabricated hundreds of pieces.
 *  ponytail: a one-sample lookahead is the whole heuristic; a counter that stays
 *  wrong for two consecutive samples still fools it. */
// A confirmed climb must also be PHYSICALLY POSSIBLE in the time it claims:
// the allowance scales with the gap since the previous sample, so a machine
// that produced through a 12-hour signal loss is fully credited on reconnect,
// while a register PRELOADED during commissioning (SPG05 jumped 0 → 887 inside
// one reporting minute the day it was wired up) advances the mark and credits
// NOTHING. The caps are ~10× the fastest real rate in this plant.
export const PROD_STEP_PER_MIN = 10;      // fastest dia: 1 min/pc = 1/min
export const SECONDS_STEP_PER_MIN = 90;   // a seconds counter earns 60 s/min; 1.5× jitter headroom

export function stepEvents(series: { t: number; v: number }[], maxPerMin = Number.POSITIVE_INFINITY): { t: number; made: number }[] {
  const pts = [...series].sort((a, b) => a.t - b.t);
  if (pts.length < 2) return [];
  const out: { t: number; made: number }[] = [];
  let high = pts[0].v;
  for (let i = 1; i < pts.length; i += 1) {
    const cur = pts[i].v, next = i + 1 < pts.length ? pts[i + 1].v : null;
    if (cur > high) {
      if (next === null || next >= cur) {                                     // confirmed climb…
        const made = cur - high;
        const gapMin = Math.max((pts[i].t - pts[i - 1].t) / 60_000, 1);
        if (made <= gapMin * maxPerMin) out.push({ t: pts[i].t, made });      // …and possible in the time
        high = cur;                                                           // a preload is the new truth either way
      }
    } else if (cur < high && next !== null && next < high) {
      high = cur;                                                             // confirmed reset
    }
  }
  return out;
}

export function countStepsOf(series: { t: number; v: number }[], maxPerMin = Number.POSITIVE_INFINITY): number {
  // The sum of the step events IS the count — one confirmation logic, two views.
  // stepEvents additionally says WHEN each piece landed, which is what per-hour
  // target attribution needs.
  return stepEvents(series, maxPerMin).reduce((n, e) => n + e.made, 0);
}

/** Milliseconds the MACHINE says it was running, from its own signal.
 *
 *  A seconds counter is stepped like production (it resets daily too, so the
 *  same confirmation rules apply); a flag credits the time between the samples
 *  that carried it, bridged by the same grace as reporting coverage, so a
 *  machine that reports every 5 minutes is not punished for the gaps. */
export function runMsFromSeries(series: { t: number; v: number }[], kind: 'seconds' | 'flag'): number | null {
  const s = [...series].sort((a, b) => a.t - b.t);
  if (s.length < 2) return null;
  if (kind === 'seconds') return countStepsOf(s, SECONDS_STEP_PER_MIN) * 1000;
  let ms = 0;
  for (let i = 1; i < s.length; i += 1) {
    if (s[i - 1].v >= 1) ms += Math.min(s[i].t - s[i - 1].t, GRACE_MS);
  }
  return ms;
}

export type TimeSplit = { running: number; idle: number; stopped: number };
const STATES = ['running', 'idle', 'stopped'] as const;

/** How long a machine's READINGS say it ran, idled and stood still: each bucket
 *  is split by the states of the readings in it, and holds until the next one
 *  when that comes within the same grace reporting coverage allows. */
export function splitByState(pts: (TimeSplit & { t: number; n: number })[], binMs: number, fromMs: number, endMs: number): TimeSplit {
  const s = pts.filter((p) => p.n > 0).sort((a, b) => a.t - b.t);
  const out: TimeSplit = { running: 0, idle: 0, stopped: 0 };
  s.forEach((p, i) => {
    const next = i + 1 < s.length && s[i + 1].t - p.t <= GRACE_MS ? s[i + 1].t : p.t + binMs;
    const ms = Math.max(0, Math.min(next, endMs) - Math.max(p.t, fromMs));
    for (const k of STATES) out[k] += ms * (p[k] / p.n);
  });
  return out;
}

/** A machine's own run / idle / stopped seconds, with the time they left out put
 *  back in the state its readings were in.
 *
 *  The collectors that keep these seconds add the time since their last round,
 *  but never more than 5 s of it. SPG05 and SPG06 need ~11 s a round, so all
 *  their counters run at 46 % of the clock: on 26 Dec 2026 SPG05 was credited
 *  3h 38m of an eight-hour shift in which it made 128 pieces. ISB03 keeps up
 *  until its PLC stops answering, then needs ~20 s and books a quarter of the
 *  stop. The state beside each reading comes from the same program and misses
 *  nothing, so it says where the lost time belongs.
 *
 *  Only what is MISSING is filled in. Seconds that cover the clock are the
 *  answer, to the second, whatever the status field says (HYDRAULICPRESS02's
 *  did: 14.79 h of 14.78). */
export function fillBooks(own: TimeSplit, said: TimeSplit): TimeSplit {
  const missed = STATES.reduce((n, k) => n + said[k] - own[k], 0);
  if (missed <= 0) return own;
  const short = STATES.reduce((n, k) => n + Math.max(0, said[k] - own[k]), 0);
  const fill = (k: keyof TimeSplit): number => Math.round(own[k] + Math.max(0, said[k] - own[k]) * (missed / short));
  return { running: fill('running'), idle: fill('idle'), stopped: fill('stopped') };
}

export type Interval = { s: number; e: number };

/** The intervals during which a machine was REPORTING.
 *
 *  Consecutive reporting buckets up to GRACE_MS apart are one continuous
 *  interval (collectors post every few minutes / on change); a run's last bucket
 *  contributes its own width. */
export function coverageIntervals(stamps: number[], binMs: number): Interval[] {
  if (!stamps.length) return [];
  const t = [...stamps].sort((a, b) => a - b);
  const out: Interval[] = [];
  let start = t[0], prev = t[0];
  for (let i = 1; i < t.length; i += 1) {
    if (t[i] - prev <= GRACE_MS) { prev = t[i]; continue; }
    out.push({ s: start, e: prev + binMs });
    start = t[i]; prev = t[i];
  }
  out.push({ s: start, e: prev + binMs });
  return out;
}

/** Measure of A minus B, where both are sorted and non-overlapping.
 *
 *  Runtime used to be `reportedMs - downtimeMs`, two scalars measured on
 *  different clocks: coverage counts only the time a machine was REPORTING,
 *  while a downtime span runs in wall-clock time. On a sparse reporter that
 *  subtraction eats everything — SPG02 reported 542 times across 8.5h, so
 *  widening the window by 31 minutes added 31 minutes of downtime, almost no
 *  coverage, and its runtime FELL from 16m to 1m. A window cannot contain less
 *  running time than a window inside it. Subtracting on the timeline instead is
 *  monotonic by construction, and never negative. */
export function subtractMs(cover: Interval[], cut: Interval[]): number {
  let total = 0;
  for (const c of cover) {
    let pos = c.s;
    for (const d of cut) {
      if (d.e <= pos) continue;
      if (d.s >= c.e) break;
      if (d.s > pos) total += Math.min(d.s, c.e) - pos;
      pos = Math.max(pos, d.e);
      if (pos >= c.e) break;
    }
    if (pos < c.e) total += c.e - pos;
  }
  return total;
}

export function clipSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  let cursor = Number.NEGATIVE_INFINITY;
  for (const sp of [...spans].sort((a, b) => a.s - b.s || a.e - b.e)) {
    if (sp.e <= sp.s) continue;                 // backwards row — never real
    const s = Math.max(sp.s, cursor);
    if (sp.e <= s) continue;                    // fully swallowed by an earlier span
    out.push({ type: sp.type, s, e: sp.e });
    cursor = sp.e;
  }
  return out;
}

/**
 * @param scope user's machine scope (null = unrestricted)
 * @param only  optional further restriction to specific machine refs (code/machineId aliases)
 */
export async function computeActivity(
  scope: string[] | null,
  fromD: Date,
  toD: Date,
  only?: string[] | null,
  // raw: what the telemetry says, with no correction applied — what the
  // correction layer itself asks for, to know what it is replacing.
  opts?: { raw?: boolean },
): Promise<ActivityResult> {
  // Only elapsed time counts — a "today 00:00–23:59" range picked at 14:00 must
  // not report the future 10 hours as running time.
  const endMs = Math.min(toD.getTime(), Date.now());
  if (endMs <= fromD.getTime()) return { rows: [], windowMs: 0, from: fromD, to: fromD };
  const endD = new Date(endMs);

  // Visible machines first; their code/machineId aliases then bound the telemetry
  // and downtime queries so both ride their machineId-leading indexes.
  const conds: Record<string, unknown>[] = [];
  if (scope) conds.push(aliasMatch(scope));
  if (only && only.length) conds.push(aliasMatch(only));
  const machines = (await Machine.find(conds.length ? { $and: conds } : {})
    .select({ code: 1, machineId: 1, name: 1, machineName: 1, type: 1, machineType: 1, manual: 1, lastReadingAt: 1 })
    .lean()) as LeanM[];
  const refs = [...new Set(machines.flatMap((m) => [m.code, m.machineId].filter(Boolean) as string[]))];

  const cacheKey = 'activity6:' + JSON.stringify(scope || 'all') + ':' + JSON.stringify(only || null)
    + ':' + fromD.toISOString() + ':' + toD.toISOString();
  // Month / year windows scan far more telemetry but change far more slowly:
  // cache them longer and give Atlas more time, so the dashboard's group panels
  // can ask for them without timing out.
  const spanMs = endMs - fromD.getTime();
  const longWindow = spanMs > 7 * 24 * 3600 * 1000;
  // Readings are bucketed before they leave the database. Past a month the bucket
  // widens so the pushed arrays stay small; 5 minutes is still exact for the
  // coverage maths below, because that IS the bridging grace.
  const binSize = spanMs > 30 * 24 * 3600 * 1000 ? 5 : 1;   // minutes
  const binMs = binSize * 60_000;
  const bucket = { $dateTrunc: { date: '$timestamp', unit: 'minute', binSize } };
  const ttlMs = longWindow ? 5 * 60_000 : 30_000;
  const maxTimeMS = longWindow ? 60_000 : 20_000;

  const [teleAgg, events] = await Promise.all([
    // Cached per (scope, only, window) so polling clients share one scan.
    cached(cacheKey, ttlMs, async () => {
      const [tele, minutes] = await Promise.all([
        // One reading-count + first/last reading (timestamp AND payload) per
        // machine. Sort DESC so {machineId:1, timestamp:-1} backs the sort.
        Telemetry.aggregate([
          { $match: { machineId: { $in: refs }, timestamp: { $gte: fromD, $lte: endD } } },
          { $sort: { machineId: 1, timestamp: -1 } },
          { $group: {
            _id: '$machineId', readings: { $sum: 1 },
            firstSeen: { $last: '$timestamp' }, lastSeen: { $first: '$timestamp' },
            firstData: { $last: '$data' }, lastData: { $first: '$data' },
          } },
        ]).allowDiskUse(true).option({ maxTimeMS }).exec(),
        // The buckets in which each machine REPORTED. Running time is only
        // credited for time the machine actually reported, with gaps up to
        // GRACE_MS bridged (done in Node, below).
        //
        // Deliberately NO $setWindowFields here: it forces a blocking sort, and
        // this Atlas tier does not honour allowDiskUse. Measured on the live
        // cluster, that sort dies at ~48k group docs - about three days of this
        // fleet's telemetry - so every week/month/year window would 500. $group
        // + $push has no sort, and the bucket above bounds what comes back.
        Telemetry.aggregate([
          { $match: { machineId: { $in: refs }, timestamp: { $gte: fromD, $lte: endD } } },
          { $group: { _id: { m: '$machineId', t: bucket } } },
          { $group: { _id: '$_id.m', ts: { $push: '$_id.t' } } },
        ]).allowDiskUse(true).option({ maxTimeMS }).exec(),
      ]);

      // Production is the sum of the counter's POSITIVE steps inside the window,
      // summed in the database. Last-minus-first was wrong on every machine whose
      // counter resets each shift: INTERNALSHOTBLASTING03 ran 4 → 128, reset to 0
      // at 07:00, climbed to 8 — and reported "4 pcs" for a 132-piece day. Steps
      // are immune: a reset is a negative step, which contributes nothing.
      //
      // Needs the per-machine counter key, which only exists once the pass above
      // has a payload to pick from — hence a second pass, inside the same cache
      // entry. Dotted keys (raw PLC addresses like I0.4) are never counters, so
      // $getField on a flat key covers every real case.
      // The same pass also collects the machine's own RUN signal where it has
      // one, because it is the honest answer for runtime — see utils/production
      // #pickRunKey. One pipeline for both: a second scan of the same window
      // would double the cost of every dashboard poll.
      //
      // The keys are read off the window's LAST reading — and, when that one
      // carries none, off its first, then off the machine's standing counter
      // key (counterKey.service, the one the targets board counts by). A single
      // reading must not decide what a whole shift is built from: SPG06 made
      // 102 pieces in a shift whose last reading had no counter in it, and
      // the card read "— of 129 · 0 pcs" above hourly bars that added up.
      const flatOf = (d?: Record<string, unknown>): Record<string, unknown> => (d ? flattenData(d) : {});
      const usable = (k: string | null | undefined): boolean => !!k && !k.includes('.');
      const booksIn = (flat: Record<string, unknown>): MachineBooks => {
        const b = pickRunKeys(flat);
        return {
          run: b.run && usable(b.run.key) ? b.run : null,
          idle: usable(b.idle) ? b.idle : null,
          stop: usable(b.stop) ? b.stop : null,
        };
      };
      // What the last reading itself names — any key, dotted ones included: a
      // dotted key has no series (no $getField) and is read first-vs-last
      // further down, exactly as before, so it is never replaced here.
      const named = (t: TeleRow): string | null => (t.lastData ? pickProductionKey(flattenData(t.lastData)) : null);
      const edgeKey = (t: TeleRow): string | null => {
        const own = named(t);
        if (own) return usable(own) ? own : null;
        return derivedCounterFor(t._id) ? null : counterKeyIn(t.firstData);
      };
      // Only machines neither edge names a counter for are looked up — and a
      // machine that counts by a derived rule keeps that rule (see
      // counterKey.service#standingKey).
      const orphans = tele
        .filter((t: TeleRow) => !named(t) && !counterKeyIn(t.firstData) && !derivedCounterFor(t._id))
        .map((t: TeleRow) => t._id);
      const standing = new Map((orphans.length ? await counterKeys(orphans) : []).map((k) => [k.ref, k.key]));
      type Keyed = { id: string; key: string | null; books: MachineBooks };
      const keyed: Keyed[] = tele
        .map((t: TeleRow) => {
          const last = booksIn(flatOf(t.lastData));
          const books = last.run ? last : booksIn(flatOf(t.firstData));
          return { id: t._id, key: edgeKey(t) ?? standing.get(t._id) ?? null, books };
        })
        .filter((x) => !!x.key || !!x.books.run);

      const NUMERIC = ['int', 'long', 'double', 'decimal'];
      // ONE AGGREGATION PER MACHINE, all in flight together. Each machine reads
      // its OWN four keys with a plain $getField, instead of four $switch
      // expressions re-evaluated against every document in the window — the
      // dashboard's heaviest read, and every open board asks for it every 15
      // seconds. Same output, measured 3x faster; the same change in
      // counters.service was worth as much.
      //
      // ponytail: a counter that resets AND climbs again inside ONE bucket loses
      // that bucket's post-reset pieces ($max keeps the pre-reset peak). Once a
      // day, bounded by one bucket of output.
      const field = (key: string | null | undefined) =>
        (key ? { $getField: { field: key, input: '$data' } } : null);
      // Readings of the bucket in one state — asked only where the machine keeps
      // all three of its own books, to see whether they cover the clock.
      const inState = (s: string) => ({ $sum: { $cond: [{ $eq: [{ $toLower: { $ifNull: ['$status', ''] } }, s] }, 1, 0] } });
      const made = (await Promise.all(keyed.map(async (k) => {
        const rows = await Telemetry.aggregate([
          // A reading whose collector could not see the machine carries a
          // CACHED payload, not a measurement. SPG07's blind readings replay a
          // snapshot whose PROD_COUNT sits at 24 while the live counter reads
          // 23 — and because the group below takes the per-minute $max, every
          // blind minute locks at the stale 24, nothing ever climbs above it,
          // and a machine that made 23 pieces reports 0. Ingest already stores
          // these as offline, so they are simply not asked.
          //   $ne also matches a reading with NO status at all, which is how it
          //   must stay: several collectors here send none (NECKDRILLING1 posts
          //   its state inside the payload) and their counters are real.
          { $match: { machineId: k.id, timestamp: { $gte: fromD, $lte: endD }, status: { $ne: 'offline' } } },
          { $addFields: {
            pv: field(k.key),
            rv: field(k.books.run?.key ?? null),
            iv: field(k.books.idle),
            sv: field(k.books.stop),
          } },
          { $match: { $or: [{ pv: { $type: NUMERIC } }, { rv: { $type: NUMERIC } }] } },
          { $group: {
            _id: bucket, pv: { $max: '$pv' }, rv: { $max: '$rv' }, iv: { $max: '$iv' }, sv: { $max: '$sv' },
            ...(k.books.idle && k.books.stop
              ? { n: { $sum: 1 }, running: inState('running'), idle: inState('idle'), stopped: inState('stopped') } : {}),
          } },
        ]).allowDiskUse(true).option({ maxTimeMS }).exec() as ({ _id: Date; pv: unknown; rv: unknown; iv: unknown; sv: unknown; n?: number } & Partial<TimeSplit>)[];
        if (!rows.length) return null;
        return { _id: k.id, pts: rows.map((r) => ({
          t: r._id, v: r.pv, r: r.rv, i: r.iv, s: r.sv, n: r.n ?? 0, running: r.running ?? 0, idle: r.idle ?? 0, stopped: r.stopped ?? 0,
        })) };
      }))).filter(Boolean) as { _id: string; pts: Point[] }[];

      // Mean temperature over the window, averaged in the database. A furnace's
      // reading is the mean across its work zones (T1…T4), so each document
      // contributes ONE per-zone mean and those are averaged over the window —
      // otherwise a machine with four zones would out-weight one with a single
      // probe. Dead channels (nulls, S7 fault sentinels) are filtered out first,
      // so an unwired thermocouple can't drag the average toward zero.
      const tempKeyed = tele
        .map((t: TeleRow) => ({ id: t._id, keys: t.lastData ? pickTemperatureKeys(flattenData(t.lastData), t._id) : [] }))
        .filter((x) => x.keys.length > 0 && x.keys.every((k) => !k.includes('.')));

      const heat = tempKeyed.length ? await Telemetry.aggregate([
        { $match: { machineId: { $in: tempKeyed.map((k) => k.id) }, timestamp: { $gte: fromD, $lte: endD } } },
        { $addFields: { tv: { $switch: {
          branches: tempKeyed.map((k) => ({
            case: { $eq: ['$machineId', k.id] },
            then: { $filter: {
              input: k.keys.map((key) => ({ $getField: { field: key, input: '$data' } })),
              as: 'v',
              cond: { $and: [
                { $isNumber: '$$v' },
                { $gte: ['$$v', TEMP_MIN] },
                { $lte: ['$$v', TEMP_MAX] },
              ] },
            } },
          })),
          default: [],
        } } } },
        { $match: { 'tv.0': { $exists: true } } },
        { $group: { _id: '$machineId', avgTemp: { $avg: { $avg: '$tv' } }, zones: { $max: { $size: '$tv' } } } },
      ]).allowDiskUse(true).option({ maxTimeMS }).exec() : [];

      return { tele, minutes, made, keyed, heat };
    }),
    DowntimeEvent.find({
      machineId: { $in: refs },
      startedAt: { $lte: endD },
      $or: [{ endedAt: null }, { endedAt: { $gte: fromD } }],
    }).select({ machineId: 1, type: 1, startedAt: 1, endedAt: 1 }).maxTimeMS(20000).lean(),
  ]);

  const teleBy = new Map<string, TeleRow>(((teleAgg as { tele: TeleRow[] }).tele).map((t) => [t._id, t]));
  // The reporting STAMPS are kept, not a total: runtime is the part of these
  // intervals that no downtime span covers, and that has to be worked out on the
  // timeline (see subtractMs).
  const stampsBy = new Map<string, number[]>(
    ((teleAgg as { minutes: { _id: string; ts: Date[] }[] }).minutes)
      .map((m) => [m._id, m.ts.map((d) => new Date(d).getTime())]),
  );

  // What the counter ADDED across the window. A value only moves the high-water
  // mark once the NEXT bucket confirms it, which is what separates the three
  // things a PLC counter does: a real climb, a shift RESET (a drop the next
  // bucket agrees with), and a single garbage sample. Both kinds of garbage are
  // in this fleet's data - CNCLATHE04 once reported 0 against a true 440, SPG02
  // once reported 507 against a true 51 - and unconfirmed, each would have
  // fabricated hundreds of pieces.
  // ponytail: a one-sample lookahead is the whole heuristic; a counter that
  // stays wrong for two consecutive buckets still fools it.
  type Sample = { t: number; v: number | null; r: number | null; i: number | null; s: number | null; n: number } & TimeSplit;
  const num = (x: unknown): number | null => (x == null ? null : Number(x));
  const seriesBy = new Map<string, Sample[]>(
    ((teleAgg as { made: { _id: string; pts: Point[] }[] }).made || [])
      .map((m) => [m._id, m.pts
        .map((x) => ({ ...x, t: new Date(x.t).getTime(), v: num(x.v), r: num(x.r), i: num(x.i), s: num(x.s) }))
        .sort((a, b) => a.t - b.t)]),
  );
  const booksBy = new Map<string, MachineBooks>(
    ((teleAgg as { keyed: { id: string; books: MachineBooks }[] }).keyed || []).map((k) => [k.id, k.books]),
  );
  // Window-mean temperature per machine (averaged above). Keyed on the telemetry
  // machineId, exactly like madeBy.
  const heatBy = new Map<string, { avgTemp: number; zones: number }>(
    ((teleAgg as { heat?: { _id: string; avgTemp: number; zones: number }[] }).heat || [])
      .map((x) => [x._id, { avgTemp: x.avgTemp, zones: x.zones }]),
  );
  const madeBy = new Map<string, number>(
    [...seriesBy].map(([id, pts]) => [id, countStepsOf(pts.filter((x) => x.v != null).map((x) => ({ t: x.t, v: x.v as number })), PROD_STEP_PER_MIN)]),
  );

  // Seconds counters are stepped like production; a flag credits the gaps after
  // the samples that carried it — but only if it really IS a flag. SPG04 calls a
  // register RUNNING_FLAG and puts 10932 in it; believing the name would have
  // credited that as running time.
  const seriesOf = (id: string, field: 'r' | 'i' | 's'): { t: number; v: number }[] =>
    (seriesBy.get(id) || []).filter((x) => x[field] != null).map((x) => ({ t: x.t, v: x[field] as number }));

  const booksFor = (id: string): { runMs: number; idleMs: number | null; stopMs: number | null } | null => {
    const books = booksBy.get(id);
    if (!books?.run) return null;
    const runSeries = seriesOf(id, 'r');
    if (books.run.kind === 'flag' && runSeries.some((x) => x.v !== 0 && x.v !== 1)) return null;
    const runMs = runMsFromSeries(runSeries, books.run.kind);
    if (runMs == null) return null;
    const secs = (field: 'i' | 's', key: string | null): number | null => {
      if (!key) return null;
      const ms = runMsFromSeries(seriesOf(id, field), 'seconds');
      return ms == null ? null : ms;
    };
    const idleMs = secs('i', books.idle), stopMs = secs('s', books.stop);
    if (idleMs == null || stopMs == null) return { runMs, idleMs, stopMs };
    const t = fillBooks({ running: runMs, idle: idleMs, stopped: stopMs },
      splitByState(seriesBy.get(id) || [], binMs, fromD.getTime(), endMs));
    return { runMs: t.running, idleMs: t.idle, stopMs: t.stopped };
  };

  // The counter key each machine's series was read with (chosen above: the
  // window's last reading, else its first, else the machine's standing key).
  const keyBy = new Map<string, string | null>(
    ((teleAgg as { keyed: { id: string; key: string | null }[] }).keyed || []).map((k) => [k.id, k.key]),
  );
  // Key selection is shared (utils/production) with the event engine + client.
  const productionOf = (t?: TeleRow): { key: string; production: number } | null => {
    if (!t) return null;
    const last = flattenData(t.lastData || {});
    const own = pickProductionKey(last);
    const key = own ?? keyBy.get(t._id) ?? null;
    if (!key) return null;
    // A key the last reading did not name counts only if the window read it
    // at all — otherwise the machine "cannot count" here, as before.
    if (!own && !(seriesBy.get(t._id) || []).some((x) => x.v != null)) return null;
    const steps = madeBy.get(t._id);
    if (steps != null) return { key, production: steps };
    if (!own) return null;
    // Dotted key (no $getField pass) → fall back to first-vs-last. A null/'' first
    // reading must NOT coerce to 0, and a mid-window reset falls back to the end
    // value, exactly as before.
    const first = flattenData(t.firstData || {});
    const end = Number(last[key]);
    const start = isNumericValue(first[key]) ? Number(first[key]) : Number.NaN;
    const delta = Number.isFinite(start) ? end - start : 0;
    return { key, production: delta >= 0 ? delta : end };
  };

  // Window-clipped spans per machine (kept span-level: runningMs below needs
  // per-span overlap with the machine's reporting envelope).
  const spansBy = new Map<string, Span[]>();
  for (const ev of events) {
    const s = Math.max(new Date(ev.startedAt).getTime(), fromD.getTime());
    const e = Math.min(ev.endedAt ? new Date(ev.endedAt).getTime() : endMs, endMs);
    if (e <= s) continue;
    const arr = spansBy.get(ev.machineId) || [];
    arr.push({ type: ev.type as Span['type'], s, e });
    spansBy.set(ev.machineId, arr);
  }

  const windowMs = endMs - fromD.getTime();
  const rows: ActivityRow[] = machines.map((m) => {
    const ref = m.code || m.machineId || String(m._id);
    const t = teleBy.get(ref) ?? (m.machineId ? teleBy.get(m.machineId) : undefined);
    const spans = clipSpans([
      ...(spansBy.get(ref) || []),
      ...(m.machineId && m.machineId !== ref ? spansBy.get(m.machineId) || [] : []),
    ]);
    const down = { idle: 0, stopped: 0, offline: 0 };
    for (const sp of spans) down[sp.type] += sp.e - sp.s;
    const readings = t?.readings || 0;
    // Running time = the part of the machine's REPORTING intervals that no
    // downtime span covers. Aliases (code + machineId) normally carry the same
    // stream, so their stamps are unioned — duplicates collapse into the same
    // intervals and cannot inflate anything.
    const cover = coverageIntervals([
      ...(stampsBy.get(ref) || []),
      ...(m.machineId && m.machineId !== ref ? stampsBy.get(m.machineId) || [] : []),
    ], binMs).map((c) => ({ s: Math.max(c.s, fromD.getTime()), e: Math.min(c.e, endMs) }))
      .filter((c) => c.e > c.s);
    const reportedMs = Math.min(windowMs, cover.reduce((n, c) => n + (c.e - c.s), 0));

    // A downtime span may only speak for time the machine was actually PRESENT.
    // An open span outlives the last reading by however long the machine stays
    // dark — SPG02's status froze at 'stopped' when its collector died, and the
    // open span then booked a full shift of "stopped" every day, for three days
    // and counting, about a machine nobody had heard from. runningMs already
    // refuses to be built from silence (readings-gated, coverage-based);
    // downtime was still allowed to be.
    //
    // The clip is the machine's PRESENCE ENVELOPE — first reading of the window
    // to last reading plus the bridging grace — not the island cover runtime
    // uses. Islands would also be honest, but they punish a machine that merely
    // reports slower than the grace: a 10-minute reporter that idled all shift
    // would have its recorded idle shredded to slivers by gaps that only mean
    // "slow", not "gone". Between its first and last words the machine was
    // reachable; past its last word it was not, and THAT is the line silence
    // proves. Span time inside the envelope keeps its type (env ∩ span, the
    // subtract identity); the remainder books as OFFLINE — but only for a
    // machine that left SOME evidence of existing in this range (a reading or a
    // span). Without that gate every never-seen machine — registered yesterday,
    // decommissioned last year — reads a full window of offline, floods the
    // range views whose existence filters used to hide it, and ties for the top
    // of the reliability report with downtime it never had.
    const firstMs = t?.firstSeen ? new Date(t.firstSeen).getTime() : null;
    const lastMs = t?.lastSeen ? new Date(t.lastSeen).getTime() : null;
    const env = firstMs != null && lastMs != null
      ? [{ s: Math.max(firstMs, fromD.getTime()), e: Math.min(lastMs + binMs + GRACE_MS, endMs) }].filter((c) => c.e > c.s)
      : [];
    const envMs = env.reduce((n, c) => n + (c.e - c.s), 0);
    const seenMs = (type: Span['type']): number =>
      envMs - subtractMs(env, spans.filter((sp) => sp.type === type));
    down.idle = seenMs('idle');
    down.stopped = seenMs('stopped');
    // Kept separate from the dark remainder: the dominant-state pick below must
    // go on describing what the machine was SEEN doing (its comment: 52m of
    // observed running in a fortnight is "running", never "offline").
    const observedOffline = seenMs('offline');
    down.offline = observedOffline
      + (readings > 0 || spans.length > 0 ? Math.max(0, windowMs - envMs) : 0);

    // The machine's own run signal wins when it has one: the collector's status
    // field is a guess about the machine, this IS the machine. ISB02 read 0m of
    // runtime for a 100-piece day purely because its status never said "running".
    const own = booksFor(ref) ?? (m.machineId && m.machineId !== ref ? booksFor(m.machineId) : null);
    const signalRun = own?.runMs ?? null;
    // …but only when the machine's own output doesn't contradict it. SPG02/03/04
    // publish RUNNING_FLAG and it is wired to nothing: 744 readings today, every
    // one of them 0, while the three of them made 297 pieces between them. A
    // signal that says "never ran" over a window the counter says was productive
    // is broken, not informative — fall back and let it start working by itself
    // the day it gets wired up.
    const madeInWindow = madeBy.get(ref) ?? 0;
    const trustSignal = signalRun != null && (signalRun > 0 || madeInWindow <= 0);
    const runningMs = trustSignal
      ? Math.min(signalRun as number, windowMs)
      : (readings > 0 ? subtractMs(cover, spans) : 0);

    // When the machine keeps its own books for the whole day, use them for idle
    // and stopped too — one clock for the whole pie, with the time they leave
    // out filled in (fillBooks).
    if (trustSignal && own?.idleMs != null) down.idle = Math.min(own.idleMs, windowMs);
    if (trustSignal && own?.stopMs != null) down.stopped = Math.min(own.stopMs, windowMs);

    // A machine cannot be idle while it is demonstrably running. When the two
    // sources disagree, believe the machine and take the contradiction out of
    // idle first, then stopped — otherwise the four buckets would add up to more
    // than the window and every share on the dashboard would be wrong.
    let excess = runningMs + down.idle + down.stopped + down.offline - windowMs;
    // The DARK remainder pays first. A trust machine's run counter credits
    // production straight through a signal loss (deliberately — the books ARE
    // the machine), so those dark hours already sit inside runningMs; letting
    // the loop below trim idle first would delete real, observed idle to pay
    // for time the darkness itself explains.
    if (excess > 0) {
      const cut = Math.min(Math.max(0, down.offline - observedOffline), excess);
      down.offline -= cut;
      excess -= cut;
    }
    for (const k of ['idle', 'stopped', 'offline'] as const) {
      if (excess <= 0) break;
      const cut = Math.min(down[k], excess);
      down[k] -= cut;
      excess -= cut;
    }
    // Dominant OBSERVED state — what the machine was doing while we could see
    // it (reported time + recorded spans). Silence is NOT folded in: a machine
    // observed running 52m inside a fortnight window must read "running · live
    // data", not "offline". Darkness still shows through the live flag, the
    // durations, and availability (runningMs ÷ window) — a dark machine can't
    // rank high because its runningMs stays tiny.
    let status = 'offline';
    // Observed-only here too: down.offline now carries the dark remainder, and
    // letting it open this gate handed a fully dark machine four zero buckets —
    // which the stable sort answers with the first one, 'running'.
    if (readings > 0 || down.idle + down.stopped + Math.min(observedOffline, down.offline) > 0) {
      const buckets: [string, number][] = [
        ['running', runningMs], ['idle', down.idle], ['stopped', down.stopped],
        // Clamped to what survived the trim, so a pre-trim figure cannot outvote
        // buckets the trim already paid down.
        ['offline', Math.min(observedOffline, down.offline)],
      ];
      buckets.sort((a, b) => b[1] - a[1]);
      status = buckets[0][0];
    }
    // Hand-made, and nothing was heard from it in this window. Until a collector
    // is wired up (lastReadingAt) that holds whatever the span log says: a code
    // that was deleted and registered again by hand still owns the open span
    // its dead collector left, and one old "offline" would otherwise put this
    // machine on Signal Lost for good. Once a collector HAS reported, only a
    // window with nothing recorded in it at all — the shifts from before it was
    // wired — is still answered by hand.
    const manual = !!m.manual && readings === 0 && (!m.lastReadingAt || !spans.length);
    const timed = (ms: number): number => (manual ? 0 : ms);
    const prod = productionOf(t);
    const heat = t ? heatBy.get(t._id) : undefined;
    return {
      code: ref,
      name: m.name || m.machineName || ref,
      type: m.type || m.machineType || null,
      status: manual ? 'manual' : status, manual, live: readings > 0, readings,
      firstSeen: t?.firstSeen || null, lastSeen: t?.lastSeen || null,
      runningMs: timed(runningMs), idleMs: timed(down.idle), stoppedMs: timed(down.stopped), offlineMs: timed(down.offline),
      unaccountedMs: timed(Math.max(0, windowMs - runningMs - down.idle - down.stopped - down.offline)),
      production: prod?.production ?? null,
      productionKey: prod?.key ?? null,
      productionFrom: null,
      productionLagMs: 0,
      avgTemp: heat ? Math.round(heat.avgTemp * 10) / 10 : null,
      tempZones: heat?.zones ?? 0,
      corrected: false,
    };
  });

  // ── Derived counters ──────────────────────────────────────────────────────
  // A machine with no counter register but a signal that does something
  // distinctive once per piece (config/derivedCounters) counts its own work:
  // edges in the window.
  // A FALLBACK: a row whose payload carried a register already has its count
  // and is left alone — the plant's number beats our reading of a speed.
  // Runs before line links so a machine that counts — either way — never
  // borrows. Raw series, not bins: edges live in the dips between bursts.
  await Promise.all(rows.map(async (row) => {
    const dc = derivedCounterFor(row.code);
    if (!dc || row.manual || row.production != null) return;   // hand-made: no signal, so no edges — and 0 would read as "made none"
    const evs = await derivedEvents([row.code], dc, fromD, new Date(endMs));
    row.production = evs.reduce((n, e) => n + e.made, 0);
    row.productionKey = dc.key;
  }));

  // ── Line links ────────────────────────────────────────────────────────────
  // A milling machine with no counter still makes pieces: the ones the machine
  // upstream counted, reaching it a couple of minutes later. Take the source's
  // counter series and stop it short by the transit time, so a piece counted
  // upstream at 12:29 lands here at 12:31 — the delay is the point, not a
  // detail. Over a past window the two numbers agree; live, this one trails.
  // ponytail: the window's START edge is not shifted, so pieces made in the two
  // minutes before it land on the wrong side of a day boundary. Bounded by two
  // minutes of one machine's output; shift both edges if that ever matters.
  const rowBy = new Map(rows.map((r) => [normRef(r.code), r]));
  const seriesNorm = new Map([...seriesBy].map(([id, pts]) => [normRef(id), pts]));
  // Pieces the operator classified as not-production (dry cycle, sample…)
  // leave every production figure — this one is the source of the cards, the
  // board, the rankings and the dashboard total. Same window, same machines.
  const excl = await excludedPiecesBy(rows.map((r) => r.code), fromD, endD);
  for (const row of rows) {
    if (row.production == null) continue;
    const off = excludedTotal(excl.get(row.code.toUpperCase()));
    if (off) row.production = Math.max(0, row.production - off);
  }

  for (const row of rows) {
    const link = lineLinkFor(row.code);
    if (!link) continue;
    const src = rowBy.get(normRef(link.source));
    const pts = seriesNorm.get(normRef(link.source));
    const arrived = pts
      ? countStepsOf(pts.filter((x) => x.v != null && x.t <= endMs - link.delayMs)
          .map((x) => ({ t: x.t, v: x.v as number })))
      : src?.production ?? null;
    if (arrived == null) continue;
    // A linked row counts what its SOURCE made — minus what the source's
    // operator classified away (those events live under the source's code).
    // Only when recomputed from the raw series: the src-row fallback is
    // already net of its exclusions.
    const srcOff = pts ? excludedTotal(excl.get(String(src?.code ?? link.source).toUpperCase())) : 0;
    row.production = Math.max(0, arrived - srcOff);
    row.productionKey = src?.productionKey ?? null;
    row.productionFrom = src?.code ?? link.source;
    row.productionLagMs = link.delayMs;
  }

  if (!opts?.raw) {
    // The register's own steps inside a part of the window, net of the pieces
    // classified away there — the exact mirror of what correctSteps drops, so
    // the card and the report replace the same pieces. A machine that counts
    // some other way (derived counter, line link) has no series here; its raw
    // figure for the part comes from the engine run the time buckets use.
    const rawPiecesIn = (ref: string, s: number, e: number): number | null => {
      const pts = seriesNorm.get(normRef(ref));
      if (!pts || derivedCounterFor(ref) || lineLinkFor(ref)) return null;
      const steps = stepEvents(pts.filter((x) => x.v != null).map((x) => ({ t: x.t, v: x.v as number })), PROD_STEP_PER_MIN)
        .filter((ev) => ev.t >= s && ev.t < e).reduce((n, ev) => n + ev.made, 0);
      const off = (excl.get(ref.toUpperCase()) || []).filter((x) => x.t >= s && x.t < e).reduce((n, x) => n + x.n, 0);
      return Math.max(0, steps - off);
    };
    await applyCorrections(rows, scope, fromD, endD, { rawPiecesIn, binMs });
  }
  return { rows, windowMs, from: fromD, to: endD };
}

// ── The error-correction book ─────────────────────────────────────────────────
// A correction says what a machine really did over a period (models/
// MachineCorrection). For the part of the period inside this window, the
// engine's own figure for exactly that part is taken out and the correction
// put in: the pieces that fall in the window (the same evenly laid steps the
// report splits, so card and report agree) and, when it gives the period's
// time, that time — running / idle / stopped as amounts, scaled to the part,
// what they leave unaccounted booked as signal lost — in place of the
// engine's booking for the part, its DARK time included. Everything else
// the engine worked out stays. The four buckets are then held inside the
// window again, the buckets no correction named paying first, so a
// correction can never be trimmed away by the figure it replaces; and the
// state is re-voted over observed time only, as the engine votes.
// ponytail: the raw time for the part is a second (cached) engine run per
// correction; the bridging grace at the part's edges can move a minute or
// two between buckets. Corrections are rare and a minute is below what the
// book is for.
async function applyCorrections(
  rows: ActivityRow[], scope: string[] | null, fromD: Date, endD: Date,
  ctx: { rawPiecesIn: (ref: string, s: number, e: number) => number | null; binMs: number },
): Promise<void> {
  const corr = await loadCorrections(rows.map((r) => r.code), fromD, endD);
  if (!corr.size) return;
  const fromMs = fromD.getTime(), endMs = endD.getTime(), windowMs = endMs - fromMs;
  const byHand = rows.filter((r) => r.manual && corr.get(r.code.toUpperCase())?.some((c) => c.pieces != null)).map((r) => r.code);
  const [breaks, set] = !byHand.length ? [[], []] : await Promise.all([loadBreaks(), MachineAssignment.find({
    machineRef: { $in: byHand.flatMap(refCandidates) }, effectiveFrom: { $lte: endD },
    $or: [{ effectiveTo: null }, { effectiveTo: { $gte: fromD } }],
  }).lean()]);
  for (const row of rows) {
    const list = corr.get(row.code.toUpperCase());
    if (!list?.length) continue;
    if (byHand.includes(row.code)) {
      const its = set.filter((a) => a.machineRef.toUpperCase() === row.code.toUpperCase());
      row.products = byProduct(madeIn(heldTo(its, list, true), list, fromMs, endMs, breaks));
    }
    const fixed = new Set<'runningMs' | 'idleMs' | 'stoppedMs'>();
    // The engine's envelope for this row: outside it the part was dark.
    const es = row.firstSeen ? Math.max(new Date(row.firstSeen).getTime(), fromMs) : null;
    const ee = row.lastSeen ? Math.min(new Date(row.lastSeen).getTime() + ctx.binMs + GRACE_MS, endMs) : null;
    const hadRemainder = row.readings > 0 || row.offlineMs > 0;
    // A hand-made machine measured nothing, so there is nothing of the engine's
    // to take out before the typed pieces go in.
    const measured = !row.manual || row.production != null;
    for (const c of list) {
      const o = overlapOf(c, fromMs, endMs);
      if (!o) continue;
      const raw = !measured ? undefined
        : (await computeActivity(scope, new Date(o.s), new Date(o.e), [row.code], { raw: true })).rows.find((r) => r.code === row.code);
      if (c.pieces != null) {
        const was = ctx.rawPiecesIn(row.code, o.s, o.e) ?? raw?.production ?? 0;
        row.production = Math.max(0, (row.production ?? 0) - was + piecesWithin(c, fromMs, endMs));
      }
      // No signal on a hand-made machine, so a running or idle figure would be
      // a guess counted as a measurement. What is taken is a stop somebody
      // typed in — from, to and why (utils/corrections isTypedStop).
      if (row.manual && isTypedStop(c)) row.stoppedMs += o.e - o.s;
      const ts = row.manual ? null : timeSplitWithin(c, o.s, o.e);
      if (ts) {
        row.runningMs -= raw?.runningMs ?? 0; row.idleMs -= raw?.idleMs ?? 0;
        row.stoppedMs -= raw?.stoppedMs ?? 0; row.offlineMs -= raw?.offlineMs ?? 0;
        // The raw run books the part's own dark time whenever it had any
        // evidence in the part (a reading or a span: offline = window −
        // envelope), and that came off with raw.offlineMs above. Only a raw
        // run that saw nothing leaves the part's dark to the window's
        // remainder — take it out here, once, never twice. What the
        // correction leaves unaccounted comes back as signal lost.
        const rawBookedDark = !!raw && (raw.readings > 0 || raw.offlineMs > 0);
        if (hadRemainder && !rawBookedDark) {
          const seen = es != null && ee != null ? Math.max(0, Math.min(o.e, ee) - Math.max(o.s, es)) : 0;
          row.offlineMs -= (o.e - o.s) - seen;
        }
        row.runningMs += ts.runningMs; row.idleMs += ts.idleMs; row.stoppedMs += ts.stoppedMs; row.offlineMs += ts.darkMs;
        if (ts.runningMs > 0) fixed.add('runningMs');
        if (ts.idleMs > 0) fixed.add('idleMs');
        if (ts.stoppedMs > 0) fixed.add('stoppedMs');
      }
      row.corrected = true;
    }
    if (!row.corrected || row.manual) continue;
    for (const k of ['runningMs', 'idleMs', 'stoppedMs', 'offlineMs'] as const) row[k] = Math.max(0, Math.round(row[k]));
    let excess = row.runningMs + row.idleMs + row.stoppedMs + row.offlineMs - windowMs;
    const order = ([...(['offlineMs', 'idleMs', 'stoppedMs', 'runningMs'] as const).filter((k) => !(fixed as Set<string>).has(k)), ...fixed]);
    for (const k of order) {
      if (excess <= 0) break;
      const cut = Math.min(row[k], excess);
      row[k] -= cut; excess -= cut;
    }
    row.unaccountedMs = Math.max(0, windowMs - row.runningMs - row.idleMs - row.stoppedMs - row.offlineMs);
    const observed: [string, number][] = [['running', row.runningMs], ['idle', row.idleMs], ['stopped', row.stoppedMs]];
    observed.sort((a, b) => b[1] - a[1]);
    if (observed[0][1] > 0) row.status = observed[0][0];
  }
}
