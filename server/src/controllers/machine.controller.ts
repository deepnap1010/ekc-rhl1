// server/src/controllers/machine.controller.ts
// READ-ONLY access to the real `machines` + `telemetries` collections.
// A machine is identified by its `code` (e.g. "TARAPUR-M01"); telemetry rows
// reference that code via `machineId`.
import mongoose, { type FilterQuery } from 'mongoose';
import { Machine }   from '../models/Machine.js';
import type { IMachine } from '../models/Machine.js';
import { Telemetry } from '../models/Telemetry.js';
import { DowntimeEvent } from '../models/DowntimeEvent.js';
import { MachineEvent } from '../models/MachineEvent.js';
import { ok, fail, asyncHandler } from '../utils/http.js';
import { flattenData } from '../utils/flatten.js';
import { computeStats } from '../utils/metrics.js';
import { normalizeData, rankNamed, isNumericValue } from '../utils/normalize.js';
import { derivedCounterFor } from '../config/derivedCounters.js';
import { derivedEvents } from '../services/derivedCounter.service.js';
import { pickProductionKey } from '../utils/production.js';
import { counterKeys, windowKeys } from '../services/counterKey.service.js';
import { getProfile } from '../config/machineProfiles.js';
import { machineScope } from '../utils/scope.js';
import { computeActivity, stepEvents, PROD_STEP_PER_MIN } from '../services/activity.service.js';
import { loadCorrections, correctSteps, inPiecesPeriod, piecesWithin, overlapOf, isTypedStop, heldTo, madeIn } from '../utils/corrections.js';
import { loadBreaks } from '../utils/breaks.js';
import { productOn } from '../utils/cycleTime.js';
import { daysOf, dayStartMs, shiftLengthSec } from '../services/plantReport.service.js';
import { loadShifts } from './config.controller.js';
import { PLANT_TZ_MIN } from './export.controller.js';
import { cached, invalidate } from '../utils/cache.js';
import { readingSignature, pickColumns } from '../utils/history.js';
import { MachineLabel } from '../models/MachineLabel.js';
import { MachineGroup, type IMachineGroup } from '../models/MachineGroup.js';
import { MachineAssignment } from '../models/MachineAssignment.js';
import { MachineCorrection } from '../models/MachineCorrection.js';
import { DiaConfig } from '../models/DiaConfig.js';
import { ScheduledAssignment } from '../models/ScheduledAssignment.js';
import { CounterKeyMemo } from '../models/CounterKeyMemo.js';
import { OperatorSession } from '../models/OperatorSession.js';
import { invalidateProductionReads } from '../utils/prodclass.js';
import { AuditLog } from '../models/AuditLog.js';
import { refMatch, refCandidates, normRef, isPipeCutting, namesOf } from '../utils/machineRef.js';
import { excludedPiecesBy } from '../utils/prodclass.js';
import { normalizeStatus, sessionStateAt } from '../utils/status.js';
import { userCan } from '../middleware/auth.js';
import type { AuthUser } from '../types/auth.js';

const PLANT_POP = { path: 'plant', select: 'name code location' };

type ScopeUser = { isSuperAdmin?: boolean; assignedMachines?: string[] } | undefined;

// Row-level visibility: a scoped (e.g. operator) user only sees the machines assigned
// to them. true when unrestricted, or when any ref matches their scope.
function inUserScope(user: ScopeUser, ...refs: (string | undefined)[]): boolean {
  const scope = machineScope(user);
  if (!scope) return true;
  return refs.some((r) => !!r && scope.includes(r));
}

// A Mongo condition limiting a Machine query to the user's assigned machines (matched
// on `code` OR `machineId`). null when unrestricted. Enforced server-side so it can't
// be bypassed by calling the API directly.
function scopeMatch(user: ScopeUser): FilterQuery<IMachine> | null {
  const scope = machineScope(user);
  if (!scope) return null;
  return { $or: [{ code: { $in: scope } }, { machineId: { $in: scope } }] } as unknown as FilterQuery<IMachine>;
}

// `machines`/`telemetries` are strict:false mirrors, so lean docs may carry extra
// fields (machineId, machineName, ...) beyond the declared schema. Allow them.
type LeanMachine = IMachine & {
  _id: mongoose.Types.ObjectId;
  machineId?: string;
  [key: string]: unknown;
};

// Registered by hand and never heard from: whatever telemetry sits under its
// code was sent by a machine that has since been taken off the system (delete
// keeps the readings), and none of it is this machine's latest anything.
const BY_HAND = { $and: [{ $eq: ['$manual', true] }, { $not: ['$lastReadingAt'] }] };

/** Which machines have their downtime typed in: entered by hand, and on pipe
 *  cutting (utils/machineRef). Every list the screens read carries the answer
 *  (`takesDowntime`), so the button is where the server will take the entry and
 *  nowhere else. Cached under the groups' key: saving a group drops both. */
async function downtimeTakers(): Promise<(code: unknown) => boolean> {
  const codes = await cached('machinegroups:downtime', 30_000, async () => {
    const [made, groups] = await Promise.all([
      Machine.find({ manual: true, lastReadingAt: null }).select({ code: 1, name: 1 }).lean(),
      MachineGroup.find().select({ label: 1, machineRefs: 1 }).lean(),
    ]);
    return made.filter((m) => isPipeCutting(m, groups)).map((m) => String(m.code || '').toUpperCase());
  });
  return (code) => codes.includes(String(code || '').toUpperCase());
}

// GET /machines — paginated, filterable list.
// Each machine is enriched with its latest telemetry payload (`latestData`) and
// plant name in ONE aggregation: a $lookup sub-pipeline reads exactly 1 telemetry
// row per machine via the { machineId, timestamp } index, so it scales to 600+.
export const listMachines = asyncHandler(async (req, res) => {
  const { search, status, plant, type, sort = 'name', page = 1, limit = 60 } =
    req.query as Record<string, string | undefined>;
  const match: FilterQuery<IMachine> = {};
  if (status && status !== 'all') match.status = status;
  if (type   && type   !== 'all') match.type   = type;
  if (plant  && plant  !== 'all' && mongoose.isValidObjectId(plant)) match.plant = new mongoose.Types.ObjectId(plant);
  if (search) {
    const rx = new RegExp(search, 'i');
    match.$or = [{ name: rx }, { code: rx }, { type: rx }, { machineName: rx }, { machineId: rx }, { machineType: rx }];
  }
  // Row-level scope — operators see only their assigned machines (ANDed with search/filters).
  const scoped = scopeMatch(req.user as ScopeUser);
  if (scoped) match.$and = [...((match.$and as FilterQuery<IMachine>[]) || []), scoped];

  const sortMap: Record<string, Record<string, 1 | -1>> = {
    name:   { name: 1 },
    status: { status: 1, name: 1 },
    recent: { lastReadingAt: -1 },
    oee:    { oee: -1 },
    output: { totalOutput: -1 },
  };
  const lim  = Math.min(Number(limit) || 60, 200);
  const skip = (Number(page) - 1) * lim;

  const [items, total, takes] = await Promise.all([
    Machine.aggregate([
      { $match: match },
      { $sort: sortMap[sort] || { name: 1 } },
      { $skip: skip },
      { $limit: lim },
      {
        $lookup: {
          from: 'telemetries',
          let: { ref: { $ifNull: ['$code', '$machineId'] } },
          pipeline: [
            // Latest reading that actually carries data — PLCs occasionally send a
            // dataless heartbeat, which must not blank out the machine card.
            { $match: { $expr: { $and: [
              { $eq: ['$machineId', '$$ref'] },
              { $gt: [{ $size: { $objectToArray: { $ifNull: ['$data', {}] } } }, 0] },
            ] } } },
            { $sort: { timestamp: -1 } },
            { $limit: 1 },
            { $project: { _id: 0, data: 1, timestamp: 1 } },
          ],
          as: '_latest',
        },
      },
      {
        $addFields: {
          latestData:    { $cond: [BY_HAND, {}, { $ifNull: [{ $first: '$_latest.data' }, {}] }] },
          lastReadingAt: { $cond: [BY_HAND, null, { $ifNull: ['$lastReadingAt', { $first: '$_latest.timestamp' }] }] },
        },
      },
      { $lookup: { from: 'plants', localField: 'plant', foreignField: '_id', as: '_plant' } },
      { $addFields: { plant: { $first: '$_plant' } } },
      { $project: { _latest: 0, _plant: 0 } },
    ]),
    Machine.countDocuments(match),
    downtimeTakers(),
  ]);

  // Flatten any nested telemetry payloads (e.g. { active: { "I0.0": 1 } }) so the
  // UI renders every signal as a flat key->value.
  const enriched = items.map((it) => ({ ...it, latestData: flattenData(it.latestData), ...(takes(it.code) && { takesDowntime: true }) }));

  return ok(res, enriched, { total, page: Number(page), limit: lim });
});

// GET /machines/summary — status counts for the cards (single aggregation)
export const machineSummary = asyncHandler(async (req, res) => {
  const scoped = scopeMatch(req.user as ScopeUser);
  const agg = await Machine.aggregate([
    ...(scoped ? [{ $match: scoped as Record<string, unknown> }] : []),
    { $group: { _id: '$status', count: { $sum: 1 } } },
  ]);
  const summary: Record<string, number> = { total: 0, running: 0, idle: 0, stopped: 0, offline: 0 };
  agg.forEach((r) => {
    const key = normalizeStatus(r._id) || 'offline';
    summary[key] = (summary[key] || 0) + r.count;
    summary.total += r.count;
  });
  return ok(res, summary);
});

