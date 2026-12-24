// client/src/lib/settings.ts
// Application settings — a pure CLIENT-SIDE preference layer. Like machineConfig,
// it NEVER writes to the database; everything lives in localStorage and is applied
// in the browser. The app reads real data (machines, plants, roles, products) to
// seed sensible defaults, but the database is only ever read, never mutated.
//
// Grounded in Everest Kanto Cylinder (everestkanto.com): multi-plant seamless
// gas-cylinder manufacturing (Tarapur, KASEZ, Dubai, Tianjin, Pittsburgh).
import { useEffect, useReducer } from 'react';
import { EKC_PLANTS, PROCESS_STAGES, CYLINDER_PRODUCTS } from './machineConfig';

export type ThemeMode = 'light' | 'dark' | 'system';
export type Density = 'comfortable' | 'compact';
export type Severity = 'info' | 'warning' | 'critical';

export interface ShiftTiming { name: string; start: string; end: string }

// A shift's concrete [from, to] window anchored on a given day.
// Overnight shifts (end <= start) span midnight into the next day.
export function shiftWindowOn(sh: ShiftTiming, day: Date): { from: Date; to: Date } {
  const [sh_, sm] = sh.start.split(':').map(Number);
  const [eh, em] = sh.end.split(':').map(Number);
  const from = new Date(day); from.setHours(sh_ || 0, sm || 0, 0, 0);
  const to = new Date(day); to.setHours(eh || 0, em || 0, 0, 0);
  if (to <= from) to.setDate(to.getDate() + 1);
  return { from, to };
}

/** The shift whose window contains `at` — the one on the floor right now.
 *  Overnight shifts are anchored on both yesterday and today, so 03:00 lands in
 *  the night shift that CLOCKED IN yesterday, not a shift that hasn't started.
 *  null when no shift covers the moment (a gap in the schedule, or none set). */
export function currentShift(shifts: ShiftTiming[], at: Date = new Date()): ShiftTiming | null {
  return shiftWindowAt(shifts, at)?.shift ?? null;
}

/** The shift and its concrete [from, to] window containing `at` — anchored on
 *  the right day for an overnight shift. null when no shift covers the moment. */
export function shiftWindowAt(shifts: ShiftTiming[], at: Date): { shift: ShiftTiming; from: Date; to: Date } | null {
  const t = at.getTime();
  for (const offset of [-1, 0]) {
    const day = new Date(at);
    day.setHours(0, 0, 0, 0);
    day.setDate(day.getDate() + offset);
    for (const sh of shifts) {
      const w = shiftWindowOn(sh, day);
      if (t >= w.from.getTime() && t < w.to.getTime()) return { shift: sh, ...w };
    }
  }
  return null;
}

/** A clock time as a moment in a shift: the first such time from when the shift
 *  opened, so 02:00 in the night shift is the next day's. An `end` is the first one
 *  AFTER it opened — a shift that runs round the clock ends at the minute it began.
 *  A time the shift does not have comes back past its end, for the form to refuse;
 *  null until it is typed. */
export function momentInShift(win: { from: Date }, clock: string, end = false): Date | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(clock);
  if (!m) return null;
  const d = new Date(win.from); d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  if (end ? d <= win.from : d < win.from) d.setDate(d.getDate() + 1);
  return d;
}

/** The hours of lines typed one under the other in a shift. A line's end may be
 *  left alone (`to: null`): it then runs until the next line starts, or up to
 *  `until` — the shift's end, or now while it is still on. So a change-over is typed
 *  once, as the start of what came after it. */
export function hoursInShift(win: { from: Date }, until: Date, lines: { from: string; to: string | null }[]): { from: Date | null; to: Date | null }[] {
  const starts = lines.map((l) => momentInShift(win, l.from));
  return lines.map((l, i) => {
    const from = starts[i];
    if (l.to !== null) return { from, to: momentInShift(win, l.to, true) };
    const next = Math.min(until.getTime(), ...starts.filter((s) => !!s && !!from && s > from).map((s) => s!.getTime()));
    return { from, to: new Date(next) };
  });
}

