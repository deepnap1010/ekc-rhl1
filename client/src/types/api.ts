// client/src/types/api.ts
// Shared API + domain types. These mirror the shapes the backend controllers
// return (see server/src/controllers/*). The wire envelope is unwrapped by the
// axios response interceptor, so callers receive `ApiResponse<T>` directly.

// ─── Envelope ──────────────────────────────────────────────────────────────
export interface ApiMeta {
  total: number;
  page: number;
  limit: number;
  pages?: number;
}

export interface ApiError {
  message: string;
  details?: unknown;
}

// The range endpoints answer with the window they actually reconstructed (the
// server clips `to` to now), so a caller can divide by the SAME window the rows
// came from instead of re-deriving one that may not match yet.
export interface ActivityMeta {
  from: string;
  to: string;
  windowMs: number;
}

export interface ApiResponse<T, M = ApiMeta> {
  success: boolean;
  data: T;
  meta?: M;
  error?: ApiError;
}

// A telemetry / live-parameter payload is schema-agnostic per machine type:
// numeric measurements plus the occasional string (e.g. "department").
export type MetricValue = number | string | null | undefined;
export type ParameterMap = Record<string, MetricValue>;
export type ThresholdMap = Record<string, MetricValue>;

// ─── RBAC ────────────────────────────────────────────────────────────────────
// module -> list of allowed actions, e.g. { dashboard: ['view'], machines: ['view','update'] }
export type PermissionMatrix = Record<string, string[]>;

export interface UserRole {
  id: string;
  name: string;
  key: string;
  department?: string;   // the department the admin placed the role in ('' = filed by its name)
  // Only the authenticated user's own role (from /auth/login & /auth/me) carries
  // the permission matrix; the trimmed role on listed users omits it.
  permissions?: PermissionMatrix;
}

export interface User {
  id: string;
  name: string;
  email: string;
  plant?: string | null;
  isSuperAdmin?: boolean;
  role: UserRole | null;
  assignedMachines?: string[];
  reportsTo?: string | null;
  avatar?: string | null;
  active?: boolean;
  lastLoginAt?: string | null;
  deletion?: UserDeletion | null;
  // Present only on rows from GET /users/deleted (Employee History).
  removedBy?: string | null;
  joinedAt?: string | null;
  permanent?: boolean;
}

export interface UserDeletion {
  type: 'temporary' | 'permanent';
  reason?: string;
  at?: string | null;
  by?: string | null;
  from?: string | null;
  until?: string | null;
}

// What the client SENDS when creating/updating a user. `role` is the role _id
// (the server resolves it to the role document), so writes use this distinct
// payload shape rather than the read model where `role` is a UserRole object.
export interface UserWritePayload {
  name?: string;
  email?: string;
  password?: string;
  role?: string | null;
  plant?: string | null;
  reportsTo?: string | null;
  assignedMachines?: string[];
  isSuperAdmin?: boolean;
  avatar?: string;
  active?: boolean;
}

export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  user: User;
  bootstrap?: boolean;
}

export interface Role {
  _id: string;
  name: string;
  key: string;
  description?: string;
  department?: string;   // department key ('' = filed by its name)
  isSystem?: boolean;
  permissions: PermissionMatrix;
  createdAt?: string;
  updatedAt?: string;
}

// One row of the Roles grid: what it is called and what each tick allows.
// A strict row offers only the actions it describes; a parent draws it
// indented under that module's row.
export interface PermissionCatalogEntry {
  module: string;
  label: string;
  hint?: string;
  parent?: string;
  strict?: boolean;
  actions: Record<string, string>;
}

export interface RbacMeta {
  modules: string[];
  actions: string[];
  catalog?: PermissionCatalogEntry[];
}

// A department — the group a role sits in. The plant's list is shared
// (GET /config.departments) and edited on the Roles page.
export interface DepartmentRow { key: string; name: string; accent: string }

