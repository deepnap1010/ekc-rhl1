// server/src/controllers/corrections.controller.ts
// The error-correction book (models/MachineCorrection): who may say what a
// machine really did over a period, and the rules a correction must keep.
//
// Permission is its own RBAC module — `corrections` — so the admin decides,
// on the Roles page, which roles may correct, see, and revoke; nobody has it
// until it is ticked (super admins have everything). Scope still applies: a
// corrector sees and corrects the machines assigned to them, or every
// machine when none are. Every creation and revocation is audited.
import { MachineCorrection, type CorrectionState, type CorrectionTime } from '../models/MachineCorrection.js';
import { Machine } from '../models/Machine.js';
import { AuditLog } from '../models/AuditLog.js';
import { ok, fail, created, asyncHandler } from '../utils/http.js';
import { machineScope } from '../utils/scope.js';
import { refMatch, refIn } from '../utils/machineRef.js';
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
const STATES: CorrectionState[] = ['running', 'idle', 'stopped'];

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
 *  scope — and whether it is one nobody's collector posts for. */
async function resolveMachine(user: AuthUser | undefined, raw: unknown): Promise<{ ref: string; manual: boolean } | null> {
  const ref = String(raw ?? '').trim();
  if (!ref) return null;
  const scope = machineScope(user);
  if (scope && !refIn(scope, ref)) return null;
  const m = await Machine.findOne({ $or: [{ code: refMatch(ref) }, { machineId: refMatch(ref) }] })
    .select({ code: 1, machineId: 1, manual: 1, lastReadingAt: 1 }).lean();
  return m ? { ref: String(m.code || m.machineId || ref), manual: !!m.manual && !m.lastReadingAt } : null;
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
    const over = await MachineCorrection.find({ machineRef: refMatch(machineRef), revokedAt: null, from: { $lt: to }, to: { $gt: from } })
      .sort({ from: 1 }).lean();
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
