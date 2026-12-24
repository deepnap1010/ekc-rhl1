// client/src/components/ProductionVsTarget.tsx
// The production-vs-target board (teammate-built UI, running on this app's
// assignment engine). Two shapes, one dataset:
//
//  ADMIN — one card per production GROUP (Cutting, SPG…): target attainment,
//  dia(s) being made, produced vs target bar, and one status dot per machine
//  (green running · yellow idle · red stopped · grey no signal). Clicking a
//  group opens its machines — each with its attainment donut, produced/target,
//  and its OWN runtime / idle / stopped / downtime split. Clicking a machine
//  opens the full operator-style board.
//
//  OPERATOR (a user with assigned machines) — a rich per-machine board: the big
//  "X of Y produced" donut, dia + stage + rate strip, inline hour-by-hour bars
//  with the target/hr line, performance & availability, and the machine's own
//  downtime split. The server scopes the data, so operators only ever see
//  their machines.
//
//  A machine entered BY HAND (no collector on it) has pieces and a shift: its
//  card and its board show those two, with the button that types them in —
//  never a runtime, idle, availability or hourly figure, because nothing on the
//  machine could have measured one. Its target is of the hours somebody typed,
//  at the cycle time of the dia typed with them; on pipe cutting its stops are
//  typed on the same form, and shown as its downtime.
//
// Rates come from each machine's CURRENT assignment snapshot (frozen at
// assignment time — see server/models/MachineAssignment), targets are the
// DIA's rate over the whole measured window net of planned breaks, and the
// hourly bars ride the same confirmed-counter-step engine as every report.
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueries, keepPreviousData } from '@tanstack/react-query';
import { Target, Ruler, ArrowUpRight, ArrowLeft, CheckCircle2, AlertTriangle, CircleSlash, Boxes, Flame } from 'lucide-react';
import { Donut } from './charts';
import { StatusPill, TimeStat } from './ui';
import { AddProductionButton, ManualProductionModal, ManualShifts, ManualStops, ShiftTimes, useCanAddProduction } from './machine/ManualMachine';
import { machineApi, productionApi } from '../api/endpoints';
import { useAppConfig } from '../hooks/useAppConfig';
import { useAuthStore } from '../store/auth';
import { windowNetMs, targetUnits, typedScore, fmtTarget, fmtProcessing, hourlyRate, secToMinPerPc } from '../lib/targets';
import { flowCompare, groupMachines, orderCards, type OrderPrefs } from '../lib/machineOrder';
import { useMachineGroups, useMachineOrder } from '../hooks/useMachineGroups';
import { isFurnaceRef } from '../lib/temperature';
import { useMachineName, useMachineTitle } from '../lib/machineName';
import { resolveRange, shiftDayOn, windowIsLive, type DatePreset } from '../store/filters';
import { fmtNum, fmtDuration, statusStyle } from '../lib/format';
import type { MachineActivityRow, MachineAssignment } from '../types/api';

const TEAL = '#0D9488', AMBER = '#D97706', RED = '#DC2626', SLATE = '#94A3B8', TRACK = '#E2E8F0';

/** An activity row whose pill may have been swapped to the machine's current
 *  state on a live window; windowStatus keeps the window's dominant word for
 *  the pill's hover. Local — it is not on the wire. */
type BoardRow = MachineActivityRow & { windowStatus?: string };

const pillTitle = (r: BoardRow): string | undefined =>
  r.windowStatus ? `right now — most of this window: ${r.windowStatus}` : undefined;

interface Props {
  rows: MachineActivityRow[];
  /** CURRENT status per machine code (upper-cased), tick-aware, from the page.
   *  On a window that includes now, the board's pills show these words. */
  statusNow?: Map<string, string>;
  windowMs: number;      // elapsed window (server clips `to` to now)
  windowLabel: string;
  from?: string;
  to?: string;
  /** The PAGE filter's preset. The board's own per-shift window lands on the
   *  day this names, so "Shift A" here means the same Shift A the panels
   *  around it are showing. */
  pagePreset?: DatePreset;
  /** Fires with true while ONE machine's full board is on screen — the page
   *  hides its fleet-wide panels then, so a fleet donut cannot sit under a
   *  single machine's numbers looking like part of them. */
  onMachineOpen?: (open: boolean, code?: string | null) => void;
}

interface TargetRow {
  row: MachineActivityRow;
  stage: string;         // the assignment's stage name
  dia: string;           // targets exist only for machines with a dia assigned
  processingSec: number; // FROZEN on the assignment snapshot; 0 = entered by hand, two dias at two rates
  target: number;        // exact — for timing only; everything scored uses `due`
  // Whole pieces due: what the machine could have FINISHED by now (5.67 → 5,
  // the 6th still on the machine). Every figure on this board — the ring, the
  // %, ahead/behind, the group and header totals — scores against it, so
  // "5 of 5" reads 100% and on target, never 87% beside it.
  due: number;
  actual: number;
  diff: number;          // actual - due, whole pieces: negative = behind
  // Live window, no whole piece due yet: when the first one falls due.
  firstDueAt: number | null;
}

interface GroupTargets {
  key: string;
  label: string;
  targets: TargetRow[];
  // Machines of this family the board cannot measure — no counter, or no dia.
  // They are NOT failing; they are unmeasurable, and the two must never be
  // rendered as the same thing. They stay out of the attainment arithmetic and
  // in everything that counts machines.
  unmeasured: UnmeasuredRow[];
  // Every machine of the group, scored or not, in the group's ORDER — the one
  // list the opened group, its dots and its attention line draw from. The two
  // lists above are for arithmetic; drawing them one after the other put the
  // one CNC with a dia at the head of the row whatever the admin had pinned.
  slots: GroupSlot[];
}
interface UnmeasuredRow {
  row: MachineActivityRow; reason: string;
  // Its dia, when it has one: a machine waiting for its pieces is not a machine
  // waiting for a dia, and must not be told to set what is already set.
  spec?: Pick<TargetRow, 'dia' | 'stage' | 'processingSec'>;
}
// One machine of a group as the opened group draws it: scored or not, in the
// group's own order.
type GroupSlot = { kind: 'scored'; t: TargetRow } | { kind: 'unmeasured'; u: UnmeasuredRow };
const slotRow = (s: GroupSlot): MachineActivityRow => (s.kind === 'scored' ? s.t.row : s.u.row);
// A family of one that an operator reads as a machine, not as a group.
const isLone = (g: GroupTargets): boolean => g.slots.length === 1 && (g.targets.length === 1 || !!slotRow(g.slots[0]).manual);
// One card of the board, either kind, placed by the admin's pinned sequence.
// A heat card carries its group's own key, so the one list in Settings → Order
// places both: "Quenching Furnace" is one card to the admin, whichever shape
// the board draws it in.
type BoardCard = { kind: 'group'; key: string; g: GroupTargets } | { kind: 'heat'; key: string; g: HeatGroup };
function boardCards(groups: GroupTargets[], heat: HeatGroup[], order: OrderPrefs | null): BoardCard[] {
  return orderCards<BoardCard>([
    ...groups.map((g): BoardCard => ({ kind: 'group', key: g.key, g })),
    ...heat.map((g): BoardCard => ({ kind: 'heat', key: g.key.replace(/^heat:/, ''), g })),
  ], order);
}

// Attainment (actual/target) drives every color on the board:
// below 50% red · 50–90% orange · above 90% green.
const attainColor = (pct: number): string => (pct > 0.9 ? TEAL : pct >= 0.5 ? AMBER : RED);
// Rates on this page are whole pieces an hour — "17/hr", not "16.7/hr" — read
// across a floor. What a machine DID rounds to the nearest piece, the closest
// whole number to the truth; what it is HELD to stays fmtTarget's whole pieces
// it can finish (3.33 → 3), as the header and the hourly chart print it.
// Under one an hour is "<1", the way a target under one piece is.
const wholeRate = (r: number): string => (r <= 0 ? '0' : r < 1 ? '<1' : String(Math.round(r)));
const pad2 = (n: number): string => String(n).padStart(2, '0');
const BY_HAND = 'Entered by hand — no collector measures this machine';
/** "/ 48 pcs · 28 behind" — made, against the whole pieces due by now. */
const againstDue = (t: TargetRow): string => (t.due === 0
  ? `made · ${t.firstDueAt ? `target from ${clockHM(t.firstDueAt)}` : 'under 1 piece due'}`
  : `/ ${fmtNum(t.due)} pcs · ${t.diff === 0 ? 'on target' : t.diff > 0 ? `${t.diff} ahead` : `${-t.diff} behind`}`);
/** A machine's ring: made against the whole pieces due — or, before one is
 *  due, just whether anything has been made yet. */
const ringOf = (t: { actual: number; due: number }, color: string): { label: string; value: number; color: string }[] => (t.due === 0
  ? [t.actual > 0 ? { label: 'Produced', value: 1, color } : { label: 'Remaining', value: 1, color: TRACK }]
  : [{ label: 'Produced', value: Math.min(t.actual, t.due), color }, { label: 'Remaining', value: Math.max(t.due - t.actual, 0), color: TRACK }]);
