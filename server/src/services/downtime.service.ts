// server/src/services/downtime.service.ts
// Downtime engine. Periodically derives each machine's effective state
// (running / idle / stopped / offline) and maintains open/closed downtime spans
// in the downtime_reports collection — a span opens when a machine goes down and
// closes (with a duration) when it recovers. Offline = no telemetry within the
// live window. Forward-looking (it can't reconstruct downtime from before it
// started running). Reads machine status; writes only downtime events.
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Machine } from '../models/Machine.js';
import { DowntimeEvent } from '../models/DowntimeEvent.js';
import { MachineEvent } from '../models/MachineEvent.js';
import { SweepLock } from '../models/SweepLock.js';
import { errMessage } from '../utils/http.js';
import { ensureEventSeed, recordState, recordProduction, recordDerivedProduction } from './event.service.js';
import { normalizeStatus } from '../utils/status.js';
import { getShortIdleConfig, appliesTo, holdShortIdle } from '../utils/shortIdle.js';

const SWEEP_MS = 30_000; // re-evaluate every 30s

// ── Single-writer lease ──────────────────────────────────────────────────────
// Only ONE instance may sweep, however many are connected to the database. Two
// were: a local dev server and the deployed one, both writing spans for the same
// machine 2 seconds apart, which produced overlapping (and backwards) rows and
// double-counted downtime until runtime read 0. The lease expires, so a leader
// that dies is replaced within one lease period instead of stopping the sweep.
const LOCK_ID = 'downtime-sweep';
const LEASE_MS = 75_000;   // > 2 sweep intervals: renewals never race the expiry
const OWNER = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
let wasLeader: boolean | null = null;

async function holdLease(now: Date): Promise<boolean> {
  try {
    // Take it only if free (expired) or already ours. A concurrent instance loses
    // the upsert with a duplicate-key error, which IS the "someone else holds it"
    // answer — the whole election is this one atomic write.
    const doc = await SweepLock.findOneAndUpdate(
      { _id: LOCK_ID, $or: [{ heldUntil: { $lte: now } }, { owner: OWNER }] },
      { $set: { owner: OWNER, heldUntil: new Date(now.getTime() + LEASE_MS) } },
      { upsert: true, new: true },
    ).lean();
    return doc?.owner === OWNER;
  } catch {
    return false;   // duplicate key = another instance is the leader right now
  }
}

type DownState = 'idle' | 'stopped' | 'offline';
type State = DownState | 'up';

interface MachineLike {
  status?: string;
  lastReadingAt?: Date | string | null;
  lastSeenAt?: Date | string | null;
}

// The same 10-minute Signal-Lost rule the pills and fleet tiles already apply
// (fleet.service#derivedStatus, client machineStatus#NETWORK_LOST_MS).
const NETWORK_LOST_MS = 10 * 60_000;

/** Downtime state = the reported `status` field, trusted — but only while the
 *  machine is actually HEARD. That status is a scalar the collector overwrites;
 *  when the collector dies it freezes at its last value, and this used to keep
 *  recording that frozen word forever: SPG02 sat dark for three days as
 *  'stopped' and was billed a full shift of stopped time every one of them.
 *  Past the same 10-minute silence the pills already call "Signal Lost", the
 *  only state we can honestly record is offline. (This once ignored freshness
 *  "matching the status pills" — the pills stopped doing that when they gained
 *  the Signal-Lost rule; this catches the sweep up with them.) */
// An unrecognised status still falls through to `up`, which is the safe read
// for a machine that IS reporting — but it is also how this went wrong quietly
// for hours. Saying it out loud once per spelling turns the next collector that
// invents a word into a log line instead of a machine that is stopped on the
// floor and running on the board. Once per value, not per sweep: this runs
// every 30 seconds over every machine.
const unknownSeen = new Set<string>();

