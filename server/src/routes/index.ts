// server/src/routes/index.ts
import { Router } from 'express';
import { authenticate, authorize } from '../middleware/auth.js';
import * as auth from '../controllers/auth.controller.js';
import * as ingest from '../controllers/ingest.controller.js';
import * as machine from '../controllers/machine.controller.js';
import * as dash from '../controllers/dashboard.controller.js';
import * as rbac from '../controllers/rbac.controller.js';
import * as downtime from '../controllers/downtime.controller.js';
import * as reports from '../controllers/reports.controller.js';
import * as exp from '../controllers/export.controller.js';
import * as alerts from '../controllers/alerts.controller.js';
import * as events from '../controllers/events.controller.js';
import * as config from '../controllers/config.controller.js';
import * as corrections from '../controllers/corrections.controller.js';
import * as prod from '../controllers/production.controller.js';
import * as mail from '../controllers/reportMail.controller.js';

const r = Router();

// --- Public ---
r.post('/auth/login', auth.login);
r.post('/auth/refresh', auth.refresh);   // a new pair for an expired session — the refresh token is the credential
r.post('/ingest', ingest.ingest); // PLC / data-source telemetry ingest — guarded by the x-ingest-key header

// --- Everything below requires a valid session ---
r.use(authenticate);

r.get('/auth/me', auth.me);
r.patch('/auth/me', auth.updateMe); // self-service profile edit (name / email / avatar)

// Dashboard
r.get('/dashboard/overview', authorize('dashboard'), dash.overview);
r.get('/dashboard/production', authorize('dashboard'), dash.production);
r.get('/dashboard/rankings', authorize('dashboard'), dash.rankings); // per-machine performance over a range

// Machines (read-only) — identified by code
r.get('/machines', authorize('machines'), machine.listMachines);
r.post('/machines', authorize('machines', 'admin'), machine.createMachine);   // a machine nobody's collector posts for
r.delete('/machines/:code', authorize('machines', 'admin'), machine.deleteMachine);  // … and the way back off the system
r.get('/machines/summary', authorize('machines'), machine.machineSummary);
r.get('/machines/activity', authorize('machines'), machine.machineActivity); // historical range view (read-only)
r.get('/machines/metric-averages', authorize('machines'), machine.machineMetricAverages); // many machines, one round trip — MUST stay above /:code
r.get('/machines/labels', authorize('machines'), machine.listMachineLabels);   // custom names — everyone reads, MUST stay above /:code
r.put('/machines/:code/label', authorize('machines', 'admin'), machine.setMachineLabel); // …and only an admin writes one
r.get('/machines/groups', authorize('machines'), machine.listMachineGroups);       // groups an admin made — everyone reads, MUST stay above /:code
r.post('/machines/groups', authorize('machines', 'admin'), machine.saveMachineGroup);        // …and only an admin makes one
r.put('/machines/groups/:id', authorize('machines', 'admin'), machine.saveMachineGroup);
r.delete('/machines/groups/:id', authorize('machines', 'admin'), machine.deleteMachineGroup);
r.get('/machines/dias', authorize('production'), prod.machineDias); // current dia per machine — MUST stay above /:code
r.get('/machines/:code', authorize('machines'), machine.getMachine);
r.get('/machines/:code/hourly', authorize('machines'), machine.machineHourly); // pieces per hour — the target board's bars
r.post('/machines/:code/dia', authorize('dia_assign', 'update'), prod.setMachineDia);   // assign a dia BY NAME
r.get('/machines/:code/dia/history', authorize('production'), prod.machineDiaHistory);
r.get('/machines/:code/stats', authorize('machines'), machine.machineStats);
r.get('/machines/:code/series', authorize('history'), machine.machineSeries);
r.get('/machines/:code/metric-average', authorize('machines'), machine.machineMetricAverage); // mean of one signal over a window
r.get('/machines/:code/history', authorize('history'), machine.machineHistory);
r.get('/machines/:code/timeline', authorize('history'), machine.machineTimeline); // minute-level change log
r.get('/machines/:code/downtime', authorize('downtime'), downtime.machineDowntime);

// Shared config — shifts / products / process stages, same for every desktop
r.get('/config', config.getConfig);
r.put('/config', authorize('settings', 'update'), config.updateConfig);

// Operational events — state sessions + production events (read-only feed)
r.get('/events', authorize('history'), events.listEvents);
r.get('/events/summary', authorize('history'), events.eventsSummary);
r.patch('/events/:id/classification', events.editClassification); // correct a production event, with a reason — history editors or the machine's own operator (checked inside; audited)

// Downtime
r.get('/downtime', authorize('downtime'), downtime.listDowntime);
r.get('/downtime/summary', authorize('downtime'), downtime.downtimeSummary);
r.get('/downtime/reasons', authorize('downtime'), downtime.downtimeReasons);   // where the downtime went — by reason, shift, hour
r.patch('/downtime/:id/reason', authorize('downtime', 'update'), downtime.updateReason);
r.patch('/downtime/:id/ack', authorize('downtime', 'update'), downtime.acknowledgeDowntime);

