// client/src/lib/settings.check.ts — npx tsx src/lib/settings.check.ts
// The dashboard opens on the shift that is on the floor, so "which shift is
// running" has to be right at every hour of the clock — including the night
// shift, whose window belongs to the day it clocked IN on.
import { currentShift, shiftWindowOn, momentInShift, hoursInShift, type ShiftTiming } from './settings.js';

const SHIFTS: ShiftTiming[] = [
  { name: 'Shift A', start: '07:00', end: '15:00' },
  { name: 'Shift B', start: '15:00', end: '23:00' },
  { name: 'Shift C', start: '23:00', end: '07:00' },
];

const eq = (a: unknown, b: unknown, m: string): void => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${m}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
};
const at = (h: number, m = 0): Date => new Date(2026, 7, 31, h, m, 0, 0);
const shiftAt = (h: number, m = 0): string => currentShift(SHIFTS, at(h, m))?.name ?? '—';

// ── every hour of the clock lands in exactly one shift ───────────────────────
for (const h of [0, 1, 3, 6]) eq(shiftAt(h), 'Shift C', `${h}:00 is the night shift`);
for (const h of [7, 11, 14]) eq(shiftAt(h), 'Shift A', `${h}:00 is the morning shift`);
for (const h of [15, 19, 22]) eq(shiftAt(h), 'Shift B', `${h}:00 is the afternoon shift`);
eq(shiftAt(23), 'Shift C', '23:00 starts the night shift');

// ── a shift owns its own start minute, not the previous shift's end ──────────
eq(shiftAt(15, 0), 'Shift B', '15:00 exactly belongs to the shift starting');
eq(shiftAt(14, 59), 'Shift A', '14:59 still belongs to the shift ending');
eq(shiftAt(6, 59), 'Shift C', '06:59 is still the night shift');
eq(shiftAt(7, 0), 'Shift A', '07:00 hands over to the morning');

// ── never guess ──────────────────────────────────────────────────────────────
eq(currentShift([], at(10)), null, 'no shifts configured → no default');
eq(currentShift([{ name: 'Day', start: '09:00', end: '17:00' }], at(3)), null,
  'a gap in the schedule defaults to nothing rather than the wrong shift');

// ── the night shift really does span midnight ────────────────────────────────
const w = shiftWindowOn(SHIFTS[2], new Date(2026, 7, 30));
eq([w.from.getDate(), w.to.getDate()], [30, 31], 'the night window runs into the next day');

// ── clock times typed for a shift ────────────────────────────────────────────
const when = (d: Date | null): string => (d ? `${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '—');
const [a30, c30] = [SHIFTS[0], SHIFTS[2]].map((s) => shiftWindowOn(s, new Date(2026, 7, 30)));
eq(when(momentInShift(a30, '10:00')), '30 10:00', 'ten in the morning shift');
eq([when(momentInShift(a30, '07:00')), when(momentInShift(a30, '15:00', true))], ['30 07:00', '30 15:00'], 'from the minute it opens to the minute it closes');
eq([when(momentInShift(c30, '23:30')), when(momentInShift(c30, '02:00')), when(momentInShift(c30, '07:00', true))], ['30 23:30', '31 02:00', '31 07:00'], 'the small hours of the night shift are the next day\'s');
eq(momentInShift(a30, '06:30')! > a30.to, true, 'half past six is not in the morning shift: past its end, for the form to refuse');
eq(when(momentInShift(a30, '')), '—', 'nothing until it is typed');
const round = shiftWindowOn({ name: 'General', start: '07:00', end: '07:00' }, new Date(2026, 7, 30));
eq([when(momentInShift(round, '07:00')), when(momentInShift(round, '07:00', true))], ['30 07:00', '31 07:00'], 'a shift round the clock starts and ends at the same time of day');

// …and lines typed one under the other, an end left alone running up to the next.
const hours = (win: { from: Date }, until: Date, ...lines: [string, string | null][]): string =>
  hoursInShift(win, until, lines.map(([from, to]) => ({ from, to }))).map((h) => `${when(h.from)}–${when(h.to)}`).join(' | ');
eq(hours(a30, a30.to, ['07:00', null]), '30 07:00–30 15:00', 'one product: the whole shift');
eq(hours(a30, a30.to, ['07:00', null], ['11:00', null]), '30 07:00–30 11:00 | 30 11:00–30 15:00', 'changed over at eleven: typed once, it ends the one before');
eq(hours(a30, a30.to, ['11:00', null], ['07:00', null]), '30 11:00–30 15:00 | 30 07:00–30 11:00', 'in whichever order they are typed');
eq(hours(a30, a30.to, ['07:00', '10:30'], ['11:00', null]), '30 07:00–30 10:30 | 30 11:00–30 15:00', 'an end that is typed stays as typed');
eq(hours(a30, a30.to, ['07:00', null], ['', null]), '30 07:00–30 15:00 | —–30 15:00', 'a start still to be typed cuts nothing');
eq(hours(a30, a30.to, ['07:00', null], ['01:00', null]), '30 07:00–30 15:00 | 31 01:00–30 15:00', 'nor does "1" on the way to "11:00"');
eq(hours(c30, c30.to, ['23:00', null], ['02:15', null]), '30 23:00–31 02:15 | 31 02:15–31 07:00', 'across midnight');
eq(hours(a30, new Date(2026, 7, 30, 11, 42), ['07:00', null]), '30 07:00–30 11:42', 'a shift still on: up to now');

// ── a single round-the-clock shift covers everything ─────────────────────────
const allDay: ShiftTiming[] = [{ name: 'General', start: '00:00', end: '00:00' }];
eq(currentShift(allDay, at(13))?.name, 'General', 'a 24h shift covers midday');
eq(currentShift(allDay, at(2))?.name, 'General', 'and the small hours');

console.log('settings: all checks passed');