function machineState(m: MachineLike): State {
  const seen = m.lastReadingAt || m.lastSeenAt;
  if (!seen || Date.now() - new Date(seen).getTime() > NETWORK_LOST_MS) return 'offline';
  // Normalised, not just lower-cased: "Stop" is not "stopped", and the miss
  // used to land on the `up` default below — a stopped machine with no
  // downtime span, its whole window credited as runtime.
  const s = normalizeStatus(m.status).toLowerCase();
  if (s === 'idle') return 'idle';
  if (s === 'stopped') return 'stopped';
  if (s === 'offline' || s === 'disconnected') return 'offline';
  if (s && s !== 'running' && !unknownSeen.has(s)) {
    unknownSeen.add(s);
    console.warn(`[downtime] unrecognised machine status ${JSON.stringify(m.status)} — treated as running. Add it to utils/status if it means idle/stopped/offline.`);
  }
  return 'up';
}

// ── short idle ──────────────────────────────────────────────────
// When an idle stretch BEGAN, for the machines the rule is switched on for.
// Held in memory for the life of the process on purpose: it is a stopwatch, not
// a record, and the thing it guards against — a two-minute pause becoming two
// minutes of downtime — is cheap to get wrong once after a restart and
// expensive to store. See utils/shortIdle for the rule itself.
const idleSince = new Map<string, number>();
let idleSeeded = false;

/** Adopt the idle stretches that were already running when this process
 *  started. Without this, a restart (every deploy is one) starts every
 *  in-scope machine's stopwatch from zero: the sweep would read a machine
 *  that has been idle for twenty minutes as RUNNING, close its open span,
 *  and punch a five-minute hole of fake runtime into the middle of a real
 *  idle before opening a second span. Seeding from the open span makes the
 *  threshold already crossed, so the stretch simply continues.
 *
 *  Same shape and the same reason as ensureEventSeed: a restart must continue
 *  what it finds, never fabricate a transition. */
async function ensureIdleSeed(): Promise<void> {
  if (idleSeeded) return;
  idleSeeded = true;
  try {
    const open = await DowntimeEvent.find({ type: 'idle', endedAt: null })
      .select({ machineId: 1, startedAt: 1 }).lean();
    for (const s of open) {
      if (s.machineId && s.startedAt) idleSince.set(s.machineId, new Date(s.startedAt).getTime());
    }
  } catch (err) {
    // An un-seeded map costs at most one threshold of idle on each machine
    // that is idle right now. It must never stop the sweep.
    console.error('[downtime] idle seed error:', errMessage(err));
  }
}

/** Open/close the machine's downtime span to match its current state.
 *
 *  `since` backdates the span's start. A short-idle stretch is only recognised
 *  as idle once it has outlasted the threshold, and the whole stretch counts
 *  from where it began — six minutes idle is six minutes of idle, not one. */
async function evaluate(ref: string, state: State, now: Date, since?: Date | null): Promise<void> {
  const open = await DowntimeEvent.findOne({ machineId: ref, endedAt: null }).sort({ startedAt: -1 });

  if (state === 'up') {
    if (open) {
      open.endedAt = now;
      open.durationMs = now.getTime() - new Date(open.startedAt).getTime();
      await open.save();
    }
    return;
  }

  if (open && open.type === state) {
    // Still down — keep the ongoing duration current so totals reflect live downtime.
    open.durationMs = now.getTime() - new Date(open.startedAt).getTime();
    await open.save();
    return;
  }
  if (open) {                                        // state changed ⇒ close the prior span
    open.endedAt = now;
    open.durationMs = now.getTime() - new Date(open.startedAt).getTime();
    await open.save();
  }
  // Clamped to now: a stopwatch that somehow ran ahead must not write a span
  // that starts in the future and reads as negative downtime everywhere.
  const startedAt = since && since.getTime() < now.getTime() ? since : now;
  await DowntimeEvent.create({
    machineId: ref, type: state, startedAt,
    endedAt: null, durationMs: now.getTime() - startedAt.getTime(),
  });
}

