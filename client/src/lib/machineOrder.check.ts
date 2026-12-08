// Self-check for the grouping rules. Run: npx --prefix server tsx client/src/lib/machineOrder.check.ts
// (no test runner in this project — plain asserts, one file, runnable anywhere)
import { groupOf, groupMachines, canonicalFamily, familySpellings, flowCompare, processCompare, orderCards } from './machineOrder';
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

// ── The admin's sequence ──────────────────────────────────────────────────
// Nothing pinned is the board exactly as it always was.
const plant = [
  { code: 'SPG-06' }, { code: 'CUTTINGMACHINE07' }, { code: 'SPG02' },
  { code: 'QUENCHINGFURNACE02' }, { code: 'CUTTINGMACHINE05' }, { code: 'CNC1' },
];
const asIs = groupMachines(plant).map((g) => g.key);
eq('the code order, for reference', asIs, ['CUTTINGMACHINE', 'SPG', 'QUENCHINGFURNACE', 'CNC']);
eq('nothing pinned draws as before', groupMachines(plant, null, null).map((g) => g.key), asIs);
eq('an empty order too', groupMachines(plant, null, { groups: [], machines: [] }).map((g) => g.key), asIs);
eq('and flowCompare with nothing pinned IS processCompare', flowCompare(null) === processCompare, true);

// Cards go where they are pinned; a card not pinned follows, in code order.
eq('cards in the pinned order',
  groupMachines(plant, null, { groups: ['QUENCHINGFURNACE', 'SPG'], machines: [] }).map((g) => g.key),
  ['QUENCHINGFURNACE', 'SPG', 'CUTTINGMACHINE', 'CNC']);

// Machines on a card go where they are pinned; one not pinned follows, in code order.
const spgFirst = groupMachines(plant, null, { groups: [], machines: ['SPG06'] });
eq('a pinned machine leads its card', spgFirst.find((g) => g.key === 'SPG')?.machines.map((m) => m.code), ['SPG-06', 'SPG02']);
eq('pinning a machine does NOT move its card', spgFirst.map((g) => g.key), asIs);
eq('nor touches the other cards', spgFirst.find((g) => g.key === 'CUTTINGMACHINE')?.machines.map((m) => m.code), ['CUTTINGMACHINE05', 'CUTTINGMACHINE07']);

// The ref is matched however it is punctuated — a sequence saved as "spg-06" holds SPG06.
eq('punctuation does not lose the place',
  groupMachines(plant, null, { groups: [], machines: ['spg_02', 'spg-06'] }).find((g) => g.key === 'SPG')?.machines.map((m) => m.code),
  ['SPG02', 'SPG-06']);

// A saved group is pinned by its stable key, so a rename does not lose its place.
eq('a saved group is pinned by key',
  groupMachines(mixed, LATHES, { groups: ['SPG', 'g:g1'], machines: [] }).map((g) => g.key), ['SPG', 'g:g1']);

// A key the board does not draw costs nothing — a deleted group, a retired machine.
eq('a stale key is ignored',
  groupMachines(plant, null, { groups: ['g:gone', 'CNC'], machines: ['ROBOARM07'] }).map((g) => g.key),
  ['CNC', 'CUTTINGMACHINE', 'SPG', 'QUENCHINGFURNACE']);

// What the Settings page saves is the full sequence on screen; it must draw
// back exactly as written, or the admin's second move undoes their first.
const full = {
  groups: ['CNC', 'QUENCHINGFURNACE', 'SPG', 'CUTTINGMACHINE'],
  machines: ['CNC1', 'QUENCHINGFURNACE02', 'SPG02', 'SPG-06', 'CUTTINGMACHINE07', 'CUTTINGMACHINE05'],
};
const drawn = groupMachines(plant, null, full);
eq('a full order draws exactly as written', drawn.map((g) => g.key), full.groups);
eq('machines too', drawn.flatMap((g) => g.machines.map((m) => m.code)), full.machines);

// The flat list serves the Machines page grid as well: same comparator.
eq('the grid follows the same sequence',
  [...plant].sort(flowCompare(full)).map((m) => m.code),
  ['CNC1', 'QUENCHINGFURNACE02', 'SPG02', 'SPG-06', 'CUTTINGMACHINE07', 'CUTTINGMACHINE05']);
eq('a machine the list does not mention sorts after the ones it does',
  [...plant, { code: 'ROBOARM07' }].sort(flowCompare({ groups: [], machines: ['ROBOARM07', 'CNC1'] })).map((m) => m.code).slice(0, 3),
  ['ROBOARM07', 'CNC1', 'CUTTINGMACHINE05']);

// A board that draws two kinds of card — the group cards, then the furnaces'
// heat cards — merges them through one rule: pinned cards first, as pinned;
// the rest trail in the order they came. Nothing pinned = the list as given.
const twoKinds = [{ key: 'CNC', kind: 'group' }, { key: 'SPG', kind: 'group' }, { key: 'QUENCHINGFURNACE', kind: 'heat' }];
eq('nothing pinned leaves the cards as they came', orderCards(twoKinds, null).map((c) => c.key), ['CNC', 'SPG', 'QUENCHINGFURNACE']);
eq('a heat card pinned first leads the board',
  orderCards(twoKinds, { groups: ['QUENCHINGFURNACE', 'CNC'], machines: [] }).map((c) => c.key),
  ['QUENCHINGFURNACE', 'CNC', 'SPG']);
eq('a card pinned among the unpinned keeps them in their order',
  orderCards(twoKinds, { groups: ['SPG'], machines: [] }).map((c) => c.key), ['SPG', 'CNC', 'QUENCHINGFURNACE']);
eq('the list it came from is untouched', twoKinds.map((c) => c.key), ['CNC', 'SPG', 'QUENCHINGFURNACE']);

console.log('machineOrder: all checks passed');