export interface Settings {
  // 1 · Profile & Account — personal preferences (identity itself comes from auth/DB).
  // displayName / photo are LOCAL overrides; the real account in the DB is untouched.
  account: {
    displayName: string;   // local alias shown to this user (falls back to account name)
    photoDataUrl: string;  // compressed avatar stored locally ('' → default icon)
  };
  locale: {
    language: string;        // UI language preference
    region: string;          // Intl locale for date/number formatting
    timeFormat: '12h' | '24h';
    timezone: string;        // 'auto' or an IANA zone
  };
  appearance: {
    theme: ThemeMode;
    density: Density;
  };
  notifications: {
    inApp: boolean;
    email: boolean;
    sms: boolean;
    whatsapp: boolean;
    teams: boolean;
    sound: boolean;
  };
  // 2 · Company & Plants
  company: {
    appName: string;         // brand shown in the sidebar
    legalName: string;
    tagline: string;
    defaultPlant: string;    // pre-selected plant for new employees
  };
  shifts: ShiftTiming[];
  // 4 · Alerts & Downtime
  alerts: {
    tempWarn: number; tempCrit: number;          // °C
    pressureWarn: number; pressureCrit: number;  // bar
    minSeverity: Severity;                        // lowest severity that notifies
    escalation: boolean;                          // operator → supervisor → manager
    quietHours: { enabled: boolean; from: string; to: string };
  };
  // 5 · Security & Access (preferences; real enforcement is server-side)
  security: {
    passwordMinLength: number;
    requireUppercase: boolean;
    requireNumber: boolean;
    requireSymbol: boolean;
    passwordExpiryDays: number;
    sessionTimeoutMin: number;
    twoFactor: boolean;
  };
  // 6 · Production & Quality (EKC-specific)
  production: {
    products: string[];
    processStages: string[];
    standards: string[];
    oee: { availability: number; performance: number; quality: number };
    batchFormat: string;
  };
  // 7 · Reports & Compliance
  reports: {
    defaultFormat: 'csv' | 'pdf' | 'xlsx';
    retentionDays: number;
    schedule: { enabled: boolean; frequency: 'daily' | 'weekly' | 'shift'; time: string; recipients: string };
  };
  // 8 · System / Units
  units: {
    temperature: 'C' | 'F';
    pressure: 'bar' | 'psi' | 'kPa';
  };
}

export const APP_VERSION = '1.0.0';

export const LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'हिन्दी (Hindi)' },
];
export const REGIONS = [
  { code: 'en-IN', label: 'India (en-IN)' },
  { code: 'en-AE', label: 'UAE (en-AE)' },
  { code: 'en-US', label: 'USA (en-US)' },
];
export const STANDARD_OPTIONS = ['ISO 11439', 'ISO 9809', 'PESO (India)', 'DOT (USA)', 'TPED (EU)', 'GB (China)'];

// EKC plant timezones — used to suggest a sensible timezone per plant.
export const PLANT_TIMEZONES: Record<string, string> = {
  'Tarapur': 'Asia/Kolkata',
  'KASEZ (Gandhidham)': 'Asia/Kolkata',
  'Dubai – Plant I': 'Asia/Dubai',
  'Dubai – Plant II': 'Asia/Dubai',
  'Tianjin (China)': 'Asia/Shanghai',
  'Pittsburgh (USA)': 'America/New_York',
};

function defaults(): Settings {
  return {
    account: { displayName: '', photoDataUrl: '' },
    locale: { language: 'en', region: 'en-IN', timeFormat: '12h', timezone: 'auto' },
    appearance: { theme: 'light', density: 'comfortable' },
    notifications: { inApp: true, email: false, sms: false, whatsapp: false, teams: false, sound: true },
    company: {
      appName: 'EKC SmartFactory',
      legalName: 'Everest Kanto Cylinder Ltd.',
      tagline: 'Production Monitor',
      defaultPlant: 'Tarapur',
    },
    // Offline / first-paint fallback for useAppConfig. Must mirror the server seed
    // (config.controller DEFAULTS) — the plant's real 8-hour rotation, confirmed
    // against the machines' own SHIFT field. A fallback with different timings
    // silently resolves a shift to the wrong window before /config answers.
    shifts: [
      { name: 'Shift A', start: '07:00', end: '15:00' },
      { name: 'Shift B', start: '15:00', end: '23:00' },
      { name: 'Shift C', start: '23:00', end: '07:00' },
    ],
    alerts: {
      tempWarn: 850, tempCrit: 950,
      pressureWarn: 200, pressureCrit: 250,
      minSeverity: 'warning',
      escalation: true,
      quietHours: { enabled: false, from: '22:00', to: '06:00' },
    },
    security: {
      passwordMinLength: 8,
      requireUppercase: true,
      requireNumber: true,
      requireSymbol: false,
      passwordExpiryDays: 90,
      sessionTimeoutMin: 30,
      twoFactor: false,
    },
    production: {
      products: [...CYLINDER_PRODUCTS],
      processStages: [...PROCESS_STAGES],
      standards: ['ISO 11439', 'PESO (India)', 'DOT (USA)'],
      oee: { availability: 90, performance: 85, quality: 99 },
      batchFormat: 'EKC-{PLANT}-{YYYYMMDD}-{SEQ}',
    },
    reports: {
      defaultFormat: 'csv',
      retentionDays: 365,
      schedule: { enabled: false, frequency: 'daily', time: '07:00', recipients: '' },
    },
    units: { temperature: 'C', pressure: 'bar' },
  };
}

