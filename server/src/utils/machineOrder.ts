// server/src/utils/machineOrder.ts
// The order the Dashboard's cards sit in, and the order machines sit in on a
// card. Stored in app_config.machineOrder; the shape is owned and validated
// here, the same way prodClass, downtimeAsk, notifyFlow and shortIdle are.
//
// WHICH machines share a card is decided elsewhere — saved groups in
// machine_groups, derived families in the client's lib/machineOrder. This file
// decides only the SEQUENCE, and it decides it for both kinds of card with one
// list, because the floor does not think of them as two kinds of card.
//
// Two flat lists, not a tree:
//   groups   — card keys, first to last. `g:<id>` for a group somebody made,
//              the family stem (CUTTINGMACHINE, SPG, ISB) for one a code spelled.
//   machines — machine refs, first to last, across the WHOLE plant.
//
// A machine's position on its card is its index in that one flat list, so the
// same list orders the Machines page grid and every machine picker — one
// sequence the plant can agree on rather than one per screen.
//
// A key or ref the lists do not mention sorts AFTER the ones they do, in the
// production-flow order the app has always used. That is what makes an empty
// config behave exactly as the app did before any of this existed, and what
// makes a machine installed tomorrow appear at the end of its card instead of
// vanishing from it.
//
// Nothing here is read by the engines: no figure, span, target or report
// depends on it. It is presentation only — so a wrong entry is a cosmetic
// annoyance, never a wrong number. A stale entry (a group deleted, a machine
// retired) costs nothing and drops out the next time an admin saves, which is
// why there is no cleanup job and no foreign key to keep.

export interface MachineOrderConfig {
  /** Card keys, first to last. `g:<id>` or a family stem. */
  groups: string[];
  /** Machine refs, first to last, across the whole plant. */
  machines: string[];
}

/** Nothing pinned — every board falls back to production-flow order. */
export const DEFAULT_MACHINE_ORDER: MachineOrderConfig = { groups: [], machines: [] };

const MAX_GROUPS = 200;     // a plant with 200 cards has a bigger problem
const MAX_MACHINES = 500;
const MAX_LEN = 64;

/** Same folding the rest of the app uses on a machine ref: SPG-06 is SPG06.
 *  Used ONLY to spot duplicates — the ref is stored exactly as it was given,
 *  because every reader matches on the folded form anyway. */
const fold = (s: string): string => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** One list, cleaned: blanks dropped, duplicates folded to their first
 *  position (a thing cannot be in two places), order otherwise untouched. */
function cleanList(
  raw: unknown, cap: number, what: string, key: (s: string) => string,
): string[] | string {
  if (!Array.isArray(raw)) return `${what} must be a list`;
  if (raw.length > cap) return `${what}: at most ${cap} entries`;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== 'string') return `${what}: every entry must be text`;
    const s = v.trim();
    if (!s) continue;
    if (s.length > MAX_LEN) return `${what}: "${s.slice(0, 20)}" is too long`;
    const k = key(s);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

/** Validate a stored or incoming order. Returns the clean object, or a
 *  sentence to show the admin. Never throws, never half-applies — so a
 *  config written by an older build simply reads as "nothing pinned". */
export function normalizeMachineOrder(raw: unknown): MachineOrderConfig | string {
  if (raw == null) return { ...DEFAULT_MACHINE_ORDER };
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'machine order must be an object';
  const o = raw as { groups?: unknown; machines?: unknown };
  const groups = cleanList(o.groups ?? [], MAX_GROUPS, 'card order', (s) => s);
  if (typeof groups === 'string') return groups;
  const machines = cleanList(o.machines ?? [], MAX_MACHINES, 'machine order', fold);
  if (typeof machines === 'string') return machines;
  return { groups, machines };
}