/** "15:18" — the plant's own 24-hour clock, as the shifts are written. */
const clockHM = (ms: number): string => { const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const dotColor = (status: string): string =>
  status === 'running' ? TEAL : status === 'idle' ? AMBER : status === 'stopped' ? RED : SLATE;

// The panel's own window filter — independent of the page filter, present on
// admin and operator boards alike.
type WinMode = '' | 'hour' | 'shift' | 'today' | 'yesterday';
const hourLabel = (h: number): string => `${String(h % 24).padStart(2, '0')}:00`;

export default function ProductionVsTarget({ rows, windowMs, windowLabel, from, to, statusNow, pagePreset, onMachineOpen }: Props): JSX.Element | null {
  const { shifts, breaks } = useAppConfig();
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const user = useAuthStore((st) => st.user);
  const can = useAuthStore((st) => st.can);
  const isOperator = (user?.assignedMachines?.length ?? 0) > 0;

  const { data: asgRows } = useQuery({
    queryKey: ['assignments', 'current'],
    queryFn: () => productionApi.currentAssignments().then((r) => r.data),
    enabled: can('production', 'view'),
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const asgBy = useMemo(() => {
    const m = new Map<string, MachineAssignment>();
    (asgRows || []).forEach((r) => m.set(r.machineRef.toUpperCase(), r));
    return m;
  }, [asgRows]);

  // The modal follows the LIVE row: only the code is stored, and the current
  // TargetRow is looked up each render — so its figures keep moving with the
  // board instead of freezing at open-time.
  const [openForCode, setOpenForCode] = useState<string | null>(null);
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  // The entry form for a hand-entered machine. Held here, not in its card: a
  // dialog's clicks travel up the component tree, and one rendered inside a
  // clickable card would open the machine behind it.
  const [entry, setEntry] = useState<{ code: string; from?: string; to?: string } | null>(null);
  const canAdd = useCanAddProduction();

  // The groups an admin made. null while the server has not answered, which
  // groupMachines reads as "none" — so the board renders its derived families
  // first and settles onto the saved ones, rather than flashing empty.
  const savedGroups = useMachineGroups();
  // …and the order they asked for the cards and machines to sit in. Same
  // null-until-answered contract: the board draws in flow order, then settles.
  const order = useMachineOrder();
  const canEditGroups = can('machines', 'admin');

  // ── Window filter: page window (default) · per hour · per shift · today · yesterday
  const [mode, setMode] = useState<WinMode>('');
  const [shiftName, setShiftName] = useState('');
  const nowHour = new Date().getHours();
  const [hFrom, setHFrom] = useState(nowHour);      // per-hour: from which hour…
  const [hTo, setHTo] = useState(nowHour + 1);      // …to which hour (today)

  // The DAY a per-shift selection here lands on. The PAGE filter owns it: with
  // the page on Yesterday, "Shift A" on this board means yesterday's Shift A.
  // It was hardcoded to today, so a board under a Yesterday page quietly
  // answered for a different day than everything around it — PC08 read 6 pcs
  // beside a production-history popup listing 10, and the only hint was this
  // panel's own subtitle. A multi-day page window (This Week, This Month) has
  // no single day a shift could mean, so those keep the running one, and the
  // subtitle keeps saying which day it is either way.
  const shiftDay: 'today' | 'yesterday' = pagePreset === 'yesterday' ? 'yesterday' : 'today';
  const shiftDayLabel = shiftDay === 'yesterday' ? 'Yesterday' : 'Today';

  // "Today" must keep counting: without a clock input the memo below would
  // freeze the window at selection time and the 30s poll would re-read the
  // same stale range forever. A minute-stamp recomputes it (and rolls the
  // per-hour slice over midnight) while keeping query keys minute-stable.
  const [minuteStamp, setMinuteStamp] = useState(() => Math.floor(Date.now() / 60_000));
  useEffect(() => {
    const t = setInterval(() => setMinuteStamp(Math.floor(Date.now() / 60_000)), 30_000);
    return () => clearInterval(t);
  }, []);

  const ownRange = useMemo(() => {
    void minuteStamp;   // clock input — see above
    if (!mode) return null;
    if (mode === 'today' || mode === 'yesterday') {
      return resolveRange({ preset: mode, shiftName: '', customFrom: '', customTo: '' }, shifts);
    }
    if (mode === 'shift') {
      if (!shiftName) return null;
      return resolveRange({ preset: shiftDay, shiftName, customFrom: '', customTo: '' }, shifts);
    }
    // Per hour — a chosen slice of today; 24 means midnight at the end of it.
    if (hTo <= hFrom) return null;
    const base = new Date(); base.setHours(0, 0, 0, 0);
    return { from: new Date(base.getTime() + hFrom * 3600_000), to: new Date(base.getTime() + hTo * 3600_000) };
  }, [mode, shiftName, shiftDay, hFrom, hTo, shifts, minuteStamp]);

  const fromISO = ownRange?.from.toISOString();
  const toISO = ownRange?.to.toISOString();
  const { data: ownData, isFetching: ownFetching } = useQuery({
    // Same key shape as the page's activity query — matching windows share one response.
    queryKey: ['activity', fromISO, toISO],
    queryFn: () => machineApi.activity({ from: fromISO as string, to: toISO as string }),
    enabled: !!mode && !!fromISO && !!toISO,
    refetchInterval: 30_000,
    placeholderData: keepPreviousData,
  });
  // Only trust a response that covers THIS override's window (same guard as the groups).
  const own = mode && ownData?.meta?.from === fromISO ? ownData : undefined;
  const members = useMemo(() => new Set(rows.map((r) => r.code)), [rows]);
  const effRows = own ? own.data.filter((r) => members.has(r.code)) : rows;
  const effWindowMs = own ? Math.max(own.meta?.windowMs ?? 0, 0) : windowMs;
  const effFrom = own ? fromISO : from;
  const effTo = own ? toISO : to;
  const effLabel = mode === 'hour' ? `${hourLabel(hFrom)} → ${hourLabel(hTo)} · Today`
    : mode === 'shift' ? (shiftName ? `${shiftName} · ${shiftDayLabel}` : 'Pick a shift')
    : mode === 'today' ? 'Today'
    : mode === 'yesterday' ? 'Yesterday'
    : windowLabel;

  // On a LIVE window the pill answers "what is this machine doing NOW" — the
  // same word, from the same helper, as the Machines page — because a pill
  // beside a running machine reads as its current state, and "Offline" there
  // is a false sentence however honestly the window arithmetic voted for it
  // (BOTTOMMILLING03: dark 07:14→11:30, running since, dominant = offline).
  // The dominant word survives on the pill's hover; every duration, target and
  // availability figure still reads the untouched row. Historical windows keep
  // the dominant word everywhere — "Yesterday" answers for yesterday — and the
  // gate is the BOARD's own window (effFrom/effTo), not the page filter's.
  const boardRows = useMemo<BoardRow[]>(() => {
    if (!statusNow || !effFrom || !effTo) return effRows;
    if (!windowIsLive(new Date(effFrom), new Date(effTo))) return effRows;
    return effRows.map((r) => {
      const cur = statusNow.get(r.code.toUpperCase());
      return cur && cur !== r.status ? { ...r, status: cur, windowStatus: r.status } : r;
    });
  }, [effRows, statusNow, effFrom, effTo]);

  // The measured stretch of the window, net of planned breaks — targets divide
  // this by each assignment's frozen processing time.
  const netMs = useMemo(() => {
    if (effFrom && effTo) return windowNetMs(new Date(effFrom).getTime(), new Date(effTo).getTime(), breaks);
    return effWindowMs;
  }, [effFrom, effTo, effWindowMs, breaks]);

  const targets = useMemo<TargetRow[]>(() => {
    const out: TargetRow[] = [];
    const live = !!effFrom && !!effTo && windowIsLive(new Date(effFrom), new Date(effTo));
    const now = Date.now();
    for (const row of [...boardRows].sort(flowCompare(order))) {
      if (row.production == null) continue;                       // no counter, nothing to compare
      if (row.manual) {
        const typed = typedScore(row.products);
        if (!typed) continue;
        const due = Math.floor(typed.target + 1e-9);
        out.push({
          row, dia: typed.dia, stage: typed.stage, processingSec: typed.sec ?? 0,
          target: typed.target, due, actual: typed.pieces, diff: typed.pieces - due, firstDueAt: null,
        });
        continue;
      }
      // Dia FIRST: the dia is the product, so a machine has no rate or target
      // until it's set up with one. Assigning a dia is what activates it here.
      const a = asgBy.get(row.code.toUpperCase());
      if (!a) continue;
      const target = targetUnits(a.snapshot.processingSec, netMs);
      if (target <= 0) continue;
      const due = Math.floor(target + 1e-9);
      const actual = row.production;
      out.push({
        row, dia: a.snapshot.diaName, stage: a.snapshot.stageName,
        processingSec: a.snapshot.processingSec, target, due, actual, diff: actual - due,
        firstDueAt: due === 0 && live ? now + (1 - target) * a.snapshot.processingSec * 1000 : null,
      });
    }
    return out;
  }, [boardRows, asgBy, netMs, effFrom, effTo, order]);


  // Furnaces: no counter — heat IS their output, so the board still owes them a
  // card. A furnace qualifies by WHAT IT IS, not by whether a temperature
  // happens to be arriving: gating on avgTemp meant a furnace whose probe went
  // quiet vanished from the board altogether, which is the exact moment someone
  // needs to see it. Its card then reads "—°C", which is the useful answer.
  // Any other machine reporting a measured temperature and no pieces joins them.
  // A furnace entered by hand has no probe either: it is pieces or nothing.
  const heatRows = useMemo(
    () => boardRows.filter((r) => !r.manual && r.production == null && (isFurnaceRef(r.code) || r.avgTemp != null)),
    [boardRows],
  );
  const heatGroups = useMemo(
    () => groupMachines(heatRows, savedGroups, order).map((g) => ({ key: `heat:${g.key}`, label: g.label, rows: g.machines })),
    [heatRows, savedGroups, order],
  );

  // Whatever is left. A plant has twenty machines and a board that showed
  // eighteen of them was not a board of the plant — the two it dropped were the
  // ones a supervisor would most want to ask about, and they appeared only as a
  // sentence under the grid. Each one lands on its own family's card now,
  // carrying the reason it cannot be scored.
  const unmeasured = useMemo<UnmeasuredRow[]>(() => {
    const scored = new Set(targets.map((t) => t.row.code));
    const heat = new Set(heatRows.map((r) => r.code));
    return boardRows
      .filter((r) => !scored.has(r.code) && !heat.has(r.code))
      .map((row) => {
        const a = asgBy.get(row.code.toUpperCase());
        return {
          row,
          reason: row.production == null ? (row.manual ? 'no production entered yet' : 'no production counter')
            : row.manual ? 'no product given'
            : !a ? 'no dia assigned'
              : 'no target in this window',
          // Entered by hand: the one set on it stands only until something is typed.
          spec: a && !(row.manual && row.production != null)
            ? { dia: a.snapshot.diaName, stage: a.snapshot.stageName, processingSec: a.snapshot.processingSec } : undefined,
        };
      });
  }, [boardRows, targets, heatRows, asgBy]);

  // Machines bucketed into their production groups — the admin board's cards.
  // A family appears if it has ANY machine, scored or not.
  const groups = useMemo<GroupTargets[]>(() => {
    const byRow = new Map(targets.map((t) => [t.row, t]));
    const byUn = new Map(unmeasured.map((u) => [u.row, u]));
    return groupMachines([...targets.map((t) => t.row), ...unmeasured.map((u) => u.row)], savedGroups, order)
      .map((g) => {
        // One slot per machine, in the order the card holds them — scored and
        // unscored side by side, exactly as Settings → Order lists them. The
        // two typed lists are cut from the same walk, so they agree with it.
        const slots: GroupSlot[] = [];
        const scored: TargetRow[] = [];
        const unscored: UnmeasuredRow[] = [];
        for (const m of g.machines) {
          const t = byRow.get(m);
          const u = byUn.get(m);
          if (t) { slots.push({ kind: 'scored', t }); scored.push(t); }
          else if (u) { slots.push({ kind: 'unmeasured', u }); unscored.push(u); }
        }
        return { key: g.key, label: g.label, targets: scored, unmeasured: unscored, slots };
      });
  }, [targets, unmeasured, savedGroups, order]);

  // Nothing should reach this any more — every machine now lands on a group
  // card, a heat card, or its family's unmeasured list. It stays as the tripwire
  // that would show a machine falling through all three.
  const excluded = useMemo(() => {
    const placed = new Set([
      ...targets.map((t) => t.row.code),
      ...heatRows.map((r) => r.code),
      ...unmeasured.map((u) => u.row.code),
    ]);
    return boardRows.filter((r) => !placed.has(r.code)).map((r) => ({ code: r.code, reason: 'not shown anywhere' }));
  }, [boardRows, targets, heatRows, unmeasured]);
  // An operator with several machines in ONE family reads them as a line, not
  // as a row of unrelated boards — so that family gets a group card, opening to
  // the same drill-down an admin sees. A family holding only ONE of their
  // machines has nothing to summarise, so it stays the full board it already
  // was. Both rules are per family, so a mixed assignment gets both shapes.
  // Counted on the WHOLE family, and grouped is the EXACT complement of lone —
  // a family holding one scored machine and one unmeasured one is still two
  // machines to an operator, and a family that is one unmeasured machine and
  // nothing else must still land somewhere: a ">1" test dropped it from both
  // lists and left the operator a blank panel.
  // Unchanged by saved groups ON PURPOSE. These two lists are the OPERATOR
  // board's rule (the admin branch below renders every group as a card), and
  // an operator holding one machine of a five-machine group is still looking
  // at one machine: a summary card of it would be strictly less than the full
  // board this gives them.
  // The one unscored machine that does get its board outright is a hand-entered
  // one: whoever holds it came to type its production in, dia or no dia.
  const grouped = useMemo(() => groups.filter((g) => !isLone(g)), [groups]);
  const lone = useMemo(() => groups.filter(isLone).map((g) => g.slots[0]), [groups]);
  // Group cards and heat cards share ONE board, so they take ONE order. The
  // furnaces' cards are a second kind drawn from a second list, and they used
  // to trail every group card whatever Settings → Order said: a furnace pinned
  // fourth still sat last. Nothing pinned keeps the heat cards trailing.
  const adminCards = useMemo(() => boardCards(groups, heatGroups, order), [groups, heatGroups, order]);
  const operatorCards = useMemo(() => boardCards(grouped, heatGroups, order), [grouped, heatGroups, order]);

  const open = openGroup ? groups.find((g) => g.key === openGroup) ?? null : null;
  // A group that vanished from the data (window change, refetch) must not
  // silently re-open the drill-down the moment it reappears.
  useEffect(() => {
    if (openGroup && !groups.some((g) => g.key === openGroup) && !heatGroups.some((g) => g.key === openGroup)) setOpenGroup(null);
  }, [openGroup, groups, heatGroups]);
  const openFor = openForCode ? targets.find((t) => t.row.code === openForCode) ?? null : null;
  // A machine with no dia opens too. It has no target to be scored against,
  // which is the ONLY thing it is missing — it still has pieces, a time split
  // and an hour-by-hour shape, and those are exactly what somebody clicking it
  // wants to see. Sending it to its own page instead was the board saying "I
  // have nothing for you" about a machine that had made 29 pieces.
  const openForUn = openForCode && !openFor
    ? open?.unmeasured.find((u) => u.row.code === openForCode) ?? null
    : null;
  // Hand-entered machines get their own board, with a target or without.
  const openByHand = open?.slots.find((s) => slotRow(s).code === openForCode && slotRow(s).manual) ?? null;
  // Opens the entry form on the window on screen, or on one shift of it.
  const addTo = (code: string) => (canAdd
    ? (sFrom?: string, sTo?: string): void => setEntry({ code, from: sFrom ?? effFrom, to: sTo ?? effTo })
    : undefined);

  // Mirrors the render condition of the single-machine branch below, exactly —
  // the page must hide its fleet panels for the same frames this shows a board.
  const machineBoardOpen = !(mode === 'shift' && !shiftName) && !!(open && (openFor || openForUn));
  useEffect(() => {
    onMachineOpen?.(machineBoardOpen, machineBoardOpen ? (openFor?.row.code ?? openForUn?.row.code ?? null) : null);
    return () => onMachineOpen?.(false, null);   // unmount = no board on screen
  }, [machineBoardOpen, openFor?.row.code, openForUn?.row.code]);   // eslint-disable-line react-hooks/exhaustive-deps

  if (!can('production', 'view')) return null;
  const hasDia = rows.some((r) => asgBy.get(r.code.toUpperCase()));
  // …unless a hand-entered machine is among them: this board is where its
  // pieces are typed in, and that needs no dia.
  if (!hasDia && !rows.some((r) => r.manual)) {
    if (!(asgRows || []).length && !rows.length) return null;
    return (
      <div className="panel p-4 flex items-center gap-3 flex-wrap">
        <span className="w-8 h-8 rounded-lg bg-accent/10 flex items-center justify-center shrink-0"><Ruler size={15} className="text-accent" /></span>
        <div className="text-sm text-steel">
          Assign a dia to a machine to start tracking its target — the dia defines the product, so targets begin there.
        </div>
        <Link to="/settings?section=diastages" className="ml-auto text-xs text-accent hover:underline inline-flex items-center gap-1">
          Settings → Dia &amp; Stages <ArrowUpRight size={12} />
        </Link>
      </div>
    );
  }

  const totalActual = targets.reduce((n, t) => n + t.actual, 0);
  const totalTarget = targets.reduce((n, t) => n + t.due, 0);
  // Today/Yesterday windows frame the hourly bars midnight-to-midnight; every
  // other window shows its last 8 hours.
  const barsFullDay = effLabel === 'Today' || effLabel === 'Yesterday';
  const selCls = (active: boolean) =>
    `rounded-lg border px-2.5 py-1.5 text-xs outline-none cursor-pointer transition-colors hover:border-accent/40 ${
      active ? 'border-accent/40 bg-accent/5 text-accent font-medium' : 'border-line bg-base text-steel'
    }`;

  return (
    <div className="panel p-4">
      <div className="flex items-start gap-2.5 mb-3.5 flex-wrap">
        <span className="w-8 h-8 rounded-xl bg-accent/10 flex items-center justify-center shrink-0"><Target size={16} className="text-accent" /></span>
        <div className="min-w-0">
          <h2 className="font-semibold text-sm text-primary">Production vs Target</h2>
          <p className="text-[11px] text-steel">
            {effLabel}{mode && !own ? ' · loading…' : mode && ownFetching ? ' · updating…' : ''} · dia-assigned machines · targets from each assignment's rate
          </p>
        </div>

        {/* The window this board measures — independent of the page filter */}
        <div className="ml-auto flex items-center gap-1.5 flex-wrap">
          {/* Which machines share a card. ONE home for that, in Settings — a
              second editor here would drift from it. Admin-only as a courtesy;
              the rule is enforced on the server, where it counts. */}
          {canEditGroups && (
            <Link to="/settings?section=machinegroups" title="Choose which machines share a card"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-steel hover:text-accent border border-line hover:border-accent/40 rounded-lg px-2.5 py-1.5">
              <Boxes size={13} /> Groups
            </Link>
          )}
          <select value={mode} onChange={(e) => setMode(e.target.value as WinMode)}
            className={selCls(!!mode)} title="Measure targets over this window">
            <option value="">Page window · {windowLabel}</option>
            <option value="hour">Per hour…</option>
            <option value="shift">Per shift…</option>
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
          </select>
          {mode === 'shift' && (
            <select value={shiftName} onChange={(e) => setShiftName(e.target.value)} className={selCls(!!shiftName)} title={`Which shift (${shiftDayLabel.toLowerCase()})`}>
              <option value="">Pick a shift…</option>
              {shifts.map((sh) => <option key={sh.name} value={sh.name}>{sh.name} · {sh.start}–{sh.end}</option>)}
            </select>
          )}
          {mode === 'hour' && (
            <span className="inline-flex items-center gap-1">
              <select value={hFrom} onChange={(e) => { const v = Number(e.target.value); setHFrom(v); if (hTo <= v) setHTo(v + 1); }}
                className={selCls(true)} title="From (today)">
                {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
              </select>
              <span className="text-steel text-xs">→</span>
              <select value={hTo} onChange={(e) => setHTo(Number(e.target.value))} className={selCls(true)} title="To (today)">
                {Array.from({ length: 24 - hFrom }, (_, i) => hFrom + 1 + i).map((h) => (
                  <option key={h} value={h}>{hourLabel(h)}</option>
                ))}
              </select>
            </span>
          )}
          {!(mode === 'shift' && !shiftName) && targets.length > 0 && (
            <span className={`pill font-bold ${totalActual >= totalTarget ? 'bg-running/10 text-running' : 'bg-stopped/10 text-stopped'}`}>
              {fmtNum(totalActual)} / {fmtTarget(totalTarget)} pcs
            </span>
          )}
        </div>
      </div>

      {/* Shift mode with no shift picked must not show page-window figures
          under a shift label — ask for the shift instead. */}
      {mode === 'shift' && !shiftName ? (
        <div className="text-sm text-steel py-6 text-center">Pick a shift to measure against.</div>
      ) : targets.length === 0 && heatGroups.length === 0 && unmeasured.length === 0 ? (
        <div className="text-sm text-steel py-6 text-center">No machines to show for {effLabel}.</div>
      ) : open && (openFor || openForUn) ? (
        /* ── One MACHINE opened — the full board. Same for either role. ── */
        <div>
          <button onClick={() => setOpenForCode(null)}
            className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-steel hover:text-accent transition-colors">
            <ArrowLeft size={13} /> {open.label}
          </button>
          {openByHand
            ? <ManualMachineBoard s={openByHand} windowLabel={effLabel} from={effFrom} to={effTo}
                onAdd={addTo(slotRow(openByHand).code)} />
            : openFor
            ? <OperatorMachineBoard t={openFor} windowMs={netMs} from={effFrom} to={effTo} fullDay={barsFullDay} wide />
            : <UnmeasuredMachineBoard u={openForUn!} windowMs={effWindowMs} windowLabel={effLabel}
                from={effFrom} to={effTo} fullDay={barsFullDay} />}
        </div>
      ) : openGroup?.startsWith('heat:') && heatGroups.some((g) => g.key === openGroup) ? (
        /* ── ADMIN, a HEAT group opened — its furnaces, temperature first ── */
        <div>
          <button onClick={() => setOpenGroup(null)}
            className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-steel hover:text-accent transition-colors">
            <ArrowLeft size={13} /> All groups
          </button>
          <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
            {heatGroups.find((g) => g.key === openGroup)!.rows.map((r) => (
              <FurnaceMachineCard key={r.code} r={r} windowLabel={effLabel} />
            ))}
          </div>
        </div>
      ) : open ? (
        /* ── One group opened — its machines, each with its own split ── */
        <div>
          <button onClick={() => { setOpenGroup(null); setOpenForCode(null); }}
            className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium text-steel hover:text-accent transition-colors">
            <ArrowLeft size={13} /> All groups
          </button>
          {/* Line-dashboard shape: the group's summary holds the LEFT column
              (like a line header) and the machines fill a grid on the RIGHT
              that simply grows row by row as machines are added. */}
          <div className="grid lg:grid-cols-[260px_1fr] gap-4">
            <GroupSummary g={open} windowMs={effWindowMs} from={effFrom} to={effTo} />
            <div className="grid sm:grid-cols-2 2xl:grid-cols-3 gap-3 content-start">
              {/* In the group's own order — a machine with a dia sits where
                  the admin placed it, not ahead of the ones without one. */}
              {open.slots.map((s) => {
                const { code, manual } = slotRow(s);
                if (manual) {
                  return <ManualMachineCard key={code} s={s} windowLabel={effLabel} from={effFrom} to={effTo}
                    onOpen={() => setOpenForCode(code)} onAdd={addTo(code)} />;
                }
                if (s.kind === 'scored') {
                  const { t } = s;
                  return <MachineTargetCard key={t.row.code} t={t} onOpen={() => setOpenForCode(t.row.code)} />;
                }
                const { u } = s;
                return (
                  <UnmeasuredMachineCard key={u.row.code} r={u.row} reason={u.reason} windowLabel={effLabel}
                    onOpen={() => setOpenForCode(u.row.code)} />
                );
              })}
            </div>
          </div>
        </div>
      ) : isOperator ? (
        /* ── OPERATOR — families they hold more than one of become group cards;
            a family holding just one of their machines stays a full board. ── */
        <div className="space-y-4">
          {operatorCards.length > 0 && (
            <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
              {operatorCards.map((c) => (c.kind === 'group'
                ? <GroupCard key={c.g.key} g={c.g} onOpen={() => setOpenGroup(c.g.key)} />
                : <HeatGroupCard key={c.g.key} g={c.g} onOpen={() => setOpenGroup(c.g.key)} />
              ))}
            </div>
          )}
          {lone.length > 0 && (
            <div className={`grid gap-4 ${lone.length > 1 ? 'xl:grid-cols-2' : ''}`}>
              {lone.map((s) => (slotRow(s).manual || s.kind !== 'scored'
                ? <ManualMachineBoard key={slotRow(s).code} s={s} windowLabel={effLabel} from={effFrom} to={effTo} onAdd={addTo(slotRow(s).code)} />
                : <OperatorMachineBoard key={s.t.row.code} t={s.t} windowMs={netMs} from={effFrom} to={effTo} fullDay={barsFullDay} wide={lone.length === 1} />
              ))}
            </div>
          )}
        </div>
      ) : (
        /* ── ADMIN — one card per group ── */
        <div className="grid sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-3">
          {adminCards.map((c) => (c.kind === 'group'
            ? <GroupCard key={c.g.key} g={c.g} onOpen={() => setOpenGroup(c.g.key)} />
            : <HeatGroupCard key={c.g.key} g={c.g} onOpen={() => setOpenGroup(c.g.key)} />
          ))}
        </div>
      )}

      {/* Dia-assigned machines that can't be measured yet, and exactly why —
          so "why is my machine missing" answers itself. */}
      {excluded.length > 0 && !(mode === 'shift' && !shiftName) && (
        <div className="mt-3.5 pt-3 border-t border-line text-[11px] text-steel">
          <span className="font-medium text-primary">Dia set, but not on the board yet: </span>
          <Link to="/settings?section=diastages" className="text-accent hover:underline inline-flex items-center gap-0.5 float-right">
            Settings → Dia &amp; Stages <ArrowUpRight size={11} />
          </Link>
          {excluded.map((e) => <span key={e.code}><span className="data font-medium text-primary" title={mTitle(e.code)}>{mName(e.code)}</span> — {e.reason}. </span>)}
        </div>
      )}

      {entry && (
        <ManualProductionModal code={entry.code} name={mName(entry.code)} from={entry.from} to={entry.to}
          onClose={() => setEntry(null)} />
      )}
    </div>
  );
}

// Thin produced-vs-target progress bar, colored by attainment.
function Bar({ actual, target }: { actual: number; target: number }): JSX.Element {
  const pct = target ? Math.min((actual / target) * 100, 100) : 0;
  return (
    <div className="h-1.5 bg-line rounded-full overflow-hidden">
      <div className="h-full rounded-full transition-all" style={{ width: `${pct}%`, background: attainColor(actual / (target || 1)) }} />
    </div>
  );
}

// One dot per machine — the group's health at a glance. A machine the board
// cannot score still has a state worth seeing, so it keeps its dot and wears a
// ring instead of a fill: present and running, just not counted.
function StatusDots({ rows, unmeasured }: { rows: MachineActivityRow[]; unmeasured?: Set<string> }): JSX.Element {
  const mName = useMachineName();
  return (
    <div className="flex items-center gap-1.5 flex-wrap">
      {rows.map((r) => {
        const off = unmeasured?.has(r.code);
        return (
          <span key={r.code} className="w-2.5 h-2.5 rounded-full shrink-0"
            style={off
              ? { border: `2px solid ${dotColor(r.status)}` }
              : { background: dotColor(r.status) }}
            title={`${mName(r.code)} · ${statusStyle(r.status).label}${off ? ' · not counted' : ''}`} />
        );
      })}
    </div>
  );
}

// ── Furnace cards: heat where the others show pieces ─────────────────────────
const HEAT = '#D97706';
type HeatGroup = { key: string; label: string; rows: MachineActivityRow[] };

function HeatGroupCard({ g, onOpen }: { g: HeatGroup; onOpen: () => void }): JSX.Element {
  const temps = g.rows.filter((r) => r.avgTemp != null);
  const avg = temps.length ? temps.reduce((n, r) => n + (r.avgTemp as number), 0) / temps.length : null;
  const zones = g.rows.reduce((n, r) => n + (r.tempZones || 0), 0);
  return (
    <button onClick={onOpen} className="card p-4 flex flex-col text-left transition-all hover:shadow-md hover:border-accent/30 hover:-translate-y-0.5 group">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-sm text-primary truncate group-hover:text-accent transition-colors">{g.label}</div>
          <div className="flex items-center gap-1 mt-0.5 text-[10px] text-steel truncate">
            <Flame size={10} className="shrink-0" style={{ color: HEAT }} />
            <span>heat is the output — no piece counter</span>
          </div>
        </div>
        <div className="text-right shrink-0">
          <span className="data text-2xl font-bold leading-none" style={{ color: HEAT }}>
            {avg != null ? fmtNum(Math.round(avg)) : '—'}<span className="text-sm">°C</span>
          </span>
          <div className="label mt-0.5">avg temp</div>
        </div>
      </div>

      <div className="mt-3 flex items-end justify-between gap-2">
        <div>
          <div className="data text-xl font-bold leading-none text-primary">{g.rows.length}</div>
          <div className="label mt-0.5">Machine{g.rows.length === 1 ? '' : 's'}</div>
        </div>
        <div className="text-right">
          <div className="data text-xl font-bold leading-none text-steel">{zones}</div>
          <div className="label mt-0.5">Heat zone{zones === 1 ? '' : 's'}</div>
        </div>
      </div>
      <div className="mt-2 h-1.5 rounded-full overflow-hidden bg-base">
        <div className="h-full rounded-full" style={{ width: avg != null ? '100%' : '0%', background: `linear-gradient(90deg, ${HEAT}55, ${HEAT})` }} />
      </div>

      <div className="mt-3 space-y-1.5">
        <AttentionLine rows={g.rows} />
        <StatusDots rows={g.rows} />
      </div>
    </button>
  );
}

function FurnaceMachineCard({ r, windowLabel }: { r: MachineActivityRow; windowLabel: string }): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  return (
    <Link to={`/machines/${encodeURIComponent(r.code)}`}
      className="card p-4 block transition-all hover:shadow-md hover:border-accent/30 group">
      <div className="flex items-center gap-2">
        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: dotColor(r.status) }} />
        <span className="data font-bold text-sm text-primary truncate group-hover:text-accent transition-colors" title={mTitle(r.code)}>{mName(r.code)}</span>
        <span className="ml-auto shrink-0"><StatusPill status={r.status} title={pillTitle(r)} /></span>
      </div>

      <div className="mt-3">
        <div className="label inline-flex items-center gap-1"><Flame size={10} style={{ color: HEAT }} /> Temperature · {windowLabel}</div>
        <div className="mt-1">
          <span className="data text-3xl font-bold leading-none" style={{ color: HEAT }}>
            {r.avgTemp != null ? fmtNum(Math.round(r.avgTemp)) : '—'}
          </span>
          <span className="text-sm text-steel"> °C avg{r.tempZones ? ` · over ${r.tempZones} zone${r.tempZones === 1 ? '' : 's'}` : ''}</span>
        </div>
      </div>

      {/* No signal-lost tile on the dashboard — it is on the machine's card. */}
      <div className="mt-3 grid grid-cols-4 gap-1.5">
        <TimeStat label="Uptime" ms={r.runningMs} color={TEAL} />
        <TimeStat label="Idle" ms={r.idleMs} color={AMBER} />
        <TimeStat label="Stopped" ms={r.stoppedMs} color={RED} />
        <TimeStat label="Downtime" ms={r.idleMs + r.stoppedMs} color="#991B1B" />
      </div>
    </Link>
  );
}

// A machine the board cannot score is not a machine with nothing to say. It has
// a state, it has a runtime split, and it has a reason it is not being counted —
// which is usually the actionable part: "no production counter" is a job for
// whoever owns the collector, and it stays invisible if the machine does.
function UnmeasuredMachineCard({ r, reason, windowLabel, onOpen }: {
  r: MachineActivityRow; reason: string; windowLabel: string;
  /** Opens it on this board. Absent (the un-grouped lists) it still goes to
   *  the machine's own page, which is the only place to go from there. */
  onOpen?: () => void;
}): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const shell = 'card p-4 block transition-all hover:shadow-md hover:border-accent/30 group';
  const body = (
    <>
      <div className="flex items-center gap-2">
        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ border: `2px solid ${dotColor(r.status)}` }} />
        <span className="data font-bold text-sm text-primary truncate group-hover:text-accent transition-colors" title={mTitle(r.code)}>{mName(r.code)}</span>
        <span className="ml-auto shrink-0"><StatusPill status={r.status} title={pillTitle(r)} /></span>
      </div>

      <div className="mt-3">
        <div className="label inline-flex items-center gap-1"><CircleSlash size={10} className="text-steel" /> Not counted · {windowLabel}</div>
        <div className="mt-1 text-xs text-steel">{reason}</div>
      </div>

      {/* "Not counted" means not scored against a TARGET — it never meant we
          do not know what the machine made. When the counter is reporting,
          the pieces go here: a card reading only uptime and idle, beside a
          machine page reading 11 pcs, is the board contradicting itself. */}
      {r.production != null && (
        <div className="mt-3">
          <span className="data text-xl font-bold leading-none text-primary">{fmtNum(r.production)}</span>
          <span className="label ml-1.5">pcs made · no target</span>
        </div>
      )}

      <div className="mt-3 grid grid-cols-4 gap-1.5">
        <TimeStat label="Uptime" ms={r.runningMs} color={TEAL} />
        <TimeStat label="Idle" ms={r.idleMs} color={AMBER} />
        <TimeStat label="Stopped" ms={r.stoppedMs} color={RED} />
        <TimeStat label="Downtime" ms={r.idleMs + r.stoppedMs} color="#991B1B" />
      </div>
    </>
  );

  // Inside an opened group it opens ON the board, beside the machines that do
  // have a dia. Everywhere else there is no board to open onto, so it still
  // goes to the machine's own page.
  return onOpen ? (
    <div role="button" tabIndex={0} onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(); } }}
      className={`${shell} cursor-pointer text-left`}>{body}</div>
  ) : (
    <Link to={`/machines/${encodeURIComponent(r.code)}`} className={shell}>{body}</Link>
  );
}

