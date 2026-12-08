// client/src/components/DiaStagesSettings.tsx — Settings → Dia & Stages.
// The teammate build's console, laid out exactly as they shipped it:
//
//   1. DIAMETERS — create a dia inline: name + a grid of "min/pc" inputs, one
//      per stage in the flow; BLANK = this dia doesn't run that stage. Saved
//      dias list underneath with their cycle summary, machine usage, "Edit
//      cycles" in place, and Retire.
//   2. STAGES — the production flow in priority order, created ONCE. No cycle
//      counts here: each dia carries its own per-stage times.
//   3. ASSIGN DIA TO MACHINES — machines grouped by family, a dia select per
//      machine, every change kept as a record (history behind the clock icon).
//
// All of it writes this app's store (dia_configs + machine_assignments): one
// record whether a dia is set here, on a machine card, or on the Production
// Targets page — with the processing time frozen onto the assignment and an
// audit row behind it.
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Ruler, Plus, X, ChevronUp, ChevronDown, ChevronRight, Boxes, Check,
  History as HistoryIcon, Layers,
} from 'lucide-react';
import Modal from './Modal';
import { machineApi, configApi, productionApi } from '../api/endpoints';
import { useAppConfig } from '../hooks/useAppConfig';
import { useAuthStore } from '../store/auth';
import { toast } from '../store/toast';
import { useMachineName, useMachineTitle } from '../lib/machineName';
import { fmtTime } from '../lib/format';
import { groupMachines } from '../lib/machineOrder';
import { useMachineGroups, useMachineOrder } from '../hooks/useMachineGroups';
import { stageForMachine, cycleSecFor } from '../lib/diaStage';
import type { DiaConfig, StageTemplate, Machine } from '../types/api';

// Times read and type in MINUTES per piece (their unit); stored in seconds.
import { fmtMinPerPc as fmtMin, minPerPcToSec as minToSec, secToMinPerPc as secToMinStr } from '../lib/targets';

export default function DiaStagesSettings(): JSX.Element {
  const qc = useQueryClient();
  const can = useAuthStore((st) => st.can);
  // Four separate permissions: add a dia, edit its cycle times, retire or
  // delete it, and put one on a machine — an admin can grant the last without
  // the others.
  const canCreate = can('dia', 'create');
  const canTimes = can('dia', 'update');
  const canRetire = can('dia', 'delete');
  const canAssign = can('dia_assign', 'update');
  const canTemplates = can('settings', 'update');
  const { stageTemplates } = useAppConfig();

  const { data: dias } = useQuery({
    queryKey: ['dia-configs'],
    queryFn: () => productionApi.dia().then((r) => r.data),
  });
  const { data: machineList } = useQuery({
    queryKey: ['machines', 'diastages'],
    queryFn: () => machineApi.list({ limit: 200 }).then((r) => r.data),
    staleTime: 60_000,
  });
  const { data: assigned } = useQuery({
    queryKey: ['assignments', 'current'],
    queryFn: () => productionApi.currentAssignments().then((r) => r.data),
    enabled: can('production', 'view'),
    refetchInterval: 60_000,
    retry: false,
  });
  const asgBy = useMemo(() => {
    const m = new Map<string, { dia: string; stage: string }>();
    (assigned || []).forEach((a) => m.set(a.machineRef.toUpperCase(), { dia: a.snapshot.diaName, stage: a.snapshot.stageName }));
    return m;
  }, [assigned]);
  const usageOf = (name: string) => (assigned || []).filter((a) => a.snapshot.diaName === name).length;
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['dia-configs'] });
    qc.invalidateQueries({ queryKey: ['assignments'] });
    // A deleted dia leaves the trace and takes its schedules with it.
    qc.invalidateQueries({ queryKey: ['dia-trace'] });
    qc.invalidateQueries({ queryKey: ['schedules'] });
  };

  return (
    <div className="space-y-5">
      <DiametersPanel dias={dias || []} templates={stageTemplates} usageOf={usageOf} machines={machineList || []}
        canCreate={canCreate} canEdit={canTimes} canRetire={canRetire} onSaved={refresh} />
      <StagesPanel dias={dias || []} templates={stageTemplates} machines={machineList || []} canEdit={canTemplates} />
      <AssignPanel machines={machineList || []} dias={dias || []} asgBy={asgBy} canEdit={canAssign} onSaved={refresh} />
    </div>
  );
}