// GET /machines/activity?from&to — READ-ONLY historical view: which machines were
// running / idle / stopped / offline (and which actually reported data) in a time
// range. Reconstructed entirely from the existing `telemetries` (readings in range)
// and `downtime_reports` (overlapping spans) collections — nothing is written.
export const machineActivity = asyncHandler(async (req, res) => {
  const { from, to } = req.query as Record<string, string | undefined>;
  const fromD = from ? new Date(from) : null;
  const toD   = to   ? new Date(to)   : null;
  if (!fromD || !toD || Number.isNaN(fromD.getTime()) || Number.isNaN(toD.getTime()) || fromD >= toD) {
    return fail(res, 400, 'A valid from/to range is required (from must be before to)');
  }
  // Shared engine (services/activity.service) — same source as the dashboard
  // range metrics and rankings, so all three always agree.
  //
  // CACHED, because this is the dashboard's heaviest read and every open board
  // polls it every 15 seconds: without this, ten tabs meant ten full
  // recomputations a minute, and the server spent its life rebuilding the same
  // answer. The client rounds `to` down to the minute, so every client in the
  // same minute shares one computation.
  const scope = machineScope(req.user as ScopeUser);
  const key = `activity:${(scope || []).join(',') || '*'}:${fromD.toISOString()}:${toD.toISOString()}`;
  const [act, takes] = await Promise.all([cached(key, 20_000, () => computeActivity(scope, fromD, toD)), downtimeTakers()]);
  const rows = act.rows.map((r) => (r.manual && takes(r.code) ? { ...r, takesDowntime: true } : r));
  return ok(res, rows, { from: act.from.toISOString(), to: act.to.toISOString(), windowMs: act.windowMs });
});