// ── One unscored machine, opened ────────────────────────────────────
// The same board a scored machine gets, with the scoring taken out: no donut,
// no performance, no ahead/behind, because there is no target to measure
// against. Everything else is a fact about the machine and survives the
// missing dia — what it made, where its time went, and the hour-by-hour shape
// that is usually the reason somebody clicked.
function UnmeasuredMachineBoard({ u, windowMs, windowLabel, from, to, fullDay }: {
  u: { row: MachineActivityRow; reason: string };
  windowMs: number; windowLabel: string; from?: string; to?: string; fullDay?: boolean;
}): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const r = u.row;
  const availPct = windowMs > 0 ? Math.min(100, Math.round((r.runningMs / windowMs) * 100)) : 0;
  const made = r.production;
  const madePerHr = made != null && windowMs > 0 ? made / (windowMs / 3600_000) : null;

  return (
    <div className="card p-4">
      <div className="flex items-center gap-2.5 flex-wrap pb-3 border-b border-line">
        <span className="data font-bold text-sm text-primary" title={mTitle(r.code)}>{mName(r.code)}</span>
        <StatusPill status={r.status} title={pillTitle(r)} />
        <span className="inline-flex items-center gap-1.5 pill bg-base text-steel"><CircleSlash size={11} /> {u.reason}</span>
        <Link to={`/machines/${encodeURIComponent(r.code)}`}
          className="text-[11px] text-accent hover:underline ml-auto">Machine page</Link>
      </div>

      <div className="mt-4 grid gap-5 md:grid-cols-[auto_minmax(0,1fr)] items-center">
        <div className="flex flex-col items-center justify-center px-4 min-w-[150px]">
          {made != null ? (
            <>
              <span className="data text-4xl font-bold leading-none text-primary">{fmtNum(made)}</span>
              <span className="text-[11px] text-steel mt-1.5 leading-tight">part produced</span>
              <span className="text-[11px] text-steel leading-tight">no target</span>
            </>
          ) : (
            <>
              <span className="data text-2xl font-bold leading-none text-steel/60">—</span>
              <span className="text-[11px] text-steel mt-1.5 leading-tight text-center">no production counter</span>
            </>
          )}
        </div>
        <MachineTime run={r.runningMs} idle={r.idleMs} stop={r.stoppedMs} wide />
      </div>

      <div className="mt-4 grid grid-cols-2 lg:grid-cols-3 gap-2">
        <Stat label="Part produced" value={made != null ? fmtNum(made) : '—'} color={made ? TEAL : SLATE} sub={windowLabel} />
        <Stat label="Availability" value={`${availPct}%`} color={availPct >= 75 ? TEAL : availPct >= 50 ? AMBER : RED} sub="runtime share" />
        <Stat label="Actual rate" value={madePerHr != null ? `${wholeRate(madePerHr)}/hr` : '—'} color={madePerHr ? TEAL : SLATE} sub="no target to compare" />
      </div>

      {/* The reason somebody clicked. A missing dia says nothing about the
          hours — the counter stepped when it stepped either way. */}
      {from && to && (
        <div className="mt-4">
          <div className="label mb-1.5">Hourly production</div>
          <HourlyBars code={r.code} from={from} to={to} perHr={null} height={140} fullDay={fullDay} />
        </div>
      )}

      <div className="mt-3 text-[11px] text-steel">
        {u.reason.includes('dia')
          ? <>Set a dia on this machine to score these hours against a target. <Link to="/settings?section=diastages" className="text-accent hover:underline">Settings → Dia &amp; Stages</Link></>
          : 'Its collector publishes no production counter — the bars need one.'}
      </div>

      {r.productionFrom && (
        <div className="text-[10px] text-steel mt-2">Pieces counted at {r.productionFrom}</div>
      )}
    </div>
  );
}

