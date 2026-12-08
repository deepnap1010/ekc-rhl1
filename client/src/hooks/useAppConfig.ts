// client/src/hooks/useAppConfig.ts
// Shared config (server-side, same for all desktops): shifts, product catalog,
// process stages. Falls back to the local Settings seeds while loading or
// offline, so every consumer always has a usable list.
import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { configApi } from '../api/endpoints';
import { useSettings, patchSettings, type ShiftTiming } from '../lib/settings';
import type { ProdClassConfig, DowntimeAskConfig, NotifyFlowConfig, DepartmentRow, ShortIdleConfig, MachineOrderConfig } from '../types/api';

export interface AppConfigLists {
  shifts: ShiftTiming[];
  breaks: { name: string; start: string; end: string }[];
  stageTemplates: { name: string; defaultSec: number }[];
  products: string[];
  processStages: string[];
  /** Production classification popup rules — null until the server answers. */
  prodClass: ProdClassConfig | null;
  /** Downtime-reason popup rules — null until the server answers. */
  downtimeAsk: DowntimeAskConfig | null;
  /** Which sections treat a short pause as running — null until the server answers. */
  shortIdle: ShortIdleConfig | null;
  /** The admin's sequence of Dashboard cards and machines — null until the server answers. */
  machineOrder: MachineOrderConfig | null;
  /** Who is told what, and how, by role — null until the server answers. */
  notifyFlow: NotifyFlowConfig | null;
  /** The plant's departments, in the admin's order — null until the server answers. */
  departments: DepartmentRow[] | null;
  /** Admin's choice of what "now" means by default: the running shift or the
   *  full day. null while /config is still in flight — guessing 'shift' there
   *  opened every screen on the running shift and snapped it to the full day a
   *  moment later, one wasted shift-window fetch per screen on every reload. */
  defaultWindow: 'shift' | 'day' | null;
  fromServer: boolean;
  /** This deployment mirrors the plant — it takes no changes. */
  readOnly: boolean;
}

export function useAppConfig(): AppConfigLists {
  const s = useSettings();
  const { data } = useQuery({
    queryKey: ['app-config'],
    queryFn: () => configApi.get().then((r) => r.data),
    staleTime: 60_000,
    refetchInterval: 120_000,
  });
  // Shifts are SERVER-owned (app_config), and the Settings page edits the LOCAL
  // copy then pushes the whole array back. Without mirroring the server value
  // into localStorage, a device that still holds old timings shows them in
  // Settings and silently clobbers the admin's server-side shifts the moment
  // anyone touches a field there. Only shifts: products/processStages have
  // nothing stored server-side yet, so mirroring those would overwrite a
  // device's list with the seed.
  const serverShifts = data?.shifts?.length ? JSON.stringify(data.shifts) : '';
  const localShifts = JSON.stringify(s.shifts);
  useEffect(() => {
    if (serverShifts && serverShifts !== localShifts) {
      patchSettings((d) => { d.shifts = JSON.parse(serverShifts) as ShiftTiming[]; });
    }
  }, [serverShifts, localShifts]);

  return {
    shifts: data?.shifts?.length ? data.shifts : s.shifts,
    breaks: data?.breaks || [],
    stageTemplates: data?.stageTemplates || [],
    products: data?.products?.length ? data.products : s.production.products,
    processStages: data?.processStages?.length ? data.processStages : s.production.processStages,
    prodClass: data?.prodClass || null,
    downtimeAsk: data?.downtimeAsk || null,
    shortIdle: data?.shortIdle || null,
    machineOrder: data?.machineOrder || null,
    notifyFlow: data?.notifyFlow || null,
    departments: data?.departments?.length ? data.departments : null,
    defaultWindow: data ? (data.defaultWindow === 'day' ? 'day' : 'shift') : null,
    fromServer: !!data,
    readOnly: !!data?.readOnly,
  };
}