// ═══ 1 · Diameters ════════════════════════════════════════════════════════════
function DiametersPanel({ dias, templates, usageOf, machines, canCreate, canEdit, canRetire, onSaved }: {
  dias: DiaConfig[]; templates: StageTemplate[]; machines: Machine[];
  usageOf: (name: string) => number;
  canCreate: boolean; canEdit: boolean; canRetire: boolean; onSaved: () => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const [draft, setDraft] = useState<Record<string, string>>({});   // stage name -> min/pc
  const [busy, setBusy] = useState(false);

  const saveDia = async () => {
    const nm = name.trim();
    if (!nm) { toast.error('Give the dia a name first'); return; }
    if (dias.some((d) => d.name === nm)) { toast.error('That diameter already exists'); return; }
    // Only the stages with a value — blank means this dia doesn't run that stage.
    const stages = templates
      .map((t) => ({ name: t.name, processingSec: minToSec(draft[t.name] || '') }))
      .filter((s): s is { name: string; processingSec: number } => s.processingSec != null)
      .map((s) => ({ name: s.name, processingSec: s.processingSec, active: true }));
    if (!stages.length) { toast.error('Set at least one stage’s cycle count'); return; }
    setBusy(true);
    try {
      await productionApi.createDia({ name: nm, capacity: '', dims: '', stages });
      toast.success(`Dia ${nm} saved with its cycle counts`);
      setName(''); setDraft({});
      onSaved();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save'); }
    finally { setBusy(false); }
  };

  const [editFor, setEditFor] = useState<string | null>(null);
  const byNewest = (a: DiaConfig, b: DiaConfig) => (b.updatedAt || '').localeCompare(a.updatedAt || '');
  const activeDias = dias.filter((d) => d.active).sort(byNewest);
  const retiredDias = dias.filter((d) => !d.active)
    .sort((a, b) => (b.retiredAt || '').localeCompare(a.retiredAt || ''));

  const setActive = async (d: DiaConfig, active: boolean) => {
    try {
      await productionApi.setDiaActive(d._id, active);
      toast.success(active ? `${d.name} restored` : `${d.name} retired — find it under Past diameters`);
      onSaved();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not update'); }
  };
  // Permanent delete: retired dias only, two clicks. It removes the dia
  // everywhere — machines still set to it drop to "no dia" and its runs leave
  // the trace — so the confirm step says so out loud.
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const deleteDia = async (d: DiaConfig) => {
    setConfirmDelete(null);
    try {
      await productionApi.deleteDia(d._id);
      toast.success(`Dia ${d.name} deleted`);
      onSaved();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not delete'); }
  };
  const shortDate = (v?: string | null): string => (v ? new Date(v).toLocaleDateString() : '—');

  const cycleSummary = (d: DiaConfig): string =>
    d.stages.filter((s) => s.active).map((s) =>
      `${s.name} ${s.processingSec > 0 ? fmtMin(s.processingSec) : 'per machine'}${s.machineTimes?.length ? ` (+${s.machineTimes.length} machine-specific)` : ''}`,
    ).join(' · ') || 'no stages';

  return (
    <div className="panel p-5">
      <div className="flex items-center gap-2.5 mb-4">
        <span className="w-9 h-9 rounded-xl bg-accent/10 flex items-center justify-center shrink-0"><Ruler size={16} className="text-accent" /></span>
        <h2 className="font-semibold text-primary">Diameters</h2>
      </div>

      {/* ── Create dia — inline, their exact shape ── */}
      {canCreate && (
        <div className="rounded-xl border border-line bg-base p-4 mb-5">
          <div className="label mb-1.5">Create dia</div>
          <input value={name} onChange={(e) => setName(e.target.value)}
            placeholder="Dia name — e.g. 310*13*25"
            className="w-full bg-surface border border-line rounded-lg px-3 py-2 text-sm outline-none focus:border-accent mb-2" />
          <p className="text-[11px] text-steel mb-3">
            Cycle count per stage for this dia — minutes per piece. Blank = this dia doesn't run that stage.
          </p>
          <div className="space-y-2 mb-3 max-w-md">
            {templates.map((t) => (
              <div key={t.name} className="flex items-center gap-2">
                <span className="flex-1 text-sm text-primary truncate">{t.name}</span>
                <input value={draft[t.name] || ''} inputMode="decimal" placeholder="—"
                  onChange={(e) => setDraft((p) => ({ ...p, [t.name]: e.target.value.replace(/[^\d.]/g, '') }))}
                  className="w-20 bg-surface border border-line rounded-lg px-2 py-1.5 text-sm text-center outline-none focus:border-accent" />
                <span className="text-[10px] text-steel w-12">min/pc</span>
              </div>
            ))}
            {!templates.length && <p className="text-xs text-steel">Add stages below first — a dia's times hang on them.</p>}
          </div>
          <button onClick={saveDia} disabled={busy || !name.trim()}
            className="flex items-center gap-1.5 bg-accent text-white text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50">
            <Check size={14} /> {busy ? 'Saving…' : 'Save dia'}
          </button>
        </div>
      )}

      {/* ── Saved dias — the ACTIVE catalogue ── */}
      <div className="label mb-2">Saved dias</div>
      {!activeDias.length ? (
        <p className="text-xs text-steel">No active dia — create one above{retiredDias.length ? ' or restore a past record below' : ''}.</p>
      ) : (
        <div className="space-y-1.5">
          {activeDias.map((d) => (
            <div key={d._id} className="rounded-lg border border-line">
              <div className="flex items-center gap-2.5 px-3 py-2 flex-wrap">
                <span className="data font-bold text-sm text-primary shrink-0">{d.name}</span>
                <span className="pill bg-accent/10 text-accent !text-[10px] shrink-0">{usageOf(d.name)} machine{usageOf(d.name) === 1 ? '' : 's'}</span>
                <span className="text-[11px] text-steel truncate flex-1 min-w-[120px]" title={cycleSummary(d)}>{cycleSummary(d)}</span>
                <span className="text-[10px] text-steel shrink-0">since {shortDate(d.createdAt || d.updatedAt)}</span>
                {(canEdit || canRetire) && (
                  <span className="flex items-center gap-3 shrink-0 text-xs">
                    {canEdit && (
                      <button onClick={() => setEditFor(editFor === d._id ? null : d._id)} className="text-accent hover:underline">
                        {editFor === d._id ? 'Close' : 'Edit cycles'}
                      </button>
                    )}
                    {canRetire && <button onClick={() => setActive(d, false)} className="text-steel hover:text-primary">Retire</button>}
                  </span>
                )}
              </div>
              {canEdit && editFor === d._id && (
                <EditCycles dia={d} templates={templates} machines={machines} onSaved={() => { setEditFor(null); onSaved(); }} />
              )}
            </div>
          ))}
        </div>
      )}

      {/* ── Past diameters — retired records: restore, or delete for good ── */}
      {retiredDias.length > 0 && (
        <>
          <div className="label mt-5 mb-2">Past diameters (records)</div>
          <div className="space-y-1.5">
            {retiredDias.map((d) => {
              const held = usageOf(d.name);
              return (
                <div key={d._id} className="rounded-lg border border-line bg-base/60 flex items-center gap-2.5 px-3 py-2 flex-wrap">
                  <span className="data font-bold text-sm text-steel line-through shrink-0">{d.name}</span>
                  <span className="text-[10px] text-steel shrink-0">{shortDate(d.createdAt)} → {shortDate(d.retiredAt)}</span>
                  {held > 0 && <span className="pill bg-idle/10 text-idle !text-[10px] shrink-0">{held} machine{held === 1 ? '' : 's'}</span>}
                  {canRetire && (
                    <span className="ml-auto flex items-center gap-3 shrink-0 text-xs">
                      <button onClick={() => setActive(d, true)} className="text-accent hover:underline">Restore</button>
                      {confirmDelete === d._id ? (
                        <button onClick={() => deleteDia(d)} className="text-stopped font-semibold hover:underline">
                          {held > 0 ? `Sure? Clears ${held} machine${held === 1 ? '' : 's'}` : 'Sure? Delete'}
                        </button>
                      ) : (
                        <button
                          onClick={() => setConfirmDelete(d._id)}
                          title={held > 0
                            ? `Deletes this record everywhere — ${held} machine${held === 1 ? '' : 's'} still set to it will drop to no dia`
                            : 'Deletes this record everywhere, including its runs in Dia Trace'}
                          className="text-steel hover:text-stopped"
                        >Delete</button>
                      )}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

// "Edit cycles" — the same min/pc grid over a SAVED dia. Blank removes the
// stage from this dia; filling a blank adds it.
// Dia + machine → cycle time. Each stage has a default; under it, every
// machine of that stage's family can carry its OWN time (the same dia cuts
// faster on one machine than another). Blank machine = the default. A stage
// may even have no default — machine-specific only — in which case a machine
// without its own time cannot be assigned this dia. Saving re-times every
// machine currently running the dia, from now.
export function EditCycles({ dia, templates, machines, onSaved }: {
  dia: DiaConfig; templates: StageTemplate[]; machines: Machine[]; onSaved: () => void;
}): JSX.Element {
  const mName = useMachineName();
  // Every stage the flow knows OR the dia already has (covers renamed flows).
  const stageNames = useMemo(() => {
    const names = templates.map((t) => t.name);
    for (const s of dia.stages) if (!names.includes(s.name)) names.push(s.name);
    return names;
  }, [dia, templates]);
  // The machines a stage's family covers — the ones that can carry their own time.
  const machinesOf = (stageName: string): Machine[] =>
    machines.filter((m) => !!stageForMachine(m, { stages: [{ key: stageName, name: stageName, seq: 1, processingSec: 1, active: true }] }));
  const keyOf = (m: Machine): string => String(m.code || m.machineId || '').toUpperCase();

  const [vals, setVals] = useState<Record<string, string>>(() => {
    const v: Record<string, string> = {};
    for (const s of dia.stages) if (s.active) v[s.name] = s.processingSec > 0 ? secToMinStr(s.processingSec) : '';
    return v;
  });
  // stage name → machine ref → min/pc (as typed)
  const [perMachine, setPerMachine] = useState<Record<string, Record<string, string>>>(() => {
    const v: Record<string, Record<string, string>> = {};
    for (const s of dia.stages) if (s.active) {
      v[s.name] = {};
      for (const mt of s.machineTimes || []) v[s.name][mt.machineRef.toUpperCase()] = secToMinStr(mt.processingSec);
    }
    return v;
  });
  const [openMachines, setOpenMachines] = useState<Record<string, boolean>>(() => {
    const v: Record<string, boolean> = {};
    for (const s of dia.stages) if (s.machineTimes?.length) v[s.name] = true;
    return v;
  });
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const keyOfStage = new Map(dia.stages.map((s) => [s.name, s.key]));
    const stages = stageNames.map((n) => {
      const def = minToSec(vals[n] || '');
      const machineTimes = Object.entries(perMachine[n] || {})
        .map(([machineRef, txt]) => ({ machineRef, processingSec: minToSec(txt || '') }))
        .filter((m): m is { machineRef: string; processingSec: number } => m.processingSec != null);
      // A stage exists if it has a default OR any machine's own time.
      if (def == null && !machineTimes.length) return null;
      return { key: keyOfStage.get(n), name: n, processingSec: def ?? 0, active: true, machineTimes };
    }).filter((s): s is NonNullable<typeof s> => !!s);
    if (!stages.length) { toast.error('A dia needs at least one stage with a cycle count'); return; }
    setBusy(true);
    try {
      const r = await productionApi.updateDia(dia._id, { stages });
      const n = (r.meta as { retimed?: number } | undefined)?.retimed || 0;
      toast.success(n ? `Cycles saved — ${n} machine${n === 1 ? '' : 's'} now on the new time` : 'Cycles saved');
      onSaved();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save'); setBusy(false); }
  };

  return (
    <div className="px-3 pb-3 pt-2 border-t border-line">
      <div className="space-y-2 mb-3 max-w-xl">
        {stageNames.map((n) => {
          const fam = machinesOf(n);
          const own = Object.values(perMachine[n] || {}).filter((t) => minToSec(t || '') != null).length;
          return (
            <div key={n} className="rounded-lg border border-line/60 px-2.5 py-2">
              <div className="flex items-center gap-2">
                <span className="flex-1 text-sm text-primary truncate">{n}</span>
                <input value={vals[n] || ''} inputMode="decimal" placeholder={own ? 'per machine' : '—'}
                  onChange={(e) => setVals((p) => ({ ...p, [n]: e.target.value.replace(/[^\d.]/g, '') }))}
                  className="w-24 bg-surface border border-line rounded-lg px-2 py-1.5 text-sm text-center outline-none focus:border-accent" />
                <span className="text-[10px] text-steel w-16">min/pc default</span>
                {fam.length > 0 && (
                  <button onClick={() => setOpenMachines((p) => ({ ...p, [n]: !p[n] }))}
                    className={`text-[11px] shrink-0 ${own ? 'text-accent' : 'text-steel hover:text-accent'}`}>
                    {openMachines[n] ? 'Hide machines' : own ? `${own} machine-specific` : 'Per machine…'}
                  </button>
                )}
              </div>
              {openMachines[n] && fam.length > 0 && (
                <div className="mt-2 grid sm:grid-cols-2 gap-x-4 gap-y-1.5 pl-1">
                  {fam.map((m) => {
                    const k = keyOf(m);
                    return (
                      <div key={k} className="flex items-center gap-2">
                        <span className="flex-1 text-xs text-primary truncate" title={k}>{mName(k)}</span>
                        <input value={perMachine[n]?.[k] || ''} inputMode="decimal" placeholder={vals[n] ? `${vals[n]} (default)` : '—'}
                          onChange={(e) => setPerMachine((p) => ({ ...p, [n]: { ...(p[n] || {}), [k]: e.target.value.replace(/[^\d.]/g, '') } }))}
                          className="w-24 bg-surface border border-line rounded-lg px-2 py-1 text-xs text-center outline-none focus:border-accent" />
                        <span className="text-[10px] text-steel w-10">min/pc</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-3">
        <button onClick={save} disabled={busy}
          className="flex items-center gap-1.5 bg-accent text-white text-xs font-medium px-3 py-1.5 rounded-lg disabled:opacity-50">
          <Check size={12} /> {busy ? 'Saving…' : 'Save cycles'}
        </button>
        <span className="text-[10px] text-steel">A machine's own time beats the default. Machines running this dia move to the new time from now; past reports keep the rate they ran at.</span>
      </div>
    </div>
  );
}

// ═══ 2 · Stages ═══════════════════════════════════════════════════════════════
function StagesPanel({ dias, templates, machines, canEdit }: {
  dias: DiaConfig[]; templates: StageTemplate[];
  machines: { _id: string; code?: string; machineId?: string; name?: string; type?: string | null }[];
  canEdit: boolean;
}): JSX.Element {
  const qc = useQueryClient();
  const push = async (next: StageTemplate[]) => {
    try {
      await configApi.update({ stageTemplates: next });
      qc.invalidateQueries({ queryKey: ['app-config'] });
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not save stages'); }
  };
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= templates.length) return;
    const next = [...templates];
    [next[i], next[j]] = [next[j], next[i]];
    void push(next);
  };
  const machinesOf = (name: string) =>
    machines.filter((m) => !!stageForMachine(m, { stages: [{ key: name, name, seq: 1, processingSec: 1, active: true }] })).length;
  // Each stage's per-dia summary: "30*12: 3m · PP239: 2m · 40*50: 4m".
  const diaSummary = (name: string): string =>
    dias.filter((d) => d.active)
      .map((d) => {
        const s = d.stages.find((x) => x.active && x.name === name);
        return s ? `${d.name}: ${s.processingSec > 0 ? fmtMin(s.processingSec) : 'per machine'}` : null;
      })
      .filter(Boolean).join(' · ');

  const [nsName, setNsName] = useState('');
  const [nsPos, setNsPos] = useState('end');
  const addStage = () => {
    const name = nsName.trim();
    if (!name) return;
    if (templates.some((t) => t.name.toLowerCase() === name.toLowerCase())) { toast.error('That stage already exists'); return; }
    const next = [...templates];
    if (nsPos === 'end') next.push({ name, defaultSec: 0 });
    else {
      const [where, idxS] = nsPos.split(':');
      const i = Number(idxS);
      next.splice(where === 'before' ? i : i + 1, 0, { name, defaultSec: 0 });
    }
    void push(next);
    setNsName(''); setNsPos('end');
    toast.success(`Stage ${name} added — set its cycle count on each dia`);
  };

  return (
    <div className="panel p-5">
      <div className="flex items-start gap-2.5 mb-1">
        <span className="w-9 h-9 rounded-xl bg-accent/10 flex items-center justify-center shrink-0"><Layers size={16} className="text-accent" /></span>
        <div>
          <h2 className="font-semibold text-primary">Stages</h2>
          <p className="text-xs text-steel max-w-2xl">
            The production flow in priority order — created ONCE. Cycle counts are not set here:
            each dia carries its own per-stage cycle times, filled when the dia is created above.
          </p>
        </div>
      </div>

      <div className="space-y-1.5 mt-4">
        {templates.map((t, i) => (
          <div key={`${t.name}-${i}`} className="flex items-center gap-2.5 rounded-lg border border-line bg-base px-3 py-2 flex-wrap">
            <span className="w-5 h-5 rounded bg-line text-steel data text-[10px] flex items-center justify-center shrink-0">{i + 1}</span>
            <span className="text-sm font-medium text-primary shrink-0">{t.name}</span>
            <span className="text-[11px] text-steel truncate flex-1 min-w-[100px]" title={diaSummary(t.name)}>{diaSummary(t.name)}</span>
            <span className="pill bg-line text-steel !text-[10px] shrink-0">{machinesOf(t.name)} machine{machinesOf(t.name) === 1 ? '' : 's'}</span>
            {canEdit && (
              <span className="flex items-center shrink-0">
                <IconBtn label="Move up" disabled={i === 0} onClick={() => move(i, -1)}><ChevronUp size={13} /></IconBtn>
                <IconBtn label="Move down" disabled={i === templates.length - 1} onClick={() => move(i, 1)}><ChevronDown size={13} /></IconBtn>
                <IconBtn label="Remove stage" onClick={() => void push(templates.filter((_, k) => k !== i))}><X size={13} /></IconBtn>
              </span>
            )}
          </div>
        ))}
        {!templates.length && <p className="text-xs text-steel">No stages yet — add the first one below.</p>}
      </div>

      {canEdit && (
        <div className="flex items-end gap-3 mt-3 flex-wrap">
          <div className="flex-1 min-w-[160px]">
            <div className="label mb-1.5">New stage</div>
            <input value={nsName} onChange={(e) => setNsName(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') addStage(); }}
              placeholder="e.g. Spinning"
              className="w-full bg-base border border-line rounded-lg px-3 py-2 text-sm outline-none focus:border-accent" />
          </div>
          <div>
            <div className="label mb-1.5">Position in the flow</div>
            <select value={nsPos} onChange={(e) => setNsPos(e.target.value)}
              className="bg-base border border-line rounded-lg px-2.5 py-2 text-sm outline-none focus:border-accent">
              <option value="end">At the end</option>
              {templates.map((t, i) => <option key={`b${i}`} value={`before:${i}`}>Before {t.name}</option>)}
              {templates.map((t, i) => <option key={`a${i}`} value={`after:${i}`}>After {t.name}</option>)}
            </select>
          </div>
          <button onClick={addStage} disabled={!nsName.trim()}
            className="flex items-center gap-1 border border-accent/30 bg-accent/5 text-accent text-sm font-medium px-3.5 py-2 rounded-lg disabled:opacity-50 hover:bg-accent/10">
            <Plus size={13} /> Add stage
          </button>
        </div>
      )}
    </div>
  );
}

// ═══ 3 · Assign dia to machines ═══════════════════════════════════════════════
function AssignPanel({ machines, dias, asgBy, canEdit, onSaved }: {
  machines: { _id: string; code?: string; machineId?: string; name?: string; type?: string | null }[];
  dias: DiaConfig[];
  asgBy: Map<string, { dia: string; stage: string }>;
  canEdit: boolean;
  onSaved: () => void;
}): JSX.Element {
  const mName = useMachineName();
  const mTitle = useMachineTitle();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  // When no stage name matches the machine's family (an SPG on a dia whose
  // stages are Cutting/Spinning), the server refuses to guess — so this panel
  // asks: a small stage picker for exactly that case.
  const [askStage, setAskStage] = useState<{ code: string; dia: DiaConfig } | null>(null);
  // Grouped the way the dashboard groups, so a supervisor assigning dias reads
  // the same cards they just looked at. Stage AUTO-PICK is deliberately NOT
  // affected: lib/diaStage matches on the family a code spells, because what
  // process a machine performs is a fact about the machine, not about which
  // card an admin filed it under.
  const savedGroups = useMachineGroups();
  const order = useMachineOrder();
  const groups = useMemo(() => groupMachines(machines, savedGroups, order), [machines, savedGroups, order]);
  const active = dias.filter((d) => d.active);

  const doAssign = async (code: string, diaName: string, stage?: string) => {
    try {
      await productionApi.setDiaByName(code, diaName, stage);
      toast.success(diaName ? `${mName(code)} → ${diaName}` : `${mName(code)} dia cleared`);
      onSaved();
    } catch (e) { toast.error(e instanceof Error ? e.message : 'Could not assign dia'); }
  };
  const assign = (code: string, diaName: string, machine: Parameters<typeof stageForMachine>[0]) => {
    if (!diaName) return void doAssign(code, '');
    const dia = active.find((d) => d.name === diaName);
    if (!dia) return;
    const activeStages = dia.stages.filter((st) => st.active);
    const hit = stageForMachine(machine, dia) || (activeStages.length === 1 ? activeStages[0] : null);
    if (hit) return void doAssign(code, diaName, hit.name);
    setAskStage({ code, dia });
  };

  return (
    <div className="panel p-5">
      <div className="flex items-start gap-2.5 mb-4">
        <span className="w-9 h-9 rounded-xl bg-accent/10 flex items-center justify-center shrink-0"><Boxes size={16} className="text-accent" /></span>
        <div>
          <h2 className="font-semibold text-primary">Assign dia to machines</h2>
          <p className="text-xs text-steel max-w-2xl">
            Machines grouped by family — open a group and set what each machine is making. The same
            option lives on the machine cards; every change is kept as a record.
          </p>
        </div>
      </div>

      <div className="space-y-1.5">
        {groups.map((g) => {
          const isOpen = open.has(g.key);
          const set = g.machines.filter((m) => asgBy.get(String(m.code || m.machineId || '').toUpperCase())).length;
          return (
            <div key={g.key} className="rounded-lg border border-line bg-base">
              <button onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })}
                className="w-full flex items-center gap-2.5 px-3 py-2.5 text-left">
                <span className="w-6 h-6 rounded-lg bg-accent/10 flex items-center justify-center shrink-0"><Boxes size={12} className="text-accent" /></span>
                <span className="text-sm font-medium text-primary truncate">{g.label}</span>
                <span className="pill bg-line text-steel !text-[10px] shrink-0">{g.machines.length} machine{g.machines.length === 1 ? '' : 's'}</span>
                <span className={`pill !text-[10px] shrink-0 ${set === g.machines.length && set > 0 ? 'bg-accent/10 text-accent' : 'bg-line text-steel'}`}>{set}/{g.machines.length} dia set</span>
                <ChevronRight size={14} className={`ml-auto text-steel transition-transform shrink-0 ${isOpen ? 'rotate-90' : ''}`} />
              </button>
              {isOpen && (
                <div className="border-t border-line divide-y divide-line">
                  {g.machines.map((m) => {
                    const code = String(m.code || m.machineId || m._id);
                    const cur = asgBy.get(code.toUpperCase());
                    return (
                      <div key={code} className="flex items-center gap-3 px-3 py-2 flex-wrap">
                        <span className="data text-xs font-medium text-primary flex-1 min-w-[150px] truncate" title={mTitle(code)}>{mName(code)}</span>
                        {cur && <span className="text-[10px] text-steel shrink-0">{cur.stage}</span>}
                        <select value={cur?.dia || ''} disabled={!canEdit}
                          onChange={(e) => assign(code, e.target.value, m)}
                          className="bg-surface border border-line rounded-lg px-2.5 py-1.5 text-xs outline-none focus:border-accent disabled:opacity-60 min-w-[140px]">
                          <option value="">No dia</option>
                          {active.map((d) => <option key={d._id} value={d.name}>{d.name}</option>)}
                        </select>
                        <IconBtn label="Assignment history" onClick={() => setHistoryFor(historyFor === code ? null : code)}><HistoryIcon size={14} /></IconBtn>
                        {historyFor === code && <InlineDiaHistory code={code} />}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {askStage && (
        <Modal title={`Which stage — ${mName(askStage.code)}`}
          subtitle={`No stage of "${askStage.dia.name}" matches this machine's family — pick the one it runs`}
          icon={Layers} onClose={() => setAskStage(null)} maxW="max-w-sm">
          <div className="space-y-1.5">
            {askStage.dia.stages.filter((st) => st.active).map((st) => {
              // THIS machine's time for the stage — a stage with none is shown, disabled.
              const c = cycleSecFor(st, askStage.code);
              return (
                <button key={st.key} disabled={!c}
                  onClick={() => { void doAssign(askStage.code, askStage.dia.name, st.name); setAskStage(null); }}
                  className="w-full flex items-center justify-between gap-2 rounded-lg border border-line bg-base px-3 py-2 text-sm hover:border-accent/40 hover:bg-accent/5 disabled:opacity-50 disabled:cursor-not-allowed">
                  <span className="text-primary">{st.name}</span>
                  <span className="data text-xs text-steel">{c ? `${fmtMin(c.sec)}/pc${c.source === 'machine' ? ' · own' : ''}` : 'no cycle time on this machine'}</span>
                </button>
              );
            })}
          </div>
        </Modal>
      )}
    </div>
  );
}

// The machine's record trail, unfolded right under its row — the current dia
// in accent, past ones struck through, each with its span and who set it.
export function InlineDiaHistory({ code }: { code: string }): JSX.Element {
  const { data } = useQuery({
    queryKey: ['dia-history', code],
    queryFn: () => productionApi.assignments({ machineRef: code, limit: 20 }).then((r) => r.data),
  });
  if (!data) return <div className="w-full text-[10px] text-steel pl-2 py-1">Reading the records…</div>;
  if (!data.length) return <div className="w-full text-[10px] text-steel pl-2 py-1">This machine has never been assigned a dia.</div>;
  return (
    <div className="w-full pl-2 py-1 space-y-0.5">
      {data.map((h) => {
        const current = !h.effectiveTo;
        return (
          <div key={h._id} className="text-[11px] flex items-baseline gap-1.5 flex-wrap">
            <span className={`data font-medium ${current ? 'text-accent' : 'text-steel line-through'}`}>{h.snapshot.diaName}</span>
            <span className="text-steel">
              {fmtTime(h.effectiveFrom)} → {h.effectiveTo ? fmtTime(h.effectiveTo) : 'now'}
            </span>
            {h.assignedBy?.name && <span className="text-steel/70">by {h.assignedBy.name}</span>}
          </div>
        );
      })}
    </div>
  );
}

function IconBtn({ onClick, disabled, label, children }: { onClick: () => void; disabled?: boolean; label: string; children: JSX.Element }): JSX.Element {
  return (
    <button onClick={onClick} disabled={disabled} title={label} aria-label={label}
      className="p-1.5 text-steel hover:text-primary disabled:opacity-30 shrink-0">{children}</button>
  );
}
