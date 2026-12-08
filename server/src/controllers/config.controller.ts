// server/src/controllers/config.controller.ts
// Shared config API. GET returns the stored global config, or the EKC seed
// defaults until an admin saves one — so behavior is identical before/after
// the first write. PUT upserts (settings.update permission, enforced in routes).
import { AppConfig, type IShift, type IStageTemplate } from '../models/AppConfig.js';
import { AuditLog } from '../models/AuditLog.js';
import { MachineEvent } from '../models/MachineEvent.js';
import { ok, fail, asyncHandler } from '../utils/http.js';
import { env } from '../config/env.js';
import { normalizeProdClass, invalidateProdClassCache, invalidateProductionReads, DEFAULT_PROD_CLASS, type ProdClassConfig } from '../utils/prodclass.js';
import { normalizeDowntimeAsk, invalidateDowntimeAskCache, DEFAULT_DOWNTIME_ASK, type DowntimeAskConfig } from '../utils/downtimeAsk.js';
import { normalizeNotifyFlow, invalidateNotifyFlowCache, DEFAULT_NOTIFY_FLOW, NOTIFY_EVENTS, type NotifyFlowConfig } from '../utils/notifyFlow.js';
import { normalizeShortIdle, invalidateShortIdleCache, DEFAULT_SHORT_IDLE, type ShortIdleConfig } from '../utils/shortIdle.js';
import { normalizeMachineOrder, DEFAULT_MACHINE_ORDER, type MachineOrderConfig } from '../utils/machineOrder.js';
import { loadDepartments } from '../utils/departments.js';

// A stored prodClass that fails today's rules (or was never saved) reads as
// the defaults — same before/after-first-write contract as every other field.
const prodClassOf = (raw: unknown): ProdClassConfig => {
  const norm = normalizeProdClass(raw);
  return typeof norm === 'string' ? DEFAULT_PROD_CLASS : norm;
};
const downtimeAskOf = (raw: unknown): DowntimeAskConfig => {
  const norm = normalizeDowntimeAsk(raw);
  return typeof norm === 'string' ? DEFAULT_DOWNTIME_ASK : norm;
};
const shortIdleOf = (raw: unknown): ShortIdleConfig => {
  const norm = normalizeShortIdle(raw);
  return typeof norm === 'string' ? DEFAULT_SHORT_IDLE : norm;
};
const machineOrderOf = (raw: unknown): MachineOrderConfig => {
  const norm = normalizeMachineOrder(raw);
  return typeof norm === 'string' ? DEFAULT_MACHINE_ORDER : norm;
};
// The workflow travels with its event registry: the matrix the admin edits
// lists the events the CODE knows, so a client can never save a rule for an
// event that does not exist.
const notifyFlowOf = (raw: unknown): NotifyFlowConfig & { events: typeof NOTIFY_EVENTS } => {
  const norm = normalizeNotifyFlow(raw);
  return { ...(typeof norm === 'string' ? DEFAULT_NOTIFY_FLOW : norm), events: NOTIFY_EVENTS };
};

// Canonical seeds (mirror the client's previous hard-coded lists).
const DEFAULTS: Record<string, unknown> & { shifts: IShift[]; products: string[]; processStages: string[]; stageTemplates: IStageTemplate[] } = {
  // The plant's real 8-hour rotation, confirmed against the machines' own SHIFT
  // field (B->C flips at 23:00, C->A at 07:00, and SHIFT_DATE rolls with A).
  // Guessed timings here are not harmless: a shift window that doesn't match the
  // PLC's silently attributes one shift's output to another.
  shifts: [
    { name: 'Shift A', start: '07:00', end: '15:00' },
    { name: 'Shift B', start: '15:00', end: '23:00' },
    { name: 'Shift C', start: '23:00', end: '07:00' },
  ] as IShift[],
  // EXACTLY the client's historical seed lists (lib/machineConfig.ts) — values
  // operators saved per-machine must keep resolving to an option.
  products: [
    'CNG', 'Industrial Gas', 'Medical Oxygen', 'Fire Suppression', 'Hydrogen',
    'Breathing Air', 'Aluminium', 'Jumbo', 'Type-4 Composite',
  ],
  processStages: [
    'Billet Heating', 'Bottom Forming / Milling', 'Heat Treatment (Hardening + Tempering)',
    'Quenching', 'Machining', 'Neck Forming / Threading', 'Hydrostatic Testing', 'Inspection & Marking', 'Other',
  ],
  // The plant's stage flow, in order — mirrors lib/machineOrder's families.
  // defaultSec 0 = "not set", so no target is invented until an admin types one.
  stageTemplates: [
    { name: 'Cutting', defaultSec: 0 },
    { name: 'SPG', defaultSec: 0 },
    { name: 'Bottom Milling', defaultSec: 0 },
    { name: 'Furnace', defaultSec: 0 },
  ] as IStageTemplate[],
  prodClass: DEFAULT_PROD_CLASS,
  downtimeAsk: DEFAULT_DOWNTIME_ASK,
};

