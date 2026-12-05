// client/src/components/MachineGroupsEditor.tsx
// Make the dashboard's cards say what the floor says.
//
// The board's groups have always been DERIVED from the machine code (see
// lib/machineOrder): the code with its trailing number stripped off. That is
// exactly right for CUTTINGMACHINE05—08, and wrong for CNC1, CNCLATHE04 and
// LATHE05 — three spellings, one line of lathes, three cards nobody chose
// and nobody could merge. This panel is where an admin says otherwise: name a
// group, tick the machines into it, save.
//
// What it does NOT touch, and must not: a machine's code, its label, its dia,
// its targets, its operators or any history. A group decides which card a
// machine's row is SUMMED on and nothing else — delete the group and every
// machine goes straight back to the family its code spells, with nothing lost.
// That is what makes this safe to try out on a live plant.
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Boxes, Plus, Pencil, Trash2, Search, ArrowLeft, AlertTriangle, Layers } from 'lucide-react';
import Modal from './Modal';
import { machineApi } from '../api/endpoints';
import { useMachineGroups, useSaveMachineGroup, useDeleteMachineGroup } from '../hooks/useMachineGroups';
import { useMachineName } from '../lib/machineName';
import { groupMachines } from '../lib/machineOrder';
import { toast } from '../store/toast';

/** Same normalisation as the server and lib/machineOrder: SPG-06 is SPG06. */
const norm = (s: string): string => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

interface Draft { id?: string; label: string; refs: string[] }

