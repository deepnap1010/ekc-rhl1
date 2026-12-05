// server/src/utils/shortIdle.ts
// The short-idle rule: on the sections it is switched on for, a machine that
// goes idle for LESS than the threshold was never idle — it was running.
//
// Why the plant asked for it. A pipe cutter pauses every time the operator
// lifts the cut pipe off the bed and sets it down; the collector samples every
// couple of minutes, so each of those pauses lands as an idle span. On one day
// the four cutters logged 292 such spans — 7h 43m — and PC05's averaged 1m 26s.
// None of it is downtime: the machine is mid-cycle and the operator is working.
// A real break looks different, because the operator switches the machine off
// before walking away, which reads as STOPPED, not idle.
//
// All or nothing, per stretch. Six minutes idle is six minutes idle — NOT one
// minute idle and five of running. That was stated explicitly when the rule was
// given, and it is the reason the span is backdated to where the idle actually
// began rather than opened at the moment the threshold is crossed.
//
// FORWARD ONLY, deliberately. The rule is applied where spans are WRITTEN, not
// where they are read, so every figure already recorded — yesterday's cards,
// last month's reports, the sheets people have signed — keeps the number it had.
// Raising the threshold later changes what gets written from then on and
// rewrites nothing either. Reading the rule instead would have been less code
// and would have silently restated history.
//
// Nothing here suppresses the downtime-reason popup: it already waits for
// `downtimeAsk.askAfterMin` (10 minutes by default), which a held stretch never
// reaches. One rule, one place.
import { AppConfig } from '../models/AppConfig.js';
import { normRef } from './machineRef.js';

/** What the sweep sees. Mirrors downtime.service's State without importing it
 *  (that module imports this one). */
export type SweepState = 'idle' | 'stopped' | 'offline' | 'up';

export interface ShortIdleConfig {
  /** Idle shorter than this is running. 0 = rule off. */
  minutes: number;
  /** Code families it applies to — the code with its trailing number stripped,
   *  so CUTTINGMACHINE05—08 are one entry and a PC09 added next year is covered
   *  without anybody editing this. Empty = nobody. */
  families: string[];
}

// Pipe cutting only, 5 minutes — exactly what was asked for. Every other
// section keeps counting idle the way it always has.
export const DEFAULT_SHORT_IDLE: ShortIdleConfig = { minutes: 5, families: ['CUTTINGMACHINE'] };

/** The family a code belongs to: punctuation and case dropped, trailing number
 *  stripped. Mirrors the client's lib/machineOrder groupOf stem — the two have
 *  to agree or Settings would offer a section the sweep cannot match. */
export const familyStem = (ref: string): string => normRef(ref).replace(/\d+$/, '');

/** Is the rule switched on for this machine? */
export const appliesTo = (cfg: ShortIdleConfig, ref: string): boolean =>
  cfg.minutes > 0 && cfg.families.includes(familyStem(ref));

/** Validate + normalize a stored or admin-submitted config. Returns the clean
 *  config, or a human-readable error string. */
export function normalizeShortIdle(raw: unknown): ShortIdleConfig | string {
  if (raw == null) return { ...DEFAULT_SHORT_IDLE, families: [...DEFAULT_SHORT_IDLE.families] };
  if (typeof raw !== 'object') return 'short-idle settings must be an object';
  const r = raw as Record<string, unknown>;

  // 0 is a real choice — "count every idle, however short", which is what every
  // section outside the list does anyway.
  const minutes = Math.round(Number(r.minutes));
  if (!Number.isFinite(minutes) || minutes < 0 || minutes > 60) {
    return 'short idle must be 0 (off) or 1—60 minutes';
  }

  let families: string[] = [];
  if (r.families != null) {
    if (!Array.isArray(r.families)) return 'sections must be a list';
    for (const x of r.families as unknown[]) {
      const stem = familyStem(String(x ?? ''));
      if (!stem) continue;
      if (!families.includes(stem)) families.push(stem);
    }
    if (families.length > 40) return 'at most 40 sections';
  } else {
    families = [...DEFAULT_SHORT_IDLE.families];
  }

  return { minutes, families };
}

// ── the hold ─────────────────────────────────────────────────────
// Pure, and driven by a Map the caller owns, so the whole rule can be exercised
// without a database — see shortIdle.check.ts. The sweep keeps one Map for the
// life of the process; a restart simply starts every machine's clock again,
// which costs at most one threshold of idle on one machine and never invents
// any.

/** What the sweep should record for this machine on this tick.
 *
 *  `since` is set ONLY on the tick a held stretch crosses the threshold and on
 *  every tick after it, and it is where the idle actually began — the caller
 *  backdates the span to it so the whole stretch counts, not the overflow. */
export function holdShortIdle(
  pending: Map<string, number>,
  ref: string,
  state: SweepState,
  nowMs: number,
  thresholdMs: number,
): { state: SweepState; since: number | null } {
  // Not idle, or the rule is off here: nothing to hold, and any clock running
  // for this machine is stale. Note that a stretch broken by OFFLINE is not one
  // stretch — the machine stopped being heard from, which is its own answer.
  if (state !== 'idle' || thresholdMs <= 0) {
    pending.delete(ref);
    return { state, since: null };
  }

  const began = pending.get(ref);
  if (began == null) {
    pending.set(ref, nowMs);
    // A threshold this machine has already outlasted cannot exist on the first
    // tick, so the first tick of an idle stretch is always held.
    return { state: 'up', since: null };
  }

  // Kept after it opens, not cleared: later ticks must keep answering "idle,
  // since the same moment", or the sweep would close and reopen the span every
  // 30 seconds.
  if (nowMs - began >= thresholdMs) return { state: 'idle', since: began };
  return { state: 'up', since: null };
}

// ── cached read ───────────────────────────────────────────────
// The sweep runs every 30s over every machine; this must not be a lookup per
// machine per tick. Never throws: a config hiccup reads as the defaults.
const CACHE_MS = 30_000;
let cache: { at: number; cfg: ShortIdleConfig } | null = null;

export function invalidateShortIdleCache(): void { cache = null; }

export async function getShortIdleConfig(): Promise<ShortIdleConfig> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.cfg;
  let cfg = DEFAULT_SHORT_IDLE;
  try {
    const doc = await AppConfig.findOne({ key: 'global' }).select({ shortIdle: 1 }).lean();
    const norm = normalizeShortIdle(doc?.shortIdle);
    if (typeof norm !== 'string') cfg = norm;
  } catch { /* keep the defaults */ }
  cache = { at: Date.now(), cfg };
  return cfg;
}
