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
// it had been observed. The card shows pieces and, for time, says nothing.
//
// Entries are correction-book rows underneath (POST /corrections with
// time: null). That is deliberate and not a shortcut: the book is already read
// by the cards, the group totals, the reports and the Excel review, it is
// already signed and revocable, and two machineries for "what this machine
// really did" would eventually disagree.
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { PlusCircle, Boxes, Check, RotateCcw, Hash, Trash2, AlertTriangle } from 'lucide-react';
import Modal from '../Modal';
import { machineApi, correctionApi } from '../../api/endpoints';
import { useMachineGroups } from '../../hooks/useMachineGroups';
import { useAppConfig } from '../../hooks/useAppConfig';
import { shiftWindowOn, type ShiftTiming } from '../../lib/settings';
import { fmtNum } from '../../lib/format';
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
  const [groupId, setGroupId] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async (): Promise<void> => {
    const c = code.trim();
    if (!c) return;
    setSaving(true);
    try {
      const r = await machineApi.create({ code: c, name: name.trim() || undefined, groupId: groupId || undefined });
      await qc.invalidateQueries({ queryKey: ['machines'] });
      await qc.invalidateQueries({ queryKey: ['machine-groups'] });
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
            <select className="input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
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

// ── type its pieces, one shift at a time ────────────────────────────────────
export function ManualProductionModal({ code, name, onClose }: {
  code: string; name?: string; onClose: () => void;
}): JSX.Element {
  const qc = useQueryClient();
  const { shifts } = useAppConfig();
  const can = useAuthStore((s) => s.can);
  const canWrite = can('corrections', 'create');
  const canRevoke = can('corrections', 'delete');

  const [day, setDay] = useState(() => dayISO(new Date()));
  const [shiftName, setShiftName] = useState(() => shifts[0]?.name || '');
  const [pieces, setPieces] = useState('');
  const [saving, setSaving] = useState(false);

  const shift: ShiftTiming | null = shifts.find((s) => s.name === shiftName) || shifts[0] || null;
  // One helper for the window, the same one the filters and the dashboard use,
  // so a shift that crosses midnight lands on the same hours everywhere.
  const win = useMemo(() => (shift ? shiftWindowOn(shift, atMidnight(day)) : null), [shift, day]);

  const { data: book } = useQuery({
    queryKey: ['corrections', code],
    queryFn: () => correctionApi.list({ machineId: code }).then((r) => r.data),
    staleTime: 30_000,
  });
  const entries = (book || []).filter((c) => !c.revokedAt);

  const save = async (): Promise<void> => {
    if (!win || !shift) return;
    const n = Math.round(Number(pieces));
    if (!Number.isFinite(n) || n < 0) { toast.error('Enter a whole number of pieces'); return; }
    if (win.from.getTime() >= Date.now()) { toast.error('That shift has not started yet'); return; }
    setSaving(true);
    try {
      await correctionApi.create({
        machineRef: code,
        from: win.from.toISOString(),
        // A shift still running is entered up to NOW, not up to its end: the
        // book refuses a period that ends in the future, and an operator
        // entering mid-shift should not have to wait for it to finish.
        to: new Date(Math.min(win.to.getTime(), Date.now())).toISOString(),
        time: null,          // no runtime, no idle — nothing is known about its time
        pieces: n,
        reason: `Hand-entered production · ${shift.name}, ${dayLabel(win.from)}`,
      });
      await qc.invalidateQueries({ queryKey: ['corrections', code] });
      await qc.invalidateQueries({ queryKey: ['machine-activity-today'] });
      setPieces('');
      toast.success(`${fmtNum(n)} pieces recorded for ${shift.name}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not record the production');
    } finally {
      setSaving(false);
    }
  };

  const revoke = async (id: string): Promise<void> => {
    try {
      await correctionApi.revoke(id, 'Re-entered');
      await qc.invalidateQueries({ queryKey: ['corrections', code] });
      await qc.invalidateQueries({ queryKey: ['machine-activity-today'] });
      toast.success('Entry withdrawn — it stays in the book, marked');
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not withdraw it'); }
  };

  return (
    <Modal icon={Hash} onClose={onClose} maxW="max-w-2xl" title={`Production · ${name || code}`}
      subtitle="Pieces only. Nothing is recorded about this machine's running or idle time, because nothing is measured.">
      <div className="space-y-5">
        {canWrite && (
          <div className="rounded-lg border border-line p-3.5">
            <div className="grid sm:grid-cols-3 gap-3">
              <div>
                <div className="label mb-1.5">Date</div>
                <input type="date" className="input" value={day} max={dayISO(new Date())}
                  onChange={(e) => setDay(e.target.value)} />
              </div>
              <div>
                <div className="label mb-1.5">Shift</div>
                <select className="input" value={shiftName} onChange={(e) => setShiftName(e.target.value)}>
                  {shifts.map((s) => <option key={s.name} value={s.name}>{s.name} · {s.start}—{s.end}</option>)}
                  {!shifts.length && <option value="">No shifts configured</option>}
                </select>
              </div>
              <div>
                <div className="label mb-1.5">Pieces made</div>
                <input type="number" min={0} className="input" placeholder="0" value={pieces}
                  onChange={(e) => setPieces(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') save(); }} />
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 mt-3">
              <p className="text-[11px] text-steel min-w-0">
                {win
                  ? <>Recording against <span className="text-primary">{dayLabel(win.from)}, {hhmm(win.from)}—{hhmm(win.to)}</span>{win.to.getTime() > Date.now() && ' — up to now, the shift is still running'}</>
                  : 'Set the plant\u2019s shifts in Settings first.'}
              </p>
              <button onClick={save} disabled={saving || !win || pieces === ''}
                className="shrink-0 inline-flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
                <Check size={14} /> {saving ? 'Saving…' : 'Record'}
              </button>
            </div>
          </div>
        )}

        <div>
          <div className="label mb-1.5">Entered so far</div>
          {!entries.length && <p className="text-xs text-steel">Nothing entered for this machine yet.</p>}
          <div className="space-y-1.5">
            {entries.map((c) => (
              <div key={c._id} className="flex items-center gap-3 rounded-lg border border-line px-3 py-2">
                <span className="data text-sm font-bold text-primary shrink-0">{fmtNum(c.pieces ?? 0)}</span>
                <span className="label shrink-0">pcs</span>
                <span className="text-xs text-steel truncate">
                  {dayLabel(new Date(c.from))} · {hhmm(new Date(c.from))}—{hhmm(new Date(c.to))}
                  {c.createdBy?.name ? ` · ${c.createdBy.name}` : ''}
                </span>
                {canRevoke && (
                  <button onClick={() => revoke(c._id)} title="Withdraw this entry"
                    className="ml-auto shrink-0 text-steel hover:text-stopped p-1">
                    <RotateCcw size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>
          {entries.length > 0 && (
            <p className="text-[11px] text-steel mt-2">
              Withdrawing an entry does not erase it — it stays in the book marked as withdrawn, with who
              did it, because a figure that changed twice has to be explainable twice.
            </p>
          )}
        </div>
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
