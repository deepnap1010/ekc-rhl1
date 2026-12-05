// Self-check for the grouping rules. Run: npx --prefix server tsx client/src/lib/machineOrder.check.ts
// (no test runner in this project — plain asserts, one file, runnable anywhere)
import { groupOf, groupMachines, canonicalFamily, familySpellings } from './machineOrder';
import type { SavedGroup } from './machineOrder';

const eq = (what: string, got: unknown, want: unknown): void => {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}: got ${a}, want ${b}`);
};
const label = (code: string): string => groupOf({ code }).label;
const key = (code: string): string => groupOf({ code }).key;

// Codes collapse to their family, however they're numbered or punctuated…
eq('CUTTINGMACHINE06 key', key('CUTTINGMACHINE06'), 'CUTTINGMACHINE');
eq('SPG-06 key', key('SPG-06'), 'SPG');
eq('SPG02 key', key('SPG02'), 'SPG');
eq('BOTTOMMILLING2 key', key('BOTTOMMILLING2'), 'BOTTOMMILLING');

// …and read like names.
eq('CUTTINGMACHINE06 label', label('CUTTINGMACHINE06'), 'Cutting Machine');
eq('BOTTOMMILLING03 label', label('BOTTOMMILLING03'), 'Bottom Milling');
eq('QUENCHINGFURNACE02 label', label('QUENCHINGFURNACE02'), 'Quenching Furnace');
eq('HYDRAULICPRESS02 label', label('HYDRAULICPRESS02'), 'Hydraulic Press');
eq('CNCLATHE04 label', label('CNCLATHE04'), 'CNC Lathe');
eq('SPG08 label', label('SPG08'), 'SPG');
eq('INTERNALSHOTBLASTING03 label', label('INTERNALSHOTBLASTING03'), 'Internal Shot Blasting');

// A machine nobody planned for still gets a group — no config to update.
eq('unknown family', key('ROBOARM07'), 'ROBOARM');

const groups = groupMachines([
  { code: 'SPG-06' }, { code: 'CUTTINGMACHINE07' }, { code: 'SPG02' },
  { code: 'QUENCHINGFURNACE02' }, { code: 'CUTTINGMACHINE05' }, { code: 'ROBOARM07' },
]);
eq('group order', groups.map((g) => g.key), ['CUTTINGMACHINE', 'SPG', 'QUENCHINGFURNACE', 'ROBOARM']);
eq('order inside a group', groups[0].machines.map((m) => m.code), ['CUTTINGMACHINE05', 'CUTTINGMACHINE07']);
eq('SPG members', groups[1].machines.length, 2);

// ── One family, two spellings ────────────────────────────────────────────────
// ISB01 and INTERNALSHOTBLASTING03 are the same shot-blasting line. Two cards
// for one line would split its output in half on every board.
const isb = groupMachines([{ code: 'ISB01' }, { code: 'INTERNALSHOTBLASTING03' }, { code: 'ISB02' }]);
eq('ISB and INTERNALSHOTBLASTING form ONE family', isb.length, 1);
eq('and it holds all three machines', isb[0].machines.length, 3);
eq('the merged family reads as the full name', isb[0].label, 'Internal Shot Blasting');
eq('the long spelling files under the short stem', canonicalFamily('INTERNALSHOTBLASTING'), 'ISB');
eq('so does the middle one', canonicalFamily('SHOTBLASTING'), 'ISB');
eq('a family with one spelling is untouched', canonicalFamily('CUTTINGMACHINE'), 'CUTTINGMACHINE');
eq('stage matching sees every spelling', familySpellings('ISB').join(','), 'ISB,INTERNALSHOTBLASTING,SHOTBLASTING');
eq('and just the one where there is only one', familySpellings('CUTTINGMACHINE').join(','), 'CUTTINGMACHINE');
eq('unrelated families stay apart', groupMachines([{ code: 'CUTTINGMACHINE04' }, { code: 'ISB01' }]).length, 2);

// ── Groups somebody made ────────────────────────────────────────────────────
// The point of the feature: three code families, one line on the floor.
const LATHES: SavedGroup[] = [{ _id: 'g1', label: 'Lathes', machineRefs: ['CNC-1', 'CNCLATHE04', 'LATHE05'] }];
const mixed = [{ code: 'CNC1' }, { code: 'CNCLATHE04' }, { code: 'LATHE05' }, { code: 'SPG02' }];

eq('without a saved group, three families', groupMachines(mixed).length, 4);
const withSaved = groupMachines(mixed, LATHES);
eq('with one, they collapse', withSaved.length, 2);
const lathes = withSaved.find((g) => g.label === 'Lathes');
const spg = withSaved.find((g) => g.key === 'SPG');
if (!lathes) throw new Error('the saved group did not form at all');
if (!spg) throw new Error('the machine outside the saved group lost its family');
eq('the saved group holds all three', lathes.machines.length, 3);
eq('and is marked as made, not derived', lathes.saved, true);
eq('its key is stable across renames', lathes.key, 'g:g1');
eq('a machine outside it keeps its family', spg.machines.length, 1);
eq('and that one is not marked saved', spg.saved, undefined);

// A group saved holding "CNC-1" must still hold the machine posting as CNC1:
// collectors punctuate differently between versions.
eq('punctuation does not lose a machine', lathes.machines.some((m) => m.code === 'CNC1'), true);

// An empty or absent list must change nothing at all — the feature is
// invisible until somebody makes a group.
eq('no saved groups', groupMachines(mixed, []).length, 4);
eq('null saved groups', groupMachines(mixed, null).length, 4);
// A group naming machines that are not on this board yields no empty card.
eq('absent machines make no card', groupMachines([{ code: 'SPG02' }], LATHES).length, 1);
// A nameless group is ignored rather than drawn as a blank card.
eq('a blank label is skipped', groupMachines(mixed, [{ label: '  ', machineRefs: ['CNC1'] }]).length, 4);

console.log('machineOrder: all checks passed');