// GET /machines/:code/timeline?from&to — the machine's minute-level CHANGE log:
// one row per minute (latest reading in that minute), and only minutes where the
// production counter or the reported status actually changed survive — so every
// row is a real change, not telemetry spam. Default window: last 7 days.
// Read-only over `telemetries`; the row's full payload is fetched on demand by
// the client ("View parameters"), so this response stays light at scale.
export const machineTimeline = asyncHandler(async (req, res) => {
  const m = await findMachine(req.params.code);
  if (!m) return fail(res, 404, 'Machine not found');
  if (!inUserScope(req.user as ScopeUser, m.code, m.machineId)) return fail(res, 403, 'You are not assigned to this machine');
  const refs = [m.code, m.machineId].filter(Boolean) as string[];

  const q = req.query as Record<string, string | undefined>;
  const parseD = (s?: string): Date | null => {
    if (!s) return null;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const nowMin = Math.floor(Date.now() / 60_000) * 60_000;
  const toD = parseD(q.to) || new Date(nowMin);
  const fromD = parseD(q.from) || new Date(toD.getTime() - 7 * 24 * 3600 * 1000);
  if (fromD >= toD) return fail(res, 400, 'from must be before to');
  // Clipped to the ROUNDED minute, not to Date.now(): endD goes into the cache
  // key below, and a millisecond-precision end made that key unique per request,
  // so a range ending later than now re-ran the whole aggregation on every poll
  // instead of ever hitting the cache.
  const endD = new Date(Math.min(toD.getTime(), nowMin));

  // The counter key comes from the machine's CURRENT snapshot, so the pipeline
  // can ask the database for the minute's HIGHEST counter value. "Latest reading
  // in the minute" was not survivable: when a collector reconnects it replays its
  // buffer stamped with the current time — CUTTINGMACHINE07 wrote 15,294 readings
  // into 30 minutes, the same values interleaved over and over (359 rises, 293
  // drops, one of them 67 wide), so "the last one" was effectively a coin toss and
  // the History column sawed up and down. The highest value in a minute is stable
  // however many times that minute is replayed.
  // A snapshot that happens to carry no counter (a reading sent while the PLC
  // was off) falls back to the machine's standing key (counterKey.service).
  const snapKey = pickProductionKey(flattenData((m as LeanMachine).currentParameters as Record<string, unknown> || {}));
  const aliases = [m.code, m.machineId].filter(Boolean) as string[];
  const maxKey = snapKey
    ? (!snapKey.includes('.') ? snapKey : null)
    : ((await counterKeys(aliases))[0] ?? (await windowKeys(aliases, fromD, endD))[0])?.key ?? null;
  const counterAt = maxKey ? { $getField: { field: maxKey, input: '$data' } } : null;

  // The whole range is aggregated ONCE and cached briefly. Paging must not re-run
  // this pipeline per page, and two people looking at the same machine share one
  // computation.
  const page = Math.max(Number(q.page) || 1, 1);
  const lim  = Math.min(Math.max(Number(q.limit) || 25, 1), 2000);   // 2,000 = what a CSV export asks for
  const MAX_ROWS = 20_000;
  const cacheKey = `timeline:${refs.join('|')}:${fromD.toISOString()}:${endD.toISOString()}`;

  const built = await cached(cacheKey, 30_000, async () => {
    // Latest reading per minute. The sort is on TIMESTAMP ALONE: it used to lead
    // with machineId, but the group is by minute across BOTH of the machine's
    // refs (code and machineId), so every document of the alphabetically-first
    // alias preceded every document of the other whatever its time — $first took
    // the status and the parameters from that alias while readings and prodMax
    // spanned both. One row, two streams. The $in still bounds the scan and the
    // {machineId, timestamp} index still serves it as a merge.
    // The sweep's state log gives each row a status even when the payload carries
    // none (several machines here send no status key at all) — the same source,
    // and the same transition detector, as downtime_reports and the status pills.
    const [agg, states] = await Promise.all([
      Telemetry.aggregate([
        { $match: { machineId: { $in: refs }, timestamp: { $gte: fromD, $lte: endD } } },
        { $sort: { timestamp: -1 } },
        { $group: {
          _id: { $dateTrunc: { date: '$timestamp', unit: 'minute' } },
          ts: { $first: '$timestamp' },
          data: { $first: '$data' },
          docStatus: { $first: '$status' },
          readings: { $sum: 1 },
          // Non-numeric samples are ignored rather than compared: BSON orders
          // strings above numbers, so one stray '' would win every $max.
          // Blind readings are excluded from the COUNTER but not from the
          // row: filtering them out of the pipeline would delete the minute
          // altogether, when what the minute has to say is precisely that the
          // machine could not be seen then. docStatus above already carries
          // that word — ingest stored it as offline — so the row survives and
          // reads "signal lost" instead of a stale counter's "Stopped".
          prodMax: counterAt
            ? { $max: { $cond: [{ $and: [{ $isNumber: counterAt }, { $ne: ['$status', 'offline'] }] }, counterAt, null] } }
            : { $max: null },
        } },
        // Deliberately NO { $sort: { _id: 1 } } here: a sort after $group is a
        // blocking sort, and this Atlas tier ignores allowDiskUse — a History range
        // of a few months would 500 instead of loading. Ordering happens in Node.
      ]).option({ allowDiskUse: true, maxTimeMS: 20000 }) as Promise<{ _id: Date; ts: Date; data?: Record<string, unknown>; docStatus?: string; readings: number; prodMax: number | null }[]>,
      // The sweep's own state log. It is written in the same loop, off the same
      // machineState(), as downtime_reports — but it records 'running' too, so
      // nothing has to be inferred from the absence of a down-span, and an
      // uncovered minute honestly means unwatched. Rides {machineId, startedAt}.
      MachineEvent.find({
        machineId: { $in: refs }, kind: 'state',
        startedAt: { $lte: endD },
        $or: [{ endedAt: null }, { endedAt: { $gte: fromD } }],
      }).select({ state: 1, startedAt: 1, endedAt: 1 }).sort({ startedAt: 1 }).maxTimeMS(20000).lean(),
    ]);
    // utils/status#sessionStateAt. It matters more than it looks: a machine whose
    // payload carries no status key at all (CUTTINGMACHINE06 sends three fields
    // and none of them is a status) takes THIS path for EVERY row, so whatever
    // this returns is its entire history.
    const statusAt = (t: number): string | null => sessionStateAt(states, t);

    agg.sort((a, b) => new Date(a._id).getTime() - new Date(b._id).getTime());

    // One production-counter key for the whole range. The snapshot's key is the
    // one the $max above used; fall back to the newest payload that carries one
    // (report-by-exception means the snapshot can be missing it), in which case
    // rows fall back to that minute's last reading.
    let prodKey: string | null = maxKey;
    for (let i = agg.length - 1; i >= 0 && !prodKey; i -= 1) prodKey = pickProductionKey(flattenData(agg[i].data || {}));

    // First pass: each minute's counter value and status, chronologically.
    const minutes: { ts: Date; t: number; production: number | null; status: string | null }[] = [];
    let held: string | null = null;   // the last status something actually reported
    for (const r of agg) {
      const flat = flattenData(r.data || {});
      const production = r.prodMax != null && isNumericValue(r.prodMax)
        ? Number(r.prodMax)
        : (prodKey && isNumericValue(flat[prodKey]) ? Number(flat[prodKey]) : null);
      // Status priority: payload status → telemetry doc status → downtime spans.
      // EXACT keys only, never a suffix match: this plant's payload also carries
      // status_reason ("manual") and status_mode ("MANUAL"), and a loose match
      // would have read the reason as the state. Cutting-04 names it
      // machine_status, so `flat.status` alone found nothing and every row fell
      // through to the span lookup — which reports "running" for any hour no
      // span covers, the exact hours this is meant to describe.
      const rawStatus = [flat.status, flat.machine_status, r.docStatus]
        .find((v) => typeof v === 'string' && (v as string).trim());
      // Payload first, then a downtime span, then whatever was last reported. A
      // state persists until something says otherwise — truer than defaulting a
      // silent minute to 'running'.
      if (rawStatus) held = normalizeStatus(rawStatus).toLowerCase();
      else { const sp = statusAt(new Date(r.ts).getTime()); if (sp) held = sp; }
      const status = held;
      minutes.push({ ts: r.ts, t: new Date(r.ts).getTime(), production, status });
    }

    // What the WINDOW made, minute by minute — the same confirmation rule as
    // the card, the targets and every other surface (a rise the next reading
    // agrees with, and no faster than the machine can physically go), over the
    // same per-minute maxima the activity engine steps. The raw counter is a
    // machine-lifetime number that resets on its own schedule; the reader
    // looking at "Today" is owed today's arithmetic, ending on exactly the
    // total the Overview card shows.
    const madeAt = new Map<number, number>();
    // The error-correction book replaces a corrected period's steps
    // (utils/corrections). Its steps land at times no reading carried — a
    // corrected morning may have no readings at all — so each one that
    // matches no minute gets a row of its own, and the running total still
    // ends on exactly the card's figure.
    const corr = (await loadCorrections(refs, fromD, endD)).get(refs[0].toUpperCase());
    const haveMinute = new Set(minutes.map((x) => x.t));
    const place = (e: { t: number; made: number }): void => {
      if (!haveMinute.has(e.t)) {
        haveMinute.add(e.t);
        minutes.push({ ts: new Date(e.t), t: e.t, production: null, status: statusAt(e.t) });
      }
      madeAt.set(e.t, (madeAt.get(e.t) || 0) + e.made);
    };
    for (const e of correctSteps(stepEvents(minutes.filter((x) => x.production != null).map((x) => ({ t: x.t, v: x.production as number })), PROD_STEP_PER_MIN), corr, fromD.getTime(), endD.getTime())) place(e);
    // A machine with no register but a derived rule (config/derivedCounters)
    // still made pieces — the same edge events its card and hourly bars count,
    // dropped into the minute each one landed in, so the History shows "+1"
    // where the card shows 17 instead of a column of dashes.
    const dc = prodKey ? null : derivedCounterFor(refs[0]);
    if (dc) {
      const byMinute = new Map<number, number>();
      for (const e of correctSteps(await derivedEvents(refs, dc, fromD, endD), corr, fromD.getTime(), endD.getTime())) {
        const b = Math.floor(e.t / 60_000) * 60_000;
        byMinute.set(b, (byMinute.get(b) || 0) + e.made);
      }
      // minutes[].t is the bin's last reading; match on the bin start — a
      // minute nothing was read in (a corrected period) gets a row.
      for (const x of minutes) {
        const b = Math.floor(x.t / 60_000) * 60_000;
        const n = byMinute.get(b);
        if (n) { madeAt.set(x.t, (madeAt.get(x.t) || 0) + n); byMinute.delete(b); }
      }
      for (const [b, n] of byMinute) place({ t: b, made: n });
    }
    minutes.sort((a, b) => a.t - b.t);
    // Classified-away pieces come off the minute that made them; anything a
    // minute cannot absorb (the event stamped a bin later than the climb)
    // carries to the next minute that made something. Inside a period whose
    // pieces a correction replaced, the register's pieces — and so what was
    // classified away from them — are gone already.
    const exclAt = new Map<number, number>();
    for (const x of (await excludedPiecesBy(refs, fromD, toD)).get(refs[0].toUpperCase()) || []) {
      if (inPiecesPeriod(corr, x.t)) continue;
      const b = Math.floor(x.t / 60_000) * 60_000;
      exclAt.set(b, (exclAt.get(b) || 0) + x.n);
    }
    let pending = 0;
    for (const x of minutes) {
      // minutes[].t is the bin's LAST reading (seconds and all); exclAt is
      // keyed on the bin start — look up on the same floor it was built on.
      pending += exclAt.get(Math.floor(x.t / 60_000) * 60_000) || 0;
      const made = madeAt.get(x.t) || 0;
      const take = Math.min(pending, made);
      if (take) { madeAt.set(x.t, made - take); pending -= take; }
    }

    // Second pass: running total, keeping only real changes (production or
    // status differs from the previous minute). The total accumulates across
    // skipped minutes too — a hidden row is an unchanged row, and an unchanged
    // counter makes nothing.
    const rows: { ts: Date; production: number | null; made: number; total: number; status: string | null }[] = [];
    let prevProd: number | null = null;
    let prevStatus: string | null = null;
    let running = 0;
    for (const x of minutes) {
      const made = madeAt.get(x.t) || 0;
      running += made;
      // A minute that made something is a row even if nothing else changed —
      // a derived machine has no counter value to differ from the last row's.
      if (rows.length && !made && x.production === prevProd && x.status === prevStatus) continue;
      rows.push({ ts: x.ts, production: x.production, made, total: running, status: x.status });
      prevProd = x.production;
      prevStatus = x.status;
    }
    rows.reverse(); // newest first

    // A minute holding far more readings than a machine can physically send is a
    // replay burst, not a busy minute — surfaced so the UI can say so instead of
    // leaving the reader to wonder why the counter moved oddly.
    //
    // 60 was exactly what an ordinary ~1 Hz collector hits, so healthy machines
    // were flagged on their 61st reading of the minute: CUTTINGMACHINE08 sends a
    // steady 68/min and EVERY one of its minutes was called a replay, which is
    // where its "3,925 minutes" banner came from. The documented real replay ran
    // at ~510/min, so 120 separates them with room to spare.
    const REPLAY_PER_MIN = 120;
    return {
      rows,
      minutes: agg.length,
      replayMinutes: agg.filter((r) => r.readings > REPLAY_PER_MIN).length,
      prodKey,
      derivedKey: dc?.key ?? null,
    };
  });

  // Paged on the server. It used to hand the browser rows.slice(0, 2000) with no
  // page at all: the table showed the first 2,000 changes and there was no way to
  // reach the 2,001st.
  const all = built.rows.slice(0, MAX_ROWS);
  const skip = (page - 1) * lim;
  return ok(res, all.slice(skip, skip + lim), {
    from: fromD.toISOString(), to: endD.toISOString(),
    productionKey: built.prodKey, derivedKey: built.derivedKey, total: all.length, minutes: built.minutes,
    replayMinutes: built.replayMinutes,
    page, limit: lim, capped: built.rows.length > MAX_ROWS,
  });
});

// Resolve a machine by business `code`, then by the raw `machineId` (the mirror
// docs have no `code`), then by Mongo `_id` — so any link form works.
async function findMachine(idOrCode: string): Promise<LeanMachine | null> {
  let m = await Machine.findOne({ code: idOrCode }).populate(PLANT_POP).lean();
  if (!m) m = await Machine.findOne({ machineId: idOrCode }).populate(PLANT_POP).lean();
  if (!m && mongoose.isValidObjectId(idOrCode)) {
    m = await Machine.findById(idOrCode).populate(PLANT_POP).lean();
  }
  return m as LeanMachine | null;
}

// GET /machines/:code
export const getMachine = asyncHandler(async (req, res) => {
  const m = await findMachine(req.params.code);
  if (!m) return fail(res, 404, 'Machine not found');
  if (!inUserScope(req.user as ScopeUser, m.code, m.machineId)) return fail(res, 403, 'You are not assigned to this machine');

  const ref = m.code || m.machineId || String(m._id);
  const byHand = !!m.manual && !m.lastReadingAt;   // see BY_HAND

  // Reading count + the most recent reading that actually carries data (a dataless
  // PLC heartbeat must not blank the parameters). Fall back to the plain latest.
  const [telemetryCount, latestWithData] = byHand ? [0, null] : await Promise.all([
    Telemetry.countDocuments({ machineId: ref }),
    Telemetry.findOne({ machineId: ref, data: { $exists: true, $ne: {} } }).sort({ timestamp: -1 }).lean(),
  ]);
  const latestTelemetry = byHand ? null
    : latestWithData ?? (await Telemetry.findOne({ machineId: ref }).sort({ timestamp: -1 }).lean());

  // Params shown on the detail page: prefer the machine's own live snapshot, else
  // the latest telemetry payload — flattened so nested PLC signals render.
  const rawParams = Object.keys(m.currentParameters || {}).length
    ? (m.currentParameters as Record<string, unknown>)
    : (latestTelemetry?.data || {});
  const params = flattenData(rawParams);

  // Normalized contract for the rich MachineOverview UI — real values only.
  const data = (latestTelemetry?.data as Record<string, unknown>) || {};
  const { named, inputs, outputs, registers } = normalizeData(data);
  const rankedNamed = rankNamed(named);
  const profile = getProfile(ref);
  const faultCount = named.filter((x) => x.fault).length;
  // `machineId` is written by a collector. A machine added on the screen has only
  // its code, and that is what its page must look things up by and show.
  const mid = (m.machineId as string) || ref;
  const firstDefined = (...vals: unknown[]): unknown => vals.find((v) => v !== undefined && v !== null && v !== '') ?? null;

  return ok(res, {
    ...m,
    ...(byHand && (await downtimeTakers())(ref) && { takesDowntime: true }),
    // identity (normalized)
    id: mid,
    machineId: mid,
    name: (m.machineName as string) || (m.name as string) || mid,
    type: (m.machineType as string) || (m.type as string) || null,
    subtitle: profile?.subtitle || null,
    class: profile?.class || null,
    isActive: (m.isActive as boolean) !== false,
    // updatedAt is a fair stand-in on a mirrored machine (only ingest writes it).
    // On a hand-made one it is the moment somebody added it, not a sighting.
    lastSeenAt: byHand ? null : firstDefined(m.lastSeenAt, m.lastReadingAt, m.updatedAt),
    linkLastSilentAt: m.linkLastSilentAt ?? null,
    lastLiveReadingAt: m.lastLiveReadingAt ?? null,
    registeredAt: firstDefined(m.registeredAt, m.createdAt),
    oee: typeof m.oee === 'number' ? m.oee : null,
    telemetryCount,
    latest: {
      ts: latestTelemetry?.timestamp || null,
      hasData: named.length > 0 || registers.length > 0 || inputs.length + outputs.length > 0,
      namedCount: named.length,
      registerCount: registers.length,
      ioCount: inputs.length + outputs.length,
      faultCount,
    },
    metrics: rankedNamed.map((x) => ({ key: x.key, value: x.value, numeric: x.numeric, fault: x.fault })),
    inputs: inputs.map((x) => ({ key: x.key, on: x.on, value: x.value })),
    outputs: outputs.map((x) => ({ key: x.key, on: x.on, value: x.value })),
    registers: registers.slice(0, 2000).map((r) => ({ key: r.key, value: r.value })),
    registerCount: registers.length,
    ioCount: inputs.length + outputs.length,
    // legacy fields kept for back-compat
    latestTelemetry,
    liveParameters: params,
    metricKeys: Object.keys(params),
  });
});

// GET /machines/:code/stats — per-metric last/min/max/avg + sparkline over a window.
// Index-backed telemetry slice; faults excluded from aggregates but counted. Bounded
// window + metric cap so it scales regardless of how wide the machine's payload is.
export const machineStats = asyncHandler(async (req, res) => {
  const m = await findMachine(req.params.code);
  if (!m) return fail(res, 404, 'Machine not found');
  if (!inUserScope(req.user as ScopeUser, m.code, m.machineId)) return fail(res, 403, 'You are not assigned to this machine');
  const ref = m.code || m.machineId || String(m._id);

  const windowN = Math.min(Number((req.query as Record<string, string | undefined>).window) || 120, 500);
  const readings = await Telemetry.find({ machineId: ref })
    .sort({ timestamp: -1 })
    .limit(windowN)
    .select({ timestamp: 1, data: 1, _id: 0 })
    .lean();

  const { metrics, metricCount } = computeStats(readings, { sparkPoints: 32, maxMetrics: 48 });
  return ok(res, { window: readings.length, metricCount, metrics });
});

// GET /machines/metric-averages?from&to&keys=CODE:key,CODE:key — the same mean,
// for a whole group in ONE round trip. A dashboard panel showing 19 machines
// must not fire 19 requests every poll.
export const machineMetricAverages = asyncHandler(async (req, res) => {
  const q = req.query as Record<string, string | undefined>;
  const pairs = (q.keys || '').split(',')
    .map((p) => p.split(':'))
    .filter((p) => p.length === 2 && p[0].trim() && p[1].trim() && !p[1].includes('.') && !p[1].includes('$'))
    .map((p) => ({ code: p[0].trim(), key: p[1].trim() }))
    .slice(0, 60);
  if (!pairs.length) return ok(res, []);

  const scope = machineScope(req.user as ScopeUser);
  const wanted = scope ? pairs.filter((p) => scope.includes(p.code)) : pairs;
  if (!wanted.length) return ok(res, []);

  const parseD = (s?: string): Date | null => {
    if (!s) return null;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const toD = parseD(q.to) || new Date();
  const fromD = parseD(q.from) || new Date(toD.getTime() - 24 * 3600 * 1000);
  if (fromD >= toD) return fail(res, 400, 'from must be before to');
  const endD = new Date(Math.min(toD.getTime(), Date.now()));

  // One $switch picks each machine's own key, exactly as the activity engine
  // does for production and temperature.
  const rows = await Telemetry.aggregate([
    { $match: { machineId: { $in: wanted.map((p) => p.code) }, timestamp: { $gte: fromD, $lte: endD } } },
    { $addFields: { v: { $switch: {
      branches: wanted.map((p) => ({ case: { $eq: ['$machineId', p.code] }, then: { $getField: { field: p.key, input: '$data' } } })),
      default: null,
    } } } },
    { $match: { v: { $type: ['int', 'long', 'double', 'decimal'] }, $expr: { $lt: [{ $abs: '$v' }, 32767] } } },
    { $group: { _id: '$machineId', avg: { $avg: '$v' }, min: { $min: '$v' }, max: { $max: '$v' }, samples: { $sum: 1 } } },
  ]).option({ allowDiskUse: true, maxTimeMS: 20000 }).exec();

  const keyOf = new Map(wanted.map((p) => [p.code, p.key]));
  return ok(res, rows.map((r) => ({
    code: r._id as string,
    key: keyOf.get(r._id as string) || null,
    avg: Math.round(r.avg * 100) / 100,
    min: r.min, max: r.max, samples: r.samples,
  })), { from: fromD.toISOString(), to: endD.toISOString() });
});

// GET /machines/:code/metric-average?from&to&key= — the mean of ONE signal over
// a window. Deliberately dumb: the CLIENT decides which signal matters (that
// judgement lives in lib/headline, and the card the user is looking at already
// made it), so this endpoint never guesses. Answers the panel's question for a
// machine that counts no pieces: "what did it average during that shift?"
export const machineMetricAverage = asyncHandler(async (req, res) => {
  const m = await findMachine(req.params.code);
  if (!m) return fail(res, 404, 'Machine not found');
  if (!inUserScope(req.user as ScopeUser, m.code, m.machineId)) return fail(res, 403, 'You are not assigned to this machine');
  const refs = [m.code, m.machineId].filter(Boolean) as string[];

  const q = req.query as Record<string, string | undefined>;
  const key = (q.key || '').trim();
  // $getField takes a literal field name; a dotted key would be read as a path.
  if (!key || key.includes('.') || key.includes('$')) return fail(res, 400, 'A plain top-level key is required');
  const parseD = (s?: string): Date | null => {
    if (!s) return null;
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const toD = parseD(q.to) || new Date();
  const fromD = parseD(q.from) || new Date(toD.getTime() - 24 * 3600 * 1000);
  if (fromD >= toD) return fail(res, 400, 'from must be before to');
  const endD = new Date(Math.min(toD.getTime(), Date.now()));

  const at = { $getField: { field: key, input: '$data' } };
  const [row] = await Telemetry.aggregate([
    { $match: { machineId: { $in: refs }, timestamp: { $gte: fromD, $lte: endD } } },
    { $addFields: { v: at } },
    // Sentinels from an unwired channel are not readings.
    { $match: { v: { $type: ['int', 'long', 'double', 'decimal'] }, $expr: { $lt: [{ $abs: '$v' }, 32767] } } },
    { $group: { _id: null, avg: { $avg: '$v' }, min: { $min: '$v' }, max: { $max: '$v' }, samples: { $sum: 1 } } },
  ]).option({ maxTimeMS: 20000 }).exec();

  return ok(res, {
    key,
    avg: row ? Math.round(row.avg * 100) / 100 : null,
    min: row?.min ?? null,
    max: row?.max ?? null,
    samples: row?.samples ?? 0,
  }, { from: fromD.toISOString(), to: endD.toISOString() });
});

// GET /machines/:code/series — time-bucketed OHLC candles for ONE metric (stock-style
// chart). interval ∈ 30s|1m|5m|15m|30m|1h. Buckets the recent window and computes
// open/high/low/close/avg per bucket (faults excluded).
const SERIES_INTERVALS: Record<string, number> = { '30s': 30000, '1m': 60000, '5m': 300000, '15m': 900000, '30m': 1800000, '1h': 3600000 };

export const machineSeries = asyncHandler(async (req, res) => {
  const m = await findMachine(req.params.code);
  if (!m) return fail(res, 404, 'Machine not found');
  if (!inUserScope(req.user as ScopeUser, m.code, m.machineId)) return fail(res, 403, 'You are not assigned to this machine');
  const ref = m.code || m.machineId || String(m._id);
  const q = req.query as Record<string, string | undefined>;
  const interval = q.interval && SERIES_INTERVALS[q.interval] ? q.interval : '5m';
  const intervalMs = SERIES_INTERVALS[interval];

  const rows = await Telemetry.find({ machineId: ref })
    .sort({ timestamp: -1 }).limit(3000).select({ timestamp: 1, data: 1, _id: 0 }).lean();
  rows.reverse();

  const normalized = rows.map((r) => ({
    t: new Date((r as { timestamp?: Date | string }).timestamp ?? 0).getTime(),
    named: normalizeData(((r as { data?: Record<string, unknown> }).data) || {}).named,
  }));

  // Discover numeric keys + their spread (to pick the most interesting default metric).
  const spread: Record<string, { min: number; max: number; count: number }> = {};
  for (const r of normalized) {
    for (const mm of r.named) {
      if (!mm.numeric || mm.fault) continue;
      const v = Number(mm.value);
      const s = spread[mm.key] || (spread[mm.key] = { min: v, max: v, count: 0 });
      s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); s.count += 1;
    }
  }
  const availableMetrics = Object.keys(spread).sort((a, b) => a.localeCompare(b));

  let metric = q.metric && spread[q.metric] ? q.metric : null;
  if (!metric) {
    metric = availableMetrics.slice().sort((a, b) => (spread[b].max - spread[b].min) - (spread[a].max - spread[a].min))[0] || null;
  }

  const buckets = new Map<number, { t: number; open: number; high: number; low: number; close: number; sum: number; count: number }>();
  if (metric) {
    for (const r of normalized) {
      const entry = r.named.find((x) => x.key === metric);
      if (!entry || !entry.numeric || entry.fault) continue;
      const v = Number(entry.value);
      const bt = Math.floor(r.t / intervalMs) * intervalMs;
      const b = buckets.get(bt);
      if (!b) buckets.set(bt, { t: bt, open: v, high: v, low: v, close: v, sum: v, count: 1 });
      else { b.high = Math.max(b.high, v); b.low = Math.min(b.low, v); b.close = v; b.sum += v; b.count += 1; }
    }
  }
  let series = [...buckets.values()].sort((a, b) => a.t - b.t).map((b) => ({
    t: b.t, open: b.open, high: b.high, low: b.low, close: b.close,
    avg: Math.round((b.sum / b.count) * 100) / 100, count: b.count,
  }));
  if (series.length > 120) series = series.slice(-120);

  return ok(res, { metric, interval, availableMetrics, series });
});

// GET /machines/:code/history — telemetry readings, range + paginated.
// Backed by the { machineId, timestamp } compound index → fast at 600+ machines.
export const machineHistory = asyncHandler(async (req, res) => {
  // Resolve code/machineId/_id aliases so every link form finds the telemetry rows,
  // which are keyed by the machine's business ref — not by whatever the URL carried.
  const m = await findMachine(req.params.code);
  if (!inUserScope(req.user as ScopeUser, req.params.code, m?.code, m?.machineId)) return fail(res, 403, 'You are not assigned to this machine');
  const ref = m ? ((m.code as string) || (m.machineId as string) || String(m._id)) : req.params.code;
  const { from, to, page = 1, limit = 25 } = req.query as Record<string, string | undefined>;
  const lim  = Math.min(Math.max(Number(limit) || 25, 1), 200);
  const skip = (Math.max(Number(page) || 1, 1) - 1) * lim;

  const q: FilterQuery<Record<string, unknown>> = { machineId: ref };
  if (from || to) {
    const range: { $gte?: Date; $lte?: Date } = {};
    if (from) range.$gte = new Date(from);
    if (to)   range.$lte = new Date(to);
    q.timestamp = range;
  }

  // Only readings where something CHANGED — a machine posting every second fills
  // page after page with the same row (BOTTOMMILLING04 sent 13,599 readings in
  // one morning, all of them 7,000 / 800 / 800). A run of identical payloads
  // collapses to the reading where that value FIRST appeared, so the table reads
  // as "this is when it became this". Clocks don't count as change: see
  // utils/history#readingSignature.
  //
  // The scan stops as soon as THIS page is full. The old shape walked the whole
  // range — up to 5,000 changes — before it could return page 1, and that scan
  // is what the log spent its "Loading…" seconds on. Rows are gathered a block
  // at a time so paging forward reuses one scan instead of starting over.
  const BLOCK = 500;
  const need  = skip + lim + 1;                       // +1 answers "is there a next page?"
  const block = Math.ceil(need / BLOCK) * BLOCK;
  // Two ceilings, because a machine that NEVER changes would otherwise be scanned
  // to the end of the range: BOTTOMMILLING2 has posted the same {"status":"idle"}
  // since 21 Aug. Whichever ceiling comes first wins, and the page says so.
  const MAX_SCAN = 60_000;
  const DEADLINE = Date.now() + 8_000;
  const cacheKey = `rawchanges:${ref}:${from || ''}:${to || ''}:${block}`;
  const changes = await cached(cacheKey, 30_000, async () => {
    const cursor = Telemetry.find(q).sort({ timestamp: -1 })
      .select({ timestamp: 1, data: 1 }).maxTimeMS(20_000).batchSize(500).lean().cursor();
    const rows: Record<string, unknown>[] = [];
    let prevSig: string | null = null;
    let runOldest: Record<string, unknown> | null = null;
    let scanned = 0;
    let exhausted = true;      // the cursor ran out => the row count is exact
    let scanCapped = false;
    try {
      for await (const doc of cursor) {
        scanned += 1;
        const data = flattenData((doc as { data?: Record<string, unknown> }).data);
        const sig = readingSignature(data);
        if (sig !== prevSig) {
          // Scanning newest -> oldest, the run we just left ends at its OLDEST
          // reading: the moment that value came up.
          if (runOldest) rows.push(runOldest);
          prevSig = sig;
        }
        runOldest = { ...(doc as Record<string, unknown>), data };
        if (rows.length >= block) { exhausted = false; break; }
        if (scanned >= MAX_SCAN || Date.now() > DEADLINE) { exhausted = false; scanCapped = true; break; }
      }
    } catch (err) {
      // A stalled cursor mid-scan (this DB lives on a VPS link that drops) should
      // hand back the changes already found, not a 500 over a page that was
      // nearly ready. Nothing found at all is still a real failure.
      if (!rows.length) throw err;
      exhausted = false; scanCapped = true;
    }
    if (exhausted && runOldest) rows.push(runOldest);
    await cursor.close().catch(() => {});
    return { rows, scanned, exhausted, scanCapped };
  });

  const rows = changes.rows.slice(skip, skip + lim);
  return ok(res, rows, {
    // `total` is exact only when the scan reached the end of the range; short of
    // that it is what has been found SO FAR, and the client pages by hasMore
    // rather than printing a page count it would have to invent.
    total: changes.rows.length,
    exact: changes.exhausted,
    hasMore: !changes.exhausted || changes.rows.length > skip + lim,
    page: Math.max(Number(page) || 1, 1),
    limit: lim,
    scanned: changes.scanned,
    scanCapped: changes.scanCapped,
    columns: pickColumns(changes.rows.map((r) => (r as { data: Record<string, unknown> }).data)),
  });
});

/** The products the "Add production" form offers for one machine: every dia in use
 *  with the stage and cycle time this machine makes it at, the names of the ones
 *  nobody has given it a time for, and the one it is most likely on — typed last, or
 *  set on the machine since. Read with the shift, so entering production needs no
 *  right to see or change the dias themselves. `downtime` says whether the form asks
 *  for its downtime too. */
async function productsFor(code: string, name: string | undefined): Promise<{ dias: Record<string, unknown>[]; untimed: string[]; suggest: string | null; downtime: boolean }> {
  const [dias, groups, on, last, takes] = await Promise.all([
    DiaConfig.find({ active: true }).sort({ name: 1 }).lean(),
    MachineGroup.find().select({ label: 1, machineRefs: 1 }).lean(),
    MachineAssignment.findOne({ machineRef: refMatch(code), effectiveTo: null }).sort({ effectiveFrom: -1 }).lean(),
    MachineCorrection.findOne({ machineRef: { $in: refCandidates(code) }, revokedAt: null, 'product.diaId': { $exists: true } }).sort({ createdAt: -1 }).lean(),
    downtimeTakers(),
  ]);
  const names = namesOf({ code, name }, groups);
  const made = dias.map((d) => ({ d, p: productOn(d, code, names, on?.stageKey) }));
  const runs = made.flatMap(({ d, p }) => (p ? [{ id: p.diaId, name: d.name, dims: p.dims, stage: p.stageName, sec: p.processingSec }] : []));
  const likely = on && (!last || new Date(on.effectiveFrom) > new Date(last.createdAt)) ? String(on.diaId) : last?.product?.diaId;
  return { dias: runs, untimed: made.filter((x) => !x.p).map((x) => x.d.name), suggest: runs.find((r) => r.id === likely)?.id ?? null, downtime: takes(code) };
}

/** What was typed in for a hand-entered machine: its pieces, shift by shift —
 *  every shift that [from, to] touches, with its own times — and its stops. */
async function enteredByHand(refs: string[], from: Date, to: Date, user: AuthUser | undefined): Promise<{ shifts: Record<string, unknown>[]; stops: Record<string, unknown>[] }> {
  const defs = await loadShifts();
  const a = from.getTime(), z = to.getTime();
  // From the day before: a night shift that opened yesterday reaches into today.
  const touched = daysOf(a - 24 * 3600_000, z, PLANT_TZ_MIN, defs)
    .flatMap((day) => defs.map((s) => {
      const start = dayStartMs(day, PLANT_TZ_MIN, [s]);
      return { name: s.name, from: start, to: start + shiftLengthSec(s) * 1000 };
    }))
    .filter((s) => s.from < z && s.to > a)
    .sort((x, y) => x.from - y.from);
  const book = await loadCorrections(refs, new Date(Math.min(a, ...touched.map((s) => s.from))), new Date(Math.max(z, ...touched.map((s) => s.to))));
  const onBook = book.get(refs[0].toUpperCase()) || [];
  const entered = onBook.filter((c) => c.pieces != null);
  // An entry typed before products were asked for reads the dia set on the machine.
  const set = !entered.some((c) => c.product === undefined) ? [] : await MachineAssignment.find({
    machineRef: { $in: refs.flatMap(refCandidates) }, effectiveFrom: { $lte: to }, $or: [{ effectiveTo: null }, { effectiveTo: { $gte: from } }],
  }).lean();
  const held = heldTo(set, entered, true), breaks = await loadBreaks();
  const mayEnter = userCan(user, 'corrections', 'create');
  const me = String(user?._id || '');
  // A stop has its own two times and belongs to no shift: ten to eleven, or
  // half past two to half past three across the handover. `ms` is the part of
  // it inside this window, which is what the machine's downtime here adds up.
  const stops = onBook.filter(isTypedStop).flatMap((c) => {
    const o = overlapOf(c, a, z);
    return !o ? [] : [{
      from: new Date(c.from).toISOString(), to: new Date(c.to).toISOString(), ms: o.e - o.s, reason: c.downtimeReason,
      ...((mayEnter || userCan(user, 'corrections', 'delete')) && { id: String(c._id), by: c.createdBy?.name || '', mine: !!me && c.createdBy?.id === me }),
    }];
  });
  const shifts = touched.map((s) => {
    const said = entered.filter((c) => new Date(c.from).getTime() < s.to && new Date(c.to).getTime() > s.from);
    const made = (f: number, t: number): number | null => (said.length ? said.reduce((n, c) => n + piecesWithin(c, f, t), 0) : null);
    return {
      name: s.name, from: new Date(s.from).toISOString(), to: new Date(s.to).toISOString(),
      pieces: made(s.from, s.to),
      // The part of it this window covers: an hour picked out of a shift gets
      // that hour's share, the same share the machine's total for it shows.
      inWindow: made(Math.max(s.from, a), Math.min(s.to, z)),
      // How far into the shift the figure reaches. One typed at eleven says
      // nothing about the hours after eleven.
      upTo: said.length ? new Date(Math.min(s.to, Math.max(...said.map((c) => new Date(c.to).getTime())))).toISOString() : null,
      // …and what those pieces were, dia by dia, against what their hours allow.
      products: madeIn(held, said, s.from, s.to, breaks),
      ...(mayEnter && {
        entries: said.map((c) => ({
          id: String(c._id), pieces: c.pieces, by: c.createdBy?.name || '', mine: !!me && c.createdBy?.id === me,
          from: new Date(c.from).toISOString(), to: new Date(c.to).toISOString(),
          product: c.product && { id: c.product.diaId, name: c.product.diaName, dims: c.product.dims || '', stage: c.product.stageName, sec: c.product.processingSec },
          // Typed while the shift was still running, up to that minute: its end is
          // where the clock stood, not where the work did.
          soFar: new Date(c.to).getTime() < s.to && new Date(c.createdAt).getTime() - new Date(c.to).getTime() < 10 * 60_000,
        })),
      }),
    };
  });
  return { shifts, stops };
}

// ── Hourly production ────────────────────────────────────────────────────────
// GET /machines/:code/hourly?from&to — pieces made per hour, from the same
// confirmed-step rules as the activity engine (a shift reset is not
// production; a single garbage sample is not a piece). Buckets are anchored to
// the request's `from`, so a client on the plant's half-hour-offset clock gets
// 07:00–08:00 LOCAL bars, not UTC ones. Feeds the target board's hourly bars.
//
// A machine whose pieces are typed in has no hours to draw. What it has is a
// figure per SHIFT, so that is what it answers with (`shifts`): each shift the
// window touches, its own times, and the pieces entered for it — null when
// nobody has entered anything, which is not the same as none made. It is
// answered here rather than from GET /corrections because that book needs a
// permission most people reading the board do not have. Whoever may ENTER
// production also gets the entries behind each figure: saving a shift has to name
// the ones it takes the place of (PUT /corrections/shift `seen`), and a person
// allowed to add but not to read the book must not be locked out of correcting
// the number they typed an hour ago.
//
// Each shift carries its `products` — the dias those pieces were, against what the
// hours typed for them allow — and beside the shifts come the `stops`: the downtime
// typed in on pipe cutting, each with its own two times and its reason, and, for
// whoever may enter one, its id and who typed it. With `form=1` whoever may enter
// production also gets what the form offers (productsFor).
export const machineHourly = asyncHandler(async (req, res) => {
  const m = await findMachine(req.params.code);
  if (!m) return fail(res, 404, 'Machine not found');
  if (!inUserScope(req.user as ScopeUser, m.code, m.machineId)) return fail(res, 403, 'You are not assigned to this machine');
  const refs = [m.code, m.machineId].filter(Boolean) as string[];

  const q = req.query as Record<string, string | undefined>;
  const parseD = (v?: string): Date | null => {
    if (!v) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  };
  const toD = parseD(q.to) || new Date();
  const fromD = parseD(q.from) || new Date(toD.getTime() - 24 * 3600_000);
  if (fromD >= toD) return fail(res, 400, 'from must be before to');
  if (toD.getTime() - fromD.getTime() > 7 * 24 * 3600_000) return fail(res, 400, 'window too large (max 7 days)');
  const endD = new Date(Math.min(toD.getTime(), Date.now()));

  const meta = { from: fromD.toISOString(), to: endD.toISOString() };
  const user = req.user as AuthUser | undefined;
  const byHand = m.manual ? {
    ...await enteredByHand(refs, fromD, endD, user),
    ...(q.form === '1' && userCan(user, 'corrections', 'create') && { form: await productsFor(refs[0], m.name) }),
  } : null;
  if (byHand && !(await Telemetry.exists({ machineId: { $in: refs }, timestamp: { $gte: fromD, $lte: endD } }))) {
    return ok(res, { key: null, hours: [], manual: true, ...byHand }, meta);
  }
  // Readings under its code in this window: a collector was fitted later, or a
  // machine of the same name was taken off earlier. Those hours are drawn like
  // anybody's, and what was typed still goes with them.
  const typed = byHand ?? {};

  // Counter key from the machine's current snapshot — the timeline's choice too.
  // …or, when that snapshot carries none (a reading sent while the PLC was
  // off), the machine's standing key — the one the targets board counts by.
  // Failing that, the window's own readings (its last, else its first).
  const snapKey = pickProductionKey(flattenData((m.currentParameters as Record<string, unknown>) || {}));
  const standing = snapKey ? null : ((await counterKeys(refs))[0] ?? (await windowKeys(refs, fromD, endD))[0] ?? null);
  const key = snapKey ? (!snapKey.includes('.') ? snapKey : null) : standing?.key ?? null;

  // Only a machine with NO register falls back to its derived rule: hours from
  // edge events in its raw signal (config/derivedCounters) — same engine as
  // its card and the targets board.
  const dc = key ? null : derivedCounterFor(m.code || m.machineId || '');
  if (dc) {
    const HOUR_MS = 3600_000;
    const hours = await cached(`hourly:${refs.join('|')}:edge:${fromD.toISOString()}:${endD.toISOString()}`, 30_000, async () => {
      const offset = fromD.getTime();
      const byHour = new Map<number, number>();
      const corr = (await loadCorrections(refs, fromD, endD)).get(refs[0].toUpperCase());
      for (const ev of correctSteps(await derivedEvents(refs, dc, fromD, endD), corr, fromD.getTime(), endD.getTime())) {
        const b = Math.floor((ev.t - offset) / HOUR_MS) * HOUR_MS + offset;
        byHour.set(b, (byHour.get(b) || 0) + ev.made);
      }
      // Pieces the operator classified away leave the hour they were counted
      // in, exactly as in the register branch below — or a "Dry Cycle" answer
      // would lower the card and the board but not these bars. Iterate the
      // map, not refs: aliases can name the same machine twice.
      for (const list of (await excludedPiecesBy(refs, fromD, endD)).values()) {
        for (const x of list) {
          if (inPiecesPeriod(corr, x.t)) continue;
          let n = x.n;
          for (let b = Math.floor((x.t - offset) / HOUR_MS) * HOUR_MS + offset; n > 0 && b >= offset; b -= HOUR_MS) {
            const have = byHour.get(b) || 0;
            const take = Math.min(n, have);
            if (take) { byHour.set(b, have - take); n -= take; }
          }
        }
      }
      // `t` and the {from,to} meta, exactly as the register branch below —
      // the client reads h.t, and `start` rendered every bar as zero.
      return [...byHour.entries()].sort((a, b) => a[0] - b[0])
        .map(([t, made]) => ({ t: new Date(t).toISOString(), made }));
    });
    return ok(res, { key: dc.key, hours, ...typed }, meta);
  }

  if (!key) return ok(res, { key: null, hours: [], ...typed });

  const HOUR = 3600_000;
  const cacheKey = `hourly:${refs.join('|')}:${key}:${fromD.toISOString()}:${endD.toISOString()}`;
  const { hours, read } = await cached(cacheKey, 30_000, async () => {
    // Highest counter value per minute (replay-proof), stepped in Node — then
    // each confirmed climb lands in the hour of the sample that observed it.
    const rows = await Telemetry.aggregate([
      // Blind readings carry a cached counter — see activity.service's
      // production pipeline. The hourly bars read the same series as the card.
      { $match: { machineId: { $in: refs }, timestamp: { $gte: fromD, $lte: endD }, status: { $ne: 'offline' } } },
      { $addFields: { pv: { $getField: { field: key, input: '$data' } } } },
      { $match: { pv: { $type: ['int', 'long', 'double', 'decimal'] } } },
      { $group: { _id: { $dateTrunc: { date: '$timestamp', unit: 'minute' } }, v: { $max: '$pv' } } },
    ]).option({ maxTimeMS: 20000 }).exec() as { _id: Date; v: number }[];
    const series = rows.map((r) => ({ t: new Date(r._id).getTime(), v: Number(r.v) })).filter((p) => Number.isFinite(p.v));
    const offset = fromD.getTime();
    const byHour = new Map<number, number>();
    // The error-correction book replaces a corrected period's steps (utils/corrections).
    const corr = (await loadCorrections(refs, fromD, endD)).get(refs[0].toUpperCase());
    for (const ev of correctSteps(stepEvents(series, PROD_STEP_PER_MIN), corr, fromD.getTime(), endD.getTime())) {
      const b = Math.floor((ev.t - offset) / HOUR) * HOUR + offset;
      byHour.set(b, (byHour.get(b) || 0) + ev.made);
    }
    // Classified-away pieces leave the hour they were made in. The event is
    // stamped by the sweep's LAST reading — up to ~90s after the climb the
    // bars saw — so a piece stamped just past the hour was made in the hour
    // before: take from the stamped hour, carry the rest BACK, never forward.
    // Iterate the map, not refs: ingest sets code === machineId, so refs can
    // name the same machine twice and would subtract twice.
    const excl = await excludedPiecesBy(refs, fromD, endD);
    for (const list of excl.values()) {
      for (const x of list) {
        // Inside a corrected period the register's pieces are gone with
        // what was classified away from them.
        if (inPiecesPeriod(corr, x.t)) continue;
        let n = x.n;
        for (let b = Math.floor((x.t - offset) / HOUR) * HOUR + offset; n > 0 && b >= offset; b -= HOUR) {
          const have = byHour.get(b) || 0;
          const take = Math.min(n, have);
          if (take) { byHour.set(b, have - take); n -= take; }
        }
      }
    }
    return {
      hours: [...byHour.entries()].sort((a, b) => a[0] - b[0])
        .map(([t, made]) => ({ t: new Date(t).toISOString(), made })),
      read: series.length > 0,
    };
  });
  // A recovered key names the counter; a window that never read it has nothing
  // to draw — "cannot count", the answer the card and the board give, not
  // eight hours of zero. (Pieces an error correction put there still draw.)
  if (standing?.recovered && !read && !hours.length) return ok(res, { key: null, hours: [], ...typed });
  return ok(res, { key, hours, ...typed }, meta);
});

// ── Display names ────────────────────────────────────────────────────────────
// A label is not an identity. These two endpoints are the ONLY writes involved
// in renaming a machine: nothing here touches the machines collection, the
// telemetry, or any historical row, all of which stay keyed by the real code
// the PLC posts under.

// GET /machines/labels — every custom name, for everyone who can see machines.
// Small (one row per renamed machine) and read on every page, so it is cached.
export const listMachineLabels = asyncHandler(async (_req, res) => {
  const rows = await cached('machinelabels', 30_000, () =>
    MachineLabel.find().select({ machineRef: 1, displayName: 1, updatedBy: 1, updatedAt: 1 }).lean());
  return ok(res, rows);
});

// PUT /machines/:code/label { displayName } — admin only (see the route).
// An empty name removes the label and the machine goes back to its own code.
export const setMachineLabel = asyncHandler(async (req, res) => {
  const ref = String(req.params.code || '').trim();
  if (!ref) return fail(res, 400, 'machine code is required');
  const raw = String((req.body as { displayName?: unknown })?.displayName ?? '').trim();
  if (raw.length > 60) return fail(res, 400, 'Name is too long (60 characters max)');

  // The machine has to exist — a label for a code nobody posts under is a typo
  // that would then haunt every screen.
  const machine = await findMachine(ref);
  if (!machine) return fail(res, 404, `No machine posts as "${ref}"`);
  const realRef = String(machine.code || machine.machineId || ref);

  const who = { id: String((req.user as { _id?: unknown })?._id || ''), name: (req.user as { name?: string })?.name };
  const before = await MachineLabel.findOne({ machineRef: refMatch(realRef) }).lean();

  if (!raw) {
    await MachineLabel.deleteMany({ machineRef: refMatch(realRef) });
  } else {
    // deleteMany + create, not upsert: an older row could carry a differently
    // punctuated ref (SPG-06 vs SPG06) and leave two labels for one machine.
    await MachineLabel.deleteMany({ machineRef: refMatch(realRef) });
    await MachineLabel.create({ machineRef: realRef, displayName: raw, updatedBy: who });
  }
  invalidate('machinelabels');

  AuditLog.create({
    at: new Date(),
    user: who,
    action: raw ? 'machine.rename' : 'machine.rename.clear',
    entity: { type: 'machine', id: realRef, label: raw ? `${realRef} → ${raw}` : realRef },
    before: before ? { displayName: before.displayName } : null,
    after: raw ? { displayName: raw } : null,
  }).catch(() => {});

  return ok(res, { machineRef: realRef, displayName: raw });
});

// ── groups people made, not families codes spell ────────────────────────────
// The board's cards are derived from the code (client's lib/machineOrder), so
// CNC1, CNCLATHE04 and LATHE05 make three cards although the floor calls them
// all lathes. These three endpoints let an admin say otherwise. A machine in
// no saved group keeps its derived family, so an empty collection behaves
// exactly as the app did before any of this existed.

// GET /machines/groups — everyone reads. The dashboard board, the Reports
// page, the report mail and the dia settings all bucket by this one answer,
// so they cannot disagree about what a group is.
export const listMachineGroups = asyncHandler(async (_req, res) => {
  const rows = await cached('machinegroups', 30_000, () =>
    MachineGroup.find()
      .select({ label: 1, description: 1, machineRefs: 1, updatedBy: 1, updatedAt: 1 })
      .sort({ label: 1 })
      .lean());
  return ok(res, rows);
});

// POST /machines/groups (create) | PUT /machines/groups/:id (update)
// Admin only — see the routes. Body: { label, description?, machineRefs[] }
//
// A group has no stored position: like every derived family, it sits where its
// first machine sits in production-flow order. One ordering rule for both
// kinds of card beats a second one that only some cards obey.
export const saveMachineGroup = asyncHandler(async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (id && !mongoose.isValidObjectId(id)) return fail(res, 404, 'Group not found');

  const body = (req.body || {}) as { label?: unknown; description?: unknown; machineRefs?: unknown };
  const label = String(body.label ?? '').trim();
  if (!label) return fail(res, 400, 'A group needs a name');
  if (label.length > 40) return fail(res, 400, 'Name is too long (40 characters max)');
  const description = String(body.description ?? '').trim().slice(0, 200);

  // Case-insensitive: two cards both reading "Lathes" are not two groups, they
  // are a support call.
  const clashQ: FilterQuery<IMachineGroup> = { label: refMatch(label) };
  if (id) clashQ._id = { $ne: id };
  const clash = await MachineGroup.findOne(clashQ).lean();
  if (clash) return fail(res, 409, `A group called "${clash.label}" already exists`);

  const before = id ? await MachineGroup.findById(id).lean() : null;
  if (id && !before) return fail(res, 404, 'Group not found');

  // Every ref must be a machine that really posts, and is stored in the exact
  // spelling that machine uses. A typo would hold a machine that does not
  // exist while the real one sat in its derived family — both look plausible
  // on the board, so nobody would ever catch it.
  //
  // With ONE exception, which is the difference between a typo and history: a
  // ref already in this group that no longer resolves is a machine somebody
  // deleted or renamed since. Refusing the save there would make one retired
  // machine lock its whole group — uneditable for ever, for a reason nobody
  // could see. Those are dropped instead, and named back to the caller.
  const asked = Array.isArray(body.machineRefs)
    ? body.machineRefs.map((r) => String(r ?? '').trim()).filter(Boolean)
    : [];
  const fleet = await Machine.find({}).select({ code: 1, machineId: 1 }).lean();
  const real = new Map<string, string>();
  for (const m of fleet) {
    const ref = String(m.code || m.machineId || '');
    if (ref) real.set(normRef(ref), ref);
  }
  const held = new Set((before?.machineRefs || []).map(normRef));
  const machineRefs: string[] = [];
  const unknown: string[] = [];
  const dropped: string[] = [];
  for (const r of asked) {
    const hit = real.get(normRef(r));
    if (!hit) { (held.has(normRef(r)) ? dropped : unknown).push(r); continue; }
    if (!machineRefs.includes(hit)) machineRefs.push(hit);   // one machine once
  }
  if (unknown.length) {
    return fail(res, 400, `No machine posts as ${unknown.map((u) => `"${u}"`).join(', ')}`);
  }

  const who = { id: String((req.user as { _id?: unknown })?._id || ''), name: (req.user as { name?: string })?.name };

  // One machine, ONE group. Two groups holding it would show its pieces on two
  // cards and an operator reading both would count the shift twice. The save
  // in hand wins and the machine simply leaves wherever it was — reported
  // back as `movedFrom` so the admin is told, rather than finding out later
  // that another card quietly lost a machine.
  let movedFrom: string[] = [];
  if (machineRefs.length) {
    const othersQ: FilterQuery<IMachineGroup> = { machineRefs: { $in: machineRefs } };
    if (id) othersQ._id = { $ne: id };
    const taken = await MachineGroup.find(othersQ).select({ label: 1 }).lean();
    if (taken.length) {
      await MachineGroup.updateMany(othersQ, { $pull: { machineRefs: { $in: machineRefs } } });
      movedFrom = taken.map((g) => g.label);
    }
  }

  const saved = id
    ? await MachineGroup.findByIdAndUpdate(id, { label, description, machineRefs, updatedBy: who }, { new: true }).lean()
    : (await MachineGroup.create({ label, description, machineRefs, updatedBy: who })).toObject();
  invalidate('machinegroups');

  AuditLog.create({
    at: new Date(),
    user: who,
    action: id ? 'machine.group.update' : 'machine.group.create',
    entity: { type: 'machine_group', id: String(saved?._id || ''), label },
    before: before ? { label: before.label, description: before.description, machineRefs: before.machineRefs } : null,
    after: { label, description, machineRefs },
  }).catch(() => {});

  return ok(res, {
    ...saved,
    ...(movedFrom.length ? { movedFrom } : {}),
    ...(dropped.length ? { dropped } : {}),
  });
});

// DELETE /machines/groups/:id — admin only. The machines go straight back to
// the families their codes spell; nothing about the machines themselves, their
// dia, their targets or their history is touched.
export const deleteMachineGroup = asyncHandler(async (req, res) => {
  const id = String(req.params.id || '').trim();
  if (!mongoose.isValidObjectId(id)) return fail(res, 404, 'Group not found');
  const before = await MachineGroup.findById(id).lean();
  if (!before) return fail(res, 404, 'Group not found');

  await MachineGroup.deleteOne({ _id: id });
  invalidate('machinegroups');

  const who = { id: String((req.user as { _id?: unknown })?._id || ''), name: (req.user as { name?: string })?.name };
  AuditLog.create({
    at: new Date(),
    user: who,
    action: 'machine.group.delete',
    entity: { type: 'machine_group', id, label: before.label },
    before: { label: before.label, machineRefs: before.machineRefs },
    after: null,
  }).catch(() => {});

  return ok(res, { deleted: true, label: before.label, released: before.machineRefs.length });
});

// POST /machines { code, name?, type?, groupId? } — register a machine nobody's
// collector posts for.
//
// The `machines` collection is otherwise a MIRROR: ingest.controller's bulkWrite
// upserts it from whatever the plant publishes, and nothing else writes it. A
// hand-made row is the one exception, and it is marked `manual` so the parts of
// the app that reason about silence can tell "no collector" apart from "the
// collector died" — the downtime sweep skips it instead of billing it offline
// forever.
//
// It carries no production of its own. Pieces arrive as correction-book entries
// (POST /corrections) for a shift — and, on pipe cutting, its stops as entries of
// their own — which is also what makes them land on every figure that already
// reads that book: the cards, the group totals, the reports and the Excel review.
export const createMachine = asyncHandler(async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const code = String(b.code ?? '').trim();
  if (!code || code.length > 40) return fail(res, 400, 'A machine code of 1—40 characters is required');
  // The code is the key telemetry would arrive under and the key groups hold,
  // so it has to survive the same normalisation everything else applies.
  if (!normRef(code)) return fail(res, 400, 'A machine code needs at least one letter or number');

  // Not just an exact-match check: SPG-06 and SPG06 are the same machine to
  // every other part of this app, and two rows for one machine would split its
  // output across two cards.
  const clash = await Machine.findOne({ $or: [{ code: refMatch(code) }, { machineId: refMatch(code) }] })
    .select({ code: 1, machineId: 1 }).lean();
  if (clash) return fail(res, 409, `${clash.code || clash.machineId} already exists`);

  const name = String(b.name ?? '').trim().slice(0, 60);
  const type = String(b.type ?? '').trim().slice(0, 60);
  const who = { id: String((req.user as { _id?: unknown })?._id || ''), name: (req.user as { name?: string })?.name || '' };

  const doc = await Machine.create({
    code, name: name || code, type: type || undefined,
    // No status. A machine nobody hears from has none, and writing "offline"
    // here would put a red pill on a machine that is cutting pipe.
    manual: true, manualBy: who, installedOn: new Date(),
  });

  // "What the floor calls it": every screen reads a name from the labels, so a
  // name given here has to be one, or it is typed and never seen.
  if (name && name !== code) {
    await MachineLabel.deleteMany({ machineRef: refMatch(code) });
    await MachineLabel.create({ machineRef: code, displayName: name, updatedBy: who });
    invalidate('machinelabels');
  }
  invalidateProductionReads();   // the boards list it from their next look
  invalidate('machinegroups');   // …and downtimeTakers reads its code

  // Optional, and deliberately not required: a machine with no group simply
  // lands on the card its code spells, exactly like every other machine.
  let group: string | null = null;
  const groupId = String(b.groupId ?? '').trim();
  if (groupId && mongoose.isValidObjectId(groupId)) {
    const g = await MachineGroup.findById(groupId);
    if (g) {
      if (!g.machineRefs.some((r) => normRef(r) === normRef(code))) g.machineRefs.push(code);
      await g.save();
      group = g.label;
      invalidate('machinegroups');
    }
  }

  AuditLog.create({
    at: new Date(), user: who,
    action: 'machine.create',
    entity: { type: 'machine', id: code, label: name || code },
    before: null,
    after: { code, name: name || code, type: type || null, manual: true, group },
  }).catch(() => {});

  return ok(res, { ...doc.toObject(), ...(group ? { group } : {}) });
});

