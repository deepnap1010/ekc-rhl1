// server/src/controllers/corrections.controller.ts
// The error-correction book (models/MachineCorrection): who may say what a
// machine really did over a period, and the rules a correction must keep.
//
// Permission is its own RBAC module — `corrections` — so the admin decides,
// on the Roles page, which roles may correct, see, and revoke; nobody has it
// until it is ticked (super admins have everything). Scope still applies: a
// corrector sees and corrects the machines assigned to them, or every
// machine when none are. Every creation and revocation is audited.
import mongoose from 'mongoose';
import { MachineCorrection, type CorrectionState, type CorrectionTime, type EntryProduct } from '../models/MachineCorrection.js';
import { Machine } from '../models/Machine.js';
import { MachineGroup } from '../models/MachineGroup.js';
import { MachineAssignment } from '../models/MachineAssignment.js';
import { DiaConfig } from '../models/DiaConfig.js';
import { AuditLog } from '../models/AuditLog.js';
import { ok, fail, created, asyncHandler } from '../utils/http.js';
import { machineScope } from '../utils/scope.js';
import { refMatch, refIn, isPipeCutting, namesOf } from '../utils/machineRef.js';
import { isTypedStop, type Correction } from '../utils/corrections.js';
import { productOn } from '../utils/cycleTime.js';
import { getDowntimeAskConfig } from '../utils/downtimeAsk.js';
import { loadShifts } from './config.controller.js';
import { bucketOf } from '../services/plantReport.service.js';
import { invalidateProductionReads } from '../utils/prodclass.js';
import { userCan } from '../middleware/auth.js';
import { PROD_STEP_PER_MIN } from '../services/activity.service.js';
import type { AuthUser } from '../types/auth.js';

// The plant clock, for messages a person reads back against what they typed.
const ist = (d: Date): string => `${new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 16).replace('T', ' ')} IST`;
// Check-then-insert, serialised per machine: two overlapping corrections
// posted together must not both pass the overlap check (one Node process —
// see utils/cache for the same assumption).
const inflight = new Map<string, Promise<unknown>>();