export default function MachineGroupsEditor({ onClose }: { onClose: () => void }): JSX.Element {
  const groups = useMachineGroups();
  const save = useSaveMachineGroup();
  const remove = useDeleteMachineGroup();
  const mName = useMachineName();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [q, setQ] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);

  const { data: machines } = useQuery({
    queryKey: ['machines', 'list'],
    queryFn: () => machineApi.list({ limit: 200 }).then((r) => r.data),
    staleTime: 60_000,
  });

  const refOf = (m: { code?: string; machineId?: string }): string => String(m.code || m.machineId || '');

  // Machines in production-flow order, and where each one sits RIGHT NOW — its
  // derived family, or the group it was put in. Shown beside every checkbox so
  // an admin ticking a machine sees what they are taking it out of, instead of
  // discovering afterwards that another card quietly lost one.
  const { sorted, homeOf } = useMemo(() => {
    const placed = groupMachines(machines || [], groups);
    const by = new Map<string, { label: string; saved: boolean }>();
    for (const g of placed) {
      for (const m of g.machines) {
        const ref = refOf(m);
        if (ref) by.set(norm(ref), { label: g.label, saved: !!g.saved });
      }
    }
    return { sorted: placed.flatMap((g) => g.machines), homeOf: by };
  }, [machines, groups]);

  const onSave = async (): Promise<void> => {
    if (!draft) return;
    const label = draft.label.trim();
    if (!label) { toast.error('Give the group a name'); return; }
    try {
      const saved = await save.mutateAsync({ id: draft.id, label, machineRefs: draft.refs });
      // Both are things the admin would otherwise discover later: a machine
      // taken out of another card, and a machine dropped because nothing posts
      // under that code any more.
      const notes = [
        ...(saved?.movedFrom?.length ? [`moved out of ${saved.movedFrom.join(', ')}`] : []),
        ...(saved?.dropped?.length ? [`dropped ${saved.dropped.join(', ')} — no machine posts under it now`] : []),
      ];
      toast.success(notes.length ? `${label} saved — ${notes.join('; ')}` : `${label} saved`);
      setDraft(null);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save the group'); }
  };

  const onDelete = async (id: string, label: string): Promise<void> => {
    try {
      const r = await remove.mutateAsync(id);
      toast.success(`${label} deleted — ${r?.released ?? 0} machine(s) back to their own families`);
      setConfirm(null);
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not delete the group'); }
  };

  // ── the picker ──────────────────────────────────────────────────────
  if (draft) {
    const picked = new Set(draft.refs.map(norm));
    const needle = q.trim().toLowerCase();
    const shown = sorted.filter((m) => {
      const ref = refOf(m);
      return !needle || `${ref} ${mName(ref)}`.toLowerCase().includes(needle);
    });
    const flip = (ref: string): void => setDraft((d) => (d ? {
      ...d,
      refs: picked.has(norm(ref)) ? d.refs.filter((r) => norm(r) !== norm(ref)) : [...d.refs, ref],
    } : d));

    return (
      <Modal icon={Layers} onClose={onClose} maxW="max-w-2xl"
        title={draft.id ? 'Edit group' : 'New group'}
        subtitle="Machines you tick are summed on one card. Nothing else about them changes.">
        <div className="space-y-4">
          <div>
            <label className="label block mb-1.5" htmlFor="grp-name">Group name</label>
            <input id="grp-name" className="input" maxLength={40} autoFocus
              placeholder="Lathes" value={draft.label}
              onChange={(e) => setDraft((d) => (d ? { ...d, label: e.target.value } : d))} />
          </div>

          <div>
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <span className="label">Machines ─ {draft.refs.length} picked</span>
              <span className="relative">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-steel/60" />
                <input className="input !w-44 !py-1 !pl-7 text-xs" placeholder="Find a machine…"
                  value={q} onChange={(e) => setQ(e.target.value)} />
              </span>
            </div>
            <div className="border border-line rounded-lg divide-y divide-line max-h-72 overflow-y-auto">
              {shown.map((m) => {
                const ref = refOf(m);
                const home = homeOf.get(norm(ref));
                const mine = picked.has(norm(ref));
                // "moves from" only for a group somebody MADE: a derived family
                // is not a place a machine was put, so flagging it would read
                // as a warning where there is nothing to lose.
                const elsewhere = !!home?.saved && home.label !== draft.label.trim();
                return (
                  <label key={ref} className="flex items-center gap-2.5 px-3 py-2 cursor-pointer hover:bg-base">
                    <input type="checkbox" checked={mine} onChange={() => flip(ref)}
                      className="accent-accent w-4 h-4 shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm text-primary truncate">{mName(ref)}</span>
                      {mName(ref).toUpperCase() !== ref.toUpperCase() && (
                        <span className="block text-[11px] text-steel/70 data truncate">{ref}</span>
                      )}
                    </span>
                    {home && (
                      <span className={`pill shrink-0 ${elsewhere ? 'bg-stopped/10 text-stopped' : 'bg-base text-steel'}`}>
                        {elsewhere ? 'moves from ' : 'now in '}{home.label}
                      </span>
                    )}
                  </label>
                );
              })}
              {!shown.length && <p className="px-3 py-6 text-center text-xs text-steel">No machine matches “{q}”.</p>}
            </div>
            <p className="text-[11px] text-steel mt-1.5">
              A machine belongs to one group. Ticking it here takes it out of any other — you will be told which.
            </p>
          </div>

          <div className="flex items-center justify-between gap-2 pt-1">
            <button onClick={() => setDraft(null)}
              className="inline-flex items-center gap-1.5 text-sm text-steel hover:text-primary px-2 py-2">
              <ArrowLeft size={14} /> Back
            </button>
            <button onClick={onSave} disabled={save.isPending || !draft.label.trim()}
              className="flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
              {save.isPending ? 'Saving…' : draft.id ? 'Save changes' : 'Create group'}
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  // ── the list ───────────────────────────────────────────────────────
  return (
    <Modal icon={Boxes} onClose={onClose} maxW="max-w-2xl"
      title="Machine groups"
      subtitle="Cards on the dashboard. Machines in no group keep the family their code spells.">
      <div className="space-y-3">
        {groups === null && <p className="text-sm text-steel py-6 text-center">Loading…</p>}

        {groups?.length === 0 && (
          <div className="text-center py-8 px-4">
            <Boxes size={28} className="mx-auto text-steel/40 mb-2" />
            <p className="text-sm text-primary font-medium">No groups yet</p>
            <p className="text-xs text-steel mt-1 max-w-sm mx-auto">
              Every card on the board is currently worked out from the machine codes. Make a group
              to put machines together that the codes keep apart.
            </p>
          </div>
        )}

        {groups?.map((g) => (
          <div key={g._id} className="card p-3.5">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="font-semibold text-sm text-primary truncate">{g.label}</p>
                <p className="text-[11px] text-steel">{g.machineRefs.length} machine{g.machineRefs.length === 1 ? '' : 's'}</p>
              </div>
              <button title="Edit" aria-label={`Edit ${g.label}`}
                onClick={() => { setQ(''); setDraft({ id: g._id, label: g.label, refs: [...g.machineRefs] }); }}
                className="text-steel hover:text-accent p-1.5"><Pencil size={14} /></button>
              <button title="Delete" aria-label={`Delete ${g.label}`}
                onClick={() => setConfirm(g._id)}
                className="text-steel hover:text-stopped p-1.5"><Trash2 size={14} /></button>
            </div>

            {g.machineRefs.length > 0 && (
              <div className="flex flex-wrap gap-1 mt-2">
                {g.machineRefs.map((r) => (
                  <span key={r} className="pill bg-base text-steel" title={r}>{mName(r)}</span>
                ))}
              </div>
            )}

            {confirm === g._id && (
              <div className="mt-3 p-2.5 rounded-lg bg-stopped/5 border border-stopped/20 flex items-start gap-2">
                <AlertTriangle size={14} className="text-stopped mt-0.5 shrink-0" />
                <div className="min-w-0 flex-1">
                  <p className="text-xs text-primary">
                    Delete “{g.label}”? Its {g.machineRefs.length} machine{g.machineRefs.length === 1 ? '' : 's'} go back to the
                    families their codes spell. No machine, dia, target or history is touched.
                  </p>
                  <div className="flex gap-2 mt-2">
                    <button onClick={() => onDelete(g._id, g.label)} disabled={remove.isPending}
                      className="text-xs font-semibold bg-stopped text-white rounded-lg px-3 py-1.5 disabled:opacity-50">
                      {remove.isPending ? 'Deleting…' : 'Delete group'}
                    </button>
                    <button onClick={() => setConfirm(null)} className="text-xs text-steel hover:text-primary px-2">Cancel</button>
                  </div>
                </div>
              </div>
            )}
          </div>
        ))}

        <button onClick={() => { setQ(''); setDraft({ label: '', refs: [] }); }}
          className="w-full flex items-center justify-center gap-1.5 border border-dashed border-line hover:border-accent/50 hover:text-accent text-steel text-sm font-medium rounded-lg py-2.5">
          <Plus size={15} /> New group
        </button>
      </div>
    </Modal>
  );
}
