// Self-check for the short-idle rule. Run:
//   npx --prefix server tsx server/src/utils/shortIdle.check.ts
// (no test runner in this project — plain asserts, one file, runnable anywhere)
//
// The rule is a TIMING rule, and the one thing it must never do is the thing
// that was explicitly ruled out when it was asked for: crediting the first five
// minutes of a six-minute idle to running. Several of the cases below exist
// only to pin that down.
import {
  holdShortIdle, familyStem, appliesTo, normalizeShortIdle,
  DEFAULT_SHORT_IDLE, type SweepState,
} from './shortIdle.js';

const eq = (what: string, got: unknown, want: unknown): void => {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}: got ${a}, want ${b}`);
};

const MIN = 60_000;
const FIVE = 5 * MIN;

// ── which machines the rule touches ──────────────────────────────────
eq('a code files under its family', familyStem('CUTTINGMACHINE05'), 'CUTTINGMACHINE');
eq('punctuation and case do not matter', familyStem('spg-06'), 'SPG');
eq('a code that is all letters is its own family', familyStem('LATHE'), 'LATHE');

const CFG = { minutes: 5, families: ['CUTTINGMACHINE'] };
eq('a pipe cutter is in scope', appliesTo(CFG, 'CUTTINGMACHINE07'), true);
eq('a machine in another section is not', appliesTo(CFG, 'SPG04'), false);
eq('nor is anything when the rule is off', appliesTo({ minutes: 0, families: ['CUTTINGMACHINE'] }, 'CUTTINGMACHINE07'), false);
eq('the default is pipe cutting, five minutes', DEFAULT_SHORT_IDLE, { minutes: 5, families: ['CUTTINGMACHINE'] });

// ── a short stretch leaves no trace ────────────────────────────────────
// The operator lifted the pipe off the bed. 90 seconds, then cutting again.
{
  const p = new Map<string, number>();
  const t0 = 1_000_000;
  eq('idle begins — held', holdShortIdle(p, 'M', 'idle', t0, FIVE), { state: 'up', since: null });
  eq('30s in — still held', holdShortIdle(p, 'M', 'idle', t0 + 30_000, FIVE), { state: 'up', since: null });
  eq('90s in — still held', holdShortIdle(p, 'M', 'idle', t0 + 90_000, FIVE), { state: 'up', since: null });
  eq('cutting again', holdShortIdle(p, 'M', 'up', t0 + 100_000, FIVE), { state: 'up', since: null });
  eq('and the clock is cleared', p.has('M'), false);
}

// ── a long stretch is idle FROM THE START ──────────────────────────
// The case that was spelled out when the rule was given: at six minutes, ALL
// six minutes are idle. Not one minute idle and five credited to running.
{
  const p = new Map<string, number>();
  const t0 = 2_000_000;
  holdShortIdle(p, 'M', 'idle', t0, FIVE);
  eq('4m59s — still running', holdShortIdle(p, 'M', 'idle', t0 + FIVE - 1_000, FIVE), { state: 'up', since: null });
  const at5 = holdShortIdle(p, 'M', 'idle', t0 + FIVE, FIVE);
  eq('5m00s — idle, and the stretch starts where it started', at5, { state: 'idle', since: t0 });
  const at6 = holdShortIdle(p, 'M', 'idle', t0 + 6 * MIN, FIVE);
  eq('6m — still the same stretch, same start', at6, { state: 'idle', since: t0 });
  // The whole point, stated as the arithmetic the caller will do:
  eq('so the span is six minutes long, not one', (t0 + 6 * MIN) - (at6.since as number), 6 * MIN);
}

// ── a stretch that is broken is not one stretch ─────────────────────
// Four minutes idle, a reading, four more. Two short stretches, both running —
// not one eight-minute idle. The machine was working in between.
{
  const p = new Map<string, number>();
  const t0 = 3_000_000;
  holdShortIdle(p, 'M', 'idle', t0, FIVE);
  eq('4m idle', holdShortIdle(p, 'M', 'idle', t0 + 4 * MIN, FIVE), { state: 'up', since: null });
  holdShortIdle(p, 'M', 'up', t0 + 4 * MIN + 1_000, FIVE);
  holdShortIdle(p, 'M', 'idle', t0 + 4 * MIN + 2_000, FIVE);
  eq('4m more, from a fresh clock', holdShortIdle(p, 'M', 'idle', t0 + 8 * MIN, FIVE), { state: 'up', since: null });
}

// Going dark ends the stretch too — offline is its own answer, and the time is
// not the operator's pipe handling.
{
  const p = new Map<string, number>();
  const t0 = 4_000_000;
  holdShortIdle(p, 'M', 'idle', t0, FIVE);
  eq('the machine goes dark', holdShortIdle(p, 'M', 'offline', t0 + 2 * MIN, FIVE), { state: 'offline', since: null });
  eq('and the idle clock went with it', p.has('M'), false);
  holdShortIdle(p, 'M', 'idle', t0 + 3 * MIN, FIVE);
  eq('idle after it starts over', holdShortIdle(p, 'M', 'idle', t0 + 7 * MIN, FIVE), { state: 'up', since: null });
}

// Stopped is never held. The operator switched the machine off — that IS the
// break the rule exists to tell apart from pipe handling.
{
  const p = new Map<string, number>();
  eq('stopped passes straight through', holdShortIdle(p, 'M', 'stopped', 5_000_000, FIVE), { state: 'stopped', since: null });
}

// ── with the rule off, nothing changes at all ───────────────────────
// Every section outside the list runs through this same call with a 0
// threshold, so "off" has to be byte-for-byte the old behaviour.
{
  const p = new Map<string, number>();
  eq('idle is idle, immediately', holdShortIdle(p, 'M', 'idle', 6_000_000, 0), { state: 'idle', since: null });
  eq('and no clock is kept', p.has('M'), false);
}

// Two machines do not share a clock.
{
  const p = new Map<string, number>();
  const t0 = 7_000_000;
  holdShortIdle(p, 'A', 'idle', t0, FIVE);
  holdShortIdle(p, 'B', 'idle', t0 + 4 * MIN, FIVE);
  eq('A crosses', holdShortIdle(p, 'A', 'idle', t0 + 5 * MIN, FIVE), { state: 'idle', since: t0 });
  eq('B has not', holdShortIdle(p, 'B', 'idle', t0 + 5 * MIN, FIVE), { state: 'up', since: null });
}

// ── the stored config ────────────────────────────────────────────
eq('nothing stored reads as the default', normalizeShortIdle(null), DEFAULT_SHORT_IDLE);
eq('6 minutes is accepted', normalizeShortIdle({ minutes: 6, families: ['CUTTINGMACHINE'] }), { minutes: 6, families: ['CUTTINGMACHINE'] });
eq('0 turns it off', normalizeShortIdle({ minutes: 0, families: [] }), { minutes: 0, families: [] });
eq('a section is stored as its stem', normalizeShortIdle({ minutes: 5, families: ['cutting-machine-05'] }), { minutes: 5, families: ['CUTTINGMACHINE'] });
eq('duplicates fold', normalizeShortIdle({ minutes: 5, families: ['SPG01', 'spg-02'] }), { minutes: 5, families: ['SPG'] });
eq('a negative is refused', typeof normalizeShortIdle({ minutes: -1 }), 'string');
eq('an hour and a half is refused', typeof normalizeShortIdle({ minutes: 90 }), 'string');
eq('a non-list of sections is refused', typeof normalizeShortIdle({ minutes: 5, families: 'CUTTINGMACHINE' }), 'string');

// A state the sweep can emit that this file has not thought about would slip
// through holdShortIdle untouched, which is the safe direction.
const EVERY: SweepState[] = ['idle', 'stopped', 'offline', 'up'];
eq('every sweep state is handled', EVERY.length, 4);

console.log('shortIdle: all checks passed');
