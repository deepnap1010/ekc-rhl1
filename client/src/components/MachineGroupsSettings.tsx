// client/src/components/MachineGroupsSettings.tsx
// Settings → Machine groups: which machines share a card on the Dashboard.
//
// The board's cards have always been DERIVED from the machine code (see
// lib/machineOrder): the code with its trailing number stripped. That is right
// for CUTTINGMACHINE05—08 and wrong for CNC1, CNCLATHE04 and LATHE05 — three
// spellings, one line of lathes, three cards nobody chose. This page is where
// somebody chooses.
//
// What a group does NOT touch, and must not: a machine's code, its label, its
// dia, its targets, its operators or any history. It decides which card a
// machine is summed on and nothing else, so deleting one puts every machine
// straight back on the family its code spells with nothing lost.
//
// It also decides the ORDER: where each card sits on the Dashboard and where
// each machine sits on its card (the Order panel; stored in
// app_config.machineOrder). One sequence for both kinds of card, read by the
// Dashboard, the Machines page and every machine picker, so they agree.
//
// NOT the same "stage" as Dia & Stages. There is deliberately no stage layer
// here: that word already means a dia's cycle time and a process-stage tag in
// this app, and a third meaning would be read as one of the other two.
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Boxes, Plus, Pencil, Trash2, Search, X, AlertTriangle, Layers, Check,
  ArrowUp, ArrowDown, ChevronRight, ListOrdered, RotateCcw,
} from 'lucide-react';
import Modal from './Modal';
import { machineApi, configApi } from '../api/endpoints';
import { useMachineGroups, useSaveMachineGroup, useDeleteMachineGroup, useMachineOrder } from '../hooks/useMachineGroups';
import { useAppConfig } from '../hooks/useAppConfig';
import { useMachineName } from '../lib/machineName';
import { groupMachines, flowCompare, type OrderPrefs } from '../lib/machineOrder';
import { statusStyle } from '../lib/format';
import { useAuthStore } from '../store/auth';
import { toast } from '../store/toast';
import type { Machine, MachineGroupRow } from '../types/api';

/** Same normalisation as the server and lib/machineOrder: SPG-06 is SPG06. */
const norm = (s: string): string => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const refOf = (m: { code?: string; machineId?: string }): string => String(m.code || m.machineId || '');

interface Picker { id: string; label: string; description: string; refs: string[] }

