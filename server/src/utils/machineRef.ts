// server/src/utils/machineRef.ts
// Machine codes come from the factory's own collections — ingest upserts the
// PLC's machineId verbatim — so nothing guarantees their case. Assignments,
// schedules and users' assignedMachines all store whatever they were given.
// These two helpers make every comparison case-insensitive without rewriting
// anyone's stored value.
const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/** A query value matching one machine ref regardless of case. */
export const refMatch = (ref: string): RegExp => new RegExp(`^${ref.replace(ESCAPE, '\\$&')}$`, 'i');

/** A ref stripped to letters and digits, for comparing SPINNING-06, SPG-06 and
 *  "spg 06" as one machine. Collectors punctuate differently between versions,
 *  so anything matching a ref a HUMAN typed has to ignore punctuation; stored
 *  values are never rewritten, only compared. Mirrors the client's
 *  lib/machineName normRef, which must agree with it. */
export const normRef = (s: string): string =>
  String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Case-insensitive membership, for scope lists. */
export const refIn = (list: string[] | null | undefined, ref: string): boolean =>
  (list || []).some((r) => r.toUpperCase() === ref.toUpperCase());

/** Case variants of a ref, for an $in that can still USE the index.
 *
 *  refMatch's regex is fine on the small collections, but on `telemetries` a
 *  case-insensitive regex cannot use {machineId, timestamp} and turns a 36k-doc
 *  read into a 900k-doc collection scan — measured 2656ms against 76ms. Machine
 *  codes are a closed set of known strings, so listing their variants keeps the
 *  tolerance and keeps the index. */
export const refCandidates = (ref: string): string[] => {
  const r = String(ref || '');
  return [...new Set([r, r.toUpperCase(), r.toLowerCase()])].filter(Boolean);
};

type Named = { code?: string | null; name?: string | null };
type Card = { label?: string | null; machineRefs?: string[] | null };
/** Everything a machine goes by: its code, its name, the cards an admin put it on. */
export const namesOf = (m: Named, groups: Card[]): string[] => {
  const ref = normRef(m.code || '');
  const cards = groups.filter((g) => (g.machineRefs || []).some((r) => normRef(r) === ref)).map((g) => g.label);
  return [m.code, m.name, ...cards].filter((s): s is string => !!s);
};

const CUTTING = /CUTTING|PIPE[\s_-]*CUT|^\s*P[/.]?C(?![A-Z])/i;
/** Whether a machine is on pipe cutting: its own code or name says so
 *  (CUTTINGMACHINE09, PC01, "P/C 2"), or the card an admin put it on does
 *  ("Cutting Machine", "PIPE CUTTING (P/C)"). The plant wants downtime typed in
 *  for its hand-made pipe cutting machines and for no other section (Dec 2026):
 *  this is that line, drawn once. */
export const isPipeCutting = (m: Named, groups: Card[]): boolean => namesOf(m, groups).some((s) => CUTTING.test(s));