// ── A machine entered by hand, inside an opened group ───────────────────────
// Its pieces, its shift, its typed downtime, and the button that types them in.
// A div holding two buttons — the body opens the machine, "Add production"
// opens the form — because a button inside a button is neither.
function ManualMachineCard({ s, windowLabel, from, to, onOpen, onAdd }: {
  s: GroupSlot; windowLabel: string; from?: string; to?: string;
  onOpen: () => void; onAdd?: () => void;
}): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const r = slotRow(s);
  const t = s.kind === 'scored' ? s.t : null;
  const spec = s.kind === 'scored' ? s.t : s.u.spec;
  const loose = t ? loosePieces(s) : 0;
  return (
    <div className="card p-4 flex flex-col transition-all hover:shadow-md hover:border-accent/30 group">
      <button type="button" onClick={onOpen} title="Open this machine's board" className="flex-1 flex flex-col text-left w-full">
        <div className="flex items-center gap-2 w-full">
          <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ border: `2px solid ${SLATE}` }} />
          <span className="data font-bold text-sm text-primary truncate group-hover:text-accent transition-colors" title={mTitle(r.code)}>{mName(r.code)}</span>
          <span className="ml-auto shrink-0"><StatusPill status={r.status} title={BY_HAND} /></span>
        </div>

        <div className="mt-3 w-full">
          <div className="label truncate">Production · {windowLabel}</div>
          {r.production == null ? (
            <div className="mt-1.5 text-sm text-steel">Nothing entered yet</div>
          ) : (
            <div className="mt-1 flex items-baseline gap-1.5 flex-wrap">
              <span className="data text-2xl font-bold leading-none" style={{ color: t && t.due > 0 ? attainColor(t.actual / t.due) : TEAL }}>{fmtNum(t ? t.actual : r.production)}</span>
              <span className="text-xs font-semibold text-primary/80">{t ? againstDue(t) : 'pcs'}</span>
            </div>
          )}
          {t && <div className="mt-2.5"><Bar actual={t.actual} target={t.due} /></div>}
          <div className="mt-1.5 text-[10px] text-steel truncate">
            {spec ? `${spec.dia} · ${spec.stage}${spec.processingSec ? ` · ${fmtTarget(hourlyRate(spec.processingSec))}/hr` : ''}`
              : r.production == null ? 'entered by hand, shift by shift' : 'no target: no product given'}
          </div>
          {loose > 0 && <div className="mt-0.5 text-[10px] text-steel">+{fmtNum(loose)} pcs with no product, not scored</div>}
        </div>

        <div className="mt-3"><ShiftTimes from={from} to={to} downMs={r.stoppedMs} /></div>
      </button>
      {onAdd && <div className="mt-3"><AddProductionButton onClick={() => onAdd()} /></div>}
    </div>
  );
}