const DAY_MS = 86_400_000;
const MAX_PERIOD_MS = 31 * DAY_MS;      // a correction is a period, not a rewrite of history
const MAX_AGE_MS = 400 * DAY_MS;
const FUTURE_SLACK_MS = 5 * 60_000;     // clocks differ by seconds, not hours
const MAX_PIECES = 100_000;
const MAX_LINES = 25;                   // of each kind, in one shift
const STATES: CorrectionState[] = ['running', 'idle', 'stopped'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const audit = (user: AuthUser | undefined, action: string, id: string, label: string, before: unknown, after: unknown): void => {
  AuditLog.create({ at: new Date(), user: { id: String(user?._id || ''), name: user?.name || '' }, action, entity: { type: 'correction', id, label }, before, after })
    .catch(() => {});
};
const parseD = (v: unknown): Date | null => {
  if (typeof v !== 'string' && !(v instanceof Date)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/** The machine's code as the app uses it, if it exists and is in the caller's
 *  scope — whether it is one nobody's collector posts for, and what else it is
 *  called. */
async function resolveMachine(user: AuthUser | undefined, raw: unknown): Promise<{ ref: string; name?: string; manual: boolean } | null> {
  const ref = String(raw ?? '').trim();
  if (!ref) return null;
  const scope = machineScope(user);
  if (scope && !refIn(scope, ref)) return null;
  const m = await Machine.findOne({ $or: [{ code: refMatch(ref) }, { machineId: refMatch(ref) }] })
    .select({ code: 1, machineId: 1, name: 1, manual: 1, lastReadingAt: 1 }).lean();
  return m ? { ref: String(m.code || m.machineId || ref), name: m.name, manual: !!m.manual && !m.lastReadingAt } : null;
}

// GET /corrections?machineId&from&to&revoked=1 — the book, newest first.
export const listCorrections = asyncHandler(async (req, res) => {
  const user = req.user as AuthUser | undefined;
  const q = req.query as Record<string, string | undefined>;
  const scope = machineScope(user);
  const filter: Record<string, unknown> = {};
  if (q.machineId && q.machineId !== 'all') {
    if (scope && !refIn(scope, q.machineId)) return ok(res, []);
    filter.machineRef = refMatch(q.machineId);
  } else if (scope) {
    filter.machineRef = { $in: scope.map(refMatch) };
  }
  const to = parseD(q.to) || new Date();
  const from = parseD(q.from) || new Date(to.getTime() - 30 * DAY_MS);
  filter.from = { $lt: to };
  filter.to = { $gt: from };
  if (q.revoked !== '1') filter.revokedAt = null;
  const rows = await MachineCorrection.find(filter).sort({ from: -1 }).limit(500).lean();
  return ok(res, rows);
});

// POST /corrections { machineRef, from, to, state?, pieces?, downtimeReason?, reason, replaces? }
//
// `replaces` names the entries this one takes the place of — the ones the
// person was SHOWN. A hand-made machine's shift is entered more than once (20
// pieces at eleven, 45 by the end), and "two corrections cannot overlap" meant
// withdrawing the first by hand, a right the person typing need not have. The
// old entry is withdrawn and the new one written in one step; it stays in the
// book, marked, like any other. An entry nobody named still refuses the save:
// two people entering the same shift at once must not overwrite each other
// unseen.
export const createCorrection = asyncHandler(async (req, res) => {
  const user = req.user as AuthUser | undefined;
  const b = req.body as Record<string, unknown>;
  const machine = await resolveMachine(user, b.machineRef);
  if (!machine) return fail(res, 404, 'Machine not found');
  const machineRef = machine.ref;
  const from = parseD(b.from), to = parseD(b.to);
  if (!from || !to) return fail(res, 400, 'from and to must be valid dates');
  const now = Date.now();
  if (to.getTime() <= from.getTime()) return fail(res, 400, 'The period must end after it starts');
  if (to.getTime() > now + FUTURE_SLACK_MS) return fail(res, 400, 'A correction describes the past — the period cannot end in the future');
  if (to.getTime() - from.getTime() > MAX_PERIOD_MS) return fail(res, 400, 'A correction covers at most 31 days');
  if (from.getTime() < now - MAX_AGE_MS) return fail(res, 400, 'A correction reaches back at most 400 days');
  // Time: the card's three tiles as amounts for the period (running / idle /
  // stopped), or — the older, simpler form — one state for the whole period.
  // What the amounts leave unaccounted is signal lost; they can't exceed the
  // period.
  const state = b.state == null || b.state === '' ? null : (b.state as CorrectionState);
  if (state !== null && !STATES.includes(state)) return fail(res, 400, 'state must be running, idle, stopped, or left as recorded');
  let time: CorrectionTime | null = null;
  if (b.time != null && typeof b.time === 'object') {
    const t = b.time as Record<string, unknown>;
    const ms = (k: string): number => { const v = Math.round(Number(t[k] ?? 0)); return Number.isFinite(v) && v > 0 ? v : 0; };
    time = { runningMs: ms('runningMs'), idleMs: ms('idleMs'), stoppedMs: ms('stoppedMs') };
    const sum = time.runningMs + time.idleMs + time.stoppedMs;
    if (sum > to.getTime() - from.getTime() + 60_000) return fail(res, 400, 'Running + idle + stopped is longer than the period itself');
    if (sum === 0) time = null;   // nothing said about time
  }
  let pieces: number | null = null;
  if (b.pieces != null && b.pieces !== '') {
    pieces = Math.round(Number(b.pieces));
    if (!Number.isFinite(pieces) || pieces < 0 || pieces > MAX_PIECES) return fail(res, 400, `pieces must be a whole number from 0 to ${MAX_PIECES}`);
    // No faster than the counting engine itself believes a machine can go.
    const maxForPeriod = Math.ceil((to.getTime() - from.getTime()) / 60_000) * PROD_STEP_PER_MIN;
    if (pieces > maxForPeriod) return fail(res, 400, `${pieces} pieces in that period is faster than any machine here runs — at most ${maxForPeriod} (${PROD_STEP_PER_MIN} a minute)`);
  }
  if (time === null && state === null && pieces === null) return fail(res, 400, 'Say how the period\'s time went, how many pieces it made, or both');
  // Nothing on a hand-made machine measures its time, so nobody can say how it
  // went; the engine would not read it (activity.service) and accepting it here
  // would be a form that takes an answer and drops it.
  if (machine.manual && (time !== null || state !== null)) {
    return fail(res, 400, `${machineRef} is entered by hand — pieces only, no running, idle or stopped time is kept for it`);
  }
  const replaces = new Set((Array.isArray(b.replaces) ? b.replaces : []).slice(0, 50).map(String));
  if (replaces.size && pieces === null) return fail(res, 400, 'An entry that replaces another has to say how many pieces were made');
  const reason = String(b.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 200) return fail(res, 400, 'A reason of 3–200 characters is required');
  const hasDown = time ? time.idleMs + time.stoppedMs > 0 : state === 'idle' || state === 'stopped';
  const downtimeReason = hasDown ? String(b.downtimeReason ?? '').trim().slice(0, 60) : '';
  // Two corrections cannot both say what one hour was: revoke, then re-enter.
  const key = machineRef.toUpperCase();
  const me = { id: String(user?._id || ''), name: user?.name || '' };
  // How far an entry being replaced may reach: this one's own end, or — for a
  // shift still running, which is entered up to "now" — the present, with the
  // same slack the end itself gets. Two people's clocks differ by minutes.
  const reach = to.getTime() > now - FUTURE_SLACK_MS ? now + 2 * FUTURE_SLACK_MS : to.getTime();
  const run = (inflight.get(key) ?? Promise.resolve()).then(async () => {
    // The stops typed in on a hand-made machine say when it was off, not what it
    // made: its pieces lie over them.
    const over = (await MachineCorrection.find({ machineRef: refMatch(machineRef), revokedAt: null, from: { $lt: to }, to: { $gt: from } })
      .sort({ from: 1 }).lean()).filter((c) => !machine.manual || !isTypedStop(c));
    // Only a pieces entry that lies inside this one can be replaced by it. One
    // that says something about time, or reaches past this period, records
    // more than this entry does, and dropping it would lose the rest.
    const clash = over.find((c) => !replaces.has(String(c._id)) || c.time || c.state || c.pieces == null
      || new Date(c.from).getTime() < from.getTime() || new Date(c.to).getTime() > reach);
    if (clash) return { clash };
    // Correcting your own figure is part of entering it. Somebody else's is
    // theirs, or belongs to whoever may withdraw entries.
    const theirs = userCan(user, 'corrections', 'delete') ? undefined : over.find((c) => !me.id || c.createdBy?.id !== me.id);
    if (theirs) return { theirs };
    const ids = over.map((c) => c._id);
    if (ids.length) {
      await MachineCorrection.updateMany({ _id: { $in: ids }, revokedAt: null },
        { $set: { revokedAt: new Date(), revokedBy: me, revokeReason: 'Replaced by a later entry' } });
    }
    try {
      const doc = await MachineCorrection.create({
        machineRef, from, to, time, state: time ? null : state, pieces, downtimeReason, reason,
        createdBy: me, createdAt: new Date(),
        revokedAt: null, revokedBy: null, revokeReason: '',
      });
      return { doc, replaced: over };
    } catch (e) {
      // The new entry did not land, so the old one still stands.
      if (ids.length) await MachineCorrection.updateMany({ _id: { $in: ids } }, { $set: { revokedAt: null, revokedBy: null, revokeReason: '' } });
      throw e;
    }
  });
  inflight.set(key, run.catch(() => undefined));
  const result = await run;
  if ('clash' in result && result.clash) {
    return fail(res, 409, `Overlaps a correction from ${ist(new Date(result.clash.from))} to ${ist(new Date(result.clash.to))} — revoke that one first`);
  }
  if ('theirs' in result && result.theirs) {
    return fail(res, 403, `${result.theirs.createdBy?.name || 'Somebody else'} entered this period — only they, or someone allowed to withdraw entries, can change it`);
  }
  if (!('doc' in result) || !result.doc) return fail(res, 500, 'Could not record the correction');
  invalidateProductionReads();   // every cached figure that overlaps the period is now wrong
  for (const c of result.replaced) audit(user, 'correction.revoke', String(c._id), machineRef, c, { revokeReason: 'Replaced by a later entry', replacedBy: String(result.doc._id) });
  audit(user, 'correction.create', String(result.doc._id), machineRef, null, result.doc.toObject());
  return created(res, result.doc.toObject());
});

const minuteOf = (d: Date | string): number => Math.floor(new Date(d).getTime() / 60_000) * 60_000;
const clock = (d: Date | string): string => ist(new Date(d)).slice(11, 16);
type Line = { from: Date; to: Date };
const laysOver = (a: Line, b: Line): boolean => minuteOf(a.from) < minuteOf(b.to) && minuteOf(a.to) > minuteOf(b.from);

// PUT /corrections/shift { machineRef, from, to, products, stops, seen }
//
// One shift of a machine entered by hand, whole: what it made — each dia with its
// own hours inside the shift and its own count, for the day it was changed over —
// and, on pipe cutting, when it was off and why. The plant asked for one form and
// one Save (Dec 2026), so this takes the shift as the person left it and works out
// what changed: a line the book already holds is not touched, a line that is gone
// or different is withdrawn, a new one is written. All of it, or none of it.
//
//   products  [{ from, to, diaId, pieces, sec }]   sec = the cycle time shown. diaId null
//             = not a listed product; left out = nobody has said (an entry from before
//             products were asked for)
//   stops     [{ from, to, reason }] — left out, the ones on record are left alone
//   seen      the ids of the entries the person was shown
//
// An entry they were not shown, or one that is no longer there — somebody else was at
// it in the meantime — refuses the save instead of being overwritten unseen. Changing
// your own figure is part of entering it; somebody else's takes the right to withdraw
// entries, as above.
export const saveShift = asyncHandler(async (req, res) => {
  const user = req.user as AuthUser | undefined;
  const b = req.body as Record<string, unknown>;
  const machine = await resolveMachine(user, b.machineRef);
  if (!machine) return fail(res, 404, 'Machine not found');
  const { ref } = machine;
  if (!machine.manual) return fail(res, 400, `${ref} counts its own pieces — a wrong figure is put right in Error Correction`);
  const shift = { from: parseD(b.from), to: parseD(b.to) } as Line;
  if (!shift.from || !shift.to || shift.to <= shift.from || shift.to.getTime() - shift.from.getTime() > DAY_MS) return fail(res, 400, 'Pick the shift first');
  const now = Date.now();
  if (shift.from.getTime() > now) return fail(res, 400, 'That shift has not started yet');
  if (shift.from.getTime() < now - MAX_AGE_MS) return fail(res, 400, 'Production is entered for the last 400 days');

  // Each line's own two times, to the minute: inside the shift, and not ahead of
  // the clock. A string is what is wrong with it.
  const timesOf = (r: Record<string, unknown>, what: string): Line | string => {
    const f = parseD(r.from), t = parseD(r.to);
    if (!f || !t) return `${what}: type from when to when`;
    const line = { from: new Date(minuteOf(f)), to: new Date(minuteOf(t)) };
    if (line.to <= line.from) return `${what}: the end has to come after the start`;
    if (line.from.getTime() < minuteOf(shift.from) || line.to.getTime() > minuteOf(shift.to)) return `${what}: ${clock(f)}–${clock(t)} is outside the shift (${clock(shift.from)}–${clock(shift.to)})`;
    return line.to.getTime() > now + FUTURE_SLACK_MS ? `${what}: ${clock(t)} has not come yet` : line;
  };
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : []).map((x) => (x && typeof x === 'object' ? x : {}));
  // A line left off without a word would be one taken out of the shift.
  if (list(b.products).length > MAX_LINES || list(b.stops).length > MAX_LINES) return fail(res, 400, `At most ${MAX_LINES} products and ${MAX_LINES} stops in one shift`);

  const products: (Line & { pieces: number; diaId: string | null | undefined; sec: number })[] = [];
  for (const [i, r] of list(b.products).entries()) {
    const what = `Product ${i + 1}`, at = timesOf(r, what);
    if (typeof at === 'string') return fail(res, 400, at);
    const pieces = r.pieces === '' || r.pieces == null ? NaN : Number(r.pieces);
    if (!Number.isInteger(pieces) || pieces < 0 || pieces > MAX_PIECES) return fail(res, 400, `${what}: the quantity is a whole number from 0 to ${MAX_PIECES}`);
    const most = ((at.to.getTime() - at.from.getTime()) / 60_000) * PROD_STEP_PER_MIN;
    if (pieces > most) return fail(res, 400, `${what}: ${pieces} pieces from ${clock(at.from)} to ${clock(at.to)} is faster than any machine here runs — at most ${most} (${PROD_STEP_PER_MIN} a minute)`);
    const diaId = r.diaId == null ? r.diaId as null | undefined : String(r.diaId);
    if (diaId != null && !mongoose.isValidObjectId(diaId)) return fail(res, 400, `${what}: pick it from the list`);
    products.push({ ...at, pieces, diaId, sec: Number(r.sec) || 0 });
  }

  const groups = await MachineGroup.find().select({ label: 1, machineRefs: 1 }).lean();
  const stops: (Line & { reason: string; what: string; listed: boolean })[] = [];
  const typed = list(b.stops);
  if (typed.length && !isPipeCutting({ code: ref, name: machine.name }, groups)) return fail(res, 400, `Downtime is entered for the pipe cutting machines only — ${ref} is not one of them`);
  // A stop IS its reason. It comes from the plant's own list — kept in the list's
  // spelling, so the report files "no power" under No Power — or is typed, where
  // the admin allows that (Settings → Alerts & Downtime).
  const ask = typed.length ? await getDowntimeAskConfig() : null;
  for (const [i, r] of typed.entries()) {
    const what = `Downtime ${i + 1}`, at = timesOf(r, what);
    if (typeof at === 'string') return fail(res, 400, at);
    const said = String(r.reason ?? '').trim().slice(0, 60);
    if (!said) return fail(res, 400, `${what}: say why the machine was stopped`);
    const listed = ask!.reasons.find((x) => x.label.toLowerCase() === said.toLowerCase());
    stops.push({ ...at, what, reason: listed?.label ?? said, listed: !!listed || ask!.allowCustom || !ask!.reasons.length });
  }
  for (const [rows, what] of [[products, 'Two products'], [stops, 'Two stops']] as const) {
    const twice = (rows as Line[]).find((r, i) => (rows as Line[]).some((o, j) => j < i && laysOver(o, r)));
    if (twice) return fail(res, 400, `${what} cannot both be ${clock(twice.from)}–${clock(twice.to)} — one ends where the next begins`);
  }

  const [dias, on, shifts] = await Promise.all([
    DiaConfig.find({ _id: { $in: products.map((p) => p.diaId).filter(Boolean) } }).lean(),
    MachineAssignment.findOne({ machineRef: refMatch(ref), effectiveTo: null }).sort({ effectiveFrom: -1 }).select({ stageKey: 1 }).lean(),
    loadShifts(),
  ]);
  const at = bucketOf(shift.from.getTime(), 330, shifts);
  const why = `${at.shift}, ${Number(at.day.slice(8))} ${MONTHS[Number(at.day.slice(5, 7)) - 1]}`;
  const names = namesOf({ code: ref, name: machine.name }, groups);
  const me = { id: String(user?._id || ''), name: user?.name || '' };
  const seen = new Set((Array.isArray(b.seen) ? b.seen : []).slice(0, 200).map(String));

  type Row = Correction & { _id: mongoose.Types.ObjectId };
  const key = ref.toUpperCase();
  const run = (inflight.get(key) ?? Promise.resolve()).then(async (): Promise<{ status: number; msg: string } | { gone: Row[]; docs: Row[] }> => {
    const book = await MachineCorrection.find({ machineRef: refMatch(ref), revokedAt: null, from: { $lt: shift.to }, to: { $gt: shift.from } }).sort({ from: 1 }).lean() as Row[];
    // What this form writes: pieces or a stop, inside the shift. Anything else — a
    // correction over several days, one that speaks of running time — is not its to
    // change, and nothing typed here may lie over it.
    const its = (c: Row): boolean => (isTypedStop(c) ? Array.isArray(b.stops) : c.pieces != null && !c.time && !c.state)
      && minuteOf(c.from) >= minuteOf(shift.from) && minuteOf(c.to) <= minuteOf(shift.to);
    const mine = book.filter(its);
    if (mine.some((c) => !seen.has(String(c._id))) || [...seen].some((id) => !book.some((c) => String(c._id) === id))) {
      return { status: 409, msg: 'Somebody else changed this shift while you had it open — look at it, then save again' };
    }
    const wide = book.find((c) => !its(c) && (isTypedStop(c) ? stops : products).some((r) => laysOver(r, c)));
    if (wide) return { status: 409, msg: `There is an entry from ${ist(new Date(wide.from))} to ${ist(new Date(wide.to))} made in Error Correction — it has to be withdrawn there first` };

    const left = [...mine];
    const held = (r: Line, same: (c: Row) => boolean): boolean => {
      const i = left.findIndex((c) => minuteOf(c.from) === r.from.getTime() && minuteOf(c.to) === r.to.getTime() && same(c));
      if (i >= 0) left.splice(i, 1);
      return i >= 0;
    };
    const newProducts = products.filter((p) => !held(p, (c) => c.pieces === p.pieces && (c.product ? c.product.diaId : c.product) === p.diaId && (!p.sec || !c.product || c.product.processingSec === p.sec)));
    const newStops = stops.filter((s) => !held(s, (c) => isTypedStop(c) && c.downtimeReason === s.reason));
    // A reason taken off the list since stays on the stops that have it.
    const unlisted = newStops.find((s) => !s.listed);
    if (unlisted) return { status: 400, msg: `${unlisted.what}: pick one of the listed reasons` };
    const theirs = userCan(user, 'corrections', 'delete') ? undefined : left.find((c) => !me.id || c.createdBy?.id !== me.id);
    if (theirs) {
      return { status: 403, msg: `${theirs.createdBy?.name || 'Somebody else'} entered ${isTypedStop(theirs) ? `the stop from ${clock(theirs.from)}` : `${theirs.pieces} pieces from ${clock(theirs.from)}`} — only they, or someone allowed to withdraw entries, can change it` };
    }

    const base = { machineRef: ref, time: null, createdBy: me, createdAt: new Date(), revokedAt: null, revokedBy: null, revokeReason: '' };
    const docs: Row[] = [];
    for (const p of newProducts) {
      // Putting a count right must not re-time the hours it was made in: the same
      // dia, shown at the same cycle time, keeps what was frozen with it.
      let product = !p.diaId ? p.diaId as null | undefined
        : left.find((c) => c.product && c.product.diaId === p.diaId && c.product.processingSec === p.sec)?.product;
      if (p.diaId && !product) {
        const dia = dias.find((d) => String(d._id) === p.diaId);
        if (!dia?.active) return { status: 400, msg: `${dia ? `"${dia.name}"` : 'That product'} is no longer in use — pick another` };
        product = productOn(dia, ref, names, on?.stageKey);
        if (!product) return { status: 400, msg: `"${dia.name}" has no cycle time for ${ref} — set it in Settings → Dia & Stages first` };
      }
      docs.push({ ...base, _id: new mongoose.Types.ObjectId(), from: p.from, to: p.to, state: null, pieces: p.pieces, product, downtimeReason: '', reason: `Hand-entered production · ${why}` });
    }
    for (const s of newStops) {
      docs.push({ ...base, _id: new mongoose.Types.ObjectId(), from: s.from, to: s.to, state: 'stopped', pieces: null, downtimeReason: s.reason, reason: `Hand-entered downtime · ${why}` });
    }
    const ids = left.map((c) => c._id);
    if (ids.length) {
      await MachineCorrection.updateMany({ _id: { $in: ids }, revokedAt: null },
        { $set: { revokedAt: new Date(), revokedBy: me, revokeReason: docs.length ? 'Replaced by a later entry' : 'Taken out of the shift' } });
    }
    try {
      if (docs.length) await MachineCorrection.insertMany(docs);
    } catch (e) {
      // The shift did not land whole, so it is what it was before.
      await MachineCorrection.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
      if (ids.length) await MachineCorrection.updateMany({ _id: { $in: ids } }, { $set: { revokedAt: null, revokedBy: null, revokeReason: '' } });
      throw e;
    }
    return { gone: left, docs };
  });
  inflight.set(key, run.catch(() => undefined));
  const result = await run;
  if ('status' in result) return fail(res, result.status, result.msg);
  if (result.gone.length || result.docs.length) invalidateProductionReads();
  for (const c of result.gone) audit(user, 'correction.revoke', String(c._id), ref, c, { revokeReason: 'Changed in Add production' });
  for (const d of result.docs) audit(user, 'correction.create', String(d._id), ref, null, d);
  return ok(res, { added: result.docs.length, withdrawn: result.gone.length });
});

// POST /corrections/:id/revoke { reason? } — the record stays, marked.
export const revokeCorrection = asyncHandler(async (req, res) => {
  const user = req.user as AuthUser | undefined;
  const doc = await MachineCorrection.findById(req.params.id).lean();
  if (!doc) return fail(res, 404, 'Correction not found');
  const scope = machineScope(user);
  if (scope && !refIn(scope, doc.machineRef)) return fail(res, 404, 'Correction not found');
  if (doc.revokedAt) return fail(res, 400, 'Already revoked');
  const revokeReason = String((req.body as { reason?: unknown })?.reason ?? '').trim().slice(0, 200);
  const r = await MachineCorrection.updateOne(
    { _id: doc._id, revokedAt: null },
    { $set: { revokedAt: new Date(), revokedBy: { id: String(user?._id || ''), name: user?.name || '' }, revokeReason } },
  );
  if (r.modifiedCount > 0) {
    invalidateProductionReads();
    audit(user, 'correction.revoke', String(doc._id), doc.machineRef, doc, { revokeReason });
  }
  return ok(res, { revoked: r.modifiedCount > 0 });
});
