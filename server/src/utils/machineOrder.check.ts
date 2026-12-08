// Self-check for the stored card / machine order. Run:
//   npx --prefix server tsx server/src/utils/machineOrder.check.ts
// (no test runner in this project — plain asserts, one file, runnable anywhere)
//
// The one promise worth pinning: an EMPTY order is not an order of nothing, it
// is "nothing pinned", and must read exactly as the app did before the field
// existed. Everything else is tidying.
import { normalizeMachineOrder, DEFAULT_MACHINE_ORDER } from './machineOrder.js';

const eq = (what: string, got: unknown, want: unknown): void => {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) throw new Error(`${what}: got ${a}, want ${b}`);
};

// ── nothing stored ──────────────────────────────────────────────────
eq('nothing stored reads as nothing pinned', normalizeMachineOrder(null), DEFAULT_MACHINE_ORDER);
eq('undefined too', normalizeMachineOrder(undefined), { groups: [], machines: [] });
eq('an empty object too', normalizeMachineOrder({}), { groups: [], machines: [] });
eq('the default pins nothing', DEFAULT_MACHINE_ORDER, { groups: [], machines: [] });

// ── a real order ────────────────────────────────────────────────────
eq('both lists come back in the order given',
  normalizeMachineOrder({ groups: ['SPG', 'g:abc', 'CUTTINGMACHINE'], machines: ['SPG04', 'SPG01', 'CUTTINGMACHINE07'] }),
  { groups: ['SPG', 'g:abc', 'CUTTINGMACHINE'], machines: ['SPG04', 'SPG01', 'CUTTINGMACHINE07'] });
eq('one list may be given without the other',
  normalizeMachineOrder({ groups: ['SPG'] }), { groups: ['SPG'], machines: [] });

// ── tidying ─────────────────────────────────────────────────────────
eq('blanks are not entries', normalizeMachineOrder({ groups: ['SPG', '', '  '], machines: [''] }), { groups: ['SPG'], machines: [] });
eq('whitespace is trimmed', normalizeMachineOrder({ machines: [' SPG04 '] }), { groups: [], machines: ['SPG04'] });
eq('a machine spelt twice keeps its FIRST place, as it was spelt',
  normalizeMachineOrder({ machines: ['SPG-04', 'SPG01', 'spg04'] }), { groups: [], machines: ['SPG-04', 'SPG01'] });
eq('a card key listed twice keeps its first place',
  normalizeMachineOrder({ groups: ['SPG', 'ISB', 'SPG'] }), { groups: ['SPG', 'ISB'], machines: [] });
eq('card keys are NOT folded — g:<id> is case-sensitive, a stem is already upper-case',
  normalizeMachineOrder({ groups: ['g:5f1a', 'g:5F1A'] }), { groups: ['g:5f1a', 'g:5F1A'], machines: [] });

// ── refusals, as sentences ──────────────────────────────────────────
eq('a list is refused', typeof normalizeMachineOrder(['SPG']), 'string');
eq('a string is refused', typeof normalizeMachineOrder('SPG'), 'string');
eq('a non-list of cards is refused', typeof normalizeMachineOrder({ groups: 'SPG' }), 'string');
eq('a non-text entry is refused', typeof normalizeMachineOrder({ machines: [4] }), 'string');
eq('an absurdly long entry is refused', typeof normalizeMachineOrder({ machines: ['X'.repeat(65)] }), 'string');
eq('64 characters is still fine', normalizeMachineOrder({ machines: ['X'.repeat(64)] }), { groups: [], machines: ['X'.repeat(64)] });
eq('501 machines is refused', typeof normalizeMachineOrder({ machines: Array.from({ length: 501 }, (_, i) => `M${i}`) }), 'string');
eq('500 is accepted', (normalizeMachineOrder({ machines: Array.from({ length: 500 }, (_, i) => `M${i}`) }) as { machines: string[] }).machines.length, 500);

console.log('machineOrder: all checks passed');
