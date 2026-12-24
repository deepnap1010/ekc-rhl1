// client/src/api/endpoints.ts
import { api } from './client';
import type {
  ApiResponse,
  ApiMeta,
  ActivityMeta,
  LoginResponse,
  User,
  DashboardOverview,
  RankingRow,
  MachineEventRow,
  EventsSummary,
  AppConfigShape,
  NotifyFlowConfig,
  DepartmentRow,
  MachineCorrection,
  CorrectionTime,
  ProductionByType,
  Machine,
  MachineSummary,
  MachineActivityRow,
  MachineStats,
  TimelineRow,
  Telemetry,
  DowntimeEvent,
  DowntimeSummary,
  AlertsResponse,
  ReliabilityReport,
  RbacMeta,
  Role,
  PermissionMatrix,
  OrgChartUser,
  UserWritePayload,
  DiaConfig,
  MachineAssignment,
  TargetRow,
  TargetsMeta,
  AuditRow,
  ProductionOrder,
  OperatorSession,
  BreakWindow,
  HourlyProduction,
  DiaTraceRow,
  MachineLabel,
  MachineGroupRow,
  ScheduledDia,
  DowntimeReasonsSummary,
  ReportSchedule,
  ReportScheduleInput,
  ReportMailRun,
  ReportMailStatus,
  ReportMailPreview,
  ReportMailOutcome,
} from '../types/api';

// The response interceptor unwraps to the `{ success, data, meta }` envelope, so
// every call resolves to `ApiResponse<T>` (axios's AxiosResponse type no longer
// applies at the call site). These thin generic helpers re-assert that contract
// without changing any runtime behavior.
type Params = Record<string, unknown>;

const get = <T, M = ApiMeta>(url: string, params?: Params): Promise<ApiResponse<T, M>> =>
  api.get(url, { params }) as unknown as Promise<ApiResponse<T, M>>;
const post = <T>(url: string, body?: unknown): Promise<ApiResponse<T>> =>
  api.post(url, body) as unknown as Promise<ApiResponse<T>>;
const patch = <T>(url: string, body?: unknown): Promise<ApiResponse<T>> =>
  api.patch(url, body) as unknown as Promise<ApiResponse<T>>;
const del = <T>(url: string): Promise<ApiResponse<T>> =>
  api.delete(url) as unknown as Promise<ApiResponse<T>>;
const put = <T>(url: string, body?: unknown): Promise<ApiResponse<T>> =>
  api.put(url, body) as unknown as Promise<ApiResponse<T>>;

export const authApi = {
  login: (email: string, password: string) =>
    post<LoginResponse>('/auth/login', { email, password }),
  me: () => get<User>('/auth/me'),
  // A new token pair for a session whose access token ran out — the API layer
  // calls this by itself (api/client); nothing on a screen needs to.
  refresh: (refreshToken: string) => post<LoginResponse>('/auth/refresh', { refreshToken }),
  // Update the signed-in user's own name / email / avatar (persists to the DB).
  updateMe: (body: { name?: string; email?: string; avatar?: string }) => patch<User>('/auth/me', body),
};

export const dashboardApi = {
  overview: (params?: { machineId?: string; from?: string; to?: string }) =>
    get<DashboardOverview>('/dashboard/overview', params),
  production: () => get<ProductionByType[]>('/dashboard/production'),
  rankings: (params?: { from?: string; to?: string }) => get<RankingRow[]>('/dashboard/rankings', params),
};

export const eventsApi = {
  list: (params?: Params) => get<MachineEventRow[]>('/events', params),
  summary: (params?: Params) => get<EventsSummary>('/events/summary', params),
  // Correction of a past classification — with the reason the server requires.
  editClassification: (id: string, value: string, reason: string) =>
    patch<{ handled: boolean }>(`/events/${id}/classification`, { value, reason }),
};

export const configApi = {
  get: () => get<AppConfigShape>('/config'),
  update: (body: Partial<Pick<AppConfigShape, 'shifts' | 'products' | 'processStages' | 'stageTemplates' | 'prodClass' | 'downtimeAsk' | 'shortIdle' | 'machineOrder' | 'defaultWindow'>> & { notifyFlow?: Pick<NotifyFlowConfig, 'rules'> }) =>
    api.put('/config', body) as unknown as Promise<ApiResponse<AppConfigShape>>,
};