// Production targets - DIA products, stages, machine assignments. Reading any
// of it is production.view; every WRITE has a row of its own on the Roles grid
// (utils/permissions), so the admin can let a supervisor schedule a dia
// without also letting them re-time it.
r.get('/production/dia', authorize('production'), prod.listDia);
r.post('/production/dia', authorize('dia', 'create'), prod.createDia);
r.put('/production/dia/:id', authorize('dia', 'update'), prod.updateDia);                // cycle times — per stage, per machine
r.post('/production/dia/:id/active', authorize('dia', 'delete'), prod.setDiaActive);
r.delete('/production/dia/:id', authorize('dia', 'delete'), prod.deleteDia);
r.get('/production/assignments/current', authorize('production'), prod.currentAssignments);
r.get('/production/assignments', authorize('production'), prod.listAssignments);
r.post('/production/assignments', authorize('dia_assign', 'update'), prod.assignMachine);
r.delete('/production/assignments/current/:machineRef', authorize('dia_assign', 'update'), prod.unassignMachine);
r.get('/production/targets', authorize('production'), prod.targetsReport);
r.get('/production/trace', authorize('production'), prod.traceDias); // dia-wise assignment + production story
r.get('/production/schedule', authorize('production'), prod.listSchedules);            // upcoming + recent dia schedules
r.post('/production/schedule', authorize('dia_schedule', 'update'), prod.createSchedule);
r.delete('/production/schedule/:id', authorize('dia_schedule', 'update'), prod.cancelSchedule);
r.post('/production/schedule/:id/ack', authorize('production'), prod.ackSchedule);     // operator read-receipt
r.get('/production/class-queue', authorize('production'), events.classQueue);          // operator popup: unanswered production events
r.get('/production/events', authorize('production'), events.listEvents);               // production-count history (operators: their machines)
r.post('/production/events/:id/classify', authorize('production'), events.classifyEvent); // operator popup answer / timeout
// Downtime-reason popup — same operator surface as the classification popup
// (own machines only, checked inside), so an operator who gets one gets both.
r.get('/production/downtime-queue', authorize('production'), downtime.downtimeQueue);       // spans long enough to ask about, unanswered
r.post('/production/downtime/:id/reason', authorize('production'), downtime.answerDowntime); // operator popup answer / timeout
r.put('/production/breaks', authorize('breaks', 'update'), prod.setBreaks);
r.get('/production/orders', authorize('production'), prod.listOrders);
r.post('/production/orders', authorize('orders', 'create'), prod.createOrder);
r.patch('/production/orders/:id', authorize('orders', 'update'), prod.updateOrder);
r.get('/production/operators/current', authorize('production'), prod.currentOperators);
r.post('/production/operators', authorize('operator_sessions', 'update'), prod.setOperator);
r.delete('/production/operators/current/:machineRef', authorize('operator_sessions', 'update'), prod.endOperator);
r.get('/production/audit', authorize('audit'), prod.listAudit);

// Reports
// Production / downtime / overview reports read /machines/activity — the
// Dashboard's dataset — so the page and the report can never disagree.
r.get('/reports/reliability', authorize('reports'), reports.reliabilityReport);
r.get('/reports/export', authorize('reports'), exp.exportWorkbook);   // the whole review as one .xlsx
// Scheduled report emails — that workbook mailed to the people the admin picks,
// on a schedule (its own row under Reports on the Roles grid). The fixed paths
// stay above /:id.
r.get('/report-mails', authorize('report_mail'), mail.listSchedules);
r.get('/report-mails/status', authorize('report_mail'), mail.mailStatus);
r.get('/report-mails/preview', authorize('report_mail'), mail.previewSchedule);
r.get('/report-mails/runs', authorize('report_mail'), mail.listRuns);
r.post('/report-mails', authorize('report_mail', 'update'), mail.createSchedule);
r.post('/report-mails/test', authorize('report_mail', 'update'), mail.sendTest);
r.put('/report-mails/:id', authorize('report_mail', 'update'), mail.updateSchedule);
r.delete('/report-mails/:id', authorize('report_mail', 'update'), mail.deleteSchedule);
r.post('/report-mails/:id/send', authorize('report_mail', 'update'), mail.sendNow);

// Alerts — fleet-wide, derived live from the anomaly engine
r.get('/alerts', authorize('alerts'), alerts.listAlerts);

// Error corrections — what a machine really did over a period, by someone the
// admin trusts with it (its own RBAC module); every figure overlapping the
// period reads the correction instead of the recorded data.
r.get('/corrections', authorize('corrections'), corrections.listCorrections);
r.post('/corrections', authorize('corrections', 'create'), corrections.createCorrection);
r.put('/corrections/shift', authorize('corrections', 'create'), corrections.saveShift);   // one shift of a machine entered by hand, whole
r.post('/corrections/:id/revoke', authorize('corrections', 'delete'), corrections.revokeCorrection);

// RBAC — roles
r.get('/rbac/meta', authorize('roles'), rbac.rbacMeta);
r.get('/roles', authorize('roles'), rbac.listRoles);
r.post('/roles', authorize('roles', 'create'), rbac.createRole);
r.patch('/roles/:id/permissions', authorize('roles', 'update'), rbac.updateRolePermissions);
r.patch('/roles/:id', authorize('roles', 'update'), rbac.updateRole);                 // rename / describe / move to a department
r.delete('/roles/:id', authorize('roles', 'delete'), rbac.deleteRole);
// Departments — the groups roles sit in, one shared list (also on GET /config)
r.get('/rbac/departments', authorize('roles'), rbac.listDepartments);
r.put('/rbac/departments', authorize('roles', 'update'), rbac.updateDepartments);

// Users / employees
r.get('/users', authorize('employees'), rbac.listUsers);
r.get('/users/orgchart', authorize('orgchart'), rbac.orgChart);
r.get('/users/deleted', authorize('employees'), rbac.listDeletedEmployees);
r.post('/users', authorize('employees', 'create'), rbac.createUser);
r.patch('/users/:id', authorize('employees', 'update'), rbac.updateUser);
r.delete('/users/:id', authorize('employees', 'delete'), rbac.deleteUser);
r.post('/users/:id/delete', authorize('employees', 'delete'), rbac.deleteEmployee);
r.post('/users/:id/restore', authorize('employees', 'update'), rbac.restoreEmployee);

export default r;