// ── A machine entered by hand, opened ───────────────────────────────────────
// What it made beside its shifts, where a measured machine has its machine
// time. Each shift opens the entry form on itself; the stops typed in for it
// are listed under them.
function ManualMachineBoard({ s, windowLabel, from, to, onAdd }: {
  s: GroupSlot; windowLabel: string; from?: string; to?: string;
  onAdd?: (from?: string, to?: string) => void;
}): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const r = slotRow(s);
  const t = s.kind === 'scored' ? s.t : null;
  const spec = s.kind === 'scored' ? s.t : s.u.spec;
  const loose = t ? loosePieces(s) : 0;
  const pct = t && t.due > 0 ? t.actual / t.due : null;
  return (
    <div className="card p-4">
      <div className="flex items-center gap-2.5 flex-wrap pb-3 border-b border-line">
        <span className="data font-bold text-sm text-primary" title={mTitle(r.code)}>{mName(r.code)}</span>
        <StatusPill status={r.status} title={BY_HAND} />
        {spec
          ? <span className="inline-flex items-center gap-1.5 pill bg-accent/10 text-accent data !text-[13px] !font-semibold !px-2.5 !py-1"><Ruler size={13} /> {spec.dia}</span>
          : s.kind === 'unmeasured' && r.production != null && <span className="inline-flex items-center gap-1.5 pill bg-base text-steel"><CircleSlash size={11} /> {s.u.reason}</span>}
        <span className="ml-auto inline-flex items-center gap-3 flex-wrap">
          {spec && <span className="text-[11px] text-steel">{spec.stage}{spec.processingSec > 0 && ` · ${fmtProcessing(spec.processingSec)}/pc · target ${fmtTarget(hourlyRate(spec.processingSec))}/hr`}</span>}
          <Link to={`/machines/${encodeURIComponent(r.code)}`} className="text-[11px] text-accent hover:underline">Machine page</Link>
          {onAdd && <AddProductionButton onClick={() => onAdd()} />}
        </span>
      </div>

      <div className="mt-4 grid gap-5 md:grid-cols-[auto_minmax(0,1fr)] items-center">
        {t ? (
          <div>
            <TargetDonut t={t} />
            {loose > 0 && <div className="mt-2 text-center text-[11px] text-steel">+{fmtNum(loose)} pcs with no product, not scored</div>}
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center px-4 min-w-[150px]">
            <span className={`data text-4xl font-bold leading-none ${r.production != null ? 'text-primary' : 'text-steel/60'}`}>{r.production != null ? fmtNum(r.production) : '—'}</span>
            <span className="text-[11px] text-steel mt-1.5 leading-tight">{r.production != null ? 'part produced' : 'nothing entered yet'}</span>
            <span className="text-[11px] text-steel leading-tight">{windowLabel}</span>
          </div>
        )}
        <div className="min-w-0">
          <div className="label mb-2">Shift timing</div>
          {from && to && <ManualShifts code={r.code} from={from} to={to} onAdd={onAdd} />}
          {from && to && <ManualStops code={r.code} from={from} to={to} takes={r.takesDowntime} downMs={r.stoppedMs} />}
        </div>
      </div>

      {t && (
        <div className="mt-4 space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <Stat label="Performance" value={pct == null ? '—' : `${Math.round(pct * 100)}%`} color={pct == null ? SLATE : attainColor(pct)}
              sub={pct == null ? 'under 1 piece due' : 'of target'} />
            <Stat label={t.diff === 0 ? 'On target' : t.diff > 0 ? 'Ahead' : 'Behind'} value={String(Math.abs(t.diff))} color={t.diff >= 0 ? TEAL : RED} sub="pcs vs target" />
          </div>
          <Bar actual={t.actual} target={t.due} />
        </div>
      )}

      <div className="mt-3 text-[11px] text-steel">
        {BY_HAND}, so there is no {r.takesDowntime ? 'runtime or idle time to show. Its downtime is what is entered here.' : 'runtime, idle or stopped time to show.'}
        {t ? ' The target is for the hours entered, not the whole window.'
          : r.production != null && ' Pick the product in “Add production” to give these pieces a target.'}
      </div>
    </div>
  );
}

// "All machines are working fine" — or exactly which ones aren't.
function AttentionLine({ rows }: { rows: MachineActivityRow[] }): JSX.Element | null {
  const mName = useMachineName();
  // Nobody can say a machine without a signal is working fine.
  if (rows.length && rows.every((r) => r.manual)) return null;
  const bad = rows.filter((r) => r.status === 'stopped' || r.status === 'offline' || r.status === 'network');
  if (!bad.length) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] text-running font-medium">
        <CheckCircle2 size={11} /> All machines are working fine
      </span>
    );
  }
  return (
    <span className="flex items-start gap-1 text-[10px] text-stopped font-medium min-w-0" title={bad.map((r) => mName(r.code)).join(', ')}>
      <AlertTriangle size={11} className="shrink-0 mt-px" />
      <span className="min-w-0 break-words">
        {bad.map((r) => mName(r.code)).join(', ')} need{bad.length === 1 ? 's' : ''} attention
      </span>
    </span>
  );
}

// Every dia on a group's machines, the scored and the ones still waiting for a
// figure alike. None at all is the only case where "set a dia" is the answer.
const diasOf = (g: GroupTargets): string[] => [...new Set(g.slots.flatMap((s) => (s.kind !== 'scored' ? s.u.spec?.dia ?? []
  : s.t.row.manual ? (s.t.row.products ?? []).map((p) => p.dia) : s.t.dia)))];

/** Pieces a machine made that nothing sets a target for: all of them when it cannot
 *  be scored; entered by hand, also the ones typed without a product. */
const loosePieces = (s: GroupSlot): number => (slotRow(s).production ?? 0) - (s.kind === 'scored' ? s.t.actual : 0);
const loosePiecesOf = (g: GroupTargets): number => g.slots.reduce((n, s) => n + loosePieces(s), 0);

