// client/src/components/machine/ManualMachine.tsx
// A machine nobody's collector posts for, and the pieces somebody types for it.
//
// The plant has machines with no PLC on them. They still make pieces, and a
// section whose card cannot show those pieces reports a total that is simply
// wrong. So: register the machine by hand, pick the group it belongs to, and
// enter its production a shift at a time.
//
// ONLY production. No runtime, no idle, no stopped — not because it would be
// hard, but because nobody could answer honestly. There is no signal on the
// machine; a number typed into a "runtime" box would be a guess wearing the
// clothes of a measurement, and it would feed availability and OEE as though
// it had been observed. What it does have is a SHIFT: every screen shows its
// pieces and the shift's own clock times, and no other time.
//
// Entries are correction-book rows underneath (POST /corrections with
// time: null). That is deliberate and not a shortcut: the book is already read
// by the cards, the group totals, the reports and the Excel review, it is
// already signed and revocable, and two machineries for "what this machine
// really did" would eventually disagree.
import { useMemo, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient, keepPreviousData, type QueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { PlusCircle, Boxes, Check, RotateCcw, Hash, Trash2, AlertTriangle, Clock } from 'lucide-react';
import Modal from '../Modal';
import { machineApi, correctionApi } from '../../api/endpoints';
import { useMachineGroups } from '../../hooks/useMachineGroups';
import { useAppConfig } from '../../hooks/useAppConfig';
import { shiftWindowAt, shiftWindowOn, type ShiftTiming } from '../../lib/settings';
import { fmtNum } from '../../lib/format';
import { groupOf } from '../../lib/machineOrder';
import { shiftDayOn, windowIsLive } from '../../store/filters';
import { useAuthStore } from '../../store/auth';
import { toast } from '../../store/toast';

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

// ── the shift: the only time there is ───────────────────────────────────────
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
 *  measured machine shows its uptime, idle and stopped. */
export function ShiftTimes({ from, to }: { from?: string; to?: string }): JSX.Element | null {
  const { shifts } = useAppConfig();
  if (!from || !to || !shifts.length) return null;
  return (
    <span className="flex flex-wrap gap-1.5">
      {shiftsIn(shifts, new Date(from), new Date(to)).map((s) => (
        <span key={s.name} className="inline-flex items-center gap-1.5 rounded-md border border-line bg-base px-2 py-1 text-[11px] whitespace-nowrap">
          <Clock size={11} className="text-steel" />
          <span className="font-medium text-primary">{s.name}</span>
          <span className="data text-steel">{s.start}–{s.end}</span>
        </span>
      ))}
    </span>
  );
}

/** One shift: its name, its times, and the pieces entered for it. A button
 *  when there is something to do with it. */
function ShiftTile({ name, times, tag, pieces, empty, note, picked, disabled, onClick, title }: {
  name: string; times: string; tag?: string;
  pieces: number | null; empty: ReactNode; note?: string;
  picked?: boolean; disabled?: boolean; onClick?: () => void; title?: string;
}): JSX.Element {
  const shell = `w-full rounded-xl border px-3 py-2.5 text-left ${picked ? 'border-accent bg-accent/5' : 'border-line bg-base'}`;
  const body = (
    <span className="flex items-start justify-between gap-2">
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
      </span>
    </span>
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
/** A hand-entered machine's window, shift by shift. It stands where a measured
 *  machine shows its time split and its hourly bars. */
export function ManualShifts({ code, from, to, onAdd }: {
  code: string; from: string; to: string;
  /** Opens the entry form on one shift. Absent for whoever may not enter. */
  onAdd?: (from: string, to: string) => void;
}): JSX.Element {
  const tooLong = new Date(to).getTime() - new Date(from).getTime() > WEEK_MS;
  const { data } = useQuery({
    queryKey: ['machine-hourly', code, from, to],
    queryFn: () => machineApi.hourly(code, { from, to }),
    enabled: !tooLong,
    refetchInterval: 60_000,
    placeholderData: keepPreviousData,
  });
  if (tooLong) return <div className="text-xs text-steel">Pick a day or a week to see each shift.</div>;
  if (!data) return <div className="text-xs text-steel">Reading the shifts…</div>;
  const list = data.data.shifts || [];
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
            pieces={s.pieces} empty="nothing entered"
            note={s.pieces != null && s.inWindow !== s.pieces ? `${fmtNum(s.inWindow ?? 0)} in this window` : coversUpTo(s.upTo, z)}
            onClick={onAdd && (() => onAdd(s.from, s.to))}
            title={onAdd && `${s.pieces != null ? 'Change' : 'Enter'} what it made in ${s.name}`} />
        );
      })}
    </div>
  );
}