// Merge stored prefs over defaults so older saved blobs stay valid as the schema grows.
function withDefaults(raw: Partial<Settings> | null): Settings {
  const d = defaults();
  if (!raw) return d;
  return {
    account: { ...d.account, ...raw.account },
    locale: { ...d.locale, ...raw.locale },
    appearance: { ...d.appearance, ...raw.appearance },
    notifications: { ...d.notifications, ...raw.notifications },
    company: { ...d.company, ...raw.company },
    shifts: raw.shifts?.length ? raw.shifts : d.shifts,
    alerts: { ...d.alerts, ...raw.alerts, quietHours: { ...d.alerts.quietHours, ...raw.alerts?.quietHours } },
    security: { ...d.security, ...raw.security },
    production: { ...d.production, ...raw.production, oee: { ...d.production.oee, ...raw.production?.oee } },
    reports: { ...d.reports, ...raw.reports, schedule: { ...d.reports.schedule, ...raw.reports?.schedule } },
    units: { ...d.units, ...raw.units },
  };
}

// ── localStorage store + pub/sub (mirrors machineConfig's pattern) ─────────────
const STORE_KEY = 'ekc.settings.v1';
// Other client-only display stores wiped by "Reset local data".
const MACHINE_CONFIG_KEY = 'ekc.machine.config.v1';
const CUSTOM_DEPARTMENTS_KEY = 'ekc.custom.departments.v1';

const listeners = new Set<() => void>();

export function getSettings(): Settings {
  try { return withDefaults(JSON.parse(localStorage.getItem(STORE_KEY) || 'null')); }
  catch { return defaults(); }
}

export function saveSettings(next: Settings): void {
  localStorage.setItem(STORE_KEY, JSON.stringify(next));
  listeners.forEach((fn) => fn());
}

// Ergonomic mutator — clone, mutate in place, persist. Settings are plain JSON.
export function patchSettings(mutate: (draft: Settings) => void): void {
  const next = JSON.parse(JSON.stringify(getSettings())) as Settings;
  mutate(next);
  saveSettings(next);
}

export function resetSettings(): void {
  localStorage.removeItem(STORE_KEY);
  listeners.forEach((fn) => fn());
}

// Wipe every client-side display store (settings + machine config + custom depts),
// then hard-reload so all open views reflect the cleared state. The DB is untouched.
export function resetAllLocalData(): void {
  [STORE_KEY, MACHINE_CONFIG_KEY, CUSTOM_DEPARTMENTS_KEY].forEach((k) => localStorage.removeItem(k));
  listeners.forEach((fn) => fn());
  window.location.reload();
}

export function defaultSettings(): Settings { return defaults(); }

// React hook — live settings, re-rendering on every save.
export function useSettings(): Settings {
  const [, force] = useReducer((c: number) => c + 1, 0);
  useEffect(() => { listeners.add(force); return () => { listeners.delete(force); }; }, []);
  return getSettings();
}

// ── Theme application ─────────────────────────────────────────────────────────
function prefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}

export function applyTheme(): void {
  const mode = getSettings().appearance.theme;
  const dark = mode === 'dark' || (mode === 'system' && prefersDark());
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
}

// Call once at startup: apply the saved theme, re-apply on every settings change,
// and follow the OS theme while in "system" mode.
export function initTheme(): void {
  applyTheme();
  listeners.add(applyTheme);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (getSettings().appearance.theme === 'system') applyTheme();
  });
}

// Re-export the EKC option lists so the Settings UI can build selects from one place.
export { EKC_PLANTS, PROCESS_STAGES, CYLINDER_PRODUCTS };
