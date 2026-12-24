// client/src/lib/targets.check.ts — run: npx tsx client/src/lib/targets.check.ts
import { assignedMs, netAssignedMs, windowNetMs, breakOverlapMs, targetUnits, achievementPct, pctOfTarget, typedScore, fmtTarget, fmtRate, wholeDiff, fmtProcessing, hourlyRate, minPerPcToSec, secToMinPerPc, fmtMinPerPc } from './targets.js';

const eq = (a: unknown, b: unknown, m: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};
const close = (a: number, b: number, m: string): void => {
  if (Math.abs(a - b) > 1e-9) throw new Error(`${m}: ${a} != ${b}`);
};

const T0 = Date.parse('2026-08-26T07:00:00Z');
const HOUR = 3_600_000;
const asg = (from: number, to: number | null, sec = 180) => ({
  effectiveFrom: new Date(from), effectiveTo: to == null ? null : new Date(to), snapshot: { processingSec: sec },
});

// The brief's own example: 3 min/unit → 20/hr, 160 per 8h shift.
close(targetUnits(180, HOUR), 20, '3 min → 20/hr');
close(targetUnits(180, 8 * HOUR), 160, '3 min → 160/shift');
close(hourlyRate(180), 20, 'hourlyRate agrees');

// 60/7 stays EXACT — never floored to 8 or ceiled to 9.
close(targetUnits(7 * 60, HOUR), 60 / 7, '60/7 exact');
eq(fmtTarget(60 / 7), '8', '60/7 shows 8 — a part-made piece is not a piece');
eq(fmtTarget(749.7), '749', 'a board target reads whole');
eq(fmtTarget(115.3), '115', 'and so does a per-machine target');
// A fraction of a piece is not a piece, and it is not zero either. One minute
// into a shift every card read "0 / 0.41 pcs · 0.41 behind"; both halves of
// that were noise.
eq(fmtTarget(0.25), '<1', 'a part-made piece reads as under one, not as 0.25');
eq(fmtTarget(0.62), '<1', 'and not as 0.62');
eq(fmtTarget(0.999), '<1', 'right up to the piece landing');
eq(fmtTarget(1), '1', 'a whole piece is a whole piece');

// Rates keep their resolution — 0.5/hr is a real rate (one piece every two
// hours) and must not collapse into the same "<1" as everything else slow.
eq(fmtRate(0.5), '0.5', 'a slow rate keeps its decimals');
eq(fmtRate(0.08), '0.08', 'and a very slow one keeps two');
eq(fmtRate(20), '20', 'a normal rate is whole');
eq(fmtRate(8.57), '8.6', 'a middling rate keeps one decimal');
eq(fmtRate(60 / 7), '8.6', '60/7 per hour reads 8.6, not 8.571428…');

// Ahead/behind counts WHOLE pieces: under one, a shift is on target.
eq(wholeDiff(-0.62), 0, '0.62 short is not being behind');
eq(wholeDiff(0.9), 0, 'nor is 0.9 ahead being ahead');
eq(wholeDiff(-2.7), -2, 'two and a bit behind is two behind — the third is on the machine');
eq(wholeDiff(3), 3, 'and whole numbers pass through');
eq(fmtTarget(0), '0', 'zero stays zero');
close(targetUnits(7 * 60, 8 * HOUR), 480 / 7, '8h at 60/7 = 68.57…, not 64 or 72');

// Overlap: assigned mid-window → partial target.
eq(assignedMs(asg(T0 + 37 * 60_000, null), T0, T0 + HOUR), 23 * 60_000, 'assigned at :37 → 23 min of the hour');
close(targetUnits(180, assignedMs(asg(T0 + 37 * 60_000, null), T0, T0 + HOUR)), 23 / 3, 'partial-hour target');

// Reassignment mid-hour: the two ranges split the hour exactly, nothing lost.
const mid = T0 + 30 * 60_000;
eq(assignedMs(asg(T0 - HOUR, mid), T0, T0 + HOUR) + assignedMs(asg(mid, null), T0, T0 + HOUR), HOUR, 'mid-hour split sums to the hour');

// No assignment overlap → zero, and achievement suppresses instead of exploding.
eq(assignedMs(asg(T0 + 2 * HOUR, null), T0, T0 + HOUR), 0, 'future assignment → 0');
eq(achievementPct(5, 180, 30_000), null, '30s assigned → suppressed, not 4000%');

// Achievement: the brief's 50% and 125% cases, exact and uncapped.
close(achievementPct(10, 180, HOUR) as number, 50, '10 of 20 → 50%');
close(achievementPct(25, 180, HOUR) as number, 125, '25 of 20 → 125% (uncapped)');

