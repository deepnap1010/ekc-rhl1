// client/src/lib/diaStage.ts
// Which of a DIA's stages a machine performs — matched by NAME against the
// machine's family stem, the teammate-built heuristic adopted whole: stage
// "Cutting" claims CUTTINGMACHINE05 because the stem contains it (either
// direction, so short stems match long names too). First active stage in the
// DIA's order that matches wins; no match → null, and the assign modal falls
// back to asking.
import type { DiaConfig, DiaStage } from '../types/api';

/** Dia + machine → cycle time. The machine's own time wins; the stage default
 *  stands in; neither → null, and the UI must say so instead of computing a
 *  target from nothing. Mirrors server utils/cycleTime.ts exactly. */
export function cycleSecFor(stage: Pick<DiaStage, 'processingSec' | 'machineTimes'> | null | undefined, machineRef: string): { sec: number; source: 'machine' | 'stage' } | null {
  if (!stage) return null;
  const want = String(machineRef || '').trim().toUpperCase();
  const own = (stage.machineTimes || []).find((m) => m.machineRef.toUpperCase() === want);
  if (own && own.processingSec > 0) return { sec: own.processingSec, source: 'machine' };
  if (stage.processingSec > 0) return { sec: stage.processingSec, source: 'stage' };
  return null;
}
import { familySpellings } from './machineOrder';

const norm = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

// The plant's abbreviations — a machine family on the left, the stage names it
// performs on the right. "SPG02 runs Spinning" is vocabulary, not something a
// substring can discover. Mirrored on the server (utils/cycleTime stageFor), so
// the UI and the API auto-pick identically.
// The family vocabulary lives in lib/machineOrder, next to the grouping that
// uses it — one table, so a machine cannot be grouped as ISB here and matched
// as INTERNALSHOTBLASTING there. PC is a word only here: PC01 cuts pipe, and is
// still a family of its own.
const ALSO: Record<string, string[]> = { PC: ['PIPECUTTING'] };

export function stageForMachine(
  machine: { code?: string; machineId?: string; name?: string; type?: string | null } | string,
  dia: Pick<DiaConfig, 'stages'> | null | undefined,
): DiaStage | null {
  if (!dia) return null;
  const ref = typeof machine === 'string' ? machine : `${machine.code || machine.machineId || ''}`;
  const stem = norm(ref).replace(/\d+$/, '');
  const hay = typeof machine === 'string'
    ? norm(machine)
    : norm(`${machine.code || ''} ${machine.machineId || ''} ${machine.name || ''} ${machine.type || ''}`);
  const candidates = [...familySpellings(stem), ...(ALSO[stem] ?? [])];
  for (const st of dia.stages) {
    if (!st.active) continue;
    const n = norm(st.name);
    if (!n) continue;
    for (const cand of candidates) {
      if (cand.includes(n) || (cand.length > 2 && n.includes(cand)) || hay.includes(n)) return st;   // two letters inside a word are an accident
    }
  }
  return null;
}