// ─── Plant ─────────────────────────────────────────────────────────────────
export interface Plant {
  _id: string;
  name: string;
  code?: string;
  location?: string;
}

// ─── Machine ─────────────────────────────────────────────────────────────────
// `strict: false` on the server model lets arbitrary fields flow through, so a
// few legacy/alias keys (machineId, machineName, machineType) may also appear.
export interface MachineMetric { key: string; value: MetricValue; numeric: boolean; fault: boolean; }
export interface MachineIO { key: string; on: boolean; value?: MetricValue; }
export interface MachineRegister { key: string; value: MetricValue; }
export interface MachineLatestInfo { ts?: string | null; hasData?: boolean; namedCount?: number; registerCount?: number; ioCount?: number; faultCount?: number; }

export interface Machine {
  /** Registered by hand — no collector posts for it. Its pieces are typed in
   *  per shift and nothing is recorded about its running or idle time. */
  manual?: boolean;
  /** …and it is on pipe cutting, so its downtime is typed in too. */
  takesDowntime?: boolean;
  _id: string;
  name?: string;
  code?: string;
  type?: string;
  plant?: Plant | null;
  status?: string;

  currentParameters?: ParameterMap;
  thresholds?: ThresholdMap;
  latestData?: ParameterMap;
  liveParameters?: ParameterMap;
  metricKeys?: string[];

  ratedCapacity?: number;
  oee?: number;
  totalOutput?: number;
  lastReadingAt?: string | null;
  /** When this machine's collector last reported it could not see the PLC. */
  linkLastSilentAt?: string | null;
  /** When a reading last arrived that COULD see the machine. */
  lastLiveReadingAt?: string | null;
  installedOn?: string | null;
  telemetryCount?: number;
  latestTelemetry?: Telemetry | null;

  // Rich MachineOverview contract (normalized real values from GET /machines/:code)
  id?: string;
  subtitle?: string | null;
  class?: string | null;
  isActive?: boolean;
  registeredAt?: string | null;
  lastSeenAt?: string | null;
  metrics?: MachineMetric[];
  inputs?: MachineIO[];
  outputs?: MachineIO[];
  registers?: MachineRegister[];
  registerCount?: number;
  ioCount?: number;
  latest?: MachineLatestInfo;

  // Legacy / alias fields tolerated by the read-only mirror.
  machineId?: string;
  machineName?: string;
  machineType?: string;

  createdAt?: string;
  updatedAt?: string;
}

export interface MetricStat {
  key: string;
  last: number | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  samples: number;
  faultCount: number;
  spark: number[];
}

export interface MachineStats {
  window: number;
  metricCount: number;
  metrics: MetricStat[];
}

export interface MachineSummary {
  total: number;
  running: number;
  idle: number;
  stopped: number;
  offline: number;
}

// One row of GET /machines/activity?from&to — a machine's reconstructed state
// over a historical time range (derived read-only from telemetry + downtime).
export interface MachineActivityRow {
  code: string;
  name: string;
  type: string | null;
  status: string;      // dominant state during the range: running | idle | stopped | offline | manual
  /** Nothing measured this machine in the range: its pieces are typed in, a
   *  shift at a time. Running, idle and signal lost are 0 because they are
   *  UNKNOWN, not because it stood still — never print them, or divide by its
   *  window. `stoppedMs` is the stops somebody typed in: 0 = none entered. */
  manual?: boolean;
  /** Entered by hand and on pipe cutting: its downtime is typed in too. */
  takesDowntime?: boolean;
  live: boolean;       // machine actually sent telemetry in the range
  readings: number;
  firstSeen: string | null;
  lastSeen: string | null;
  runningMs: number;
  idleMs: number;
  stoppedMs: number;
  offlineMs: number;
  unaccountedMs?: number;         // window time none of the four buckets covers
  production: number | null;      // production counter delta over the range
  productionKey: string | null;   // which signal the delta was read from
  productionFrom: string | null;  // set when an UPSTREAM machine counted it
  productionLagMs: number;        // how far behind that count runs here
  /** Entered by hand: those pieces dia by dia, each against what the hours typed
   *  for it should have made. Pieces typed without a dia are on no line here. */
  products?: MadeOf[];
  avgTemp: number | null;         // mean MEASURED temperature over the range (furnaces)
  tempZones: number;              // work zones that mean was taken over (0 = no temp signal)
  corrected?: boolean;            // a correction from the error-correction book overlaps the range
}