// ── type its pieces, one shift at a time ────────────────────────────────────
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

export function ManualProductionModal({ code, name, from, to, onClose }: {
  code: string; name?: string;
  from?: string; to?: string;    // the window on the screen it was opened from
  onClose: () => void;
}): JSX.Element {
  const qc = useQueryClient();
  const { shifts, readOnly } = useAppConfig();
  const can = useAuthStore((s) => s.can);
  const canWrite = useCanAddProduction();
  const canRead = can('corrections', 'view');
  const canRevoke = can('corrections', 'delete') && !readOnly;

  const [start] = useState(() => opensOn(shifts, from, to));
  const [day, setDay] = useState(start.day);
  const [shiftName, setShiftName] = useState(start.shiftName);
  const [pieces, setPieces] = useState('');
  const [busy, setBusy] = useState(false);

  // What is on record for each shift of the day. Asked of the machine rather
  // than read out of the book, because adding and reading the book are two
  // permissions and an operator may hold only the first.
  const dayWin = useMemo(() => shiftDayOn(shifts, atMidnight(day)), [shifts, day]);
  const dayFrom = dayWin.from.toISOString(), dayTo = dayWin.to.toISOString();
  const { data: onRecord } = useQuery({
    queryKey: ['machine-hourly', code, dayFrom, dayTo],
    queryFn: () => machineApi.hourly(code, { from: dayFrom, to: dayTo }),
    refetchInterval: 60_000,
  });
  const now = Date.now();
  // One helper for the window, the same one the filters and the dashboard use,
  // so a shift that crosses midnight lands on the same hours everywhere.
  const rows = shifts.map((s) => {
    const w = shiftWindowOn(s, atMidnight(day));
    // By its start as well as its name: where shifts overlap, the answer can
    // hold the same shift of the day before.
    const rec = onRecord?.data.shifts?.find((r) => r.name === s.name && Math.abs(new Date(r.from).getTime() - w.from.getTime()) < 12 * 3600_000);
    return { shift: s, ...w, rec: rec ?? null };
  });
  const sel = rows.find((r) => r.shift.name === shiftName) ?? rows[0] ?? null;
  const begun = !!sel && sel.from.getTime() < now;
  const running = begun && sel.to.getTime() > now;
  const had = sel?.rec?.pieces ?? null;
  const entries = sel?.rec?.entries ?? [];
  // Your own figure is yours to correct. Somebody else's belongs to them, or
  // to whoever may withdraw entries — the server holds the same line.
  const theirs = canRevoke ? undefined : entries.find((e) => !e.mine);

  const n = pieces.trim() === '' ? null : Number(pieces);
  const valid = n !== null && Number.isInteger(n) && n >= 0;
  const ready = canWrite && !!onRecord && begun && !theirs && valid && !busy;

  const save = async (): Promise<void> => {
    if (!ready || !sel || n === null) return;
    setBusy(true);
    try {
      await correctionApi.create({
        machineRef: code,
        from: sel.from.toISOString(),
        // A shift still running is entered up to NOW, not up to its end: the
        // book refuses a period that ends in the future, and an operator
        // entering mid-shift should not have to wait for it to finish.
        to: new Date(Math.min(sel.to.getTime(), Date.now())).toISOString(),
        time: null,          // no runtime, no idle — nothing is known about its time
        pieces: n,
        reason: `Hand-entered production · ${sel.shift.name}, ${dayLabel(sel.from)}`,
        // One shift, one figure: this takes the place of the one on screen.
        // Anything entered since the screen was drawn still refuses the save.
        replaces: entries.map((e) => e.id),
      });
      setPieces('');
      toast.success(`${name || code}: ${fmtNum(n)} pieces recorded for ${sel.shift.name}, ${dayLabel(sel.from)}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not record the production');
    }
    await refreshAfterEntry(qc);
    setBusy(false);
  };

  const { data: book } = useQuery({
    queryKey: ['corrections', code],
    queryFn: () => correctionApi.list({ machineId: code }).then((r) => r.data),
    enabled: canRead,
    staleTime: 30_000,
  });
  const listed = (book || []).filter((c) => !c.revokedAt);
  const withdraw = async (id: string): Promise<void> => {
    setBusy(true);
    try {
      await correctionApi.revoke(id, 'Withdrawn');
      toast.success('Entry withdrawn — it stays in the book, marked');
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not withdraw it'); }
    await refreshAfterEntry(qc);
    setBusy(false);
  };

  return (
    <Modal icon={Hash} onClose={onClose} maxW="max-w-2xl" title={`${canWrite ? 'Add production' : 'Production'} · ${name || code}`}
      subtitle="Pieces, a shift at a time. No running or idle time is kept for it.">
      <div className="space-y-5">
        {!shifts.length ? (
          <p className="text-sm text-steel">Set the plant’s shifts in Settings first — production is entered against a shift.</p>
        ) : (
          <div className="space-y-4">
            <div>
              <div className="label mb-1.5">Date</div>
              <input type="date" className="input sm:!w-48" value={day} max={dayISO(new Date())}
                onChange={(e) => { if (e.target.value) { setDay(e.target.value); setPieces(''); } }} />
            </div>

            <div>
              <div className="label mb-1.5">Shift</div>
              <div className="grid gap-2 sm:grid-cols-3">
                {rows.map((r) => {
                  const later = r.from.getTime() >= now;
                  return (
                    <ShiftTile key={r.shift.name} name={r.shift.name} times={`${r.shift.start}–${r.shift.end}`}
                      tag={!later && r.to.getTime() > now ? 'now' : undefined}
                      pieces={r.rec?.pieces ?? null}
                      empty={later ? 'not started' : onRecord ? 'nothing entered' : '…'}
                      note={coversUpTo(r.rec?.upTo, r.to)}
                      picked={r === sel} disabled={later}
                      onClick={() => { setShiftName(r.shift.name); setPieces(''); }} />
                  );
                })}
              </div>
            </div>

            {!canWrite ? (
              <p className="text-xs text-steel">
                {readOnly ? 'This is the review copy — production is entered on the plant server.' : 'Your role can see these figures but not enter them.'}
              </p>
            ) : sel && (
              <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
                <label className="block">
                  <span className="label block mb-1.5">Total pieces made in {sel.shift.name}, {dayLabel(sel.from)}</span>
                  <span className="flex gap-2">
                    {/* Keyed by shift: picking one puts the cursor straight back here. */}
                    <input key={`${day} ${sel.shift.name}`} type="number" inputMode="numeric" min={0} step={1} autoFocus
                      className="input !text-lg data" placeholder={had != null ? String(had) : '0'}
                      value={pieces} disabled={!begun || !!theirs} onChange={(e) => setPieces(e.target.value)} />
                    <button type="submit" disabled={!ready}
                      className="shrink-0 inline-flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-4 py-2 rounded-lg disabled:opacity-50">
                      <Check size={14} /> {busy ? 'Saving…' : had != null && valid && n !== had ? `Change ${fmtNum(had)} to ${fmtNum(n)}` : 'Save'}
                    </button>
                  </span>
                </label>
                <p className={`text-[11px] mt-2 ${theirs || (valid && had != null && n < had) ? 'text-idle font-medium' : 'text-steel'}`}>
                  {!begun ? 'This shift has not started yet.'
                    : theirs ? `${theirs.by || 'Somebody else'} entered this shift. Only they, or someone allowed to withdraw entries, can change it.`
                    : n !== null && !valid ? 'Pieces must be a whole number.'
                    : valid && had != null && n < had ? `That is less than the ${fmtNum(had)} already recorded. Type the whole shift’s total, not only the new pieces.`
                    : had != null ? `${fmtNum(had)} pcs are recorded now. The number you type takes their place — the whole shift’s total, not only the new pieces.`
                    : running ? 'The shift is still running: enter its total so far, and change it as the count grows.'
                    : 'Enter the whole shift’s total.'}
                </p>
              </form>
            )}
          </div>
        )}

        {canRead && (
          <div>
            <div className="label mb-1.5">Entered so far</div>
            {!listed.length && <p className="text-xs text-steel">Nothing entered for this machine yet.</p>}
            <div className="space-y-1.5">
              {listed.map((c) => (
                <div key={c._id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2">
                  <span className="data text-sm font-bold text-primary shrink-0">{c.pieces == null ? '—' : fmtNum(c.pieces)}</span>
                  <span className="label shrink-0">pcs</span>
                  <span className="text-xs text-steel truncate">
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