export const machineApi = {
  list: (params?: Params) => get<Machine[]>('/machines', params),
  summary: () => get<MachineSummary>('/machines/summary'),
  labels: () => get<MachineLabel[]>('/machines/labels'),
  setLabel: (code: string, displayName: string) =>
    api.put(`/machines/${encodeURIComponent(code)}/label`, { displayName }) as unknown as Promise<ApiResponse<MachineLabel>>,
  // Groups an admin made. Everyone reads; only an admin writes (server-gated).
  groups: () => get<MachineGroupRow[]>('/machines/groups'),
  saveGroup: (body: { label: string; description?: string; machineRefs: string[] }, id?: string) =>
    (id
      ? api.put(`/machines/groups/${encodeURIComponent(id)}`, body)
      : api.post('/machines/groups', body)) as unknown as Promise<ApiResponse<MachineGroupRow & { movedFrom?: string[]; dropped?: string[] }>>,
  deleteGroup: (id: string) =>
    api.delete(`/machines/groups/${encodeURIComponent(id)}`) as unknown as Promise<ApiResponse<{ deleted: boolean; label: string; released: number }>>,
  /** Register a machine nobody's collector posts for. Its pieces are typed in
   *  per shift; nothing is ever recorded about its time. */
  create: (body: { code: string; name?: string; type?: string; groupId?: string }) =>
    api.post('/machines', body) as unknown as Promise<ApiResponse<Machine & { group?: string }>>,
  /** Take a machine off the system. Refused while its collector is still
   *  posting — ingest would upsert it straight back. */
  remove: (code: string) =>
    api.delete(`/machines/${encodeURIComponent(code)}`) as unknown as Promise<ApiResponse<{
      deleted: boolean; code: string;
      removed: { labels: number; assignments: number; scheduled: number; counterKeys: number; operatorSessions: number; groups: number };
    }>>,
  activity: (params: { from: string; to: string }) => get<MachineActivityRow[], ActivityMeta>('/machines/activity', params),
  get: (code: string) => get<Machine>(`/machines/${code}`),
  stats: (code: string, params?: Params) => get<MachineStats>(`/machines/${code}/stats`, params),
  // Mean of ONE signal over a window — the caller says which; the server never guesses.
  metricAverage: (code: string, params: { from: string; to: string; key: string }) =>
    get<{ key: string; avg: number | null; min: number | null; max: number | null; samples: number }>(`/machines/${code}/metric-average`, params),
  // Many machines, one round trip. `keys` is "CODE:key,CODE:key".
  metricAverages: (params: { from: string; to: string; keys: string }) =>
    get<{ code: string; key: string | null; avg: number; min: number; max: number; samples: number }[]>('/machines/metric-averages', params),
  history: (code: string, params?: Params) => get<Telemetry[]>(`/machines/${code}/history`, params),
  timeline: (code: string, params?: { from?: string; to?: string; page?: number; limit?: number }) => get<TimelineRow[]>(`/machines/${code}/timeline`, params),
  // Pieces made per hour over a window — the target board's bar chart.
  // `form`: with what the "Add production" form offers for a machine entered by hand.
  hourly: (code: string, params: { from: string; to: string; form?: '1' }) => get<HourlyProduction>(`/machines/${code}/hourly`, params),
  downtime: (code: string, params?: Params) => get<DowntimeEvent[]>(`/machines/${code}/downtime`, params),
};

export const downtimeApi = {
  list: (params?: Params) => get<DowntimeEvent[]>('/downtime', params),
  summary: (params?: Params) => get<DowntimeSummary>('/downtime/summary', params),
  // Where the downtime went — by reason, per shift and per hour (tz = plant clock offset, minutes).
  reasons: (params?: Params) => get<DowntimeReasonsSummary>('/downtime/reasons', params),
  updateReason: (id: string, body: { reason: string; reportedBy?: string }) =>
    patch<DowntimeEvent>(`/downtime/${id}/reason`, body),
  acknowledge: (id: string, body: { acknowledged: boolean; acknowledgedBy?: string }) =>
    patch<DowntimeEvent>(`/downtime/${id}/ack`, body),
};

export const alertsApi = {
  list: (params?: Params) => get<AlertsResponse>('/alerts', params),
};