// DELETE /machines/:code — take a machine off the system.
//
// The hard part is not the delete, it is that `machines` is a MIRROR:
// ingest.controller's bulkWrite UPSERTS a document for every machineId that
// posts. Delete a machine whose collector is alive and it is back within
// seconds, which is why a mongosh delete has been tried here before and the
// machine kept returning. So a machine that is still being heard from is
// REFUSED, with the thing that actually has to happen first: stop its
// collector, or pin the id in INGEST_BIND.
//
// Once the document is gone the machine is gone everywhere: computeActivity
// drives every board, report and plant total from Machine.find, and the
// downtime and telemetry reads are all scoped to the refs it returns. Nothing
// walks those collections on its own.
//
// What it does NOT delete: the readings, the spans, the event log and the
// correction book. They are the record of what happened, deleting them cannot
// be undone, and with no machine document nothing reads them. The app-owned
// settings DO go, because those are ours and a code that comes back later must
// not inherit a dia, a name or a counter key chosen for a different machine.
const LIVE_MS = 10 * 60_000;   // the Signal-Lost rule the pills and the sweep use

export const deleteMachine = asyncHandler(async (req, res) => {
  const raw = String(req.params.code || '').trim();
  const m = await Machine.findOne({ $or: [{ code: refMatch(raw) }, { machineId: refMatch(raw) }] }).lean();
  if (!m) return fail(res, 404, 'Machine not found');
  const ref = String(m.code || m.machineId || raw);

  const seen = m.lastReadingAt || m.lastSeenAt;
  const silentFor = seen ? Date.now() - new Date(seen).getTime() : Infinity;
  if (silentFor < LIVE_MS) {
    return fail(res, 409,
      `${ref} is still reporting — deleting it now would bring it straight back on its next reading. `
      + 'Stop its collector first, or pin the id in INGEST_BIND, then try again.');
  }

  const who = { id: String((req.user as { _id?: unknown })?._id || ''), name: (req.user as { name?: string })?.name || '' };
  const q = { machineRef: refMatch(ref) };

  // Every id this machine has ever answered to — a collector that posted under
  // both `code` and `machineId` leaves rows under each, and a half-cleaned
  // machine is worse than an uncleaned one.
  const both = [m.code, m.machineId].filter(Boolean).map(String);
  const anyRef = both.length > 1 ? { machineRef: { $in: both.map((x) => refMatch(x)) } } : q;

  const [labels, assigns, scheduled, memos, sessions, groups] = await Promise.all([
    MachineLabel.deleteMany(anyRef),
    MachineAssignment.deleteMany(anyRef),
    ScheduledAssignment.deleteMany(anyRef),
    CounterKeyMemo.deleteMany(anyRef),
    OperatorSession.deleteMany(anyRef),
    // A group holding a machine that no longer exists would keep its name in
    // the picker forever: saveMachineGroup drops refs it cannot resolve, but
    // only when somebody next edits that group.
    MachineGroup.updateMany(
      { machineRefs: { $in: both } },
      { $pull: { machineRefs: { $in: both } } },
    ),
  ]);

  await Machine.deleteOne({ _id: m._id });

  invalidate('machinegroups');
  invalidateProductionReads();   // every cached figure counted this machine

  AuditLog.create({
    at: new Date(), user: who,
    action: 'machine.delete',
    entity: { type: 'machine', id: ref, label: ref },
    before: { code: m.code, machineId: m.machineId, name: m.name, status: m.status, lastReadingAt: m.lastReadingAt },
    after: null,
  }).catch(() => {});

  return ok(res, {
    deleted: true,
    code: ref,
    removed: {
      labels: labels.deletedCount ?? 0,
      assignments: assigns.deletedCount ?? 0,
      scheduled: scheduled.deletedCount ?? 0,
      counterKeys: memos.deletedCount ?? 0,
      operatorSessions: sessions.deletedCount ?? 0,
      groups: groups.modifiedCount ?? 0,
    },
  });
});
