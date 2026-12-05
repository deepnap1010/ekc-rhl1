// server/src/models/MachineGroup.ts
// A group somebody MADE, as opposed to the family a code happens to spell.
//
// The dashboard's cards have always been derived (client's lib/machineOrder):
// a machine's code with its trailing number stripped. So CNC1, CNCLATHE04 and
// LATHE05 make three separate cards although the floor calls all seven of
// those machines lathes — nobody chose that split and nobody could undo it.
// This collection is where the choice lives.
//
// A group lists its machines by their REAL codes, never by label: a rename
// must not empty a group. A machine in no saved group keeps the family its
// code spells, so an empty collection behaves exactly as the app did before
// this existed — the feature is invisible until somebody makes a group.
//
// Kept OUT of the `machines` collection on purpose, like machine_labels: that
// one mirrors the factory's own system and is not ours to write.
import mongoose from 'mongoose';

export interface IMachineGroup {
  label: string;
  // Free text the plant writes for itself — "wet line, both shifts". Never
  // parsed, never matched on; it exists so a group's purpose outlives whoever
  // made it.
  description?: string;
  machineRefs: string[];          // the machines' REAL codes, as they post
  updatedBy?: { id?: string; name?: string };
}

const schema = new mongoose.Schema<IMachineGroup>(
  {
    label:       { type: String, required: true, maxlength: 40 },
    description: { type: String, maxlength: 200 },
    machineRefs: { type: [String], default: [] },
    updatedBy:   { id: String, name: String },
  },
  { collection: 'machine_groups', versionKey: false, timestamps: true },
);

// One machine belongs to ONE group: two cards holding it would show its pieces
// twice, and an operator reading both would count the shift twice. Enforced in
// the controller (saving steals the machine from any other group) rather than
// by an index, because the rule is about the whole collection, not one doc.
schema.index({ machineRefs: 1 });

export const MachineGroup = mongoose.model<IMachineGroup>('MachineGroup', schema);
