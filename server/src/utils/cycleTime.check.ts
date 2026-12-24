// Self-check for the dia+machine cycle-time rule. Run: npx tsx server/src/utils/cycleTime.check.ts
import { cycleSecFor, stageFor, productOn } from './cycleTime.js';

const eq = (what: string, got: unknown, want: unknown): void => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const cutting = {
  processingSec: 30,
  machineTimes: [
    { machineRef: 'CUTTINGMACHINE02', processingSec: 40 },
    { machineRef: 'cuttingmachine03', processingSec: 25 },
  ],
};

// The spec's own example: dia 20 → 30 s on machine 1, 40 s on 2, 25 s on 3.
eq('machine 1 has no own time → stage default', cycleSecFor(cutting, 'CUTTINGMACHINE01'), { sec: 30, source: 'stage' });
eq('machine 2 → its own 40 s', cycleSecFor(cutting, 'CUTTINGMACHINE02'), { sec: 40, source: 'machine' });
eq('machine 3 → its own 25 s, case-insensitively', cycleSecFor(cutting, 'CUTTINGMACHINE03'), { sec: 25, source: 'machine' });
eq('ref spelling on the other side too', cycleSecFor(cutting, ' cuttingmachine02 '), { sec: 40, source: 'machine' });

// 8 h × 3600 / 40 = 720 — the target the spec expects on machine 2.
const t = cycleSecFor(cutting, 'CUTTINGMACHINE02')!;
eq('8h on machine 2 = 720 pieces', Math.floor((8 * 3600) / t.sec), 720);

// A stage with NO default is machine-specific only: a machine without its own
// time gets no cycle time at all — the caller must refuse, never guess.
const specific = { processingSec: 0, machineTimes: [{ machineRef: 'CUTTINGMACHINE02', processingSec: 40 }] };
eq('machine-only stage: configured machine works', cycleSecFor(specific, 'CUTTINGMACHINE02'), { sec: 40, source: 'machine' });
eq('machine-only stage: other machine → null', cycleSecFor(specific, 'CUTTINGMACHINE01'), null);
eq('no stage → null', cycleSecFor(null, 'CUTTINGMACHINE01'), null);
eq('legacy stage without machineTimes → default', cycleSecFor({ processingSec: 30 }, 'X'), { sec: 30, source: 'stage' });

// Which stage a machine does — by its code, and for one made by hand by its name
// and the card it is on, in that order.
const st = (key: string, name: string, processingSec: number, active = true, machineTimes?: { machineRef: string; processingSec: number }[]) => ({ key, name, seq: 1, processingSec, active, machineTimes });
const stages = [st('cut', 'Cutting', 420, true, [{ machineRef: 'PC02', processingSec: 360 }]), st('spin', 'SPINNING (SPG)', 300), st('mill', 'Bottom Milling', 240), st('neck', 'Neck Drilling', 132)];
const does = (...names: (string | undefined)[]): string => stageFor(stages, names)?.key ?? '—';
eq('by the code', ['CUTTINGMACHINE05', 'SPG-08', 'SPG21', 'NECKDRILLING1', 'BOTTOMMILLING04', 'CNC05'].map((c) => does(c)), ['cut', 'spin', 'spin', 'neck', 'mill', '—']);
eq('PC is pipe cutting', [does('PC01'), does('P/C 3'), does('PCB01'), does('EPC2')], ['cut', 'cut', '—', '—']);
eq('by the name, or the card, when the code says nothing', [does('MC11', 'Cutting 11'), does('LINE7', 'Line 7', 'PIPE CUTTING (P/C)'), does('MC12', undefined, '')], ['cut', 'cut', '—']);
eq('its own code beats the card it was put on', does('SPG21', 'x', 'Cutting Machine'), 'spin');
eq('one stage in use needs no name; two do', [stageFor([stages[0], { ...stages[1], active: false }], ['HYDRO3'])?.key, stageFor(stages.slice(0, 2), ['HYDRO3'])], ['cut', undefined]);
// …and a dia as that machine makes it.
const dia = { _id: 'd1', name: '232 mm', capacity: '47L', dims: '232 x 6', active: true, stages };
eq('on PC01: the stage\'s time', productOn(dia, 'PC01', ['PC01']), { diaId: 'd1', stageKey: 'cut', diaName: '232 mm', capacity: '47L', dims: '232 x 6', stageName: 'Cutting', processingSec: 420, cycleSource: 'stage' });
eq('on PC02: its own', productOn(dia, 'PC02', ['PC02'])?.processingSec, 360);
eq('the stage an admin put it on beats its name', productOn(dia, 'PC01', ['PC01'], 'neck')?.stageName, 'Neck Drilling');
eq('…unless this dia does not have it', productOn(dia, 'PC01', ['PC01'], 'gone')?.stageName, 'Cutting');
eq('no stage, or no time on it: not offered', [productOn(dia, 'HYDRO3', ['HYDRO3']), productOn({ ...dia, stages: [st('cut', 'Cutting', 0)] }, 'PC01', ['PC01'])], [null, null]);

console.log('cycleTime: all checks passed');