const TIME_RE = /^\d{2}:\d{2}$/;

/** The plant's shifts as every screen sees them — stored, or the seed until
 *  an admin saves. For server-side bucketing (downtime by shift). */
export async function loadShifts(): Promise<IShift[]> {
  const doc = await AppConfig.findOne({ key: 'global' }).select({ shifts: 1 }).lean();
  return doc?.shifts?.length ? doc.shifts : DEFAULTS.shifts;
}

// GET /config — the shared lists every device uses.
export const getConfig = asyncHandler(async (_req, res) => {
  const doc = await AppConfig.findOne({ key: 'global' }).lean();
  return ok(res, {
    shifts: doc?.shifts?.length ? doc.shifts : DEFAULTS.shifts,
    breaks: doc?.breaks || [],
    stageTemplates: doc?.stageTemplates?.length ? doc.stageTemplates : DEFAULTS.stageTemplates,
    products: doc?.products?.length ? doc.products : DEFAULTS.products,
    processStages: doc?.processStages?.length ? doc.processStages : DEFAULTS.processStages,
    prodClass: prodClassOf(doc?.prodClass),
    downtimeAsk: downtimeAskOf(doc?.downtimeAsk),
    shortIdle: shortIdleOf(doc?.shortIdle),
    machineOrder: machineOrderOf(doc?.machineOrder),
    notifyFlow: notifyFlowOf(doc?.notifyFlow),
    // The groups roles sit in — edited on the Roles page (PUT /rbac/departments),
    // read here so every screen that groups roles sees one list.
    departments: await loadDepartments(),
    defaultWindow: doc?.defaultWindow === 'day' ? 'day' : 'shift',
    stored: !!doc,
    // The client shows a banner and hides its edit controls on a review copy.
    readOnly: env.readOnly,
  });
});

