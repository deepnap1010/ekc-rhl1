// client/src/components/MachineGroupsSettings.tsx
// Settings @RA@ Machine groups: which machines share a card on the Dashboard.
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
// NOT the same "stage" as Dia & Stages. There is deliberately no stage layer
// here: that word already means a dia's cycle time and a process-stage tag in
// this app, and a third meaning would be read as one of the other two.
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Boxes, Plus, Pencil, Trash2, Search, X, AlertTriangle, Layers, Check } from 'lucide-react';
import Modal from './Modal';
import { machineApi } from '../api/endpoints';
import { useMachineGroups, useSaveMachineGroup, useDeleteMachineGroup } from '../hooks/useMachineGroups';
import { useMachineName } from '../lib/machineName';
import { groupMachines, processCompare } from '../lib/machineOrder';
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

  const fleet = useMemo(() => [...(machines || [])].sort(processCompare), [machines]);
  const inAGroup = useMemo(
    () => new Set((groups || []).flatMap((g) => g.machineRefs.map(norm))),
    [groups],
  );
  const loose = useMemo(() => fleet.filter((m) => !inAGroup.has(norm(refOf(m)))), [fleet, inAGroup]);
  const grouped = fleet.length - loose.length;

  // The family each loose machine falls back to, so "Uncategorized" is not
  // read as "missing from the Dashboard" — they are all on it, under the card
  // their code spells.
  const familyOf = useMemo(() => {
    const by = new Map<string, string>();
    for (const g of groupMachines(loose)) for (const m of g.machines) by.set(norm(refOf(m)), g.label);
    return by;
  }, [loose]);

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
              Which machines share a card on the Dashboard. A machine can be in one group; machines in
              no group are grouped by their code, as they always were.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-1.5 mb-4">
          <span className="pill bg-base text-steel">{(groups || []).length} group{(groups || []).length === 1 ? '' : 's'}</span>
          <span className="pill bg-base text-steel">{grouped} grouped</span>
          <span className={`pill ${loose.length ? 'bg-amber-500/10 text-amber-600' : 'bg-base text-steel'}`}>
            {loose.length} by code
          </span>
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

      {groups === null && <div className="panel p-5 text-sm text-steel">Loading…</div>}

      {groups?.length === 0 && (
        <div className="panel p-8 text-center">
          <Boxes size={28} className="mx-auto text-steel/40 mb-2" />
          <p className="text-sm text-primary font-medium">No groups yet</p>
          <p className="text-xs text-steel mt-1 max-w-md mx-auto">
            Every card on the Dashboard is currently worked out from the machine codes. Make a group
            to put machines together that the codes keep apart — a CNC1 and a CNCLATHE04 that are one
            line of lathes on the floor, for instance.
          </p>
        </div>
      )}

      {groups?.map((g) => (
        <GroupPanel key={g._id} g={g} fleet={fleet} canEdit={canEdit}
          onManage={() => setPicker({ id: g._id, label: g.label, description: g.description || '', refs: [...g.machineRefs] })} />
      ))}

      {loose.length > 0 && (
        <div className="panel p-5">
          <div className="flex items-start gap-3 mb-3">
            <span className="w-8 h-8 rounded-lg bg-base flex items-center justify-center shrink-0">
              <Layers size={16} className="text-steel" />
            </span>
            <div className="min-w-0">
              <h2 className="font-semibold text-sm text-primary">Grouped by code · {loose.length} machine{loose.length === 1 ? '' : 's'}</h2>
              <p className="text-xs text-steel mt-0.5">
                These are on the Dashboard already, under the card their code spells. Put one in a
                group only when the code puts it in the wrong place.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {loose.map((m) => (
              <LooseChip key={refOf(m)} m={m} family={familyOf.get(norm(refOf(m))) || ''}
                groups={groups || []} canEdit={canEdit} />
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
  const [draft, setDraft] = useState<{ label: string; description: string } | null>(null);
  const [confirm, setConfirm] = useState(false);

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
        {g.machineRefs.map((r) => (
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

// ── a machine in no group: one dropdown puts it in one ──────────────────────
function LooseChip({ m, family, groups, canEdit }: {
  m: Machine; family: string; groups: MachineGroupRow[]; canEdit: boolean;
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
      toast.success(`${mName(ref)} @RA@ ${g.label}`);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not add the machine'); }
  };

  return (
    <span className="pill bg-base text-primary" title={`${ref} · on the ${family || 'its own'} card`}>
      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: statusStyle(String(m.status || '')).color }} />
      {mName(ref)}
      {family && <span className="text-steel/70">· {family}</span>}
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