// Production, downtime and the overview are no longer separate reports: the
// Reports page reads them off /machines/activity, the Dashboard's dataset.
export const reportsApi = {
  reliability: (params?: Params) => get<ReliabilityReport>('/reports/reliability', params),
  // The whole review as one .xlsx — a Blob the caller saves (the response
  // interceptor hands back `data`, which for a blob request IS the file).
  exportWorkbook: (params: Params) =>
    api.get('/reports/export', { params, responseType: 'blob' }) as unknown as Promise<Blob>,
};

// That workbook, emailed on a schedule (Reports → Email reports).
export const reportMailApi = {
  list: () => get<ReportSchedule[]>('/report-mails'),
  status: () => get<ReportMailStatus>('/report-mails/status'),
  // When a draft would send and what each email would cover — nothing saved.
  preview: (draft: Partial<ReportScheduleInput>) => get<ReportMailPreview>('/report-mails/preview', { draft: JSON.stringify(draft) }),
  runs: (params?: { scheduleId?: string; limit?: number }) => get<ReportMailRun[]>('/report-mails/runs', params),
  create: (body: ReportScheduleInput) => post<ReportSchedule>('/report-mails', body),
  update: (id: string, body: ReportScheduleInput) => put<ReportSchedule>(`/report-mails/${id}`, body),
  remove: (id: string) => del<{ deleted: boolean }>(`/report-mails/${id}`),
  sendNow: (id: string) => post<ReportMailOutcome>(`/report-mails/${id}/send`),
  test: (to?: string) => post<ReportMailOutcome>('/report-mails/test', to ? { to } : {}),
};

export interface DiaWritePayload {
  name?: string; capacity?: string; dims?: string;
  // seq is assigned server-side from list order; key omitted on new stages
  stages?: {
    key?: string; name: string;
    processingSec: number;   // default per unit; 0 = machine-specific only
    active?: boolean;
    machineTimes?: { machineRef: string; processingSec: number }[];   // this dia's time on specific machines
  }[];
}
export const productionApi = {
  dia: () => get<DiaConfig[]>('/production/dia'),
  createDia: (b: DiaWritePayload) => post<DiaConfig>('/production/dia', b),
  updateDia: (id: string, b: DiaWritePayload) => api.put(`/production/dia/${id}`, b) as unknown as Promise<ApiResponse<DiaConfig>>,
  setDiaActive: (id: string, active: boolean) => post<DiaConfig>(`/production/dia/${id}/active`, { active }),
  deleteDia: (id: string) => del<{ deleted: boolean }>(`/production/dia/${id}`),
  currentAssignments: () => get<MachineAssignment[]>('/production/assignments/current'),
  assignments: (params?: Params) => get<MachineAssignment[]>('/production/assignments', params),
  assign: (b: { machineRef: string; diaId: string; stageKey: string; note?: string }) =>
    post<MachineAssignment>('/production/assignments', b),
  unassign: (machineRef: string) => del<{ ended: boolean }>(`/production/assignments/current/${encodeURIComponent(machineRef)}`),
  targets: (params: Params) => get<TargetRow[], TargetsMeta>('/production/targets', params),
  audit: (params?: Params) => get<AuditRow[]>('/production/audit', params),
  trace: (params?: Params) => get<DiaTraceRow[]>('/production/trace', params),
  schedules: (params?: Params) => get<ScheduledDia[]>('/production/schedule', params),
  schedule: (b: { machineRef: string; diaId: string; stageKey: string; applyAt: string; note?: string }) =>
    post<ScheduledDia>('/production/schedule', b),
  cancelSchedule: (id: string) => del<ScheduledDia>(`/production/schedule/${id}`),
  ackSchedule: (id: string) => post<{ acked: boolean }>(`/production/schedule/${id}/ack`, {}),
  // Operator classification popup: pending production events + the answer.
  classQueue: () => get<MachineEventRow[]>('/production/class-queue'),
  // Production-count history (operators: their machines) — same shape as /events.
  events: (params?: Params) => get<MachineEventRow[]>('/production/events', params),
  classifyEvent: (id: string, body: { value?: string; timeout?: boolean }) =>
    post<{ handled: boolean }>(`/production/events/${id}/classify`, body),
  // Operator downtime-reason popup: spans long enough to ask about + the answer.
  downtimeQueue: () => get<DowntimeEvent[]>('/production/downtime-queue'),
  answerDowntime: (id: string, body: { reason?: string; timeout?: boolean }) =>
    post<{ handled: boolean }>(`/production/downtime/${id}/reason`, body),
  setBreaks: (breaks: BreakWindow[]) => api.put('/production/breaks', { breaks }) as unknown as Promise<ApiResponse<{ breaks: BreakWindow[] }>>,
  orders: () => get<ProductionOrder[]>('/production/orders'),
  createOrder: (b: { orderNo: string; diaId: string; quantity: number; notes?: string }) => post<ProductionOrder>('/production/orders', b),
  updateOrder: (id: string, status: 'open' | 'done' | 'cancelled') => patch<ProductionOrder>(`/production/orders/${id}`, { status }),
  // Assign by dia NAME (the teammate build's shape) — the stage is matched from
  // the machine's family unless one is named. Same record as assign().
  setDiaByName: (code: string, dia: string, stage?: string) =>
    post<unknown>(`/machines/${encodeURIComponent(code)}/dia`, { dia, stage }),
  currentOperators: () => get<OperatorSession[]>('/production/operators/current'),
  setOperator: (b: { machineRef: string; userId: string }) => post<OperatorSession>('/production/operators', b),
  endOperator: (machineRef: string) => del<{ ended: boolean }>(`/production/operators/current/${encodeURIComponent(machineRef)}`),
};