// The error-correction book: what a machine really did over a period, said
// by someone the admin trusts with it. Never edits the PLC's data; every
// figure overlapping the period reads this instead.
export type CorrectionState = 'running' | 'idle' | 'stopped';
/** The period's time as amounts — the card's own tiles. What they leave
 *  unaccounted is signal lost. */
export interface CorrectionTime { runningMs: number; idleMs: number; stoppedMs: number }
export interface MachineCorrection {
  _id: string;
  machineRef: string;
  from: string;
  to: string;
  time: CorrectionTime | null;     // null = as recorded
  state: CorrectionState | null;   // older rows: the whole period in one state
  pieces: number | null;           // null = as recorded
  /** Entered by hand: the dia the pieces were. null = none on the list; absent = nobody was asked. */
  product?: { diaId: string; diaName: string; dims?: string; stageName: string; processingSec: number } | null;
  downtimeReason: string;
  reason: string;
  createdBy: { id: string; name: string };
  createdAt: string;
  revokedAt: string | null;
  revokedBy: { id: string; name: string } | null;
  revokeReason: string;
}

// ─── Telemetry ─────────────────────────────────────────────────────────────
export interface Telemetry {
  _id: string;
  machineId: string;
  timestamp: string;
  // Reading payload keys vary per machinetype; values are numbers or strings.
  data: ParameterMap;
}

// ─── Downtime ──────────────────────────────────────────────────────────────
export type DowntimeType = 'idle' | 'stopped' | 'offline';