// ── ADMIN · one production group ─────────────────────────────────────────────
function GroupCard({ g, onOpen }: { g: GroupTargets; onOpen: () => void }): JSX.Element {
  const actual = g.targets.reduce((n, t) => n + t.actual, 0);
  const target = g.targets.reduce((n, t) => n + t.due, 0);
  const pct = target ? actual / target : 0;
  // The first minutes of a window owe no whole piece yet: nothing to score.
  const scored = g.targets.length > 0 && target > 0;
  const dias = diasOf(g);
  // The dots and the machine count take the whole family; the percentage takes
  // only what can be scored. An unmeasurable machine rendered as 0% would read
  // as the worst performer on the floor when it is simply not being counted.
  const allRows = g.slots.map(slotRow);
  // Pieces made by machines this board cannot SCORE. "Part produced" sums only
  // the scorable ones, which is right for an attainment card and reads as a
  // flat lie when every machine in the family is unscored: Neckdrilling said
  // "0 PART PRODUCED" on 05 Dec while both its machines were making pieces and
  // the machine page said so. The number was in the row the whole time — only
  // the dia was missing, and a missing dia is a missing TARGET, not a missing
  // count. So it is printed beside the zero instead of being withheld.
  const offPieces = loosePiecesOf(g);
  // All entered by hand: their dia is given with the pieces, not set on the machine.
  const byHand = allRows.every((r) => r.manual);
  // Nothing on this card has a dia, so there is no target to be a percentage
  // OF — but there are pieces, and they are this group's production. They go
  // in the headline, not in a footnote under a zero: "0 PART PRODUCED / +43
  // not scored" is a card arguing with itself.
  const noTarget = g.targets.length === 0;
  const made = noTarget ? offPieces : actual;
  const counted = allRows.some((r) => r.production != null);
  return (
    <button onClick={onOpen} className="card p-4 flex flex-col text-left transition-all hover:shadow-md hover:border-accent/30 hover:-translate-y-0.5 group">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-sm text-primary truncate group-hover:text-accent transition-colors">{g.label}</div>
          <div className="flex items-center gap-1 mt-0.5 text-[10px] text-steel truncate">
            <Ruler size={10} className="shrink-0" />
            <span className="data font-medium text-primary truncate" title={dias.join(', ')}>
              {dias.length === 0 ? '—' : dias.length === 1 ? dias[0] : `${dias.length} products`}
            </span>
            <span className="shrink-0">· {allRows.length} machine{allRows.length === 1 ? '' : 's'}</span>
          </div>
        </div>
        <div className="text-right shrink-0">
          {/* A family with nothing scorable shows a dash, not "0%" — zero is a
              performance, a dash is the absence of a measurement. */}
          <div className="data text-2xl font-bold leading-tight tabular-nums whitespace-nowrap"
            style={{ color: scored ? attainColor(pct) : 'rgb(var(--c-steel, 100 116 139))' }}>
            {scored ? `${Math.round(pct * 100)}%` : noTarget && made > 0 ? fmtNum(made) : '—'}</div>
          <div className="label mt-0.5">
            {scored ? 'of target' : !noTarget ? 'no piece due yet'
              : dias.length > 0 && made === 0 ? 'nothing to score yet' : made > 0 ? 'pcs · no target' : 'no target'}
          </div>
        </div>
      </div>

      <div className="mt-3 flex items-end justify-between gap-2">
        <div>
          <div className="data text-xl font-bold leading-none text-primary">{counted ? fmtNum(made) : '—'}</div>
          <div className="label mt-0.5">Part produced</div>
          {!noTarget && offPieces > 0 && (
            <div className="text-[10px] text-steel mt-0.5" title="Made with no dia given, so not scored against a target">
              +{fmtNum(offPieces)} not scored
            </div>
          )}
        </div>
        <div className="text-right">
          {noTarget && dias.length === 0 ? (
            <>
              <div className="text-sm font-semibold leading-none text-steel mt-1.5">No target</div>
              <div className="label mt-0.5">{byHand ? 'no product given' : 'dia not set'}</div>
            </>
          ) : noTarget ? (
            <>
              <div className="data text-xl font-bold leading-none text-steel">—</div>
              <div className="label mt-0.5">Target</div>
            </>
          ) : (
            <>
              <div className="data text-xl font-bold leading-none text-steel">{fmtTarget(target)}</div>
              <div className="label mt-0.5">Target</div>
            </>
          )}
        </div>
      </div>
      {/* A progress bar with no target would be measuring against nothing. The
          space says what to do about it instead. */}
      {!noTarget ? <div className="mt-2"><Bar actual={actual} target={target} /></div>
        : dias.length === 0 && <div className="mt-2 text-[10px] text-steel">{byHand ? 'The target follows from the product picked in “Add production”.' : 'Set a dia to score these against a target.'}</div>}

      <div className="mt-3 space-y-1.5">
        <AttentionLine rows={allRows} />
        {g.unmeasured.length > 0 && (
          <span className="flex items-start gap-1 text-[10px] text-steel min-w-0"
            title={g.unmeasured.map((u) => `${u.row.code} — ${u.reason}`).join(', ')}>
            <CircleSlash size={11} className="shrink-0 mt-px" />
            <span className="min-w-0 break-words">
              {g.unmeasured.length} not counted — {[...new Set(g.unmeasured.map((u) => u.reason))].join(', ')}
            </span>
          </span>
        )}
        <StatusDots rows={allRows} unmeasured={new Set(g.unmeasured.map((u) => u.row.code))} />
      </div>
    </button>
  );
}

// The opened group's own summary, beside its machines.
function GroupSummary({ g, windowMs, from, to }: { g: GroupTargets; windowMs: number; from?: string; to?: string }): JSX.Element {
  const actual = g.targets.reduce((n, t) => n + t.actual, 0);
  const target = g.targets.reduce((n, t) => n + t.due, 0);
  const pct = target ? actual / target : 0;
  // Same rules as the card it was opened from: the percentage and availability
  // take only what can be scored (0/0 is a dash, not NaN, and not a red 0%),
  // while the health strip takes the whole family — the card just promised
  // "SPG-06 needs attention"; the summary must not answer "all fine".
  const scorable = g.targets.length > 0;
  const allRows = g.slots.map(slotRow);
  // Same as the card this was opened from: pieces we can count but not score,
  // and the headline they belong in when nothing here has a dia.
  const offPieces = loosePiecesOf(g);
  const noTarget = !scorable;
  const made = noTarget ? offPieces : actual;
  const counted = allRows.some((r) => r.production != null);
  const anyDia = diasOf(g).length > 0;
  // The time split is a fact about the MACHINES, not about attainment, so it
  // takes the whole group. It used to take the scored ones only, which showed
  // Neckdrilling "runtime 0m" beside two machine cards reading 2h36m and
  // 3h35m — the same zero-that-is-not-true as the piece count.
  const run = allRows.reduce((n, r) => n + r.runningMs, 0);
  const idle = allRows.reduce((n, r) => n + r.idleMs, 0);
  const stop = allRows.reduce((n, r) => n + r.stoppedMs, 0);
  // Availability stays scored-only: it is runtime against the targets' own
  // windows, and a machine with no target has no window to be available in.
  // Neither has one entered by hand — it is in the pieces and in no time.
  const timed = g.targets.filter((t) => !t.row.manual);
  const scoredRun = timed.reduce((n, t) => n + t.row.runningMs, 0);
  const avail = windowMs > 0 && timed.length
    ? ` · ${Math.min(100, Math.round((scoredRun / (windowMs * timed.length)) * 100))}% availability` : '';
  const allByHand = allRows.length > 0 && allRows.every((r) => r.manual);
  // Seven day-queries only pay off when SOMETHING in the group counts pieces.
  const countable = scorable || g.unmeasured.some((u) => u.row.production != null);
  return (
    // Deliberately NOT the machine-card look: accent left rail + tinted ground
    // so the eye reads "this is the group's summary", not a sixth machine.
    <div className="rounded-2xl border border-accent/30 border-l-4 border-l-accent bg-accent/5 p-4 h-full flex flex-col">
      <div className="text-[9px] uppercase tracking-widest text-accent font-bold mb-1.5">Group summary</div>
      <div className="flex items-center gap-2 mb-2">
        <span className="w-7 h-7 rounded-lg bg-accent/15 flex items-center justify-center shrink-0"><Boxes size={14} className="text-accent" /></span>
        <div className="font-semibold text-sm text-primary truncate">{g.label}</div>
      </div>
      <div className="data text-3xl font-bold leading-tight tabular-nums whitespace-nowrap"
        style={{ color: scorable && target > 0 ? attainColor(pct) : 'rgb(var(--c-steel, 100 116 139))' }}>
        {scorable && target > 0 ? `${Math.round(pct * 100)}%` : noTarget && made > 0 ? fmtNum(made) : '—'}</div>
      <div className="label mt-0.5 mb-3">
        {noTarget
          ? (made > 0 ? (anyDia ? 'pcs · nothing to score yet' : allByHand ? 'pcs · no product given, so no target' : 'pcs · no dia set, so no target') : anyDia ? 'nothing to score yet' : 'nothing scorable in this window')
          : `${target > 0 ? 'of target' : 'no piece due yet'}${avail}`}
      </div>
      <div className="flex items-end justify-between gap-2">
        <div>
          <div className="data text-lg font-bold leading-none text-primary">{counted ? fmtNum(made) : '—'}</div>
          <div className="label mt-0.5">Produced</div>
          {!noTarget && offPieces > 0 && (
            <div className="text-[10px] text-steel mt-0.5" title="Made with no dia given, so not scored against a target">
              +{fmtNum(offPieces)} not scored
            </div>
          )}
        </div>
        <div className="text-right">
          {noTarget && !anyDia
            ? <><div className="text-sm font-semibold leading-none text-steel mt-1">No target</div><div className="label mt-0.5">{allByHand ? 'no product given' : 'dia not set'}</div></>
            : <><div className="data text-lg font-bold leading-none text-steel">{noTarget ? '—' : fmtTarget(target)}</div><div className="label mt-0.5">Target</div></>}
        </div>
      </div>
      {!noTarget ? <div className="mt-2 mb-3"><Bar actual={actual} target={target} /></div>
        : <div className="mt-2 mb-3 text-[10px] text-steel">{anyDia ? '' : allByHand ? 'The target follows from the product picked in “Add production”.' : 'Set a dia on these machines to score them against a target.'}</div>}
      {allByHand ? <div className="mb-3"><ShiftTimes from={from} to={to} downMs={stop} /></div> : (
        <div className="grid grid-cols-3 gap-1.5 mb-3">
          <TimeStat label="Runtime" ms={run} color={TEAL} />
          <TimeStat label="Idle" ms={idle} color={AMBER} />
          <TimeStat label="Stopped" ms={stop} color={RED} />
        </div>
      )}
      <div className="space-y-1.5">
        <AttentionLine rows={allRows} />
        <StatusDots rows={allRows} unmeasured={new Set(g.unmeasured.map((u) => u.row.code))} />
      </div>
      {/* Seven day-queries for a group where NOTHING counts pieces would draw
          a chart stuck on "Reading the week's history…" forever. A group with
          no dia still counts pieces, and gets the chart in pieces mode. */}
      {countable && <GroupWeekChart g={g} />}
    </div>
  );
}

// The group's LAST 7 DAYS as day bars — the line-dashboard's "month wise"
// chart at week scale. Each bar reads from the same activity engine (one
// cached query per day; finished days never refetch), and each day's target is
// the same net-window model as everything else: the day's span at each
// machine's frozen rate, breaks excluded.
//
// TWO MODES, because a group with no dia has a week worth seeing too:
//   · % of target, when any machine here has a rate to be measured against, or
//     had its pieces typed in with their dia on any of these days;
//   · pieces per day, when none has — scaled to the group's own best day, which
//     is the only honest scale available when there is nothing to divide by.
// Which one is showing is printed above the bars, so a 90 in pieces mode is
// never read as 90%.
function GroupWeekChart({ g }: { g: GroupTargets }): JSX.Element {
  const { shifts, breaks } = useAppConfig();
  const nowMin = Math.floor(Date.now() / 60_000) * 60_000;
  const days = useMemo(() => {
    // PRODUCTION days (07:00 → 07:00 with this plant's shifts), anchored the
    // same way the Today/Yesterday filters are — so a bar and the Yesterday
    // filter always quote the same pieces.
    const anchor = new Date(); anchor.setHours(0, 0, 0, 0);
    if (nowMin < shiftDayOn(shifts, anchor).from.getTime()) anchor.setDate(anchor.getDate() - 1);
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(anchor); d.setDate(d.getDate() - (6 - i));
      const win = shiftDayOn(shifts, d);
      const from = win.from.getTime();
      const to = Math.min(win.to.getTime(), nowMin);
      return {
        from, to,
        fromISO: new Date(from).toISOString(), toISO: new Date(to).toISOString(),
        label: win.from.toLocaleDateString(undefined, { weekday: 'short' }),
        date: win.from.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }),
      };
    });
  }, [nowMin, shifts]);

  // Every machine in the group, scored or not — pieces mode needs the ones
  // without a rate, and % mode ignores them anyway (no rate, no contribution).
  const codes = useMemo(
    () => new Set([...g.targets.map((t) => t.row.code), ...g.unmeasured.map((u) => u.row.code)]),
    [g],
  );
  const rates = useMemo(() => new Map(g.targets.filter((t) => !t.row.manual).map((t) => [t.row.code, t.processingSec])), [g]);
  const results = useQueries({
    queries: days.map((d) => ({
      queryKey: ['activity', d.fromISO, d.toISO],
      queryFn: () => machineApi.activity({ from: d.fromISO, to: d.toISO }),
      // A finished day never changes; only today keeps moving.
      staleTime: d.to < nowMin ? 30 * 60_000 : 60_000,
    })),
  });

  const bars = days.map((d, i) => {
    const res = results[i].data;
    const netMs = windowNetMs(d.from, d.to, breaks);
    // `actual`/`target` are the SCORED pair — a machine with no rate must not
    // land in the numerator of a percentage it has no denominator for.
    // `pieces` is every machine in the group, which is what pieces mode draws.
    let actual = 0, target = 0, pieces = 0, seen = false;
    for (const row of res?.data ?? []) {
      if (!codes.has(row.code) || row.production == null) continue;
      seen = true;
      pieces += row.production;
      // Entered by hand: that day's own dias, over the hours typed for them.
      const typed = row.manual ? typedScore(row.products) : null;
      if (typed) { actual += typed.pieces; target += typed.target; }
      const sec = row.manual ? 0 : rates.get(row.code);
      if (!sec) continue;
      actual += row.production;
      target += targetUnits(sec, netMs);
    }
    return { ...d, actual, target, pieces, seen, pct: target > 0 ? actual / target : null };
  });
  const byPieces = rates.size === 0 && !bars.some((b) => b.target > 0);
  const anyData = byPieces ? bars.some((b) => b.seen) : bars.some((b) => b.pct != null);
  // Pieces have no natural ceiling, so the week scales to its own best day.
  const peak = Math.max(1, ...bars.map((b) => b.pieces));

  return (
    <div className="mt-3 pt-3 border-t border-line flex-1 flex flex-col min-h-[120px]">
      <div className="label mb-2">This week · {byPieces ? 'pieces' : '% of target'}</div>
      {!anyData ? (
        <div className="text-[10px] text-steel flex-1">Reading the week's history…</div>
      ) : (
        <div className="flex items-end gap-1.5 flex-1" style={{ minHeight: 80 }}>
          {bars.map((b) => {
            const pct = b.pct ?? 0;
            // % mode caps the scale at 120% so an over-target day doesn't
            // flatten the rest; pieces mode scales to the week's best day.
            const show = byPieces ? b.seen : b.pct != null;
            const h = byPieces ? (b.pieces / peak) * 100 : (Math.min(pct, 1.2) / 1.2) * 100;
            const color = byPieces ? TEAL : attainColor(pct);
            return (
              <div key={b.from} className="flex-1 h-full flex flex-col items-center justify-end group/bar cursor-default"
                title={byPieces
                  ? `${b.label} ${b.date} · ${fmtNum(b.pieces)} pcs${b.seen ? '' : ' · no data'}`
                  : `${b.label} ${b.date} · ${fmtNum(b.actual)} / ${fmtTarget(b.target)} pcs${b.pct != null ? ` · ${Math.round(pct * 100)}%` : ' · no data'}`}>
                {show && (
                  <span className="data text-[9px] font-bold mb-0.5 opacity-70 group-hover/bar:opacity-100 transition-opacity" style={{ color }}>
                    {byPieces ? fmtNum(b.pieces) : Math.round(pct * 100)}
                  </span>
                )}
                <div className="w-full rounded-t transition-all group-hover/bar:brightness-110"
                  style={{ height: `${show ? Math.max(h, 3) : 0}%`, background: show ? color : TRACK }} />
              </div>
            );
          })}
        </div>
      )}
      <div className="flex gap-1.5 mt-1 border-t border-line pt-1">
        {bars.map((b) => (
          <div key={b.from} className="flex-1 text-center text-[9px] text-steel">{b.label}</div>
        ))}
      </div>
    </div>
  );
}

