// client/src/lib/machineOrder.ts
// Deterministic production-flow ordering for machine lists:
//   cutting → SPG (numeric) → bottom milling → furnaces → everything else.
// Category detection is a reusable pattern map over code/name/type — NOT
// scattered string comparisons — so newly added machines slot in automatically.
// Nullable fields allowed: activity rows carry `type: string | null`.
export interface Orderable { code?: string | null; machineId?: string | null; name?: string | null; type?: string | null; machineType?: string | null }

const CATEGORY_PATTERNS: RegExp[] = [
  /cutting/i,           // 0 — cutting machines
  /\bspg[\s_-]?\d*/i,   // 1 — SPG forming machines
  /bottom|milling/i,    // 2 — bottom-milling machines
  /furnace|quench/i,    // 3 — heat-treat / quenching furnaces
];

const refOf = (m: Orderable): string =>
  String(m.code || m.machineId || m.name || '').toUpperCase();

export function processCategory(m: Orderable): number {
  const hay = `${m.code || ''} ${m.machineId || ''} ${m.name || ''} ${m.type || ''} ${m.machineType || ''}`;
  for (let i = 0; i < CATEGORY_PATTERNS.length; i += 1) {
    if (CATEGORY_PATTERNS[i].test(hay)) return i;
  }
  return CATEGORY_PATTERNS.length; // everything else, after the known stages
}

// First number in the ref (SPG04 → 4, CUTTINGMACHINE06 → 6); Infinity when none,
// so un-numbered machines follow their numbered siblings.
const numOf = (ref: string): number => {
  const m = ref.match(/(\d+)/);
  return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
};

/** Compare two machines in production-flow order (stable, deterministic). */
export function processCompare(a: Orderable, b: Orderable): number {
  const ca = processCategory(a), cb = processCategory(b);
  if (ca !== cb) return ca - cb;
  const ra = refOf(a), rb = refOf(b);
  const na = numOf(ra), nb = numOf(rb);
  if (na !== nb) return na - nb;
  return ra.localeCompare(rb);
}

// ── Grouping ────────────────────────────────────────────────────────────────
// A group is a machine FAMILY: the code with its trailing number stripped
// (CUTTINGMACHINE06 -> CUTTINGMACHINE, SPG-06 -> SPG). Purely derived, so a
// machine added tomorrow joins its family automatically and an unfamiliar one
// simply forms a family of its own — no list to maintain.
export interface MachineGroup { key: string; label: string }

// One family, spelled differently by different collectors. ISB01 and
// INTERNALSHOTBLASTING03 are the same shot-blasting line, and two cards for one
// line splits its output in half on every board. Alias -> canonical stem.
const FAMILY_ALIASES: Record<string, string> = {
  INTERNALSHOTBLASTING: 'ISB',
  SHOTBLASTING: 'ISB',
  SPINNING: 'SPG',
};

// What a merged family is called. Without an entry the label is derived from
// the code, which is right for every family that only spells itself one way.
const FAMILY_LABELS: Record<string, string> = {
  ISB: 'Internal Shot Blasting',
};

/** The one stem a family is filed under, whichever spelling arrived. */
export const canonicalFamily = (stem: string): string => FAMILY_ALIASES[stem] ?? stem;

/** Every spelling of a family — canonical first. Stage matching (lib/diaStage)
 *  reads the same table, so grouping and stage auto-pick cannot disagree. */
export function familySpellings(stem: string): string[] {
  const canon = canonicalFamily(stem);
  return [canon, ...Object.keys(FAMILY_ALIASES).filter((k) => FAMILY_ALIASES[k] === canon)];
}

// Words we know how to split so a run-together code reads like a name
// ("CUTTINGMACHINE" -> "Cutting Machine"). Longest first; unknown stems are
// shown as-is, which is still correct, just less pretty.
const WORDS = [
  'INTERNAL', 'QUENCHING', 'BLASTING', 'HYDRAULIC', 'ASSEMBLY', 'GRINDING', 'EXTERNAL',
  'CUTTING', 'MILLING', 'WELDING', 'FURNACE', 'MACHINE', 'BOTTOM', 'PRESS', 'LATHE',
  'DRILL', 'MOULD', 'PUMP', 'SHOT', 'SAW', 'TOP', 'CNC', 'SPG',
];

// Acronyms (<= 3 chars) keep their caps; longer words become Title Case.
const titleCase = (w: string): string => (w.length <= 3 ? w : w[0] + w.slice(1).toLowerCase());

export function groupOf(m: Orderable): MachineGroup {
  const ref = refOf(m);
  const raw = ref.replace(/[^A-Z0-9]/g, '').replace(/\d+$/, '') || ref || 'OTHER';
  const stem = canonicalFamily(raw);
  const words: string[] = [];
  let rest = stem;
  while (rest) {
    const hit = WORDS.find((w) => rest.startsWith(w));
    if (!hit) { words.push(rest); break; }
    words.push(hit);
    rest = rest.slice(hit.length);
  }
  return { key: stem, label: FAMILY_LABELS[stem] ?? words.map(titleCase).join(' ') };
}