export interface DowntimeEvent {
  _id: string;
  machineId: string;
  type: DowntimeType;
  startedAt: string;
  endedAt: string | null;
  durationMs?: number;
  breakMs?: number;                       // popup queue only: how much of the span was a planned break
  reason?: string;
  reportedBy?: string;
  reasonSource?: '' | 'popup' | 'edit' | 'hand';   // how the reason got here ('hand' = the whole stop was typed in)
  reasonAt?: string | null;
  askedAt?: string | null;                // the popup asked and timed out
  acknowledged?: boolean;
  acknowledgedBy?: string;
  acknowledgedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

// GET /downtime/reasons — where the downtime went. `reason` '' = none given.
export interface DowntimeReasonRow { reason: string; events: number; totalMs: number }
export interface DowntimeReasonsSummary {
  totalMs: number;
  byReason: DowntimeReasonRow[];
  byShift: (DowntimeReasonRow & { shift: string })[];
  byHour: (DowntimeReasonRow & { hour: number })[];
  shifts: string[];
}

export interface DowntimeMachineRollup {
  _id: string;
  events: number;
  totalMs: number;
}

export interface DowntimeTypeRollup { type: string; events: number; totalMs: number; }

export interface DowntimeSummary {
  totalEvents: number;
  totalMs: number;
  openEvents: number;
  idleEvents: number;
  stoppedEvents: number;
  unacknowledged: number;
  worstMachines: DowntimeMachineRollup[];
  byType: DowntimeTypeRollup[];
}

// ─── Alerts ──────────────────────────────────────────────────────────────────
export type AlertSeverity = 'fault' | 'critical' | 'warning' | 'info';

export interface Alert {
  machineId: string;
  machineName: string;
  class: string | null;
  type: string | null;
  machineStatus: string;
  lastSeenAt: string | null;
  ts: string | null;
  key: string;
  severity: AlertSeverity;
  value: number | string | null;
  message: string;
}

export interface AlertSummary {
  total: number;
  critical: number;
  warning: number;
  info: number;
  machinesAffected: number;
}

export interface AlertMachineHealth {
  machineId: string;
  name: string;
  class: string | null;
  status: string;
  health: string;
  score: number;
  alerts: number;
  lastSeenAt: string | null;
}

export interface AlertsResponse {
  alerts: Alert[];
  summary: AlertSummary;
  machines: AlertMachineHealth[];
}

// ─── Reliability report ──────────────────────────────────────────────────────

export interface ReliabilityMachine {
  machineId: string;
  events: number;
  downtimeMs: number;
  availability: number;
  mttrMs: number;
  mtbfMs: number;
}
export interface ReliabilityReport { windowDays: number; machines: ReliabilityMachine[]; }

// ─── Dashboard ─────────────────────────────────────────────────────────────
export interface StatusCounts {
  total: number;
  running: number;
  idle: number;
  stopped: number;
  offline: number;
}

export interface PipelineEntry {
  type: string;
  count: number;
  running: number;
  output: number;
}

// Fleet ANALYSIS overview (GET /dashboard/overview) — aggregate insights, drill-downs.
export interface OvHealthCounts { critical: number; warning: number; total: number }
export interface OvMachineHealth { score: number; status: string; freshness: string; counts: OvHealthCounts; alerts: { key: string; severity: string; value: number | string | null; message: string; category: string }[] }
export interface OvMachine {
  machineId: string; name: string; type: string | null; class: string | null; status: string;
  lastSeenAt: string | null; readings: number; namedCount: number; ioCount: number; registers: number; faultCount: number;
  health: OvMachineHealth;
}
export interface OvCapabilityBlocked { name: string; needs: string }
// Production-event classification rules (admin-configured, operator-facing).
// Options are the admin's; each `value` is the stable internal key minted when
// the option was added — history and reports hang off it, so a rename changes
// the label only. OK always exists and always counts.
export interface ProdClassOption {
  value: string; label: string; enabled: boolean; order: number;
  counts: boolean;   // a piece so classified IS production (false = subtracted everywhere)
}
export interface ProdClassConfig {
  enabled: boolean;
  timeoutSec: number;
  defaultValue: string;
  options: ProdClassOption[];
  reasons: string[]; // admin's list of reasons for correcting a past classification
}

// Downtime-reason popup rules (admin-configured, operator-facing). Reasons are
// plain words — what the operator picks is what the span records.
export type DownAskType = 'idle' | 'stopped';
export interface DowntimeReason { label: string; types: DownAskType[] }
export interface DowntimeAskConfig {
  enabled: boolean;
  askAfterMin: number;   // ask once a span has lasted this long
  timeoutSec: number;    // 0 = the popup waits for an answer; else a countdown
  askIdle: boolean;
  askStopped: boolean;
  allowCustom: boolean;  // the operator may type a reason of their own
  reasons: DowntimeReason[];
}

// Notification workflow — who is told about a counter advance or a long
// downtime, and how, by ROLE. The events are the server's registry (one per
// popup); only the admin's explicit choices are stored. A role with no rule
// follows the convention that whoever calls themselves an operator is asked.
export type NotifyMode = 'popup' | 'notify' | 'off';
export type NotifyEventKey = 'productionClass' | 'downtimeReason' | 'diaInstruction';
export interface NotifyEvent { key: NotifyEventKey; label: string; ask: string; master: string }
export interface NotifyFlowConfig {
  events: NotifyEvent[];
  rules: Partial<Record<NotifyEventKey, Record<string, NotifyMode>>>;   // event → role key (lower-cased) → mode
}

// Shared (server-side) config — same shifts/products/stages on every desktop.
/** Idle shorter than `minutes` is running, on the sections listed. Applied
 *  where the server WRITES spans, so a change takes effect from the moment it
 *  is saved and restates nothing already recorded. */
export interface ShortIdleConfig {
  minutes: number;     // 0 = off
  families: string[];  // code stems, e.g. CUTTINGMACHINE
}

/** The order the Dashboard's cards sit in, and the machines on them — the
 *  admin's sequence (Settings → Machine groups). Both lists are flat; a key
 *  or ref not listed sorts after the listed ones in production-flow order, so
 *  an empty order is the board exactly as it always was. */
export interface MachineOrderConfig {
  groups: string[];    // card keys: `g:<id>` for a saved group, the family stem otherwise
  machines: string[];  // machine refs, first to last, across the whole plant
}

export interface AppConfigShape {
  shifts: { name: string; start: string; end: string }[];
  breaks?: BreakWindow[];   // planned daily pauses — targets exclude them
  stageTemplates?: StageTemplate[];   // plant-wide stage flow (names + default times)
  products: string[];
  processStages: string[];
  prodClass?: ProdClassConfig;   // production classification popup rules
  downtimeAsk?: DowntimeAskConfig;   // downtime-reason popup rules
  shortIdle?: ShortIdleConfig;       // short pauses that count as running
  machineOrder?: MachineOrderConfig; // the admin's sequence of cards and machines
  notifyFlow?: NotifyFlowConfig;     // who is told what, and how, by role
  departments?: DepartmentRow[];     // the groups roles sit in, in the admin's order
  defaultWindow?: 'shift' | 'day';   // what every screen opens on: the running shift or the full day
  stored: boolean;
  // True when this deployment only MIRRORS the plant: it is refreshed from the
  // factory server, so changes made here would be overwritten.
  readOnly?: boolean;
}

// Range KPIs reconstructed for the dashboard's selected window (real figures
// from telemetry + downtime spans; oee stays null — inputs don't exist).
export interface DashboardWindow {
  from: string; to: string; windowMs: number;
  machines: number; reported: number;
  production: number;
  runningMs: number; idleMs: number; stoppedMs: number; offlineMs: number; downtimeMs: number;
  availabilityPct: number;
  oee: number | null;
}

// One machine's performance row over a range (dashboard rankings).
export interface RankingRow {
  code: string; name: string; type: string | null; status: string; live: boolean;
  production: number | null;
  runningMs: number; downtimeMs: number; idleMs: number;
  availabilityPct: number;
}

// Operational event (machine_events) — state sessions + production events.
export interface MachineEventRow {
  _id: string;
  machineId: string;
  kind: 'state' | 'production';
  state?: 'running' | 'idle' | 'stopped' | 'offline';
  prevState?: string | null;
  paramKey?: string;
  prevValue?: number;
  newValue?: number;
  delta?: number;
  startedAt: string;
  endedAt?: string | null;
  durationMs?: number;
  meta?: Record<string, unknown>;
  // kind=production: what this counter advance was (stable internal value),
  // born as the admin default and refined by the popup or a history edit.
  classification?: string | null;
  classSource?: 'default' | 'operator' | 'timeout' | 'edit';
  classifiedBy?: { id?: string; name?: string };
  classifiedAt?: string | null;
  operatorName?: string | null;
  editReason?: string | null;   // why a past classification was corrected
  // kind=state: the downtime reason the operator gave (echo of the span).
  reason?: string | null;
  reasonBy?: string | null;
}

// Minute-level change log row (machine History tab) — only real changes survive.
export interface TimelineRow {
  ts: string;
  production: number | null;  // the machine's raw counter at that minute
  made: number;               // pieces confirmed IN that minute
  total: number;              // pieces confirmed in the window so far — ends on the card's number
  status: string | null;
}

export interface EventsSummary {
  from: string; to: string;
  sessions: { running: number; idle: number; stopped: number; offline: number };
  durations: { runningMs: number; idleMs: number; stoppedMs: number; offlineMs: number };
  production: { events: number; pieces: number };
  totalEvents: number;
}

export interface DashboardOverview {
  filters?: { machineId: string | null; from: string | null; to: string | null };
  window?: DashboardWindow;
  fleet: { total: number; running: number; idle: number; stopped: number; offline: number };
  health: { healthy: number; warning: number; critical: number; offline: number; avgScore: number };
  reporting: { reporting: number; live: number; total: number };
  alerts: { total: number; critical: number; warning: number; info: number; byCategory: Record<string, number> };
  signals: { named: number; io: number; registers: number; mapped: number; total: number; mappedPct: number };
  volume: { totalReadings: number; perDay: { day: string; readings: number }[]; byType: { type: string; count: number; readings: number }[] };
  downtime: { totalMs: number; events: number };
  composition: { byType: { type: string; count: number }[]; byClass: { class: string; count: number; alerts: number }[] };
  capabilities: { live: string[]; blocked: OvCapabilityBlocked[]; liveCount: number; total: number };
  machines: OvMachine[];
  employees: number;
  team: { employees: number; superAdmins: number; roles: number; byRole: { role: string; count: number }[] };
}

export interface ProductionByType {
  type: string;
  output: number;
  efficiency: number;
  machines: number;
  running: number;
}

// ─── Reports ───────────────────────────────────────────────────────────────
export interface ReportMachineRow {
  code: string;
  name?: string;
  type?: string;
  plant: string;
  status?: string;
  output: number;
  efficiency: number;
  capacity: number; 
}

export interface ReportByPlant {
  plant: string;
  output: number;
  efficiency: number;
  machines: number;
  running: number;
} 

// ─── Production targets (DIA) ─────────────────────────────────────────────
export interface MachineTime { machineRef: string; processingSec: number }
export interface DiaStage {
  key: string;
  name: string;
  seq: number;
  processingSec: number;   // default per unit; 0 = machine-specific only
  active: boolean;
  machineTimes?: MachineTime[];   // the same dia, timed per machine (wins over the default)
}
export interface DiaConfig {
  _id: string;
  name: string;
  capacity: string;
  dims: string;
  active: boolean;
  retiredAt?: string | null;
  stages: DiaStage[];
  usedOn?: number;         // machines currently assigned to it
  createdAt?: string;
  updatedAt?: string;
  updatedBy?: { id?: string; name?: string };
}
export interface AssignmentSnapshot {
  diaName: string;
  capacity: string;
  dims: string;
  stageName: string;
  processingSec: number;   // FROZEN at assignment time
  cycleSource?: 'machine' | 'stage';   // the machine's own time, or the stage default
}
export interface MachineAssignment {
  _id: string;
  machineRef: string;
  diaId: string;
  stageKey: string;
  snapshot: AssignmentSnapshot;
  effectiveFrom: string;
  effectiveTo: string | null;
  assignedBy?: { id?: string; name?: string };
  note?: string;
}

// One row of the targets report: (hour|day) × machine × assignment.
export interface TargetRow {
  bucket: string;          // ISO start of the hour / production day
  machineRef: string;
  dia: string;
  dims: string;
  stage: string;
  processingSec: number;
  assignedSec: number;
  downtimeSec: number;
  breakSec: number;        // planned daily breaks — excluded from BOTH targets
  actual: number;
  target: number;          // exact — display rounds
  targetAdj: number;       // downtime-adjusted target
  operator: string | null; // who was on the machine, when sessions are recorded
}
export interface TargetsDiaRollup {
  dia: string; dims: string; target: number; targetAdj: number; actual: number; downtimeSec: number; machines: number;
}
export interface TargetsMeta extends ApiMeta {
  groupBy: 'hour' | 'day';
  from: string; to: string; machines: number;
  byDia: TargetsDiaRollup[];
  totals: { target: number; targetAdj: number; actual: number; downtimeSec: number };
  operators: string[];     // everyone appearing in the window — feeds the filter
}
export interface ProductionOrder {
  _id: string;
  orderNo: string;
  diaId: string;
  diaName: string;
  quantity: number;
  status: 'open' | 'done' | 'cancelled';
  notes: string;
  startedAt: string;
  closedAt: string | null;
  produced: number;        // derived — counted pieces since the order opened
  createdBy?: { id?: string; name?: string };
  createdAt?: string;
}
export interface OperatorSession {
  _id: string;
  machineRef: string;
  userId: string;
  userName: string;
  startedAt: string;
  endedAt: string | null;
}
export interface BreakWindow { name: string; start: string; end: string }

// The plant's stage vocabulary in flow order — the TEMPLATE a new dia starts
// from. Each dia still carries its own per-stage time.
export interface StageTemplate { name: string; defaultSec: number }

export interface HourlyProduction {
  key: string | null;                    // which counter the bars came from
  hours: { t: string; made: number }[];  // ISO hour start (anchored to `from`) → pieces
  /** A hand-entered machine has no hours to draw. It answers with the shifts
   *  the window touches instead, up to now. */
  manual?: boolean;
  shifts?: ShiftEntry[];
  /** The downtime typed in for it, oldest first (pipe cutting only). */
  stops?: TypedStop[];
  /** What the "Add production" form offers — only when asked for, by someone who may enter. */
  form?: {
    dias: ProductChoice[];
    untimed: string[];          // dias nobody has given a cycle time for this machine
    suggest: string | null;     // the one it is most likely on
    downtime: boolean;          // its downtime is typed in too
  };
}
/** One dia of a hand-entered machine over the hours typed for it: the pieces made,
 *  and the pieces its cycle time sets for those hours. */
export interface MadeOf {
  dia: string; dims: string; stage: string; processingSec: number;
  from: string; to: string; pieces: number; target: number;
}
/** A dia as one machine makes it: the stage it does, and its cycle time there. */
export interface ProductChoice { id: string; name: string; dims: string; stage: string; sec: number }
/** One line somebody typed: a count, the hours it covers, and which dia it was. */
export interface EntryLine {
  id: string; pieces: number; by: string; mine: boolean;
  from: string; to: string;
  product?: ProductChoice | null;   // null = none on the list; absent = nobody was asked
  soFar: boolean;                   // typed while the shift was still running, up to that minute
}
/** One shift of a hand-entered machine: its own times, and what was typed for it. */
export interface ShiftEntry {
  name: string;
  from: string;
  to: string;
  pieces: number | null;      // for the whole shift — null = nobody has entered anything
  inWindow: number | null;    // the part of it inside the window asked for
  upTo: string | null;        // how far into the shift the figure reaches
  products?: MadeOf[];        // …dia by dia, in the order they ran
  /** The lines behind it — only sent to people who may enter one. */
  entries?: EntryLine[];
}
/** One stop typed in for a hand-entered machine: off from here to there, and why. */
export interface TypedStop {
  from: string;
  to: string;
  ms: number;                 // the part of it inside the window asked for
  reason: string;
  /** Only sent to people who may enter or withdraw one. */
  id?: string; by?: string; mine?: boolean;
}

// The name people call a machine. Server-side and shared, so one rename
// reaches every user on every device; the machine's real code never changes.
/** A group an admin made, as opposed to the family a code spells. The board,
 *  the Reports page, the report mail and the dia settings all bucket by these;
 *  machines in none of them keep their derived family. */
export interface MachineGroupRow {
  _id: string;
  label: string;
  /** Free text for the plant's own use. Never parsed or matched on. */
  description?: string;
  machineRefs: string[];          // the machines' REAL codes, never their labels
  updatedBy?: { id?: string; name?: string };
  updatedAt?: string;
}

export interface MachineLabel {
  machineRef: string;      // the REAL code the PLC posts under
  displayName: string;
  updatedBy?: { id?: string; name?: string };
  updatedAt?: string;
}

// A dia assignment set for a FUTURE moment; the server applies it itself.
export interface ScheduledDia {
  _id: string;
  machineRef: string;
  diaId: string;
  diaName: string;
  stageKey: string;
  stageName: string;
  applyAt: string;
  status: 'pending' | 'applied' | 'cancelled' | 'failed';
  reason?: string;
  appliedAt?: string | null;
  createdBy?: { id?: string; name?: string };
  acks?: { userId: string; name?: string; at: string }[];
  createdAt: string;
}

// One run of a dia on a machine, with the pieces counted while it was live.
export interface DiaTraceRow {
  machineRef: string;
  dia: string;
  dims: string;
  stage: string;
  processingSec: number;
  from: string;
  to: string | null;        // null = running now
  produced: number | null;  // null = machine has no counter
  assignedBy: string;
  truncated: boolean;       // began before the 92-day counting window
  /** Entered by hand: the hours typed for the run, and the pieces they allow. */
  heldMs?: number;
  target?: number;
}

export interface AuditRow {
  _id: string;
  at: string;
  user: { id?: string; name?: string };
  action: string;
  entity: { type: string; id?: string; label?: string };
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

// ─── Org chart ─────────────────────────────────────────────────────────────
export type OrgChartUser = User;

// ─── Live socket payloads ────────────────────────────────────────────────────
export interface MachineTick {
  machineId: string;
  status?: string;
  oee?: number;
  totalOutput?: number;
  currentParameters?: ParameterMap;
  lastReadingAt?: string | null;
}

export type TicksMap = Record<string, MachineTick>;

export type MachineUpdate = Machine;

// ─── Report emails ───────────────────────────────────────────────────────────
// The review workbook mailed on a schedule (server: services/reportMail).
export type ReportFrequency = 'shift' | 'hours' | 'daily' | 'weekly' | 'monthly';
export type ReportPeriod = 'auto' | 'shift' | 'hours' | 'day' | 'today' | 'week' | 'month_to_date' | 'month';
export type ReportRunStatus = 'sent' | 'failed' | 'skipped';

/** What a scheduled email is set to do — the editor's fields. */
export interface ReportScheduleInput {
  name: string;
  enabled: boolean;
  to: string[];
  cc: string[];
  frequency: ReportFrequency;
  everyHours: number;
  time: string;
  weekday: number;
  monthDay: number;
  shifts: string[];
  delayMin: number;
  period: ReportPeriod;
  periodHours: number;
  machines: string[];
  subject: string;
  message: string;
  includeSummary: boolean;
  attachWorkbook: boolean;
  skipIfIdle: boolean;
}

export interface ReportSchedule extends ReportScheduleInput {
  _id: string;
  nextRunAt: string | null;
  lastRun: { at: string; status: ReportRunStatus; detail: string; recipients: number } | null;
  // The server's own sentences, so the screen never re-derives the schedule.
  describe: { when: string; covers: string; nextWindow: string | null; retrying: boolean };
  createdBy?: { id?: string; name?: string };
  updatedBy?: { id?: string; name?: string };
  createdAt?: string;
  updatedAt?: string;
}

export interface ReportMailRun {
  _id: string;
  scheduleId: string | null;
  name: string;
  trigger: 'schedule' | 'manual' | 'test';
  due: string | null;
  at: string;
  status: ReportRunStatus;
  detail: string;
  to: string[];
  cc: string[];
  accepted: string[];
  rejected: { address: string; reason: string }[];
  window: { from: string; to: string; label: string } | null;
  file: string;
  bytes: number;
  durationMs: number;
  by?: { id?: string; name?: string };
}

export interface ReportMailStatus {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  user: string;
  from: string;
  tlsVerify: boolean;
  readOnly: boolean;
}

export interface ReportMailPreview {
  describe: { when: string; covers: string };
  next: { at: string; window: { from: string; to: string; label: string } }[];
  subject: string;
}

export interface ReportMailOutcome { status: ReportRunStatus; detail: string; accepted: number }