// One machine inside an opened group — donut, produced/target, own time split.
function MachineTargetCard({ t, onOpen }: { t: TargetRow; onOpen: () => void }): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const warming = t.due === 0;
  const pct = t.due > 0 ? t.actual / t.due : 0;
  const color = warming ? (t.actual > 0 ? TEAL : SLATE) : attainColor(pct);
  const rate = hourlyRate(t.processingSec);
  return (
    <button onClick={onOpen} className="card p-3.5 w-full flex flex-col text-left transition-all hover:shadow-md hover:border-accent/30 group" title="Open this machine's board">
      <div className="flex items-center gap-3">
        <Donut size={76} thickness={8} emptyColor={TRACK} segments={ringOf(t, color)}>
          <span className="data text-sm font-bold leading-tight tabular-nums" style={{ color }}>{warming ? '—' : `${Math.round(pct * 100)}%`}</span>
        </Donut>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="data font-bold text-xs text-primary truncate group-hover:text-accent transition-colors" title={mTitle(t.row.code)}>{mName(t.row.code)}</span>
            <StatusPill status={t.row.status} title={pillTitle(t.row)} />
          </div>
          <div className="flex items-center gap-1 mt-1 text-[10px] text-steel truncate">
            <Ruler size={10} className="shrink-0" /><span className="data font-medium text-primary">{t.dia}</span>
          </div>
          <div className="text-[10px] text-steel mt-0.5 truncate">
            {t.stage} · {secToMinPerPc(t.processingSec)} min/pc · {fmtTarget(rate)}/hr
          </div>
          <div className="flex items-baseline gap-1 mt-1">
            <span className="data text-base font-bold leading-none" style={{ color }}>{fmtNum(t.actual)}</span>
            {/* Whole pieces only. "0.62 behind" is not a state a shift can be
                in, and it was on every card for the first minutes of a window. */}
            <span className="text-xs font-semibold text-primary/80">
              {againstDue(t)}
            </span>
          </div>
        </div>
      </div>
      <div className="mt-2.5"><Bar actual={t.actual} target={t.due} /></div>
      {/* This machine's OWN split of the window */}
      <div className="grid grid-cols-4 gap-1.5 mt-2.5">
        <TimeStat label="Runtime" ms={t.row.runningMs} color={TEAL} />
        <TimeStat label="Idle" ms={t.row.idleMs} color={AMBER} />
        <TimeStat label="Stopped" ms={t.row.stoppedMs} color={RED} />
        <TimeStat label="Downtime" ms={t.row.idleMs + t.row.stoppedMs} color="#991B1B" />
      </div>
    </button>
  );
}

// Made, inside the ring, over the target it is measured against — both read from
// across the floor, the target a step down in size and weight.
function TargetDonut({ t }: { t: TargetRow }): JSX.Element {
  const warming = t.due === 0;
  const color = warming ? (t.actual > 0 ? TEAL : SLATE) : attainColor(t.actual / t.due);
  return (
    <div className="flex justify-center">
      <Donut size={150} thickness={16} emptyColor={TRACK} segments={ringOf(t, color)}>
        <span className="data text-3xl font-bold leading-none text-primary">{fmtNum(t.actual)}</span>
        {warming ? (
          <>
            <span className="text-[11px] text-steel mt-1 leading-tight">part produced</span>
            {t.firstDueAt ? (
              <>
                <span className="text-[11px] text-steel mt-1.5 leading-tight">target from</span>
                <span className="data text-lg font-bold leading-tight text-primary/70">{clockHM(t.firstDueAt)}</span>
              </>
            ) : <span className="text-[11px] text-steel mt-1.5 leading-tight">under 1 piece due</span>}
          </>
        ) : (
          <>
            <span className="mt-1.5 leading-none whitespace-nowrap">
              <span className="text-xs text-steel">of </span>
              <span className="data text-2xl font-bold text-primary/70">{fmtNum(t.due)}</span>
            </span>
            <span className="text-[11px] text-steel mt-1 leading-tight">part produced</span>
          </>
        )}
      </Donut>
    </div>
  );
}

// ── OPERATOR · one assigned machine, everything on one board ─────────────────
// Read at arm's length on the floor, so it leads with the two questions an
// operator — and a supervisor walking past — both ask: what has it MADE, and
// where has the TIME gone. Both sit in the first row, in the largest type on
// the board. The time split used to wait under the hourly chart, a scroll away
// on the screens these run on. `wide`: this board has the row to itself, so
// the time tiles sit four across.
function OperatorMachineBoard({ t, windowMs, from, to, fullDay, wide = false }: {
  t: TargetRow; windowMs: number; from?: string; to?: string; fullDay?: boolean; wide?: boolean;
}): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const pct = t.due > 0 ? t.actual / t.due : 0;
  const rate = hourlyRate(t.processingSec);
  // The window's planned time leaves the breaks out, and a machine that runs
  // through lunch would read 107% — availability tops out at all of it.
  const availPct = windowMs > 0 ? Math.min(100, Math.round((t.row.runningMs / windowMs) * 100)) : 0;
  const madePerHr = windowMs > 0 ? t.actual / (windowMs / 3600_000) : 0;
  // Until one whole piece is due, the window is too young to score: on PC07's
  // 18-minute dia, four minutes into a shift, one piece against 0.2 due read
  // "1 of <1", "501%", "Ahead 0" and "16.7/hr". Until then the ring says when
  // the first target piece falls due, and the percentages wait for it.
  const warming = t.due === 0;
  const firstDue = t.firstDueAt;
  const color = warming ? (t.actual > 0 ? TEAL : SLATE) : attainColor(pct);
  const lead = t.diff;
  return (
    <div className="card p-4">
      {/* Header strip — machine · dia · stage · rate, like the operator screen's part strip */}
      <div className="flex items-center gap-2.5 flex-wrap pb-3 border-b border-line">
        <span className="data font-bold text-sm text-primary" title={mTitle(t.row.code)}>{mName(t.row.code)}</span>
        <StatusPill status={t.row.status} title={pillTitle(t.row)} />
        {/* The dia is what the operator checks the job against — readable, not a footnote. */}
        <span className="inline-flex items-center gap-1.5 pill bg-accent/10 text-accent data !text-[13px] !font-semibold !px-2.5 !py-1"><Ruler size={13} /> {t.dia}</span>
        <span className="text-[11px] text-steel ml-auto">{t.stage} · {fmtProcessing(t.processingSec)}/pc · target {fmtTarget(rate)}/hr</span>
      </div>

      {/* First row: what it has made, beside where the time went */}
      <div className="mt-4 grid gap-5 md:grid-cols-[auto_minmax(0,1fr)] items-center">
        <TargetDonut t={t} />
        <MachineTime run={t.row.runningMs} idle={t.row.idleMs} stop={t.row.stoppedMs} wide={wide} />
      </div>

      <div className="mt-4 space-y-2">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          <Stat label="Performance" value={warming ? '—' : `${Math.round(pct * 100)}%`} color={warming ? SLATE : color}
            sub={warming ? (firstDue ? `from ${clockHM(firstDue)}` : 'under 1 piece due') : 'of target'} />
          <Stat label="Availability" value={`${availPct}%`} color={availPct >= 75 ? TEAL : availPct >= 50 ? AMBER : RED} sub="runtime share" />
          {/* Whole pieces an hour; the colour from the unrounded figures. */}
          <Stat label="Actual rate" value={warming ? '—' : `${wholeRate(madePerHr)}/hr`} color={warming ? SLATE : madePerHr >= rate ? TEAL : AMBER}
            sub={`target ${fmtTarget(rate)}/hr`} />
          <Stat label={lead === 0 ? 'On target' : lead > 0 ? 'Ahead' : 'Behind'} value={String(Math.abs(lead))} color={lead >= 0 ? TEAL : RED} sub="pcs vs target" />
        </div>
        <Bar actual={t.actual} target={t.due} />
      </div>

      {/* Hour-by-hour, inline — the operator watches this live */}
      {from && to && (
        <div className="mt-4">
          <div className="label mb-1.5">Hourly production</div>
          <HourlyBars code={t.row.code} from={from} to={to} perHr={rate} height={140} fullDay={fullDay} />
        </div>
      )}

      {t.row.productionFrom && (
        <div className="text-[10px] text-steel mt-2">Pieces counted at {t.row.productionFrom}</div>
      )}
    </div>
  );
}

