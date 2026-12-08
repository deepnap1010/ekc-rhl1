// server/src/models/AppConfig.ts
// Shared application configuration — ONE document (key: 'global') in the
// app-owned `app_config` collection, so every desktop sees the same shifts,
// product catalog and process stages (previously per-device localStorage).
// Never touches machines/telemetries.
import mongoose from 'mongoose';

export interface IShift { name: string; start: string; end: string }
// A planned daily pause (lunch, tea) — HH:MM, plant clock. Targets exclude it.
export interface IBreak { name: string; start: string; end: string }

// The plant's stage vocabulary, in flow order — Cutting → SPG → Bottom Milling…
// A TEMPLATE only: every DIA still carries its own per-stage processing time
// (the same stage runs at different speeds for different products), and that
// copy is what a machine is held to. This list decides which stages a NEW dia
// starts with, and defaultSec pre-fills their times. 0 = "ask the admin".
export interface IStageTemplate { name: string; defaultSec: number }

export interface IAppConfig {
  key: string;                 // always 'global' (singleton)
  shifts: IShift[];
  breaks: IBreak[];
  stageTemplates: IStageTemplate[];
  products: string[];
  processStages: string[];
  // Production-event classification rules (popup, options, timeout, default).
  // Shape owned + validated by utils/prodclass.ts; stored as-is here.
  prodClass?: Record<string, unknown>;
  // Downtime-reason popup rules (when to ask, how long, which reasons).
  // Shape owned + validated by utils/downtimeAsk.ts; stored as-is here.
  downtimeAsk?: Record<string, unknown>;
  // Idle shorter than N minutes is running, on the sections it is switched on
  // for. Shape owned + validated by utils/shortIdle.ts; stored as-is here.
  // Applied where spans are WRITTEN, so a change here is forward-only.
  shortIdle?: Record<string, unknown>;
  // Who is told about a counter advance / a long downtime, and how (popup,
  // notice, nothing), by role. Shape owned + validated by utils/notifyFlow.ts.
  notifyFlow?: Record<string, unknown>;
  // The plant's departments — the groups roles sit in on the Roles page, the
  // Employees form, the org chart and the notification matrix. Shape owned +
  // validated by utils/departments.ts; absent = the four EKC built-ins.
  departments?: Record<string, unknown>[];
  // The order the Dashboard's cards sit in, and the machines on them. Shape
  // owned + validated by utils/machineOrder.ts; absent = production-flow
  // order, as the boards have always drawn. Presentation only: no engine,
  // figure or report reads it.
  machineOrder?: Record<string, unknown>;
  // What "now" means on every screen by default: the running SHIFT or the full
  // production DAY. Governs which window the dashboards open on and which
  // count the classification popup speaks in ("piece 52 of this shift").
  defaultWindow?: 'shift' | 'day';
  updatedBy?: string;
}

const shiftSchema = new mongoose.Schema<IShift>(
  { name: { type: String, required: true }, start: { type: String, required: true }, end: { type: String, required: true } },
  { _id: false }
);

const appConfigSchema = new mongoose.Schema<IAppConfig>(
  {
    key:           { type: String, required: true, unique: true },
    shifts:        { type: [shiftSchema], default: [] },
    breaks:        { type: [shiftSchema], default: [] },   // same {name,start,end} shape
    stageTemplates: { type: [new mongoose.Schema<IStageTemplate>(
      { name: { type: String, required: true }, defaultSec: { type: Number, default: 0 } },
      { _id: false },
    )], default: [] },
    products:      { type: [String], default: [] },
    processStages: { type: [String], default: [] },
    prodClass:     { type: mongoose.Schema.Types.Mixed },   // validated at the boundary
    downtimeAsk:   { type: mongoose.Schema.Types.Mixed },   // validated at the boundary
    notifyFlow:    { type: mongoose.Schema.Types.Mixed },   // validated at the boundary
    shortIdle:     { type: mongoose.Schema.Types.Mixed },   // validated at the boundary
    departments:   { type: mongoose.Schema.Types.Mixed },   // validated at the boundary
    machineOrder:  { type: mongoose.Schema.Types.Mixed },   // validated at the boundary
    defaultWindow: { type: String, enum: ['shift', 'day'] },
    updatedBy:     { type: String },
  },
  { collection: 'app_config', versionKey: false, timestamps: true }
);

export const AppConfig = mongoose.model<IAppConfig>('AppConfig', appConfigSchema);