// ── groups somebody made ────────────────────────────────────────────────────
// Everything above DERIVES a family from the code, which is right until it is
// not: CNC1, CNCLATHE04 and LATHE05 spell three families and are one line on
// the floor. An admin can save a group (server: machine_groups, GET
// /machines/groups) and its machines bucket by that instead. A machine in no
// saved group is grouped exactly as it always was, so an empty list leaves
// every board identical to before this existed.
export interface SavedGroup { _id?: string; label: string; machineRefs: string[] }

/** Refs compared without punctuation or case: a group saved holding "SPG-06"
 *  must still hold the machine posting as SPG06. Mirrors the server's
 *  utils/machineRef normRef and the client's lib/machineName one — the three
 *  have to agree or a group silently loses a machine. */
const normKey = (s: string): string => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** ref —> the saved group holding it. A machine listed in two groups would be
 *  counted twice on the board; the server moves it out of the old group on
 *  every save, so the later entry here simply confirms the same answer. */
function savedIndex(saved: SavedGroup[] | null | undefined): Map<string, MachineGroup> {
  const by = new Map<string, MachineGroup>();
  for (const g of saved || []) {
    const label = String(g.label || '').trim();
    if (!label) continue;
    const key = `g:${g._id || label}`;
    for (const ref of g.machineRefs || []) by.set(normKey(ref), { key, label });
  }
  return by;
}

// ── the admin's sequence ─────────────────────────────────────────────────────────
// Everything above is the order the CODES imply. An admin can pin a different
// one (Settings → Machine groups; stored in app_config.machineOrder): the
// cards first to last, and the machines first to last — one flat list each.
// A key or ref the lists do not mention sorts AFTER the ones they do, in the
// code order. So nothing pinned is exactly the board as it always was, and a
// machine installed tomorrow lands at the end of its card, not nowhere.
export interface OrderPrefs { groups: string[]; machines: string[] }

/** Where in a pinned list a thing sits; absent when it is not pinned. */
function ranks(list: string[] | undefined, key: (s: string) => string): Map<string, number> {
  const by = new Map<string, number>();
  (list || []).forEach((s, i) => { const k = key(s); if (k && !by.has(k)) by.set(k, i); });
  return by;
}
const UNPINNED = Number.POSITIVE_INFINITY;

/** Compare two machines the way the plant wants them listed: the pinned
 *  sequence first, production-flow order for everything not pinned. Build it
 *  once per order object and hand it to sort(). With nothing pinned it IS
 *  processCompare, so the fallback cannot drift from the rule it falls back to. */
export function flowCompare(order?: OrderPrefs | null): (a: Orderable, b: Orderable) => number {
  const by = ranks(order?.machines, normKey);
  if (!by.size) return processCompare;
  return (a, b) => {
    const ra = by.get(normKey(refOf(a))) ?? UNPINNED;
    const rb = by.get(normKey(refOf(b))) ?? UNPINNED;
    if (ra !== rb) return ra < rb ? -1 : 1;   // a pinned machine sorts before an unpinned one
    return processCompare(a, b);
  };
}

/** Bucket machines into groups, each in the plant's sequence (flowCompare).
 *  Cards follow the pinned order; a card not pinned follows the order of its
 *  first machine, after the pinned ones — saved groups included, so one
 *  rule places every card on the board.
 *
 *  `saved: true` marks a group an admin MADE, as against one a code spelled.
 *  The boards do not care — a card is a card — but the group editor does: it
 *  tells someone ticking a machine whether they are taking it OUT of a group
 *  somebody made, which is worth warning about, or merely off the family its
 *  code spells, which is not a place anyone put it. */
export function groupMachines<T extends Orderable>(
  rows: T[],
  saved?: SavedGroup[] | null,
  order?: OrderPrefs | null,
): { key: string; label: string; machines: T[]; saved?: boolean }[] {
  const bySaved = savedIndex(saved);
  const by = new Map<string, { key: string; label: string; machines: T[]; saved?: boolean }>();
  // Cards take their place from their first machine in CODE order, whatever
  // the machines are pinned to: pinning SPG06 to the top of its card must not
  // drag the SPG card to the top of the board. Each card is then re-sorted
  // into the pinned machine sequence below.
  for (const m of [...rows].sort(processCompare)) {
    const own = bySaved.get(normKey(refOf(m)));
    const g = own ?? groupOf(m);
    const hit = by.get(g.key) || { key: g.key, label: g.label, machines: [] as T[], ...(own ? { saved: true } : {}) };
    hit.machines.push(m);
    by.set(g.key, hit);
  }
  const cards = [...by.values()];
  const cmp = flowCompare(order);
  if (cmp !== processCompare) for (const c of cards) c.machines.sort(cmp);
  return orderCards(cards, order);
}

/** Lay cards out in the pinned order: pinned cards first, as pinned; the rest
 *  keep the place they came in. Stable, so with nothing pinned the list comes
 *  back as it was. A board that draws two kinds of card — the group cards and
 *  the furnaces' heat cards — merges them through this, so one sequence
 *  places every card whatever shape it is drawn in. */
export function orderCards<T extends { key: string }>(cards: T[], order?: OrderPrefs | null): T[] {
  const rank = ranks(order?.groups, (s) => s);
  if (!rank.size) return cards;
  return cards
    .map((card, i) => ({ card, i, r: rank.get(card.key) ?? UNPINNED }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r < b.r ? -1 : 1))
    .map((e) => e.card);
}