export default function MachineGroupsSettings(): JSX.Element {
  const groups = useMachineGroups();
  const save = useSaveMachineGroup();
  const can = useAuthStore((st) => st.can);
  const canEdit = can('machines', 'admin');
  const [newName, setNewName] = useState('');
  const [picker, setPicker] = useState<Picker | null>(null);

  const { data: machines } = useQuery({
    queryKey: ['machines', 'list'],
    queryFn: () => machineApi.list({ limit: 200 }).then((r) => r.data),
    staleTime: 60_000,
  });

  const order = useMachineOrder();
  const fleet = useMemo(() => [...(machines || [])].sort(flowCompare(order)), [machines, order]);
  const inAGroup = useMemo(
    () => new Set((groups || []).flatMap((g) => g.machineRefs.map(norm))),
    [groups],
  );
  const loose = useMemo(() => fleet.filter((m) => !inAGroup.has(norm(refOf(m)))), [fleet, inAGroup]);

  // The cards the Dashboard draws from the codes — asked of the SAME function
  // the board asks, so this page can never disagree with the board it explains.
  //
  // This is the whole reason the page is laid out this way. "No groups yet"
  // beside a Dashboard section headed "Machine groups" reads as a contradiction:
  // the nine cards there ARE groups, nobody just made them. So they are listed
  // here as cards too, and the counter says which of them are somebody's.
  const families = useMemo(() => groupMachines(loose, null, order), [loose, order]);

  // A saved group whose machines are all gone from the floor draws no card, so
  // it cannot be counted as one — the tally has to match what is on screen.
  const onFloor = useMemo(() => new Set(fleet.map((m) => norm(refOf(m)))), [fleet]);
  const mine = (groups || []).filter((g) => g.machineRefs.some((r) => onFloor.has(norm(r)))).length;
  const cards = mine + families.length;

  const addGroup = async (): Promise<void> => {
    const label = newName.trim();
    if (!label) return;
    try {
      await save.mutateAsync({ label, machineRefs: [] });
      setNewName('');
      toast.success(`${label} created — add machines to it below`);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not create the group'); }
  };

  return (
    <>
      <div className="panel p-5">
        <div className="flex items-start gap-3 mb-4">
          <span className="w-8 h-8 rounded-lg bg-accent/10 flex items-center justify-center shrink-0">
            <Boxes size={16} className="text-accent" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-sm text-primary">Machine groups</h2>
            <p className="text-xs text-steel mt-0.5">
              Which machines share a card on the Dashboard. Every card is listed below — the ones you
              made, and the ones worked out from the machine codes. A machine can be on one card.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5 mb-4">
          <span className="pill bg-base text-steel">{cards} card{cards === 1 ? '' : 's'} on the Dashboard</span>
          <span className={`pill ${mine ? 'bg-accent/10 text-accent' : 'bg-base text-steel'}`}>{mine} you made</span>
          <span className="pill bg-base text-steel">{families.length} from codes</span>
        </div>

        {canEdit && (
          <>
            <div className="label mb-1.5">Add group</div>
            <div className="flex gap-2">
              <input className="input" maxLength={40} placeholder="Group name, e.g. Lathes"
                value={newName} onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') addGroup(); }} />
              <button onClick={addGroup} disabled={!newName.trim() || save.isPending}
                className="shrink-0 inline-flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
                <Plus size={15} /> Add group
              </button>
            </div>
          </>
        )}
      </div>

      <CardOrder fleet={machines || []} groups={groups || []} ready={!!machines && groups !== null} />

      {groups === null && <div className="panel p-5 text-sm text-steel">Loading…</div>}

      {groups?.length === 0 && (
        <div className="panel p-4 flex items-start gap-3">
          <Boxes size={16} className="text-steel/50 mt-0.5 shrink-0" />
          <p className="text-xs text-steel">
            <span className="text-primary font-medium">Nothing is missing — you simply have not made a
            group yet.</span>{' '}
            The {families.length} cards below are the ones the Dashboard is drawing right now, worked
            out from the machine codes. Make a group when the code puts a machine on the wrong card
            — a CNC1 and a CNCLATHE04 that are one line of lathes on the floor, for instance.
          </p>
        </div>
      )}

      {groups?.map((g) => (
        <GroupPanel key={g._id} g={g} fleet={fleet} canEdit={canEdit}
          onManage={() => setPicker({ id: g._id, label: g.label, description: g.description || '', refs: [...g.machineRefs] })} />
      ))}

      {families.length > 0 && (
        <div className="panel p-5">
          <div className="flex items-start gap-3 mb-4">
            <span className="w-8 h-8 rounded-lg bg-base flex items-center justify-center shrink-0">
              <Layers size={16} className="text-steel" />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold text-sm text-primary">
                From the machine codes · {families.length} card{families.length === 1 ? '' : 's'}
              </h2>
              <p className="text-xs text-steel mt-0.5">
                These are on the Dashboard right now. Nobody made them: the code with its trailing
                number stripped is the card, so CUTTINGMACHINE05 and CUTTINGMACHINE08 share one.
                Take one over when you want to decide instead of the code.
              </p>
            </div>
          </div>
          <div className="space-y-2.5">
            {families.map((f) => (
              <FamilyRow key={f.key} f={f} groups={groups || []} canEdit={canEdit} />
            ))}
          </div>
        </div>
      )}

      {picker && <MachinePicker p={picker} fleet={fleet} groups={groups || []} onClose={() => setPicker(null)} />}
    </>
  );
}

// ── one group ───────────────────────────────────────────────────────────────
function GroupPanel({ g, fleet, canEdit, onManage }: {
  g: MachineGroupRow; fleet: Machine[]; canEdit: boolean; onManage: () => void;
}): JSX.Element {
  const save = useSaveMachineGroup();
  const remove = useDeleteMachineGroup();
  const mName = useMachineName();
  const order = useMachineOrder();
  const [draft, setDraft] = useState<{ label: string; description: string } | null>(null);
  const [confirm, setConfirm] = useState(false);

  // Chips in the order the card draws them, not the order they were ticked.
  const refs = useMemo(() => {
    const cmp = flowCompare(order);
    return [...g.machineRefs].sort((a, b) => cmp({ code: a }, { code: b }));
  }, [g.machineRefs, order]);

  const statusOf = useMemo(() => {
    const by = new Map<string, string>();
    for (const m of fleet) by.set(norm(refOf(m)), String(m.status || ''));
    return by;
  }, [fleet]);

  const commit = async (next: Partial<{ label: string; description: string; refs: string[] }>): Promise<boolean> => {
    try {
      await save.mutateAsync({
        id: g._id,
        label: next.label ?? g.label,
        description: next.description ?? g.description ?? '',
        machineRefs: next.refs ?? g.machineRefs,
      });
      setDraft(null);
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save the group');
      return false;
    }
  };

  const drop = async (ref: string): Promise<void> => {
    const done = await commit({ refs: g.machineRefs.filter((r) => norm(r) !== norm(ref)) });
    if (done) toast.success(`${mName(ref)} left ${g.label} — back to the card its code spells`);
  };

  return (
    <div className="panel p-5">
      {draft ? (
        <div className="space-y-2 mb-3">
          <input className="input" maxLength={40} autoFocus value={draft.label}
            onChange={(e) => setDraft({ ...draft, label: e.target.value })} placeholder="Group name" />
          <input className="input" maxLength={200} value={draft.description}
            onChange={(e) => setDraft({ ...draft, description: e.target.value })}
            placeholder="Description — what this group is for (optional)" />
          <div className="flex gap-2">
            <button onClick={() => commit(draft)} disabled={!draft.label.trim() || save.isPending}
              className="inline-flex items-center gap-1.5 bg-accent text-white text-xs font-medium px-3 py-1.5 rounded-lg disabled:opacity-50">
              <Check size={13} /> {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <button onClick={() => setDraft(null)} className="text-xs text-steel hover:text-primary px-2">Cancel</button>
          </div>
        </div>
      ) : (
        <div className="flex items-start gap-2 mb-3">
          <span className="w-8 h-8 rounded-lg bg-accent/10 flex items-center justify-center shrink-0">
            <Boxes size={16} className="text-accent" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-sm text-primary truncate">{g.label}</h2>
            <p className="text-xs text-steel mt-0.5">
              {g.description || `${g.machineRefs.length} machine${g.machineRefs.length === 1 ? '' : 's'} on one Dashboard card`}
            </p>
          </div>
          {canEdit && (
            <>
              <button title="Rename or describe" aria-label={`Edit ${g.label}`}
                onClick={() => setDraft({ label: g.label, description: g.description || '' })}
                className="text-steel hover:text-accent p-1.5"><Pencil size={14} /></button>
              <button title="Delete group" aria-label={`Delete ${g.label}`}
                onClick={() => setConfirm(true)}
                className="text-steel hover:text-stopped p-1.5"><Trash2 size={14} /></button>
            </>
          )}
        </div>
      )}

      <div className="label mb-1.5">Machines ({g.machineRefs.length})</div>
      <div className="flex flex-wrap gap-1.5">
        {refs.map((r) => (
          <span key={r} className="pill bg-base text-primary" title={r}>
            <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusStyle(statusOf.get(norm(r)) || '').color }} />
            {mName(r)}
            {canEdit && (
              <button onClick={() => drop(r)} disabled={save.isPending}
                className="text-steel hover:text-stopped -mr-0.5 disabled:opacity-40"
                title={`Take ${mName(r)} out of ${g.label}`} aria-label={`Remove ${mName(r)}`}>
                <X size={11} />
              </button>
            )}
          </span>
        ))}
        {!g.machineRefs.length && <span className="text-xs text-steel">No machines yet.</span>}
      </div>

      {canEdit && (
        <button onClick={onManage}
          className="mt-3 inline-flex items-center gap-1.5 text-xs font-medium text-steel hover:text-accent border border-line hover:border-accent/40 rounded-lg px-3 py-1.5">
          <Search size={13} /> Manage machines
        </button>
      )}

      {confirm && (
        <div className="mt-3 p-2.5 rounded-lg bg-stopped/5 border border-stopped/20 flex items-start gap-2">
          <AlertTriangle size={14} className="text-stopped mt-0.5 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-primary">
              Delete “{g.label}”? Its {g.machineRefs.length} machine{g.machineRefs.length === 1 ? '' : 's'} go back to the cards
              their codes spell. No machine, dia, target or history is touched.
            </p>
            <div className="flex gap-2 mt-2">
              <button disabled={remove.isPending}
                onClick={async () => {
                  try {
                    const r = await remove.mutateAsync(g._id);
                    toast.success(`${g.label} deleted — ${r?.released ?? 0} machine(s) back to their own cards`);
                  } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not delete the group'); }
                }}
                className="text-xs font-semibold bg-stopped text-white rounded-lg px-3 py-1.5 disabled:opacity-50">
                {remove.isPending ? 'Deleting…' : 'Delete group'}
              </button>
              <button onClick={() => setConfirm(false)} className="text-xs text-steel hover:text-primary px-2">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── the order the cards sit in, and the machines on them ────────────────────
// The second thing this page decides. Grouping says which card a machine is
// on; this says where the card sits on the Dashboard and where the machine
// sits on the card. One list for both kinds of card, because the floor does
// not think of "a group somebody made" and "a card the codes made" as two
// kinds of card.
//
// What is shown is asked of the SAME function the Dashboard asks
// (groupMachines), with the draft order in place of the saved one — so what
// the admin sees while arranging is exactly what the board will draw, and
// "unsaved" means precisely that the two differ.
function CardOrder({ fleet, groups, ready }: {
  fleet: Machine[]; groups: MachineGroupRow[]; ready: boolean;
}): JSX.Element {
  const qc = useQueryClient();
  const mName = useMachineName();
  const can = useAuthStore((st) => st.can);
  const { readOnly } = useAppConfig();
  const canEdit = can('settings', 'update') && !readOnly;
  const stored = useMachineOrder();
  const [draft, setDraft] = useState<OrderPrefs | null>(null);
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [saving, setSaving] = useState(false);

  // The board as SAVED, and as the draft would draw it.
  const savedBoard = useMemo(() => groupMachines(fleet, groups, stored), [fleet, groups, stored]);
  const board = useMemo(() => (draft ? groupMachines(fleet, groups, draft) : savedBoard), [fleet, groups, draft, savedBoard]);

  const sig = (b: typeof board): string => JSON.stringify(b.map((g) => [g.key, g.machines.map((m) => norm(refOf(m)))]));
  const dirty = draft !== null && sig(board) !== sig(savedBoard);
  const pinned = !!(stored && (stored.groups.length || stored.machines.length));

  // Every move rebuilds the WHOLE list from what is on screen, then swaps two
  // neighbours. So the first move pins everything where it already sits —
  // moving one card never reshuffles the eight around it — and a save
  // stores exactly the sequence on screen, stale keys and all dropped.
  const asLists = (b: typeof board): OrderPrefs => ({
    groups: b.map((g) => g.key),
    machines: b.flatMap((g) => g.machines.map(refOf)),
  });
  const moveCard = (i: number, dir: -1 | 1): void => {
    const j = i + dir;
    if (j < 0 || j >= board.length) return;
    const next = asLists(board);
    [next.groups[i], next.groups[j]] = [next.groups[j], next.groups[i]];
    setDraft(next);
  };
  const moveMachine = (gi: number, mi: number, dir: -1 | 1): void => {
    const g = board[gi];
    const j = mi + dir;
    if (j < 0 || j >= g.machines.length) return;
    const next = asLists(board);
    const a = next.machines.indexOf(refOf(g.machines[mi]));
    const b = next.machines.indexOf(refOf(g.machines[j]));
    if (a < 0 || b < 0) return;
    [next.machines[a], next.machines[b]] = [next.machines[b], next.machines[a]];
    setDraft(next);
  };
  const toggle = (key: string): void => setOpen((cur) => {
    const next = new Set(cur);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const push = async (next: OrderPrefs, done: string): Promise<void> => {
    setSaving(true);
    try {
      await configApi.update({ machineOrder: next });
      await qc.invalidateQueries({ queryKey: ['app-config'] });
      setDraft(null);
      toast.success(done);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save the order'); }
    finally { setSaving(false); }
  };
  const save = (): Promise<void> => push(asLists(board), 'Order saved — the Dashboard draws its cards this way now');
  const reset = (): Promise<void> => push({ groups: [], machines: [] }, 'Back to the order the codes give');

  const arrow = 'p-1 text-steel hover:text-accent disabled:opacity-30';

  return (
    <div className="panel p-5">
      <div className="flex items-start gap-3 mb-4">
        <span className="w-8 h-8 rounded-lg bg-accent/10 flex items-center justify-center shrink-0">
          <ListOrdered size={16} className="text-accent" />
        </span>
        <div className="flex-1 min-w-0">
          <h2 className="font-semibold text-sm text-primary">Order</h2>
          <p className="text-xs text-steel mt-0.5">
            Where each card sits on the Dashboard, and where each machine sits on its card. Open a
            card to arrange its machines. The same sequence orders the Machines page and every
            machine list.
          </p>
        </div>
      </div>

      {!ready ? (
        <p className="text-sm text-steel">Loading…</p>
      ) : (
        <div className="space-y-1.5">
          {board.map((g, i) => {
            const isOpen = open.has(g.key);
            return (
              <div key={g.key} className="rounded-lg border border-line">
                <div className="flex items-center gap-1.5 px-2 py-1.5">
                  <span className="data text-[11px] text-steel/70 w-5 text-right shrink-0">{i + 1}</span>
                  <button onClick={() => toggle(g.key)} aria-expanded={isOpen}
                    className="flex-1 min-w-0 flex items-center gap-2 text-left py-0.5 px-1 rounded hover:bg-base">
                    <ChevronRight size={14} className={`text-steel shrink-0 transition-transform ${isOpen ? 'rotate-90' : ''}`} />
                    <span className="text-sm font-medium text-primary truncate">{g.label}</span>
                    {g.saved && <span className="pill bg-accent/10 text-accent shrink-0">yours</span>}
                    <span className="pill bg-base text-steel shrink-0">{g.machines.length}</span>
                  </button>
                  {canEdit && (
                    <>
                      <button disabled={saving || i === 0} onClick={() => moveCard(i, -1)}
                        className={arrow} aria-label={`Move ${g.label} up`}><ArrowUp size={14} /></button>
                      <button disabled={saving || i === board.length - 1} onClick={() => moveCard(i, 1)}
                        className={arrow} aria-label={`Move ${g.label} down`}><ArrowDown size={14} /></button>
                    </>
                  )}
                </div>
                {isOpen && (
                  <div className="border-t border-line divide-y divide-line">
                    {g.machines.map((m, mi) => {
                      const ref = refOf(m);
                      return (
                        <div key={ref} className="flex items-center gap-1.5 pl-9 pr-2 py-1">
                          <span className="data text-[11px] text-steel/70 w-5 text-right shrink-0">{mi + 1}</span>
                          <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusStyle(String(m.status || '')).color }} />
                          <span className="text-xs text-primary truncate flex-1 min-w-0" title={ref}>{mName(ref)}</span>
                          {canEdit && (
                            <>
                              <button disabled={saving || mi === 0} onClick={() => moveMachine(i, mi, -1)}
                                className={arrow} aria-label={`Move ${mName(ref)} up`}><ArrowUp size={13} /></button>
                              <button disabled={saving || mi === g.machines.length - 1} onClick={() => moveMachine(i, mi, 1)}
                                className={arrow} aria-label={`Move ${mName(ref)} down`}><ArrowDown size={13} /></button>
                            </>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          {!board.length && <p className="text-xs text-steel">No machines yet.</p>}
        </div>
      )}

      {canEdit && ready && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button onClick={save} disabled={!dirty || saving}
            className="inline-flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
            <Check size={15} /> {saving ? 'Saving…' : 'Save order'}
          </button>
          {dirty && (
            <button onClick={() => setDraft(null)} disabled={saving} className="text-xs text-steel hover:text-primary px-2">Discard</button>
          )}
          {pinned && !dirty && (
            <button onClick={reset} disabled={saving}
              className="ml-auto inline-flex items-center gap-1 text-xs text-steel hover:text-stopped disabled:opacity-50"
              title="Forget the saved order — every card and machine goes back to the order the codes give">
              <RotateCcw size={12} /> Back to code order
            </button>
          )}
          <span className="basis-full text-[11px] text-steel">
            {dirty ? 'Unsaved — the Dashboard keeps the saved order until you save.'
              : pinned ? 'Saved. A machine added later lands at the end of its card until you place it.'
                : 'Nothing pinned yet — this is the order the machine codes give. Move something and save to pin it.'}
          </span>
        </div>
      )}
    </div>
  );
}
// ── a card the codes made ───────────────────────────────────────
function FamilyRow({ f, groups, canEdit }: {
  f: { key: string; label: string; machines: Machine[] };
  groups: MachineGroupRow[]; canEdit: boolean;
}): JSX.Element {
  const save = useSaveMachineGroup();

  // Taking a family over makes a group that looks identical TODAY. The point is
  // tomorrow: once it is yours you can pull in machines whose codes spell a
  // different family, which is the only thing the code rule cannot do and the
  // whole reason this page exists.
  const take = async (): Promise<void> => {
    try {
      await save.mutateAsync({ label: f.label, machineRefs: f.machines.map(refOf) });
      toast.success(`${f.label} is yours now — add machines from other cards to it`);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not make the group'); }
  };

  return (
    <div className="rounded-lg border border-line p-3">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-xs font-semibold text-primary truncate">{f.label}</span>
        <span className="pill bg-base text-steel shrink-0">{f.machines.length}</span>
        {canEdit && (
          <button onClick={take} disabled={save.isPending}
            title={`Make a group called ${f.label} holding these ${f.machines.length}, so you can add machines from other cards to it`}
            className="ml-auto shrink-0 inline-flex items-center gap-1 text-[11px] font-medium text-steel hover:text-accent disabled:opacity-40">
            <Plus size={12} /> Make a group
          </button>
        )}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {f.machines.map((m) => (
          <LooseChip key={refOf(m)} m={m} groups={groups} canEdit={canEdit} />
        ))}
      </div>
    </div>
  );
}

// ── a machine in no group: one dropdown puts it in one ──────────────────────
function LooseChip({ m, groups, canEdit }: {
  m: Machine; groups: MachineGroupRow[]; canEdit: boolean;
}): JSX.Element {
  const save = useSaveMachineGroup();
  const mName = useMachineName();
  const ref = refOf(m);

  const join = async (id: string): Promise<void> => {
    const g = groups.find((x) => x._id === id);
    if (!g) return;
    try {
      await save.mutateAsync({
        id: g._id, label: g.label, description: g.description || '',
        machineRefs: [...g.machineRefs, ref],
      });
      toast.success(`${mName(ref)} → ${g.label}`);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not add the machine'); }
  };

  return (
    <span className="pill bg-base text-primary" title={ref}>
      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusStyle(String(m.status || '')).color }} />
      {mName(ref)}
      {canEdit && groups.length > 0 && (
        <select value="" onChange={(e) => { if (e.target.value) join(e.target.value); }}
          disabled={save.isPending}
          className="bg-transparent text-[10px] text-accent outline-none cursor-pointer -mr-1 disabled:opacity-40"
          title={`Put ${mName(ref)} in a group`} aria-label={`Put ${mName(ref)} in a group`}>
          <option value="">+ group</option>
          {groups.map((g) => <option key={g._id} value={g._id}>{g.label}</option>)}
        </select>
      )}
    </span>
  );
}

// ── tick machines in and out in one go ──────────────────────────────────────
function MachinePicker({ p, fleet, groups, onClose }: {
  p: Picker; fleet: Machine[]; groups: MachineGroupRow[]; onClose: () => void;
}): JSX.Element {
  const save = useSaveMachineGroup();
  const mName = useMachineName();
  const [refs, setRefs] = useState<string[]>(p.refs);
  const [q, setQ] = useState('');

  // Which group each machine is in NOW, so somebody ticking one sees what they
  // are taking it out of instead of finding out afterwards that another card
  // quietly lost a machine.
  const homeOf = useMemo(() => {
    const by = new Map<string, string>();
    for (const g of groups) for (const r of g.machineRefs) by.set(norm(r), g.label);
    return by;
  }, [groups]);

  const picked = new Set(refs.map(norm));
  const needle = q.trim().toLowerCase();
  const shown = fleet.filter((m) => {
    const ref = refOf(m);
    return !needle || `${ref} ${mName(ref)}`.toLowerCase().includes(needle);
  });

  const flip = (ref: string): void => setRefs((cur) =>
    picked.has(norm(ref)) ? cur.filter((r) => norm(r) !== norm(ref)) : [...cur, ref]);

  const commit = async (): Promise<void> => {
    try {
      const saved = await save.mutateAsync({ id: p.id, label: p.label, description: p.description, machineRefs: refs });
      const notes = [
        ...(saved?.movedFrom?.length ? [`moved out of ${saved.movedFrom.join(', ')}`] : []),
        ...(saved?.dropped?.length ? [`dropped ${saved.dropped.join(', ')} — nothing posts under it now`] : []),
      ];
      toast.success(notes.length ? `${p.label} saved — ${notes.join('; ')}` : `${p.label} saved`);
      onClose();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save the group'); }
  };

  return (
    <Modal icon={Layers} onClose={onClose} maxW="max-w-2xl" title={p.label}
      subtitle="Machines you tick share one Dashboard card. Nothing else about them changes.">
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <span className="label">{refs.length} picked of {fleet.length}</span>
          <span className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-steel/60" />
            <input className="input !w-44 !py-1 !pl-7 text-xs" placeholder="Find a machine…"
              value={q} onChange={(e) => setQ(e.target.value)} />
          </span>
        </div>

        <div className="border border-line rounded-lg divide-y divide-line max-h-80 overflow-y-auto">
          {shown.map((m) => {
            const ref = refOf(m);
            const home = homeOf.get(norm(ref));
            const elsewhere = !!home && home !== p.label;
            return (
              <label key={ref} className="flex items-center gap-2.5 px-3 py-2 cursor-pointer hover:bg-base">
                <input type="checkbox" checked={picked.has(norm(ref))} onChange={() => flip(ref)}
                  className="accent-accent w-4 h-4 shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-sm text-primary truncate">{mName(ref)}</span>
                  {mName(ref).toUpperCase() !== ref.toUpperCase() && (
                    <span className="block text-[11px] text-steel/70 data truncate">{ref}</span>
                  )}
                </span>
                {/* Only a group somebody MADE is worth warning about. A machine
                    on the family its code spells was never put anywhere. */}
                {elsewhere && <span className="pill shrink-0 bg-stopped/10 text-stopped">moves from {home}</span>}
              </label>
            );
          })}
          {!shown.length && <p className="px-3 py-6 text-center text-xs text-steel">No machine matches “{q}”.</p>}
        </div>

        <div className="flex items-center justify-between gap-2">
          <p className="text-[11px] text-steel min-w-0">
            A machine belongs to one group — ticking it here takes it out of any other.
          </p>
          <button onClick={commit} disabled={save.isPending}
            className="shrink-0 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
