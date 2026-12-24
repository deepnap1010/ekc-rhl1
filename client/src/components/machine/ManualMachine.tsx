// client/src/components/machine/ManualMachine.tsx
// A machine nobody's collector posts for, and the pieces somebody types for it.
//
// The plant has machines with no PLC on them. They still make pieces, and a
// section whose card cannot show those pieces reports a total that is simply
// wrong. So: register the machine by hand, pick the group it belongs to, and
// enter its production a shift at a time.
//
// No runtime and no idle — not because it would be hard, but because nobody
// could answer honestly. There is no signal on the machine; a number typed into
// a "runtime" box would be a guess wearing the clothes of a measurement, and it
// would feed availability and OEE as though it had been observed. What it does
// have is a SHIFT: every screen shows its pieces and the shift's own clock times.
//
// What a person does know is which dia it ran, from when to when — so its pieces
// have a target: what the dia's cycle time allows in the hours typed for it, and
// in no other hours. On pipe cutting they also know when it was off, and why:
// there the stops are typed on the same form (which machines those are is the
// server's answer, `takesDowntime`), and count as downtime wherever it is shown.
//
// Entries are correction-book rows underneath (pieces with time: null and the dia
// frozen on them, a stop with state: 'stopped'). That is deliberate and not a
// shortcut: the book is already read by the cards, the group totals, the reports
// and the Excel review, it is already signed and revocable, and two machineries
// for "what this machine really did" would eventually disagree.
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient, keepPreviousData, type QueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { PlusCircle, PauseCircle, Boxes, Check, RotateCcw, Hash, Trash2, AlertTriangle, Clock, X } from 'lucide-react';
import Modal from '../Modal';
import { machineApi, correctionApi } from '../../api/endpoints';
import { useMachineGroups } from '../../hooks/useMachineGroups';
import { useAppConfig } from '../../hooks/useAppConfig';
import { shiftWindowAt, shiftWindowOn, momentInShift, hoursInShift, type ShiftTiming } from '../../lib/settings';
import { fmtDuration, fmtNum } from '../../lib/format';
import { breakOverlapMs, targetUnits, fmtTarget, pctOfTarget, secToMinPerPc } from '../../lib/targets';
import { groupOf } from '../../lib/machineOrder';
import { shiftDayOn, windowIsLive } from '../../store/filters';
import { useAuthStore } from '../../store/auth';
import { toast } from '../../store/toast';
import type { EntryLine, HourlyProduction, MadeOf, ProductChoice, TypedStop } from '../../types/api';

const dayISO = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const atMidnight = (iso: string): Date => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y || 1970, (m || 1) - 1, d || 1);
};
const hhmm = (d: Date): string =>
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const dayLabel = (d: Date): string =>
  d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });

// ── register one ────────────────────────────────────────────────────────────
export function AddMachineModal({ onClose }: { onClose: () => void }): JSX.Element {
  const qc = useQueryClient();
  const groups = useMachineGroups();
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<string | null>(null);   // null = the select was not touched
  const [saving, setSaving] = useState(false);
  // Its sisters may sit in a group somebody made. Left to its code it would not
  // join them but open a second card of the same name, so their group is the
  // default — in plain sight, and one click away from "leave it to the code".
  const family = code.trim() ? groupOf({ code: code.trim() }).key : '';
  const sisters = family ? (groups || []).filter((g) => g.machineRefs.some((r) => groupOf({ code: r }).key === family)) : [];
  const groupId = picked ?? (sisters.length === 1 ? sisters[0]._id : '');

  const save = async (): Promise<void> => {
    const c = code.trim();
    if (!c) return;
    setSaving(true);
    try {
      const r = await machineApi.create({ code: c, name: name.trim() || undefined, groupId: groupId || undefined });
      await qc.invalidateQueries({ queryKey: ['machines'] });
      await qc.invalidateQueries({ queryKey: ['machine-groups'] });
      await qc.invalidateQueries({ queryKey: ['machine-labels'] });
      toast.success(r.data?.group ? `${c} added to ${r.data.group}` : `${c} added`);
      onClose();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not add the machine');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal icon={PlusCircle} onClose={onClose} maxW="max-w-lg" title="Add a machine"
      subtitle="For a machine with no collector on it. You type its production; the app never guesses its time.">
      <div className="space-y-4">
        <div>
          <div className="label mb-1.5">Machine code</div>
          <input className="input" autoFocus maxLength={40} placeholder="e.g. CUTTINGMACHINE09"
            value={code} onChange={(e) => setCode(e.target.value)} />
          <p className="text-[11px] text-steel mt-1">
            The code decides which card it lands on if you pick no group — CUTTINGMACHINE09 joins
            Cutting Machine by itself. It cannot be changed later.
          </p>
        </div>

        <div>
          <div className="label mb-1.5">Name <span className="text-steel/60">(optional)</span></div>
          <input className="input" maxLength={60} placeholder="What the floor calls it, e.g. PC09"
            value={name} onChange={(e) => setName(e.target.value)} />
        </div>

        <div>
          <div className="label mb-1.5">Group <span className="text-steel/60">(optional)</span></div>
          <div className="flex items-center gap-2">
            <Boxes size={15} className="text-steel shrink-0" />
            <select className="input" value={groupId} onChange={(e) => setPicked(e.target.value)}>
              <option value="">Leave it to the code</option>
              {(groups || []).map((g) => <option key={g._id} value={g._id}>{g.label}</option>)}
            </select>
          </div>
          {!groups?.length && (
            <p className="text-[11px] text-steel mt-1">
              No groups made yet — Settings → Machine Groups. Without one it still appears, on the card
              its code spells.
            </p>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          <p className="text-[11px] text-steel">Production is entered per shift, once it exists.</p>
          <button onClick={save} disabled={!code.trim() || saving}
            className="shrink-0 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
            {saving ? 'Adding…' : 'Add machine'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ── the way in ──────────────────────────────────────────────────────────────
/** Who may type a machine's production in — and only where writes land. */
export function useCanAddProduction(): boolean {
  const { readOnly } = useAppConfig();
  return useAuthStore((s) => s.can)('corrections', 'create') && !readOnly;
}

export function AddProductionButton({ onClick }: { onClick: () => void }): JSX.Element {
  return (
    <button type="button" onClick={onClick} title="Type in what this machine made in a shift"
      className="inline-flex items-center gap-1.5 shrink-0 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-white hover:bg-accent/90 transition-colors">
      <PlusCircle size={14} /> Add production
    </button>
  );
}

// ── the shift, and the stops: the only times there are ──────────────────────

/** The shifts a window touches. A day or more touches every one of them. */
function shiftsIn(shifts: ShiftTiming[], from: Date, to: Date): ShiftTiming[] {
  if (to.getTime() - from.getTime() >= 24 * 3600_000) return shifts;
  // The day before too: a night shift that opened last evening is still on.
  return shifts.filter((s) => [-1, 0, 1].some((off) => {
    const w = shiftWindowOn(s, new Date(from.getFullYear(), from.getMonth(), from.getDate() + off));
    return w.from < to && w.to > from;
  }));
}

/** The window's shifts by name and clock time — what a card shows where a
 *  measured machine shows its uptime, idle and stopped. With them, the downtime
 *  typed in for the window (`downMs`), when there is any. */
export function ShiftTimes({ from, to, downMs = 0 }: { from?: string; to?: string; downMs?: number }): JSX.Element | null {
  const { shifts } = useAppConfig();
  if (!from || !to || (!shifts.length && !downMs)) return null;
  const chip = 'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] whitespace-nowrap';
  return (
    <span className="flex flex-wrap gap-1.5">
      {shiftsIn(shifts, new Date(from), new Date(to)).map((s) => (
        <span key={s.name} className={`${chip} border-line bg-base`}>
          <Clock size={11} className="text-steel" />
          <span className="font-medium text-primary">{s.name}</span>
          <span className="data text-steel">{s.start}–{s.end}</span>
        </span>
      ))}
      {downMs > 0 && (
        <span className={`${chip} border-stopped/25 bg-stopped/5 text-stopped`} title="Downtime entered by hand in this window">
          <PauseCircle size={11} />
          <span className="font-medium">Downtime</span>
          <span className="data font-semibold">{fmtDuration(downMs)}</span>
        </span>
      )}
    </span>
  );
}

/** Above 90 % of target green, below 50 % red — the board's own colours. */
const toneOf = (pct: number): string => (pct > 90 ? 'text-running' : pct >= 50 ? 'text-idle' : 'text-stopped');

/** One shift: its name, its times, and what was entered for it — in all, and dia
 *  by dia (`made`). A button when there is something to do with it. */
function ShiftTile({ name, times, tag, pieces, empty, note, made, downMs = 0, picked, disabled, onClick, title }: {
  name: string; times: string; tag?: string;
  pieces: number | null; empty: ReactNode; note?: string;
  made?: MadeOf[]; downMs?: number;
  picked?: boolean; disabled?: boolean; onClick?: () => void; title?: string;
}): JSX.Element {
  const shell = `w-full flex flex-col rounded-xl border px-3 py-2.5 text-left ${picked ? 'border-accent bg-accent/5' : 'border-line bg-base'}`;
  const unnamed = made && pieces ? pieces - made.reduce((n, p) => n + p.pieces, 0) : 0;
  const body = (
    <>
      <span className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <span className="min-w-0">
          <span className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-primary truncate">{name}</span>
            {tag && <span className="pill bg-accent/10 text-accent !text-[9px] !px-1.5">{tag}</span>}
          </span>
          <span className="block data text-[11px] text-steel mt-0.5 whitespace-nowrap">{times}</span>
        </span>
        <span className="text-right shrink-0">
          {pieces != null
            ? <span className="whitespace-nowrap"><span className="data text-xl font-bold leading-none text-primary">{fmtNum(pieces)}</span><span className="text-[11px] text-steel"> pcs</span></span>
            : <span className="text-[11px] text-steel">{empty}</span>}
          {note && <span className="block text-[10px] text-steel mt-0.5 whitespace-nowrap">{note}</span>}
          {downMs > 0 && <span className="block text-[10px] text-stopped mt-0.5 whitespace-nowrap">{fmtDuration(downMs)} downtime</span>}
        </span>
      </span>
      {!!made && (made.length > 0 || unnamed > 0) && (
        <span className="block mt-2 pt-1.5 border-t border-line space-y-0.5">
          {made.map((p) => {
            const pct = pctOfTarget(p.pieces, p.target);
            return (
              <span key={p.from} className="flex items-baseline justify-between gap-2 text-[11px]">
                <span className="data font-medium text-primary truncate" title={`${p.dia} · ${p.stage} · ${secToMinPerPc(p.processingSec)} min/pc · ${hhmm(new Date(p.from))}–${hhmm(new Date(p.to))}`}>{p.dia}</span>
                <span className="data text-steel whitespace-nowrap">
                  {fmtNum(p.pieces)} / {fmtTarget(p.target)}{pct != null && <span className={`font-semibold ${toneOf(pct)}`}> {pct}%</span>}
                </span>
              </span>
            );
          })}
          {unnamed > 0 && <span className="block text-[11px] text-steel">{made.length ? `${fmtNum(unnamed)} pcs with no product: no target` : 'No product picked: no target'}</span>}
        </span>
      )}
    </>
  );
  if (!onClick) return <div className={shell}>{body}</div>;
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={title} aria-pressed={picked}
      className={`${shell} transition-colors enabled:hover:border-accent/50 disabled:opacity-55 disabled:cursor-not-allowed`}>{body}</button>
  );
}

/** "up to 11:02" — a figure typed before its shift was over covers only that much of it. */
const coversUpTo = (upTo: string | null | undefined, end: Date): string | undefined =>
  (upTo && new Date(upTo).getTime() < end.getTime() - 60_000 ? `up to ${hhmm(new Date(upTo))}` : undefined);

const WEEK_MS = 7 * 24 * 3600_000;
/** All that was typed in for a machine over a window — its shifts and its stops.
 *  One request, however many places on the screen show a part of it. The server
 *  answers for a week at most. The entry form asks for what it offers as well
 *  (`form`), and for the day it is on only: what is on record for one day must
 *  not stand there for the next while the answer is on its way. */
function useEntered(code: string, from: string, to: string, form = false): { tooLong: boolean; entered?: HourlyProduction; failed: boolean } {
  const tooLong = new Date(to).getTime() - new Date(from).getTime() > WEEK_MS;
  const { data, isError } = useQuery({
    queryKey: ['machine-hourly', code, from, to, ...(form ? ['form'] : [])],
    queryFn: () => machineApi.hourly(code, { from, to, ...(form && { form: '1' as const }) }),
    enabled: !tooLong,
    refetchInterval: 60_000,
    placeholderData: form ? undefined : keepPreviousData,
  });
  return { tooLong, entered: tooLong ? undefined : data?.data, failed: isError && !data };
}

/** A hand-entered machine's window, shift by shift. It stands where a measured
 *  machine shows its time split and its hourly bars. */
export function ManualShifts({ code, from, to, onAdd }: {
  code: string; from: string; to: string;
  /** Opens the entry form on one shift. Absent for whoever may not enter. */
  onAdd?: (from: string, to: string) => void;
}): JSX.Element {
  const { tooLong, entered } = useEntered(code, from, to);
  if (tooLong) return <div className="text-xs text-steel">Pick a day or a week to see each shift.</div>;
  if (!entered) return <div className="text-xs text-steel">Reading the shifts…</div>;
  const list = entered.shifts || [];
  if (!list.length) return <div className="text-xs text-steel">No shift falls in this window.</div>;
  const dated = new Set(list.map((s) => dayISO(new Date(s.from)))).size > 1;
  return (
    <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
      {list.map((s) => {
        const a = new Date(s.from), z = new Date(s.to);
        return (
          <ShiftTile key={s.from + s.name} name={s.name}
            times={`${hhmm(a)}–${hhmm(z)}${dated ? ` · ${dayLabel(a)}` : ''}`}
            tag={z.getTime() > Date.now() ? 'now' : undefined}
            pieces={s.pieces} empty="nothing entered" made={s.products ?? []}
            note={s.pieces != null && s.inWindow !== s.pieces ? `${fmtNum(s.inWindow ?? 0)} in this window` : coversUpTo(s.upTo, z)}
            onClick={onAdd && (() => onAdd(s.from, s.to))}
            title={onAdd && `${s.pieces != null ? 'Change' : 'Enter'} what it made in ${s.name}`} />
        );
      })}
    </div>
  );
}

/** The stops typed in over a window, under the shifts they fell in: why, from when
 *  to when, and how long. Nothing at all for a machine whose downtime is not typed in. */
export function ManualStops({ code, from, to, takes, downMs = 0, className = 'mt-4' }: {
  code: string; from: string; to: string;
  takes?: boolean;     // its downtime is typed in — "none entered" is worth saying
  downMs?: number;     // the window's total, for one too long to be listed
  className?: string;
}): JSX.Element | null {
  const { tooLong, entered } = useEntered(code, from, to);
  const stops = entered?.stops ?? [];
  if (!takes && !downMs && !stops.length) return null;
  const total = entered ? stops.reduce((n, s) => n + s.ms, 0) : downMs;
  const wide = new Date(to).getTime() - new Date(from).getTime() > 24 * 3600_000;
  const day = dayISO(new Date(from));
  return (
    <div className={className}>
      <div className="label mb-2">Downtime{total > 0 && <span className="data normal-case text-stopped"> · {fmtDuration(total)}</span>}</div>
      {tooLong ? <div className="text-xs text-steel">Pick a day or a week to see each stop.</div>
        : !entered ? <div className="text-xs text-steel">Reading the downtime…</div>
        : !stops.length ? <div className="text-xs text-steel">None entered.</div> : (
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {stops.map((s) => {
              const a = new Date(s.from), z = new Date(s.to), whole = z.getTime() - a.getTime();
              return (
                <div key={s.id ?? s.from} className="flex items-center gap-3 rounded-lg border border-line bg-base px-3 py-2">
                  <span className="w-2 h-2 rounded-full bg-stopped shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs font-medium text-primary truncate" title={s.reason}>{s.reason}</span>
                    <span className="block data text-[11px] text-steel mt-0.5 truncate">
                      {wide || dayISO(a) !== day ? `${dayLabel(a)} · ` : ''}{hhmm(a)}–{hhmm(z)}{s.by ? ` · ${s.by}` : ''}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="data text-sm font-bold text-stopped whitespace-nowrap">{fmtDuration(whole)}</span>
                    {whole - s.ms >= 60_000 && <span className="block text-[10px] text-steel whitespace-nowrap">{fmtDuration(s.ms)} in this window</span>}
                  </span>
                </div>
              );
            })}
          </div>
        )}
    </div>
  );
}

// ── one shift, one form, one Save ───────────────────────────────────────────
// What it made — each product with its own hours and its own count, because a
// shift can be changed over halfway — and, on pipe cutting, when it was off and
// why, right under it. The plant asked for exactly this and for no second form
// beside it (Dec 2026). It opens on what is on record for the shift, and Save
// writes the shift as it stands on the screen (PUT /corrections/shift).

/** Which shift the form opens on: the one the screen behind it is showing —
 *  or, when that is a whole day or week with today in it, the one on the floor. */
function opensOn(shifts: ShiftTiming[], from?: string, to?: string): { day: string; shiftName: string } {
  const now = new Date();
  if (from && to && new Date(from) <= now) {
    const shown = shiftWindowAt(shifts, new Date(from));
    if (shown && (new Date(to) <= shown.to || !windowIsLive(new Date(from), new Date(to)))) {
      return { day: dayISO(shown.from), shiftName: shown.shift.name };
    }
  }
  // The day is the one the shift CLOCKED IN on: at 3 a.m. the night shift
  // still belongs to yesterday. Between shifts, it is the one that just ended.
  const begun = [0, -1].flatMap((off) => shifts.map((s) => ({
    name: s.name, ...shiftWindowOn(s, new Date(now.getFullYear(), now.getMonth(), now.getDate() + off)),
  }))).filter((w) => w.from <= now).sort((x, y) => y.from.getTime() - x.from.getTime());
  const at = begun.find((w) => w.to > now) ?? begun[0];
  return at ? { day: dayISO(at.from), shiftName: at.name } : { day: dayISO(now), shiftName: shifts[0]?.name || '' };
}

/** Every figure that reads the book is stale after a write: board, cards,
 *  group totals, reports (not the per-card sparklines, which would be a request
 *  a card). The form's own two are waited for, so a second save cannot go out
 *  against what was there before the first. */
function refreshAfterEntry(qc: QueryClient): Promise<void> {
  const own = (k: unknown): boolean => k === 'machine-hourly' || k === 'corrections';
  void qc.invalidateQueries({ predicate: (q) => !own(q.queryKey[0]) && q.queryKey[0] !== 'machine-stats' });
  return qc.invalidateQueries({ predicate: (q) => own(q.queryKey[0]) });
}

type Win = { from: Date; to: Date };
/** A product as it stands in the form. */
interface ProductLine {
  key: string;
  was?: EntryLine;          // the entry on record it came from
  dia?: string | null;      // null = none on the list, undefined = still to be picked
  sec: number;              // the cycle time shown for it
  from: string;
  to: string | null;        // null = until the next one starts (lib/settings hoursInShift)
  pieces: string;
}
interface StopLine { key: string; was?: TypedStop; from: string; to: string; reason: string; own?: boolean }
interface ShiftForm { products: ProductLine[]; stops: StopLine[]; seen: string[] }

const FIRST = 'first';      // the line a shift with nothing on record opens on
const minute = (d: Date | string): number => Math.floor(new Date(d).getTime() / 60_000);
const inside = (l: { from: string; to: string }, w: Win): boolean => minute(l.from) >= minute(w.from) && minute(l.to) <= minute(w.to);
const touches = (l: { from: string; to: string }, w: Win): boolean => minute(l.from) < minute(w.to) && minute(l.to) > minute(w.from);
/** The first letter up: a message is a sentence. */
const sentence = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** A new line's product: the likely one, or still to be picked — or none at all,
 *  while no dia has a cycle time for the machine and there is nothing to pick. */
const firstPick = (offer?: HourlyProduction['form'], likely?: ProductChoice): Pick<ProductLine, 'dia' | 'sec'> =>
  ({ dia: likely?.id ?? (offer?.dias.length ? undefined : null), sec: likely?.sec ?? 0 });

/** The shift as it is on record, line by line — or, with nothing on record, one
 *  line for the whole of it, on the product the machine is most likely on.
 *  `fixed` = an entry this person may not change. */
function onRecord(win: Win, got: HourlyProduction, lines: EntryLine[], fixed: (e: EntryLine) => boolean): ShiftForm {
  const stops = (got.stops ?? []).filter((s) => touches(s, win));
  const its = lines.filter((e) => inside(e, win)).sort((a, b) => minute(a.from) - minute(b.from));
  return {
    seen: [...lines.map((e) => e.id), ...stops.flatMap((s) => s.id ?? [])],
    products: its.length ? its.map((e, i) => ({
      key: e.id, was: e, dia: e.product === undefined ? undefined : e.product?.id ?? null, sec: e.product?.sec ?? 0, from: hhmm(new Date(e.from)),
      // An end that only says "and then the next one" stays that: move the
      // change-over and it follows.
      to: !fixed(e) && [win.to, its[i + 1]?.from].some((t) => !!t && minute(t) === minute(e.to)) ? null : hhmm(new Date(e.to)),
      pieces: String(e.pieces),
    })) : lines.length ? [] : [{ key: FIRST, ...firstPick(got.form, got.form?.dias.find((d) => d.id === got.form?.suggest)), from: hhmm(win.from), to: null, pieces: '' }],
    stops: stops.filter((s) => inside(s, win)).map((s) => ({ key: s.id ?? s.from, was: s, from: hhmm(new Date(s.from)), to: hhmm(new Date(s.to)), reason: s.reason })),
  };
}

const NOT_LISTED = 'none';
const OWN_REASON = '\n';    // no reason on the plant's list can be this
const LATE_MS = 5 * 60_000; // clocks differ by a little — the server allows the same
const LISTED = 8;           // entries listed under the form before the rest is asked for

export function ManualProductionModal({ code, name, from, to, onClose }: {
  code: string; name?: string;
  from?: string; to?: string;    // the window on the screen it was opened from
  onClose: () => void;
}): JSX.Element {
  const qc = useQueryClient();
  const { shifts, breaks, readOnly, downtimeAsk } = useAppConfig();
  const can = useAuthStore((s) => s.can);
  const canWrite = useCanAddProduction();
  const canRead = can('corrections', 'view');
  const canRevoke = can('corrections', 'delete') && !readOnly;

  const [start] = useState(() => opensOn(shifts, from, to));
  const [day, setDay] = useState(start.day);
  const [shiftName, setShiftName] = useState(start.shiftName);
  // What is typed and not saved yet, by shift: a look at another one loses nothing.
  const [typed, setTyped] = useState<Record<string, ShiftForm>>({});
  const [refused, setRefused] = useState('');
  const [busy, setBusy] = useState(false);
  const lineNo = useRef(0);
  const [wide] = useState(() => window.innerWidth >= 640);   // on a phone a focused field brings the keyboard up over the form

  // What is on record for each shift of the day. Asked of the machine rather
  // than read out of the book, because adding and reading the book are two
  // permissions and an operator may hold only the first.
  const dayWin = useMemo(() => shiftDayOn(shifts, atMidnight(day)), [shifts, day]);
  const { entered, failed } = useEntered(code, dayWin.from.toISOString(), dayWin.to.toISOString(), true);
  const now = Date.now();
  // One helper for the window, the same one the filters and the dashboard use,
  // so a shift that crosses midnight lands on the same hours everywhere.
  const rows = shifts.map((s) => {
    const w = shiftWindowOn(s, atMidnight(day));
    // By its start as well as its name: where shifts overlap, the answer can
    // hold the same shift of the day before.
    const rec = entered?.shifts?.find((r) => r.name === s.name && Math.abs(new Date(r.from).getTime() - w.from.getTime()) < 12 * 3600_000);
    return { shift: s, ...w, rec: rec ?? null, key: `${day} ${s.name}` };
  });
  const sel = rows.find((r) => r.shift.name === shiftName) ?? rows[0] ?? null;
  const begun = !!sel && sel.from.getTime() < now;
  const running = begun && sel.to.getTime() > now;
  const lines = sel?.rec?.entries ?? [];
  // Your own line is yours to change. Somebody else's belongs to them, or to
  // whoever may withdraw entries — the server holds the same line.
  const whose = (was?: { mine?: boolean; by?: string }): string => (was && !was.mine && !canRevoke ? was.by || 'Somebody else' : '');
  const recorded = sel && entered ? onRecord(sel, entered, lines, (e) => !!whose(e)) : null;
  const mine = sel ? typed[sel.key] : undefined;
  const form = mine ?? recorded;
  const offer = entered?.form;

  const edit = (change: (f: ShiftForm) => ShiftForm): void => {
    if (!sel || !form) return;
    setRefused('');
    setTyped((t) => ({ ...t, [sel.key]: change(t[sel.key] ?? form) }));
  };
  const setProduct = (key: string, v: Partial<ProductLine>): void => edit((f) => ({ ...f, products: f.products.map((l) => (l.key === key ? { ...l, ...v } : l)) }));
  const setStop = (key: string, v: Partial<StopLine>): void => edit((f) => ({ ...f, stops: f.stops.map((l) => (l.key === key ? { ...l, ...v } : l)) }));
  const forget = (key: string): void => setTyped(({ [key]: _gone, ...rest }) => rest);

  // A dialog closes on a stray click beside it: ask before that costs somebody a typed shift.
  const close = (): void => {
    if (!Object.keys(typed).length || window.confirm('Close without saving what you typed?')) onClose();
  };

  // ── every line with its hours, its target, and what is wrong with it ──
  const until = new Date(sel ? Math.min(sel.to.getTime(), Math.floor(now / 60_000) * 60_000) : now);   // a shift still on: up to now
  const wrongHours = (a: Date | null, z: Date | null): string => {
    if (!sel) return '';
    const out = a && a >= sel.to ? a : z && z > sel.to ? z : null;
    if (out) return `${hhmm(out)} is not in ${sel.shift.name}, ${sel.shift.start}–${sel.shift.end}.`;
    const ahead = [a, z].find((t) => t && t.getTime() > now + LATE_MS);
    if (ahead) return `${hhmm(ahead)} has not come yet. Enter it up to now, and the rest later.`;
    return a && z && z <= a ? 'The end has to come after the start.' : '';
  };
  const clashes = (at: { a: Date | null; z: Date | null }[], i: number): boolean => {
    const { a, z } = at[i];
    return !!a && !!z && at.some((o, j) => j !== i && !!o.a && !!o.z && a < o.z && z > o.a);
  };
  const productHours = sel && form ? hoursInShift(sel, until, form.products).map((h) => ({ a: h.from, z: h.to })) : [];
  const products = (form?.products ?? []).map((l, i) => {
    const { a, z } = productHours[i], ms = a && z ? z.getTime() - a.getTime() : 0;
    const pause = ms > 0 ? breakOverlapMs(a!.getTime(), z!.getTime(), breaks) : 0;
    const count = /^\d+$/.test(l.pieces.trim()) ? Number(l.pieces) : null;
    // The opening line of a shift nobody has entered yet is a suggestion until a quantity is on it.
    const blank = l.key === FIRST && !l.pieces.trim();
    // An entry from before products were asked for may stay as it is.
    const unsaid = l.dia === undefined && !(l.was?.product === undefined && l.pieces === String(l.was?.pieces));
    return {
      l, a, z, ms, pause, count, blank, theirs: whose(l.was),
      target: l.dia && l.sec && ms > 0 ? targetUnits(l.sec, ms - pause) : null,
      wrong: wrongHours(a, z) || (clashes(productHours, i) ? 'Two products cannot run at the same time. One ends where the next begins.' : '')
        || (l.pieces.trim() && count === null ? 'The quantity is a whole number.' : ''),
      missing: unsaid ? 'pick the product' : !a ? 'type when it started' : !z ? 'type when it ended' : count === null ? 'type the quantity' : '',
    };
  });
  const stopHours = sel && form ? form.stops.map((l) => ({ a: momentInShift(sel, l.from), z: momentInShift(sel, l.to, true) })) : [];
  const stops = (form?.stops ?? []).map((l, i) => {
    const { a, z } = stopHours[i];
    return {
      l, a, z, ms: a && z ? Math.max(0, z.getTime() - a.getTime()) : 0, theirs: whose(l.was),
      wrong: wrongHours(a, z) || (clashes(stopHours, i) ? 'These minutes are entered twice.' : ''),
      missing: !a ? 'type when it stopped' : !z ? 'type when it ran again' : !l.reason.trim() ? `${l.own ? 'type' : 'pick'} the reason` : '',
    };
  });
  const offMs = stops.reduce((n, s) => n + s.ms, 0);

  // Every reason on the list, the ones kept for idle time too: nobody can tell
  // idle from stopped on a machine without a signal — it was off, and why.
  const reasons = (downtimeAsk?.reasons || []).map((r) => r.label);
  const mayType = !downtimeAsk || downtimeAsk.allowCustom || !reasons.length;

  // An entry that came or went since these lines were typed: somebody else has
  // been at this shift, and the server would refuse to write over it.
  const changed = !busy && !!mine && !!recorded && (recorded.seen.some((id) => !mine.seen.includes(id)) || mine.seen.some((id) => !recorded.seen.includes(id)));
  const kept = products.filter((p) => !p.blank);
  const nth = (what: string, i: number, of: number): string => (of > 1 ? `${what} ${i + 1}` : what);
  const todo = [
    ...products.map((p, i) => (p.blank ? '' : p.wrong ? `See the note under ${nth('product', i, products.length)}.`
      : p.missing && (products.length > 1 ? `Product ${i + 1}: ${p.missing}.` : sentence(`${p.missing}.`)))),
    ...stops.map((s, i) => (s.wrong ? `See the note under ${nth('downtime', i, stops.length)}.` : s.missing && `${nth('Downtime', i, stops.length)}: ${s.missing}.`)),
    !kept.length && !stops.length && !recorded?.products.some((l) => l.was) && !recorded?.stops.length && 'Type the quantity.',
  ].find(Boolean) || '';
  const ready = canWrite && begun && !!mine && !changed && !todo && !busy;

  const save = async (): Promise<void> => {
    if (!ready || !sel || !mine) return;
    setBusy(true);
    setRefused('');
    try {
      await correctionApi.saveShift({
        machineRef: code, from: sel.from.toISOString(), to: sel.to.toISOString(), seen: mine.seen,
        products: kept.map((p) => ({ from: p.a!.toISOString(), to: p.z!.toISOString(), ...(p.l.dia !== undefined && { diaId: p.l.dia }), pieces: p.count!, sec: p.l.sec })),
        ...(offer?.downtime && { stops: stops.map((s) => ({ from: s.a!.toISOString(), to: s.z!.toISOString(), reason: s.l.reason.trim() })) }),
      });
      await refreshAfterEntry(qc);
      forget(sel.key);
      const total = kept.reduce((n, p) => n + p.count!, 0);
      toast.success(`${name || code} · ${sel.shift.name}, ${dayLabel(sel.from)} saved${kept.length ? ` · ${fmtNum(total)} pcs` : ''}${offMs ? ` · ${fmtDuration(offMs)} downtime` : ''}`);
    } catch (e) {
      setRefused(e instanceof Error ? e.message : 'Could not save the shift');
      await refreshAfterEntry(qc);
    }
    setBusy(false);
  };

  const addProduct = (): void => {
    // It starts where the last one ended, when that ended early. When that ran to
    // the end, the change-over is what is still to be typed.
    const last = Math.max(0, ...products.map((p) => p.z?.getTime() ?? 0));
    const at = !products.length ? sel!.from : last && last < until.getTime() ? new Date(last) : null;
    const key = `p${lineNo.current++}`;
    edit((f) => ({ ...f, products: [...f.products, { key, ...firstPick(offer), from: at ? hhmm(at) : '', to: null, pieces: '' }] }));
  };
  const addStop = (): void => {
    const key = `d${lineNo.current++}`;
    edit((f) => ({ ...f, stops: [...f.stops, { key, from: '', to: '', reason: '' }] }));
  };

  const { data: book } = useQuery({
    queryKey: ['corrections', code],
    queryFn: () => correctionApi.list({ machineId: code }).then((r) => r.data),
    enabled: canRead,
    staleTime: 30_000,
  });
  const listed = (book || []).filter((c) => !c.revokedAt && (c.pieces != null || c.state === 'stopped'));
  const [older, setOlder] = useState(false);
  const withdraw = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      await correctionApi.revoke(id, 'Withdrawn');
      setTyped((t) => Object.fromEntries(Object.entries(t).filter(([, f]) => !f.seen.includes(id))));
      toast.success('Entry withdrawn — it stays in the book, marked');
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not withdraw it'); }
    await refreshAfterEntry(qc);
    setBusy(false);
  };

  const lineCls = 'rounded-xl border border-line p-3', field = 'input h-10';
  const drop = (label: string, onClick: () => void): JSX.Element => (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className="justify-self-end self-end h-10 w-7 inline-flex items-center justify-center rounded-md text-steel hover:text-stopped hover:bg-stopped/5"><X size={15} /></button>
  );
  const adder = 'mt-2 inline-flex items-center gap-1.5 rounded-lg border border-dashed border-line px-3 py-2 text-xs font-medium text-accent hover:border-accent/50 hover:bg-accent/5';
  const owner = (by: string): JSX.Element => (
    <p className="text-[11px] text-steel mt-2">{by} entered this. Only they, or someone allowed to withdraw entries, can change it.</p>
  );
  const elsewhere = sel ? [...lines, ...(entered?.stops ?? []).filter((s) => touches(s, sel))].filter((l) => !inside(l, sel)) : [];

  return (
    <Modal icon={Hash} onClose={close} maxW="max-w-4xl" title={`${canWrite ? 'Add production' : 'Production'} · ${name || code}`}
      subtitle={offer?.downtime ? 'Shift by shift: production and downtime' : 'Shift by shift: product and quantity'}>
      <div className="space-y-5">
        {!shifts.length ? (
          <p className="text-sm text-steel">Set the plant’s shifts in Settings first — production is entered against a shift.</p>
        ) : (
          <div className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
              <label className="block">
                <span className="label block mb-1.5">Date</span>
                <input type="date" className="input" value={day} max={dayISO(new Date())}
                  onChange={(e) => { if (e.target.value) { setDay(e.target.value); setRefused(''); } }} />
              </label>
              <div>
                <div className="label mb-1.5">Shift</div>
                <div className="grid gap-2 sm:grid-cols-3">
                  {rows.map((r) => {
                    const later = r.from.getTime() >= now;
                    return (
                      <ShiftTile key={r.shift.name} name={r.shift.name} times={`${r.shift.start}–${r.shift.end}`}
                        tag={!later && r.to.getTime() > now ? 'now' : undefined}
                        pieces={r.rec?.pieces ?? null}
                        empty={later ? 'not started' : entered ? 'nothing entered' : '…'}
                        note={typed[r.key] ? 'not saved yet' : coversUpTo(r.rec?.upTo, r.to)}
                        downMs={(entered?.stops ?? []).reduce((n, s) => n + Math.max(0, Math.min(+new Date(s.to), +r.to) - Math.max(+new Date(s.from), +r.from)), 0)}
                        picked={r === sel} disabled={later}
                        onClick={() => { setShiftName(r.shift.name); setRefused(''); }} />
                    );
                  })}
                </div>
              </div>
            </div>

            {!canWrite ? (
              <p className="text-xs text-steel">
                {readOnly ? 'This is the review copy — production is entered on the plant server.' : 'Your role can see these figures but not enter them.'}
              </p>
            ) : !begun ? <p className="text-xs text-steel">This shift has not started yet.</p>
              : !form || !offer ? <p className="text-xs text-steel">{failed ? 'Could not read what is on record. Check the connection and open this again.' : 'Reading the shift…'}</p>
              : sel && (
              <form key={sel.key} className="space-y-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
                {changed && (
                  <div className="rounded-lg bg-idle/10 border border-idle/25 px-3 py-2 text-xs text-primary">
                    Somebody else has changed this shift since you opened it.{' '}
                    <button type="button" onClick={() => { forget(sel.key); setRefused(''); }} className="font-semibold text-accent hover:underline">Show it as it is now</button>
                  </div>
                )}

                <div>
                  <div className="label mb-1.5">Production in {sel.shift.name}, {dayLabel(sel.from)}</div>
                  <div className="space-y-2">
                    {products.map(({ l, ms, pause, count, theirs, target, wrong }, i) => {
                      const now_ = offer.dias.find((d) => d.id === l.dia);
                      const pct = count != null && target != null ? pctOfTarget(count, target) : null;
                      return (
                        <div key={l.key} className={lineCls}>
                          <div className="grid grid-cols-2 md:grid-cols-[minmax(0,1fr)_9rem_9rem_6.5rem_1.75rem] gap-2">
                            <label className="block min-w-0 col-span-2 md:col-span-1">
                              <span className="label block mb-1">Product (dia){products.length > 1 ? ` ${i + 1}` : ''}</span>
                              <select className={field} disabled={!!theirs} autoFocus={wide && !l.was && l.key !== FIRST}
                                value={l.dia === undefined ? '' : l.dia ?? NOT_LISTED}
                                onChange={(e) => {
                                  // The one on record first: it keeps the cycle time it was entered at.
                                  const d = [l.was?.product, ...offer.dias].find((x) => x?.id === e.target.value);
                                  setProduct(l.key, { dia: d?.id ?? null, sec: d?.sec ?? 0 });
                                }}>
                                {l.dia === undefined && <option value="">Pick the product</option>}
                                {offer.dias.map((d) => <option key={d.id} value={d.id}>{d.name}{d.dims ? ` · ${d.dims}` : ''}</option>)}
                                {l.was?.product && !offer.dias.some((d) => d.id === l.was?.product?.id) && <option value={l.was.product.id}>{l.was.product.name}</option>}
                                {offer.untimed.map((n) => <option key={n} disabled>{n} (no cycle time set)</option>)}
                                <option value={NOT_LISTED}>Not in this list</option>
                              </select>
                            </label>
                            <label className="block min-w-0">
                              <span className="label block mb-1">From</span>
                              <input type="time" className={`${field} data`} value={l.from} disabled={!!theirs} onChange={(e) => setProduct(l.key, { from: e.target.value })} />
                            </label>
                            <label className="block min-w-0">
                              <span className="label block mb-1">To</span>
                              <input type="time" className={`${field} data`} value={l.to ?? (productHours[i].z ? hhmm(productHours[i].z!) : '')} disabled={!!theirs}
                                onChange={(e) => setProduct(l.key, { to: e.target.value })}
                                onBlur={() => { if (l.to === '') setProduct(l.key, { to: null }); }} />
                            </label>
                            <label className="block min-w-0">
                              <span className="label block mb-1">Quantity</span>
                              <input inputMode="numeric" maxLength={6} className={`${field} data !font-semibold`} autoFocus={wide && l.key === FIRST} autoComplete="off"
                                value={l.pieces} disabled={!!theirs}
                                // A count typed while the shift was on ran up to that minute; the new one runs up to now.
                                onChange={(e) => setProduct(l.key, { pieces: e.target.value, ...(l.was?.soFar && l.to === hhmm(new Date(l.was.to)) && { to: null }) })} />
                            </label>
                            {theirs ? <span /> : drop('Take this product out of the shift', () => edit((f) => ({ ...f, products: f.products.filter((x) => x.key !== l.key) })))}
                          </div>

                          <div className="mt-2 flex items-baseline justify-between gap-3 text-[11px] text-steel">
                            <span>
                              {l.dia && l.sec ? (
                                <>
                                  <span className="data font-medium text-primary">{secToMinPerPc(l.sec)} min</span> a piece
                                  {target != null && <> · {fmtDuration(ms)}{pause > 0 && ` less ${fmtDuration(pause)} break`} · target <span className="data font-semibold text-primary">{fmtTarget(target)} pcs</span></>}
                                </>
                              ) : l.dia === null ? `These pieces are counted, with no target${offer.dias.length ? '' : ': no dia has a cycle time for this machine yet (Settings → Dia & Stages)'}.`
                                : l.was ? 'Entered before products were asked for. Pick it to give these pieces a target.'
                                : 'The cycle time and the target follow from the product.'}
                            </span>
                            {pct != null && <span className={`data text-sm font-bold whitespace-nowrap ${toneOf(pct)}`}>{pct}%</span>}
                          </div>
                          {wrong && <p className="text-[11px] font-medium text-idle mt-1">{wrong}</p>}
                          {!!l.was && count != null && count < l.was.pieces && !theirs && (
                            <p className="text-[11px] font-medium text-idle mt-1">Less than the {fmtNum(l.was.pieces)} on record. Type the total for these hours, not only the new pieces.</p>
                          )}
                          {!!l.was?.soFar && l.pieces === String(l.was.pieces) && !theirs && minute(until) > minute(l.was.to) + 1 && (
                            <p className="text-[11px] mt-1 text-steel">This was the count at {hhmm(new Date(l.was.to))}. Type the new total, and it runs up to {hhmm(until)}.</p>
                          )}
                          {!!l.was?.product && !!now_ && now_.sec !== l.sec && !theirs && (
                            <p className="text-[11px] mt-1 text-steel">
                              Settings now has {secToMinPerPc(now_.sec)} min a piece for it.{' '}
                              <button type="button" onClick={() => setProduct(l.key, { sec: now_.sec })} className="text-accent font-medium hover:underline">Use that</button>
                            </p>
                          )}
                          {theirs && owner(theirs)}
                        </div>
                      );
                    })}
                  </div>
                  {elsewhere.map((l) => (
                    <p key={l.id ?? l.from} className="text-[11px] text-steel mt-2">
                      {'pieces' in l ? `${fmtNum(l.pieces)} pcs` : l.reason} from {dayLabel(new Date(l.from))}, {hhmm(new Date(l.from))} to {dayLabel(new Date(l.to))}, {hhmm(new Date(l.to))} reaches past this shift. It was entered in Error Correction, and is changed there.
                    </p>
                  ))}
                  <button type="button" onClick={addProduct} className={adder}><PlusCircle size={13} /> {products.length ? 'Another product' : 'Add a product'}</button>
                  {running && <p className="text-[11px] text-steel mt-2">The shift is still on: enter the count so far, and change it as it grows.</p>}
                </div>

                {offer.downtime && (
                  <div>
                    <div className="label mb-1.5">Downtime in {sel.shift.name}{offMs > 0 && <span className="data normal-case text-stopped"> · {fmtDuration(offMs)}</span>}</div>
                    <div className="space-y-2">
                      {stops.map(({ l, ms, theirs, wrong }, i) => {
                        const listedReason = !l.reason || reasons.includes(l.reason);
                        return (
                          <div key={l.key} className={lineCls}>
                            <div className="grid grid-cols-2 md:grid-cols-[9rem_9rem_minmax(0,1fr)_5.5rem_1.75rem] gap-2">
                              <label className="block min-w-0">
                                <span className="label block mb-1">Off from</span>
                                <input type="time" className={`${field} data`} value={l.from} disabled={!!theirs} autoFocus={wide && !l.was}
                                  onChange={(e) => setStop(l.key, { from: e.target.value })} />
                              </label>
                              <label className="block min-w-0">
                                <span className="label block mb-1">To</span>
                                <input type="time" className={`${field} data`} value={l.to} disabled={!!theirs} onChange={(e) => setStop(l.key, { to: e.target.value })} />
                              </label>
                              <label className="block min-w-0 col-span-2 md:col-span-1">
                                <span className="label block mb-1">Reason{stops.length > 1 ? ` ${i + 1}` : ''}</span>
                                <select className={field} disabled={!!theirs} value={l.own ? OWN_REASON : l.reason}
                                  onChange={(e) => setStop(l.key, e.target.value === OWN_REASON ? { own: true, reason: '' } : { own: false, reason: e.target.value })}>
                                  <option value="">Pick the reason</option>
                                  {reasons.map((r) => <option key={r} value={r}>{r}</option>)}
                                  {!listedReason && !l.own && <option value={l.reason}>{l.reason}</option>}
                                  {mayType && <option value={OWN_REASON}>Type another reason…</option>}
                                </select>
                              </label>
                              <div className="self-end h-10 flex items-center md:justify-end">
                                {ms > 0 ? <span className="data text-sm font-bold text-stopped whitespace-nowrap">{fmtDuration(ms)}</span>
                                  : !l.from && !l.to && <button type="button" onClick={() => setStop(l.key, { from: hhmm(sel.from), to: hhmm(until) })} className="text-[11px] font-medium text-accent hover:underline">{running ? 'all of it so far' : 'whole shift'}</button>}
                              </div>
                              {theirs ? <span /> : drop('Take this downtime out of the shift', () => edit((f) => ({ ...f, stops: f.stops.filter((x) => x.key !== l.key) })))}
                            </div>
                            {l.own && (
                              <input className="input mt-2" autoFocus={wide} maxLength={60} value={l.reason} aria-label="The reason in your own words" placeholder="Type the reason"
                                onChange={(e) => setStop(l.key, { reason: e.target.value })} />
                            )}
                            {wrong && <p className="text-[11px] font-medium text-idle mt-1.5">{wrong}</p>}
                            {theirs && owner(theirs)}
                          </div>
                        );
                      })}
                    </div>
                    <button type="button" onClick={addStop} className={`${adder} ${stops.length ? '' : '!mt-0'}`}><PlusCircle size={13} /> {stops.length ? 'Another downtime' : 'Add downtime'}</button>
                  </div>
                )}

                {/* In sight however long the shift's lines get. */}
                <div className="sticky -bottom-5 -mx-5 px-5 py-3 bg-surface rounded-b-card border-t border-line flex items-center justify-between gap-3">
                  <span role="status" className={`text-xs ${refused ? 'text-stopped font-medium' : 'text-steel'}`}>
                    {refused || todo || (!mine ? (products.some((p) => p.blank) ? 'No quantity entered yet.' : 'On record as shown.')
                      : !kept.length && !stops.length ? 'Nothing is left in this shift. Saving takes out what was on record.'
                      : !kept.length && products.length ? 'No quantity typed: only the downtime will be saved.' : 'Not saved yet.')}
                  </span>
                  <button type="submit" disabled={!ready}
                    className="shrink-0 inline-flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-5 py-2.5 rounded-lg disabled:opacity-50">
                    <Check size={14} /> {busy ? 'Saving…' : 'Save'}
                  </button>
                </div>
              </form>
            )}
          </div>
        )}

        {canRead && (
          <div>
            <div className="label mb-1.5">Entered so far</div>
            {!listed.length && <p className="text-xs text-steel">Nothing entered for this machine yet.</p>}
            <div className="space-y-1.5">
              {listed.slice(0, older ? undefined : LISTED).map((c) => (
                <div key={c._id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2">
                  {c.pieces != null
                    ? <span className="shrink-0 whitespace-nowrap"><span className="data text-sm font-bold text-primary">{fmtNum(c.pieces)}</span> <span className="label">pcs</span></span>
                    : <span className="shrink-0 whitespace-nowrap"><span className="data text-sm font-bold text-stopped">{fmtDuration(new Date(c.to).getTime() - new Date(c.from).getTime())}</span> <span className="label">off</span></span>}
                  <span className="min-w-0 text-xs text-steel sm:truncate">
                    {(c.pieces != null ? c.product?.diaName : c.downtimeReason) && <><span className="font-medium text-primary">{c.pieces != null ? c.product?.diaName : c.downtimeReason}</span> · </>}
                    {dayLabel(new Date(c.from))} · {hhmm(new Date(c.from))}–{hhmm(new Date(c.to))}
                    {c.createdBy?.name ? ` · ${c.createdBy.name}` : ''}
                  </span>
                  {canRevoke && (
                    <button type="button" onClick={() => withdraw(c._id)} disabled={busy} title="Withdraw this entry"
                      className="ml-auto shrink-0 inline-flex items-center gap-1 text-[11px] text-steel hover:text-stopped disabled:opacity-50 p-1">
                      <RotateCcw size={12} /> Withdraw
                    </button>
                  )}
                </div>
              ))}
            </div>
            {listed.length > LISTED && !older && (
              <button type="button" onClick={() => setOlder(true)} className="mt-2 text-xs font-medium text-accent hover:underline">Show all {fmtNum(listed.length)}</button>
            )}
            {listed.length > 0 && (
              <p className="text-[11px] text-steel mt-2">
                A figure that is changed or withdrawn is not erased — it stays in the book, marked, with who
                did it, because a figure that changed twice has to be explainable twice.
              </p>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

// ── take one off the system ──────────────────────────────────────
// Typing the code is not ceremony. The button sits in a row of machine cards
// on a shop-floor screen, and the thing it does cannot be undone from the UI.
export function DeleteMachineModal({ code, name, onClose }: {
  code: string; name?: string; onClose: () => void;
}): JSX.Element {
  const qc = useQueryClient();
  const nav = useNavigate();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const armed = typed.trim().toUpperCase() === code.trim().toUpperCase();

  const go = async (): Promise<void> => {
    if (!armed) return;
    setBusy(true);
    try {
      await machineApi.remove(code);
      await qc.invalidateQueries({ queryKey: ['machines'] });
      await qc.invalidateQueries({ queryKey: ['machine-groups'] });
      toast.success(`${name || code} removed`);
      onClose();
      nav('/machines');
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not remove the machine');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal icon={Trash2} onClose={onClose} maxW="max-w-lg" title={`Remove ${name || code}`}
      subtitle="It comes off every board, report and plant total.">
      <div className="space-y-4">
        <div className="rounded-lg bg-stopped/5 border border-stopped/20 p-3 flex items-start gap-2">
          <AlertTriangle size={15} className="text-stopped mt-0.5 shrink-0" />
          <div className="text-xs text-primary space-y-1.5 min-w-0">
            <p>
              <span className="font-semibold">If its collector is still running, this will not hold.</span>{' '}
              Ingest re-creates a machine for any id that posts, so it would be back within seconds. The
              server refuses the delete while the machine is still being heard from.
            </p>
            <p className="text-steel">
              Removed with it: its name, its group membership, its dia assignments and its counter key.
              Kept: its readings, spans and corrections — the record of what happened, which nothing
              reads once the machine is gone.
            </p>
          </div>
        </div>

        <div>
          <div className="label mb-1.5">Type <span className="data text-primary">{code}</span> to confirm</div>
          <input className="input" autoFocus value={typed} onChange={(e) => setTyped(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && armed) go(); }} placeholder={code} />
        </div>

        <div className="flex items-center justify-end gap-2">
          <button onClick={onClose} className="text-xs text-steel hover:text-primary px-2">Cancel</button>
          <button onClick={go} disabled={!armed || busy}
            className="inline-flex items-center gap-1.5 bg-stopped text-white text-sm font-semibold px-3.5 py-2 rounded-lg disabled:opacity-40">
            <Trash2 size={14} /> {busy ? 'Removing…' : 'Remove machine'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