// Display helpers.
eq(fmtTarget(20), '20', 'whole targets stay whole');
eq(fmtProcessing(180), '3m', '180s → 3m');
eq(fmtProcessing(150), '2m 30s', '150s → 2m 30s');
eq(fmtProcessing(45), '45s', '45s → 45s');

// Breaks: 10:00-11:00 IST with a 10:15-10:30 tea break → 45 productive minutes.
const H10IST = Date.parse('2026-08-26T04:30:00Z');
const tea = [{ start: '10:15', end: '10:30' }];
eq(breakOverlapMs(H10IST, H10IST + HOUR, tea), 15 * 60_000, 'tea break measured');
eq(netAssignedMs(asg(H10IST - HOUR, null), H10IST, H10IST + HOUR, tea), 45 * 60_000, 'net assigned excludes the break');
close(targetUnits(180, netAssignedMs(asg(H10IST - HOUR, null), H10IST, H10IST + HOUR, tea)), 15, 'target over the break-hour is 15, not 20');
eq(netAssignedMs(asg(H10IST - HOUR, null), H10IST, H10IST + HOUR, []), HOUR, 'no breaks → net equals gross');

// A LONG window counts the break on every day it spans, not just the first few.
// The machine page hands windowNetMs whole weeks and months now; when this only
// looked at three days around the start, a month's target was inflated by ~27
// lunches and achievement read low for it.
const DAY = 24 * HOUR;
const lunch = [{ start: '13:00', end: '13:30' }];
const D0 = Date.parse('2026-08-01T00:00:00+05:30');      // IST midnight, day 1
eq(breakOverlapMs(D0, D0 + DAY, lunch), 30 * 60_000, 'one day → one lunch');
eq(breakOverlapMs(D0, D0 + 7 * DAY, lunch), 7 * 30 * 60_000, 'a week → seven lunches');
eq(breakOverlapMs(D0, D0 + 30 * DAY, lunch), 30 * 30 * 60_000, 'a month → thirty lunches');
// A break that wraps midnight is clipped to the window on BOTH sides: a whole
// day contains the tail of last night's break (00:00-01:00) and the head of
// tonight's (23:00-24:00) — two hours, from two different days' breaks.
const night = [{ start: '23:00', end: '01:00' }];
eq(breakOverlapMs(D0, D0 + DAY, night), 2 * 60 * 60_000, 'midnight-wrapping break clipped at both ends of the day');
eq(breakOverlapMs(D0 + 60 * 60_000, D0 + 23 * 60 * 60_000, night), 0, 'a window between two nights touches neither');

// Live-surface window target: the window itself, whenever the assignment began.
eq(windowNetMs(H10IST, H10IST + HOUR, []), HOUR, 'past 1-hour window → the full hour');
close(targetUnits(180, windowNetMs(H10IST, H10IST + HOUR, [])), 20, '1-hour filter at 3 min/unit → target 20');
eq(windowNetMs(H10IST, H10IST + HOUR, tea), 45 * 60_000, 'window target excludes breaks too');
close(targetUnits(180, windowNetMs(H10IST, H10IST + 8 * HOUR, [])), 160, '8-hour filter → 160');

// min/pc conversions — decimals allowed, floor at one second.
eq(minPerPcToSec('3'), 180, '3 min/pc → 180s');
eq(minPerPcToSec('2.5'), 150, '2.5 min/pc → 150s');
eq(minPerPcToSec(''), null, 'blank → no stage');
eq(minPerPcToSec('0'), null, 'zero is not a rate');
eq(secToMinPerPc(150), '2.5', '150s prints 2.5');
eq(fmtMinPerPc(180), '3m', '180s prints 3m');

// Whole pieces due: the sixth of 5.67 is still on the machine.
eq([pctOfTarget(5, 5.67), pctOfTarget(30, 34.29), pctOfTarget(1, 0.9)], [100, 88, null], 'made against the whole pieces due, and nothing before one is');

// A machine entered by hand: its dias together, each against its own typed hours.
const ran = (dia: string, processingSec: number, pieces: number, target: number, stage = 'Cutting') => ({ dia, dims: '', stage, processingSec, from: '', to: '', pieces, target });
eq(typedScore([]), null, 'nothing typed with a product: no target');
eq(typedScore([ran('232 mm', 420, 60, 64.3)]), { dias: ['232 mm'], dia: '232 mm', stage: 'Cutting', sec: 420, pieces: 60, target: 64.3 }, 'one dia keeps its cycle time');
const two = typedScore([ran('232 mm', 420, 34, 38), ran('273 mm', 540, 15, 20)]);
eq([two?.dia, two?.stage, two?.sec, two?.pieces, two?.target], ['232 mm + 273 mm', 'Cutting', null, 49, 58], 'two dias add up, and have no one cycle time');

console.log('targets: all checks passed');
