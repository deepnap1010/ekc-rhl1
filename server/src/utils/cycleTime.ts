// server/src/utils/cycleTime.ts
// THE rule for "how long does one piece of this dia take on THIS machine":
//
//   Dia + machine → cycle time → target.
//
// A stage carries a default time per piece; it may also carry machine-specific
// times, because the same dia genuinely cuts faster on one pipe-cutting
// machine than another. The machine's own time wins when it exists; the
// stage default stands in when it does not; neither means no target can be
// computed — and the caller must refuse to assign rather than guess.
//
// Every place that freezes a snapshot (assign, set-dia, scheduled apply) and
// every place that previews a target calls THIS, so adding machines or dias
// never touches the calculation.
import type { IDiaConfig, IDiaStage } from '../models/DiaConfig.js';
import type { EntryProduct } from '../models/MachineCorrection.js';
import { normRef } from './machineRef.js';

export type CycleSource = 'machine' | 'stage';
export interface CycleTime { sec: number; source: CycleSource }

const norm = (ref: string): string => String(ref || '').trim().toUpperCase();

export function cycleSecFor(stage: Pick<IDiaStage, 'processingSec' | 'machineTimes'> | null | undefined, machineRef: string): CycleTime | null {
  if (!stage) return null;
  const want = norm(machineRef);
  const own = (stage.machineTimes || []).find((m) => norm(m.machineRef) === want);
  if (own && own.processingSec > 0) return { sec: own.processingSec, source: 'machine' };
  if (stage.processingSec > 0) return { sec: stage.processingSec, source: 'stage' };
  return null;
}

// The plant's abbreviations. SPG runs Spinning: vocabulary, not something a
// substring can discover. Mirrored in client lib/machineOrder, so the assign
// modal and the server pick the same stage for the same machine.
const STAGE_ALIASES: Record<string, string[]> = {
  SPG: ['SPINNING'],
  ISB: ['INTERNALSHOTBLASTING', 'SHOTBLASTING'],
  PC: ['PIPECUTTING'],
};
/** Which of a dia's stages a machine does, by name: "Cutting" is the one
 *  CUTTINGMACHINE05 does. The names are tried in turn — a machine's code, and for
 *  one made by hand also its name and the card it is on. A dia with a single
 *  stage needs no name to match. */
export function stageFor(stages: IDiaStage[], names: (string | null | undefined)[]): IDiaStage | undefined {
  const active = stages.filter((s) => s.active);
  for (const name of names) {
    const stem = normRef(String(name || '')).replace(/\d+$/, '');
    if (!stem) continue;
    const spelt = [stem, ...(STAGE_ALIASES[stem] ?? [])];
    // Two letters inside a longer word are an accident, not a name.
    const hit = active.find((s) => { const n = normRef(s.name); return !!n && spelt.some((c) => c.includes(n) || (c.length > 2 && n.includes(c))); });
    if (hit) return hit;
  }
  return active.length === 1 ? active[0] : undefined;
}

/** A dia as one machine makes it: the stage it does and its cycle time there,
 *  frozen the way an assignment freezes them. `held` is the stage an admin already
 *  put this machine on, which beats any name. null = no stage, or no time. */
export function productOn(dia: IDiaConfig & { _id: unknown }, machineRef: string, names: (string | null | undefined)[], held?: string | null): EntryProduct | null {
  const stage = dia.stages.find((s) => s.active && s.key === held) ?? stageFor(dia.stages, names);
  const ct = cycleSecFor(stage, machineRef);
  return stage && ct ? {
    diaId: String(dia._id), stageKey: stage.key, diaName: dia.name, capacity: dia.capacity || '', dims: dia.dims || '',
    stageName: stage.name, processingSec: ct.sec, cycleSource: ct.source,
  } : null;
}

/** The message an admin reads when a dia cannot be put on a machine. */
export const noCycleMsg = (diaName: string, stageName: string, machineRef: string): string =>
  `No cycle time configured for "${diaName}" (${stageName}) on ${machineRef} — set one in Production Targets before assigning`;