/** A machine entered by hand whose code once had a collector: what that one left
 *  open — the stop, and the state behind it — has nobody to close it, and would
 *  run on for good as the downtime of a machine that has none. It ended, at the
 *  latest, when the machine was added by hand. */
async function closeLeftOpen(ref: string, added: Date): Promise<void> {
  const endedAt = { $max: ['$startedAt', added] };
  const end = [{ $set: { endedAt, durationMs: { $subtract: [endedAt, '$startedAt'] } } }];
  await DowntimeEvent.updateMany({ machineId: ref, endedAt: null }, end);
  await MachineEvent.updateMany({ machineId: ref, kind: 'state', endedAt: null }, end);
}

// Reentrancy guard: a sweep that outlasts SWEEP_MS (slow Atlas round trips at
// scale) must not overlap the next tick — overlapping sweeps could double-write
// production events and open duplicate state sessions.
// ponytail: single-process guard; a brief multi-instance overlap during a
// deploy can still double-observe one counter tick — move dedup into the DB
// (unique transition key) if the app is ever scaled to multiple instances.
let sweeping = false;

export async function sweepDowntime(): Promise<void> {
  if (sweeping) return;
  sweeping = true;
  try {
    const now = new Date();
    const leader = await holdLease(now);
    if (leader !== wasLeader) {
      console.log(leader
        ? `[downtime] this instance is the sweep leader (${OWNER})`
        : '[downtime] another instance is sweeping — standing by');
      wasLeader = leader;
    }
    if (!leader) return;

    await ensureEventSeed();
    await ensureIdleSeed();
    // One config read per sweep, not one per machine (it is cached anyway).
    const shortIdle = await getShortIdleConfig();
    const machines = await Machine.find({}).lean();
    for (const m of machines) {
      const ref = m.code || m.machineId || String(m._id);
      if (!ref) continue;
      // A hand-made machine has no collector, so every sweep would read it as
      // OFFLINE and bill it a span that never closes — a machine that makes
      // pieces, painted Signal Lost for the rest of its life. Nothing is known
      // about its time, so nothing is recorded about its time. The guard lifts
      // by itself the day a collector is wired to it and readings start
      // arriving, without anybody remembering to come back here.
      if ((m as { manual?: boolean }).manual && !m.lastReadingAt) {
        await closeLeftOpen(ref, (m as { createdAt?: Date }).createdAt ?? now);
        continue;
      }
      // The short-idle rule is applied ONCE, here, and both writers below are
      // fed its answer. The engine's standing promise is that downtime_reports
      // and machine_events come from one transition detector; deciding this
      // twice is how the Downtime page and History would start disagreeing
      // about the same minute.
      const seen = machineState(m);
      const held = holdShortIdle(
        idleSince, ref, seen, now.getTime(),
        appliesTo(shortIdle, ref) ? shortIdle.minutes * 60_000 : 0,
      );
      const state = held.state;
      const since = held.since == null ? null : new Date(held.since);
      await evaluate(ref, state, now, since);
      // Same sweep, same state source → the operational event log can never
      // disagree with downtime_reports. Event errors are swallowed inside.
      await recordState(ref, state === 'up' ? 'running' : state, now, since);
      const mm = m as { currentParameters?: Record<string, unknown>; lastReadingAt?: Date };
      await recordProduction(ref, mm.currentParameters, now, mm.lastReadingAt ? new Date(mm.lastReadingAt) : null);
      // A machine counted from a signal, not a register (config/derivedCounters).
      await recordDerivedProduction(ref, mm.currentParameters, now);
    }
  } catch (err) {
    console.error('[downtime] sweep error:', errMessage(err));
  } finally {
    sweeping = false;
  }
}

let timer: NodeJS.Timeout | null = null;

export function startDowntimeMonitor(): void {
  void sweepDowntime(); // run once on boot
  timer = setInterval(() => void sweepDowntime(), SWEEP_MS);
  console.log(`[downtime] monitor active (every ${SWEEP_MS / 1000}s)`);
}

export function stopDowntimeMonitor(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