// ── Machine time — the window as the machine spent it ────────────────────────
// Four readings in big type, then one bar of their proportions: the bar shows
// at a glance what the numbers say exactly, and the tiles are its legend —
// same colour, same order. Downtime is shown as what it is, the sum of idle
// and stopped, so nobody adds four numbers in their head.
// Signal lost (no data from the machine at all) is not on this board: on the
// floor it read as the machine's own time, and it is the collector's or the
// network's. It lives on the machine's card on the Machines page instead.
function MachineTime({ run, idle, stop, wide }: {
  run: number; idle: number; stop: number; wide: boolean;
}): JSX.Element {
  const seen = run + idle + stop;
  const share = (ms: number): number => (seen > 0 ? (ms / seen) * 100 : 0);
  const segs = [
    { key: 'run', label: 'Runtime', ms: run, cls: 'bg-running' },
    { key: 'idle', label: 'Idle', ms: idle, cls: 'bg-idle' },
    { key: 'stop', label: 'Stopped', ms: stop, cls: 'bg-stopped' },
  ].filter((s) => s.ms > 0);
  const size = wide ? 'text-3xl xl:text-4xl' : 'text-3xl';
  return (
    <div className="min-w-0">
      <div className="label mb-2">Machine time</div>
      {/* Four across only where four fit a long day ("13h 44m") at full size. */}
      <div className={`grid gap-2 ${wide ? 'grid-cols-2 xl:grid-cols-4' : 'grid-cols-2'}`}>
        <TimeTile label="Runtime" ms={run} tone="running" size={size} />
        <TimeTile label="Idle" ms={idle} tone="idle" size={size} />
        <TimeTile label="Stopped" ms={stop} tone="stopped" size={size} />
        <TimeTile label="Downtime" ms={idle + stop} tone="down" size={size} note="idle + stopped" />
      </div>
      <div className="mt-3 flex h-3 rounded-full overflow-hidden bg-line" role="img"
        aria-label={segs.length ? segs.map((s) => `${s.label} ${fmtDuration(s.ms)}`).join(', ') : 'No time measured yet'}>
        {segs.map((s) => (
          <div key={s.key} className={`h-full ${s.cls}`} title={`${s.label} · ${fmtDuration(s.ms)} · ${Math.round(share(s.ms))}%`}
            style={{ width: `${share(s.ms)}%` }} />
        ))}
      </div>
    </div>
  );
}

const TONE = {
  running: { box: 'bg-running/10 border-running/25', num: 'text-running' },
  idle:    { box: 'bg-idle/10 border-idle/25', num: 'text-idle' },
  stopped: { box: 'bg-stopped/10 border-stopped/25', num: 'text-stopped' },
  down:    { box: 'bg-base border-line', num: 'text-primary' },
} as const;
// The dot names the state; Downtime's is half idle, half stopped — what it adds up.
const DOT: Record<keyof typeof TONE, string> = {
  running: 'rgb(var(--c-running))',
  idle: 'rgb(var(--c-idle))',
  stopped: 'rgb(var(--c-stopped))',
  down: 'linear-gradient(90deg, rgb(var(--c-idle)) 50%, rgb(var(--c-stopped)) 50%)',
};

function TimeTile({ label, ms, tone, size, note }: {
  label: string; ms: number; tone: keyof typeof TONE; size: string; note?: string;
}): JSX.Element {
  // Nothing to report is not an alarm: a tile that reads 0m goes quiet (its
  // dot keeps the colour, for the bar's legend), so red means stopped time
  // only when there is some.
  const quiet = Math.round(ms / 60_000) === 0;
  const s = TONE[tone];
  return (
    <div className={`rounded-xl border px-3 py-2.5 min-w-0 ${quiet ? 'bg-base border-line' : s.box}`} title={`${label}: ${fmtDuration(ms)}`}>
      <div className="flex items-center gap-1.5">
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: DOT[tone] }} />
        <span className="label truncate">{label}</span>
      </div>
      <div className={`mt-1.5 ${size} ${quiet ? 'text-steel' : s.num}`}><BigDuration ms={ms} /></div>
      {note && <div className="text-[10px] text-steel mt-1 truncate">{note}</div>}
    </div>
  );
}

// Hours and minutes with the units a step below the digits — large enough to
// read across the floor ("6h 20m", not "6 20"), small enough that the digits
// still lead.
function BigDuration({ ms }: { ms: number }): JSX.Element {
  const total = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(total / 60), m = total % 60;
  const unit = 'text-[0.65em] font-semibold opacity-85 ml-[0.08em]';
  return (
    <span className="data font-bold leading-none whitespace-nowrap">
      {h > 0 && <>{h}<span className={`${unit} mr-[0.3em]`}>h</span></>}
      {m}<span className={unit}>m</span>
    </span>
  );
}

function Stat({ label, value, sub, color }: { label: string; value: string; sub?: string; color: string }): JSX.Element {
  return (
    <div className="rounded-lg border border-line bg-base px-2.5 py-1.5">
      <div className="label truncate">{label}</div>
      <div className="data text-lg font-bold leading-none mt-0.5" style={{ color }}>{value}</div>
      {sub && <div className="text-[9px] text-steel mt-0.5 truncate">{sub}</div>}
    </div>
  );
}

// ── Hour-by-hour bars with the target/hr line ────────────────────────────────
// Real confirmed counter steps from /machines/:code/hourly; windows are
// clipped to the endpoint's 7-day cap.
function HourlyBars({ code, from, to, perHr, height = 160, fullDay = false }: {
  code: string; from: string; to: string; perHr: number | null; height?: number; fullDay?: boolean;
}): JSX.Element {
  const HOUR = 3600_000;
  const { breaks } = useAppConfig();
  // Clamp "now" to the MINUTE: a raw Date.now() here lands in the query key,
  // and a millisecond-fresh key per render is a self-sustaining refetch loop
  // whenever the window's `to` is still in the future (a running hour/shift).
  const nowMin = Math.floor(Date.now() / 60_000) * 60_000;
  const winFrom = new Date(from).getTime(), winTo = new Date(to).getTime();
  // Buckets sit on the plant's LOCAL clock hours (07:00–08:00), never UTC's:
  // the request's `from` is a local hour boundary and the server anchors its
  // bucket grid to it.
  const alignHour = (ms: number) => { const d = new Date(ms); d.setMinutes(0, 0, 0); return d.getTime(); };

  let fromMs: number, renderEnd: number;
  if (fullDay) {
    // Today / Yesterday → the whole calendar day, midnight to midnight; the
    // hours still to come stay on the frame as empty slots.
    const d = new Date(from); d.setHours(0, 0, 0, 0);
    fromMs = d.getTime();
    renderEnd = fromMs + 24 * HOUR;
  } else {
    // Default frame: the last 8 hours of the window.
    const end = Math.min(new Date(to).getTime(), nowMin);
    fromMs = alignHour(Math.max(new Date(from).getTime(), end - 8 * HOUR));
    renderEnd = end;
  }
  const fetchTo = Math.min(renderEnd, nowMin);
  const fromISO = new Date(fromMs).toISOString();
  const toISO = new Date(fetchTo).toISOString();

  const { data } = useQuery({
    queryKey: ['machine-hourly', code, fromISO, toISO],
    queryFn: () => machineApi.hourly(code, { from: fromISO, to: toISO }),
    enabled: fetchTo > fromMs,
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });

  // Each hour is judged on what it owed, in whole pieces, as the legend prints
  // the target: its share of the window with the breaks taken out, and for the
  // hour still running only what was due by now. An 18-minute dia is 3.33 an
  // hour and a clock hour holds 3 of its pieces (4 every third hour), so
  // "made ≥ 3.33" turned a machine on pace amber two hours in three.
  const bars = useMemo(() => {
    const made = new Map((data?.data.hours || []).map((h) => [new Date(h.t).getTime(), h.made]));
    const out: { t: number; made: number; future: boolean; running: boolean; goal: number | null }[] = [];
    for (let b = fromMs; b < renderEnd; b += HOUR) {
      const s = Math.max(b, winFrom), e = Math.min(b + HOUR, nowMin, winTo);
      const due = perHr == null ? null : e > s ? perHr * (windowNetMs(s, e, breaks) / HOUR) : 0;
      out.push({
        t: b, made: made.get(b) || 0, future: b >= nowMin, running: b < nowMin && nowMin < b + HOUR,
        goal: due == null ? null : due >= 1 ? Math.floor(due) : due,
      });
    }
    return out;
  }, [data, fromMs, renderEnd, nowMin, perHr, winFrom, winTo, breaks]);
  // With no target there is nothing to fall short OF, and amber bars would
  // read as "under target" on a machine that has none. Unscored hours are
  // simply what was made.
  const scored = perHr != null;
  const met = (b: { made: number; goal: number | null }): boolean =>
    !scored || (b.goal != null && b.made >= b.goal);
  const max = Math.max(...bars.map((b) => b.made), perHr || 0, 1);
  // The count over each bar is read from across the floor like the rest of
  // the board, so the tallest bar leaves it a strip: the bars and the target
  // line are scaled into the height under it, and a count never sits on the line.
  const LABEL_PX = 30;
  const plot = Math.max(40, height - LABEL_PX);

  const hh2 = (ms: number) => String(new Date(ms).getHours()).padStart(2, '0');
  const slot = (ms: number) => `${hh2(ms)}-${hh2(ms + HOUR)}`;

  if (!data && fetchTo > fromMs) return <div className="py-6 text-center text-sm text-steel">Counting the hours…</div>;
  if (data && data.data.key == null) return <div className="py-6 text-center text-sm text-steel">This machine publishes no production counter — hourly bars need one.</div>;

  return (
    <div className="overflow-x-auto pb-1">
      <div className="relative" style={{ minWidth: Math.max(bars.length * 40, 280) }}>
        {perHr != null && (
          <div
            className="absolute left-0 right-0 border-t-2 border-dashed border-stopped/60 z-10 pointer-events-none"
            style={{ top: `${LABEL_PX + (1 - perHr / max) * plot}px` }}
            title={`Target ${fmtTarget(perHr)}/hr`}
          />
        )}
        <div className="flex items-end gap-1.5" style={{ height }}>
          {bars.map((b) => (
            <div key={b.t} className="flex-1 min-w-[32px] flex flex-col items-center justify-end h-full"
              title={`${slot(b.t)} · ${b.future ? 'upcoming' : `${b.made} pcs${b.running ? ' so far' : ''}${b.goal != null ? ` · ${fmtTarget(b.goal)} due${b.running ? ' by now' : ''}` : ''}`}`}>
              {/* Over the target line, never under it: an hour just short of
                  target puts its count right where the line runs. */}
              {b.made > 0 && <span className="relative z-20 data text-[22px] font-bold leading-none mb-1 px-0.5 py-px rounded bg-surface/85 whitespace-nowrap" style={{ color: met(b) ? TEAL : AMBER }}>{b.made}</span>}
              <div
                className="w-full rounded-t"
                style={{
                  height: `${(b.made / max) * plot}px`,
                  background: met(b) ? TEAL : AMBER,
                  // The hour still running is not a verdict yet — drawn lighter.
                  opacity: b.running ? 0.55 : 1,
                  minHeight: b.made > 0 ? 3 : 0,
                }}
              />
            </div>
          ))}
        </div>
        <div className="flex gap-1.5 mt-1.5 border-t border-line pt-1.5">
          {bars.map((b) => (
            <div key={b.t}
              className={`flex-1 min-w-[32px] text-center data text-[11px] font-semibold tracking-tight tabular-nums ${
                b.future ? 'text-steel/40' : 'text-primary'}`}>
              {slot(b.t)}
            </div>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-4 mt-2 text-[10px] text-steel">
        {scored ? (
          <>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2 rounded-sm" style={{ background: TEAL }} /> met the hour's target</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2 rounded-sm" style={{ background: AMBER }} /> under target</span>
          </>
        ) : (
          <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2 rounded-sm" style={{ background: TEAL }} /> pieces made this hour</span>
        )}
        {bars.some((b) => b.running && b.made > 0) && (
          <span className="inline-flex items-center gap-1.5"><span className="w-3 h-2 rounded-sm" style={{ background: `linear-gradient(90deg, ${TEAL} 50%, ${AMBER} 50%)`, opacity: 0.55 }} /> lighter = this hour so far</span>
        )}
        {perHr != null && <span className="inline-flex items-center gap-1.5"><span className="w-4 border-t-2 border-dashed border-stopped/60" /> target {fmtTarget(perHr)}/hr</span>}
      </div>
    </div>
  );
}