// PUT /config — partial update; only supplied lists change.
export const updateConfig = asyncHandler(async (req, res) => {
  const body = req.body as {
    shifts?: IShift[]; products?: string[]; processStages?: string[];
    stageTemplates?: IStageTemplate[]; prodClass?: unknown; downtimeAsk?: unknown; notifyFlow?: unknown;
    shortIdle?: unknown; defaultWindow?: unknown; machineOrder?: unknown;
  };
  const set: Record<string, unknown> = {};
  let askBefore: DowntimeAskConfig | null = null;
  if (body.downtimeAsk !== undefined) {
    const norm = normalizeDowntimeAsk(body.downtimeAsk);
    if (typeof norm === 'string') return fail(res, 400, norm);
    askBefore = downtimeAskOf((await AppConfig.findOne({ key: 'global' }).select({ downtimeAsk: 1 }).lean())?.downtimeAsk);
    set.downtimeAsk = norm;
  }
  let idleBefore: ShortIdleConfig | null = null;
  if (body.shortIdle !== undefined) {
    const norm = normalizeShortIdle(body.shortIdle);
    if (typeof norm === 'string') return fail(res, 400, norm);
    idleBefore = shortIdleOf((await AppConfig.findOne({ key: 'global' }).select({ shortIdle: 1 }).lean())?.shortIdle);
    set.shortIdle = norm;
  }
  let orderBefore: MachineOrderConfig | null = null;
  if (body.machineOrder !== undefined) {
    const norm = normalizeMachineOrder(body.machineOrder);
    if (typeof norm === 'string') return fail(res, 400, norm);
    orderBefore = machineOrderOf((await AppConfig.findOne({ key: 'global' }).select({ machineOrder: 1 }).lean())?.machineOrder);
    set.machineOrder = norm;
  }
  let flowBefore: NotifyFlowConfig | null = null;
  if (body.notifyFlow !== undefined) {
    const norm = normalizeNotifyFlow(body.notifyFlow);
    if (typeof norm === 'string') return fail(res, 400, norm);
    const { events: _e, ...stored } = notifyFlowOf((await AppConfig.findOne({ key: 'global' }).select({ notifyFlow: 1 }).lean())?.notifyFlow);
    flowBefore = stored;
    set.notifyFlow = norm;
  }
  if (body.defaultWindow !== undefined) {
    if (body.defaultWindow !== 'shift' && body.defaultWindow !== 'day') return fail(res, 400, 'default window must be "shift" or "day"');
    set.defaultWindow = body.defaultWindow;
  }
  // The stored rules, read once: the removal guard and the audit's "before"
  // both want them.
  let before: ProdClassConfig | null = null;
  if (body.prodClass !== undefined) {
    const norm = normalizeProdClass(body.prodClass);
    if (typeof norm === 'string') return fail(res, 400, norm);
    before = prodClassOf((await AppConfig.findOne({ key: 'global' }).select({ prodClass: 1 }).lean())?.prodClass);
    // An option can only be REMOVED while nothing is recorded under it —
    // otherwise those rows would lose their label. Disable it instead. A
    // yes/no question: exists() stops at the first row.
    // ponytail: no {kind, classification} index, so a clean removal walks every
    // production row once; admin-only click, bounded by maxTimeMS.
    const kept = new Set(norm.options.map((o) => o.value));
    for (const o of before.options) {
      if (kept.has(o.value)) continue;
      const used = await MachineEvent.exists({ kind: 'production', classification: o.value }).maxTimeMS(15_000);
      if (used) return fail(res, 400, `"${o.label}" is recorded on past production — disable it instead of removing it`);
    }
    set.prodClass = norm;
  }

  if (body.shifts !== undefined) {
    if (!Array.isArray(body.shifts) || body.shifts.length < 1 || body.shifts.length > 12) {
      return fail(res, 400, 'shifts must be a list of 1–12 entries');
    }
    for (const s of body.shifts) {
      if (!s?.name?.trim() || !TIME_RE.test(s.start || '') || !TIME_RE.test(s.end || '')) {
        return fail(res, 400, 'each shift needs a name and HH:MM start/end');
      }
    }
    set.shifts = body.shifts.map((s) => ({ name: s.name.trim(), start: s.start, end: s.end }));
  }
  const strList = (v: unknown): string[] | null =>
    Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]).map((x) => x.trim()).filter(Boolean) : null;
  if (body.products !== undefined) {
    const list = strList(body.products);
    if (!list || list.length > 100) return fail(res, 400, 'products must be a list of strings');
    set.products = list;
  }
  if (body.processStages !== undefined) {
    const list = strList(body.processStages);
    if (!list || list.length > 100) return fail(res, 400, 'processStages must be a list of strings');
    set.processStages = list;
  }
  if (body.stageTemplates !== undefined) {
    if (!Array.isArray(body.stageTemplates) || body.stageTemplates.length > 100) {
      return fail(res, 400, 'stageTemplates must be a list of at most 100 entries');
    }
    const out: IStageTemplate[] = [];
    const seen = new Set<string>();
    for (const st of body.stageTemplates) {
      const name = String(st?.name ?? '').trim();
      const sec = Number(st?.defaultSec ?? 0);
      if (!name) return fail(res, 400, 'each stage needs a name');
      if (seen.has(name.toLowerCase())) return fail(res, 400, `duplicate stage "${name}"`);
      seen.add(name.toLowerCase());
      if (!Number.isFinite(sec) || sec < 0 || sec > 86_400) return fail(res, 400, 'stage time must be 0–86400 seconds');
      out.push({ name, defaultSec: Math.round(sec) });
    }
    set.stageTemplates = out;
  }
  if (!Object.keys(set).length) return fail(res, 400, 'Nothing to update');
  set.updatedBy = (req.user as { name?: string } | undefined)?.name || '';

  // Popup-rule changes are audited (who changed the timeout / options / default
  // matters when a classification is questioned later). Fire-and-forget — an
  // audit row must never be the reason a save fails.
  const doc = await AppConfig.findOneAndUpdate(
    { key: 'global' }, { $set: set }, { new: true, upsert: true }
  ).lean();
  if (set.prodClass !== undefined) {
    invalidateProdClassCache();
    invalidateProductionReads();   // a "Counts" flip changes every figure at once
    const u = req.user as { _id?: unknown; name?: string } | undefined;
    AuditLog.create({
      at: new Date(), user: { id: String(u?._id || ''), name: u?.name || '' },
      action: 'settings.prodclass', entity: { type: 'config', label: 'Production classification rules' },
      before, after: set.prodClass,
    }).catch(() => {});
  }
  if (set.downtimeAsk !== undefined) {
    invalidateDowntimeAskCache();
    const u = req.user as { _id?: unknown; name?: string } | undefined;
    AuditLog.create({
      at: new Date(), user: { id: String(u?._id || ''), name: u?.name || '' },
      action: 'settings.downtimeask', entity: { type: 'config', label: 'Downtime reason popup rules' },
      before: askBefore, after: set.downtimeAsk,
    }).catch(() => {});
  }
  // Forward-only by construction: the rule runs where spans are written, so
  // changing it cannot restate a figure anybody has already read. The audit row
  // is what dates the change when next month's idle looks different.
  if (set.shortIdle !== undefined) {
    invalidateShortIdleCache();
    const u = req.user as { _id?: unknown; name?: string } | undefined;
    AuditLog.create({
      at: new Date(), user: { id: String(u?._id || ''), name: u?.name || '' },
      action: 'settings.shortidle', entity: { type: 'config', label: 'Short-idle rule' },
      before: idleBefore, after: set.shortIdle,
    }).catch(() => {});
  }
  // Presentation only, but audited all the same: "who moved SPG above
  // cutting, and when" is a question somebody will ask.
  if (set.machineOrder !== undefined) {
    const u = req.user as { _id?: unknown; name?: string } | undefined;
    AuditLog.create({
      at: new Date(), user: { id: String(u?._id || ''), name: u?.name || '' },
      action: 'settings.machineorder', entity: { type: 'config', label: 'Dashboard card and machine order' },
      before: orderBefore, after: set.machineOrder,
    }).catch(() => {});
  }
  if (set.notifyFlow !== undefined) {
    invalidateNotifyFlowCache();
    const u = req.user as { _id?: unknown; name?: string } | undefined;
    AuditLog.create({
      at: new Date(), user: { id: String(u?._id || ''), name: u?.name || '' },
      action: 'settings.notifyflow', entity: { type: 'config', label: 'Notification workflow' },
      before: flowBefore, after: set.notifyFlow,
    }).catch(() => {});
  }
  return ok(res, {
    shifts: doc.shifts, products: doc.products, processStages: doc.processStages,
    breaks: doc.breaks || [],
    stageTemplates: doc.stageTemplates?.length ? doc.stageTemplates : DEFAULTS.stageTemplates,
    prodClass: prodClassOf(doc.prodClass),
    downtimeAsk: downtimeAskOf(doc.downtimeAsk),
    shortIdle: shortIdleOf(doc.shortIdle),
    machineOrder: machineOrderOf(doc.machineOrder),
    notifyFlow: notifyFlowOf(doc.notifyFlow),
    departments: await loadDepartments(),
    defaultWindow: doc.defaultWindow === 'day' ? 'day' : 'shift',
    stored: true,
  });
});
