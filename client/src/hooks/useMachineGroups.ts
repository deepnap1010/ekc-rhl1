// client/src/hooks/useMachineGroups.ts
// The groups an admin made — one fetch, read by every screen that buckets
// machines (the dashboard board, the Reports page, the report mail, the dia
// settings), so none of them can disagree about what a group is.
//
// The list is deliberately small and slow-moving: a group changes when a person
// changes it, not when a machine reports. So it is cached for a minute and
// refetched rarely; a save invalidates it directly, which is what makes the
// new card appear at once for the admin who made it.
//
// Reading is open to anyone who can see machines. Writing is admin-only and
// enforced on the SERVER (routes/index: authorize('machines', 'admin')) — the
// UI hiding a button is a courtesy, never the control.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { machineApi } from '../api/endpoints';
import { useAuthStore } from '../store/auth';
import { useAppConfig } from './useAppConfig';
import type { OrderPrefs } from '../lib/machineOrder';
import type { MachineGroupRow } from '../types/api';

/** The saved groups, or null while the server has not answered.
 *
 *  null, not []: an empty array means "there are no groups" and makes every
 *  board fall back to derived families. During the first fetch that would
 *  reshuffle the cards and reshuffle them back a moment later, so callers pass
 *  the null straight through to groupMachines, which treats it the same as
 *  empty — the boards simply render as they always did until the answer lands. */
export function useMachineGroups(): MachineGroupRow[] | null {
  const token = useAuthStore((s) => s.accessToken);
  const { data } = useQuery({
    queryKey: ['machine-groups'],
    queryFn: () => machineApi.groups().then((r) => r.data),
    enabled: !!token,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  return data ?? null;
}

/** Create (no id) or rename/re-fill (with id) a group.
 *
 *  The response may carry `movedFrom`: the groups that lost a machine to this
 *  one, because a machine belongs to exactly one group. The caller shows it —
 *  an admin must not have to notice later that another card quietly shrank. */
export function useSaveMachineGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, label, description, machineRefs }:
      { id?: string; label: string; description?: string; machineRefs: string[] }) =>
      machineApi.saveGroup({ label, description, machineRefs }, id).then((r) => r.data),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['machine-groups'] }); },
  });
}

/** The admin's pinned sequence of cards and machines (Settings → Machine
 *  groups), or null until /config answers — which groupMachines and
 *  flowCompare read as "nothing pinned": the board exactly as it always was.
 *  Read beside useMachineGroups by every screen that draws cards, so the
 *  Dashboard, the pickers and the Machines page agree on ONE sequence. */
export function useMachineOrder(): OrderPrefs | null {
  return useAppConfig().machineOrder;
}

/** Delete a group. The machines go back to the families their codes spell;
 *  nothing about the machines, their dia, their targets or their history
 *  moves, which is why this needs no confirmation beyond the one in the UI. */
export function useDeleteMachineGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => machineApi.deleteGroup(id).then((r) => r.data),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['machine-groups'] }); },
  });
}