export const rbacApi = {
  meta: () => get<RbacMeta>('/rbac/meta'),
  roles: () => get<Role[]>('/roles'),
  createRole: (body: Partial<Role>) => post<Role>('/roles', body),
  updatePermissions: (id: string, permissions: PermissionMatrix) =>
    patch<Role>(`/roles/${id}/permissions`, { permissions }),
  // Rename, describe, or move a role to a department — the key never changes.
  updateRole: (id: string, body: Partial<Pick<Role, 'name' | 'description' | 'department'>>) => patch<Role>(`/roles/${id}`, body),
  deleteRole: (id: string) => del<{ deleted: boolean }>(`/roles/${id}`),
  // The plant's departments, whole list in the admin's order.
  departments: () => get<DepartmentRow[]>('/rbac/departments'),
  updateDepartments: (departments: Pick<DepartmentRow, 'key' | 'name' | 'accent'>[]) =>
    api.put('/rbac/departments', { departments }) as unknown as Promise<ApiResponse<DepartmentRow[]>>,
};

// The error-correction book — needs the `corrections` module (view / create / delete).
export const correctionApi = {
  list: (params?: { machineId?: string; from?: string; to?: string; revoked?: '1' }) => get<MachineCorrection[]>('/corrections', params),
  // `replaces`: the entries this one takes the place of — the ones the person was shown.
  create: (body: { machineRef: string; from: string; to: string; time: CorrectionTime | null; pieces: number | null; downtimeReason?: string; reason: string; replaces?: string[] }) =>
    post<MachineCorrection>('/corrections', body),
  // One shift of a machine entered by hand, whole: what it made and when it was off.
  // `seen` = the entries the person was shown; `stops` left out leaves them alone.
  saveShift: (body: {
    machineRef: string; from: string; to: string;
    products: { from: string; to: string; diaId?: string | null; pieces: number; sec: number }[];
    stops?: { from: string; to: string; reason: string }[];
    seen: string[];
  }) => put<{ added: number; withdrawn: number }>('/corrections/shift', body),
  revoke: (id: string, reason?: string) => post<{ revoked: boolean }>(`/corrections/${id}/revoke`, { reason: reason || '' }),
};

export const userApi = {
  list: (params?: Params) => get<User[]>('/users', params),
  orgchart: () => get<OrgChartUser[]>('/users/orgchart'),
  create: (body: UserWritePayload) => post<User>('/users', body),
  update: (id: string, body: UserWritePayload) => patch<User>(`/users/${id}`, body),
  remove: (id: string) => del<{ deactivated: boolean }>(`/users/${id}`),
  deleted: (params?: Params) => get<User[]>('/users/deleted', params),
  deleteEmployee: (id: string, body: { type: string; reason?: string; from?: string; until?: string }) =>
    post<User>(`/users/${id}/delete`, body),
  restore: (id: string) => post<User>(`/users/${id}/restore`),
};
