// Self-check: scheduled report emails. On a real (in-memory) MongoDB, against
// a fake mail server on localhost — nothing leaves this machine.
//   npm i --no-save mongodb-memory-server     (one-off)
//   npm run check:reportmail
//
// What it holds: the plant-clock arithmetic (when each kind of schedule sends,
// and what period each email covers); the message itself (encoded subject,
// no header injection, the attachment byte-for-byte); the SMTP conversation
// (STARTTLS before any password, PLAIN and LOGIN, refused recipients, size
// limits, and every failure in words an admin can act on); the runner (one
// email per due moment, a missed stretch sent once, a failed send retried for
// the SAME period, nothing on the review copy, nothing twice); the screens'
// endpoints; that Export Excel still downloads exactly as before; and that
// the workbook — the download and the email's summary alike — files a machine
// under the group an admin saved for it, not only under what its code spells;
// and a machine entered by hand: who may type its pieces and who may change
// them, and that no figure anywhere gives it a time nobody measured.
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';

let bad = 0;
const check = (c: boolean, l: string): void => { console.log(`${c ? 'ok  ' : '!!  '}${l}`); if (!c) bad++; };
const MIN = 60_000, HOUR = 60 * MIN;
const IST = (s: string): number => Date.parse(`${s}+05:30`);   // a plant-clock moment

// ── a fake mail server ───────────────────────────────────────────────────────
interface Got { mailFrom: string; rcpt: string[]; data: string; user?: string; pass?: string; tls: boolean; commands: string[] }
interface Fake { auth?: string[]; startTls?: { key: string; cert: string }; implicitTls?: { key: string; cert: string }; rejectRcpt?: string[]; badPassword?: string; size?: number; silent?: boolean }
async function fakeSmtp(o: Fake = {}): Promise<{ port: number; got: Got[]; seen: Got[]; close: () => Promise<void> }> {
  const got: Got[] = [];
  const seen: Got[] = [];           // every conversation, delivered or not
  const live = new Set<net.Socket>();
  const serve = (raw: net.Socket): void => {
    live.add(raw); raw.on('close', () => live.delete(raw)); raw.on('error', () => {});
    if (o.silent) return;           // takes the call and never says hello
    let sock: net.Socket = raw;
    let secured = !!o.implicitTls;
    const cur: Got = { mailFrom: '', rcpt: [], data: '', tls: secured, commands: [] };
    seen.push(cur);
    let buf = '';
    let mode: 'cmd' | 'data' | 'user' | 'pass' = 'cmd';
    const say = (s: string): void => { sock.write(`${s}\r\n`); };
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString('latin1');
      for (;;) {
        if (mode === 'data') {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          cur.data = buf.slice(0, end).replace(/\r\n\.\./g, '\r\n.').replace(/^\.\./, '.');
          buf = buf.slice(end + 5);
          got.push({ ...cur, rcpt: [...cur.rcpt] });
          mode = 'cmd'; say('250 2.0.0 queued');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (mode === 'user') { cur.user = Buffer.from(line, 'base64').toString(); mode = 'pass'; say('334 UGFzc3dvcmQ6'); continue; }
        if (mode === 'pass') { cur.pass = Buffer.from(line, 'base64').toString(); mode = 'cmd'; say(cur.pass === o.badPassword ? '535 5.7.8 Authentication failed' : '235 2.7.0 ok'); continue; }
        const [verbRaw, a1 = '', a2 = ''] = line.split(' ');
        const verb = verbRaw.toUpperCase();
        cur.commands.push(verb === 'AUTH' ? `AUTH ${a1.toUpperCase()}` : verb);
        if (verb === 'EHLO') {
          const caps = ['250-fake.test'];
          if (o.startTls && !secured) caps.push('250-STARTTLS');
          if (o.auth?.length) caps.push(`250-AUTH ${o.auth.join(' ')}`);
          if (o.size) caps.push(`250-SIZE ${o.size}`);
          caps.push('250 8BITMIME');
          sock.write(`${caps.join('\r\n')}\r\n`);
        } else if (verb === 'STARTTLS' && o.startTls) {
          say('220 2.0.0 ready');
          sock.off('data', onData);
          const sec = new tls.TLSSocket(sock, { isServer: true, key: o.startTls.key, cert: o.startTls.cert });
          sec.on('error', () => {});
          sock = sec; secured = true; cur.tls = true;
          sec.on('data', onData);
        } else if (verb === 'AUTH') {
          if (a1.toUpperCase() === 'PLAIN') {
            const [, u, p] = Buffer.from(a2, 'base64').toString().split('\0');
            cur.user = u; cur.pass = p;
            say(p === o.badPassword ? '535 5.7.8 Authentication failed' : '235 2.7.0 ok');
          } else if (a1.toUpperCase() === 'LOGIN') { mode = 'user'; say('334 VXNlcm5hbWU6'); } else say('504 5.5.4 unknown mechanism');
        } else if (verb === 'MAIL') { cur.mailFrom = /<([^>]*)>/.exec(line)?.[1] || ''; cur.rcpt = []; say('250 2.1.0 ok'); }
        else if (verb === 'RCPT') {
          const a = /<([^>]*)>/.exec(line)?.[1] || '';
          if (o.rejectRcpt?.includes(a)) say('550 5.1.1 no such user'); else { cur.rcpt.push(a); say('250 2.1.5 ok'); }
        } else if (verb === 'DATA') { mode = 'data'; say('354 go ahead'); }
        else if (verb === 'QUIT') { say('221 2.0.0 bye'); sock.end(); }
        else say('250 ok');
      }
    };
    sock.on('data', onData);
    say('220 fake.test ESMTP');
  };
  const server = o.implicitTls ? tls.createServer({ key: o.implicitTls.key, cert: o.implicitTls.cert }, serve) : net.createServer(serve);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { port, got, seen, close: async () => { for (const s of live) s.destroy(); await new Promise<void>((r) => server.close(() => r())); } };
}
/** A port with nobody listening on it. */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}
/** A throwaway self-signed certificate, if openssl is about. */
function selfSigned(): { key: string; cert: string } | null {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ekc-smtp-'));
    const key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    const out = { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(cert, 'utf8') };
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  } catch { return null; }
}

// ── reading a message back ───────────────────────────────────────────────────
type Leaf = { headers: string; body: string };
function leaves(entity: string): Leaf[] {
  const i = entity.indexOf('\r\n\r\n');
  const headers = entity.slice(0, i).replace(/\r\n[ \t]/g, ' ');
  const body = entity.slice(i + 4);
  const b = /multipart\/[^;]+;\s*boundary="([^"]+)"/i.exec(headers);
  if (!b) return [{ headers, body }];
  return body.split(`--${b[1]}`).slice(1).filter((p) => !p.startsWith('--'))
    .flatMap((p) => leaves(p.replace(/^\r\n/, '').replace(/\r\n$/, '')));
}
const bytes = (l: Leaf): Buffer => Buffer.from(l.body.replace(/\r\n/g, ''), 'base64');
const header = (mime: string, name: string): string => {
  const head = mime.slice(0, mime.indexOf('\r\n\r\n')).replace(/\r\n[ \t]/g, ' ');
  return (new RegExp(`^${name}: (.*)$`, 'im').exec(head) || [])[1] || '';
};
const words = (s: string): string => s.replace(/=\?UTF-8\?B\?([^?]+)\?=\s*/g, (_, b) => Buffer.from(b, 'base64').toString('utf8'));

// The mail settings the runner will read — set before anything imports env.
const relay = await fakeSmtp({ rejectRcpt: ['nobody@ekc.test'] });
Object.assign(process.env, {
  SMTP_HOST: '127.0.0.1', SMTP_PORT: String(relay.port), SMTP_SECURE: 'false',
  SMTP_USER: '', SMTP_PASS: '', SMTP_FROM: 'EKC SmartFactory <reports@ekc.test>', READ_ONLY: '',
});
const { env } = await import('../src/config/env.js');
const smtp = await import('../src/utils/smtp.js');
const svc = await import('../src/services/reportMail.service.js');
const ctl = await import('../src/controllers/reportMail.controller.js');
const { exportWorkbook } = await import('../src/controllers/export.controller.js');
const { ReportSchedule } = await import('../src/models/ReportSchedule.js');
const { ReportMailRun } = await import('../src/models/ReportMailRun.js');
const { AuditLog } = await import('../src/models/AuditLog.js');
const { AppConfig } = await import('../src/models/AppConfig.js');
const { Machine } = await import('../src/models/Machine.js');
const { Telemetry } = await import('../src/models/Telemetry.js');
const { MODULES, FULL_PERMISSIONS } = await import('../src/models/Role.js');
const { PERMISSION_CATALOG, normalizePermissions } = await import('../src/utils/permissions.js');

const SHIFTS = [{ name: 'Shift A', start: '07:00', end: '15:00' }, { name: 'Shift B', start: '15:00', end: '23:00' }, { name: 'Shift C', start: '23:00', end: '07:00' }];
const base = { frequency: 'daily' as const, everyHours: 12, time: '07:30', weekday: 1, monthDay: 1, shifts: [] as string[], delayMin: 10, period: 'auto' as const, periodHours: 12 };
type Shape = Parameters<typeof svc.nextRunAfter>[0];
const sched = (o: Partial<Shape>): Shape => ({ ...base, ...o }) as Shape;
const at = (s: Shape, after: string): number | null => svc.nextRunAfter(s, IST(after), SHIFTS);

// ── 1 · when each kind of schedule sends ─────────────────────────────────────
const shiftly = sched({ frequency: 'shift', delayMin: 10 });
check(at(shiftly, '2026-10-15T14:00') === IST('2026-10-15T15:10'), 'after each shift: 10 min after Shift A ends → 15:10');
check(at(shiftly, '2026-10-15T15:10') === IST('2026-10-15T23:10'), '…then 23:10 — never the same minute twice');
check(at(shiftly, '2026-10-15T23:30') === IST('2026-10-16T07:10'), '…then 07:10 next morning, after the night shift');
check(at(sched({ frequency: 'shift', shifts: ['Shift C'] }), '2026-10-15T08:00') === IST('2026-10-16T07:10'), 'only after Shift C: once a day, 07:10');
const twelve = sched({ frequency: 'hours', everyHours: 12, time: '07:00' });
check(at(twelve, '2026-10-15T06:59') === IST('2026-10-15T07:00') && at(twelve, '2026-10-15T07:00') === IST('2026-10-15T19:00')
  && at(twelve, '2026-10-15T20:00') === IST('2026-10-16T07:00'), 'every 12 hours from 07:00: 07:00 and 19:00, every day');
check(at(sched({ frequency: 'hours', everyHours: 8, time: '06:00' }), '2026-10-15T15:00') === IST('2026-10-15T22:00'), 'every 8 hours from 06:00: 06:00, 14:00, 22:00');
check(at(sched({ frequency: 'hours', everyHours: 24, time: '07:30' }), '2026-10-15T07:30') === IST('2026-10-16T07:30'), 'every 24 hours is once a day');
check(at(base as Shape, '2026-10-15T07:29') === IST('2026-10-15T07:30') && at(base as Shape, '2026-10-15T07:30') === IST('2026-10-16T07:30'), 'daily at 07:30');
check(at(sched({ frequency: 'weekly', weekday: 1, time: '08:00' }), '2026-10-15T09:00') === IST('2026-10-19T08:00'), 'weekly on Monday 08:00 — from Thursday 15 Oct, Monday the 19th');
check(at(sched({ frequency: 'monthly', monthDay: 1, time: '08:00' }), '2026-10-15T09:00') === IST('2026-11-01T08:00')
  && at(sched({ frequency: 'monthly', monthDay: 1, time: '08:00' }), '2026-12-01T08:00') === IST('2027-01-01T08:00'), 'monthly on the 1st — across the year end too');

// ── 2 · what each email covers ───────────────────────────────────────────────
const win = (s: Shape, due: string): { from: number; to: number; label: string } => {
  const w = svc.windowFor(s, IST(due), SHIFTS);
  return { from: +w.from, to: +w.to, label: w.label };
};
let w = win(shiftly, '2026-10-15T15:10');
check(w.from === IST('2026-10-15T07:00') && w.to === IST('2026-10-15T15:00') && w.label === 'Shift A · 15 Oct 2026 (07:00–15:00)', `the 15:10 email covers Shift A — "${w.label}"`);
w = win(shiftly, '2026-10-16T07:10');
check(w.from === IST('2026-10-15T23:00') && w.to === IST('2026-10-16T07:00') && w.label.startsWith('Shift C · 15 Oct 2026'), `the 07:10 email covers the night shift, booked on the day it began — "${w.label}"`);
w = win(twelve, '2026-10-15T19:00');
check(w.from === IST('2026-10-15T07:00') && w.to === IST('2026-10-15T19:00'), 'every 12 hours covers the 12 hours before it');
w = win(base as Shape, '2026-10-16T07:30');
check(w.from === IST('2026-10-15T07:00') && w.to === IST('2026-10-16T07:00') && w.label === 'Production day · 15 Oct 2026 (07:00 → 07:00)', `daily covers the previous production day — "${w.label}"`);
w = win(base as Shape, '2026-10-16T06:00');
check(w.from === IST('2026-10-14T07:00') && w.to === IST('2026-10-15T07:00'), 'sent before 07:00, it is the last COMPLETE production day');
w = win(sched({ frequency: 'weekly' }), '2026-10-19T08:00');
check(w.from === IST('2026-10-12T07:00') && w.to === IST('2026-10-19T07:00'), 'weekly covers the last 7 production days');
w = win(sched({ frequency: 'monthly' }), '2026-11-01T08:00');
check(w.from === IST('2026-10-01T07:00') && w.to === IST('2026-11-01T07:00') && w.label === 'October 2026', 'monthly covers the previous month');
w = win(sched({ period: 'month_to_date' }), '2026-10-15T12:00');
check(w.from === IST('2026-10-01T07:00') && w.to === IST('2026-10-15T12:00'), 'this month so far, from the 1st at 07:00');
w = win(sched({ period: 'today' }), '2026-10-15T12:00');
check(w.from === IST('2026-10-15T07:00') && w.to === IST('2026-10-15T12:00'), 'today so far');
w = win(sched({ period: 'hours', periodHours: 6 }), '2026-10-15T12:00');
check(w.from === IST('2026-10-15T06:00') && w.to === IST('2026-10-15T12:00'), 'a daily email can cover any number of hours');
check(svc.describeSchedule(shiftly, SHIFTS).when === '10 min after every shift ends · 15:10, 23:10 and 07:10'
  && svc.describeSchedule(twelve, SHIFTS).when === 'Every 12 hours · 07:00 and 19:00', 'each schedule reads as a sentence');

// ── 3 · the message ──────────────────────────────────────────────────────────
const blob = Buffer.from(Array.from({ length: 150_000 }, (_, i) => (i * 37) % 256));
const mime = smtp.buildMime({
  from: 'EKC SmartFactory <reports@ekc.test>', to: ['"Plant Head" <head@ekc.test>'], cc: ['qa@ekc.test'],
  subject: 'Rapport — Shift A ✓\r\nBcc: spy@evil.test', text: 'plain', html: '<b>rich</b>',
  attachments: [{ filename: 'EKC_SmartFactory_2026-10-15.xlsx', contentType: 'application/octet-stream', content: blob }],
}, { messageId: '<x@ekc.test>' });
const head = mime.slice(0, mime.indexOf('\r\n\r\n'));
check(!/^bcc:/im.test(head) && words(header(mime, 'Subject')) === 'Rapport — Shift A ✓ Bcc: spy@evil.test', 'a line break in the subject cannot add a header; the subject survives, encoded');
check(header(mime, 'To') === '"Plant Head" <head@ekc.test>' && header(mime, 'Cc') === 'qa@ekc.test', 'named and bare recipients');
const parts = leaves(mime);
const file = parts.find((p) => /attachment/i.test(p.headers));
check(!!file && bytes(file).equals(blob) && file.body.split('\r\n').every((l) => l.length <= 76), 'the attachment arrives byte for byte, in 76-character lines');
check(bytes(parts.find((p) => /text\/html/i.test(p.headers)) as Leaf).toString() === '<b>rich</b>' && bytes(parts.find((p) => /text\/plain/i.test(p.headers)) as Leaf).toString() === 'plain', 'an HTML body and its plain-text twin');
check(smtp.dotStuff('.a\r\n.b\r\nc.') === '..a\r\n..b\r\nc.', 'a line that starts with a dot is doubled for DATA');
check(!!smtp.parseMailbox('"Plant Head" <head@ekc.test>') && !smtp.parseMailbox('head@ekc') && !smtp.parseMailbox('head ekc.test') && smtp.isEmail('a.b-c@sub.ekc.co.in'), 'addresses are checked');

// ── 4 · the conversation ─────────────────────────────────────────────────────
const msg = { from: 'EKC SmartFactory <reports@ekc.test>', to: ['head@ekc.test', 'nobody@ekc.test'], cc: ['qa@ekc.test'], subject: 'Hello', text: 'hi', attachments: [{ filename: 'f.xlsx', contentType: 'application/octet-stream', content: blob }] };
const fail = async (p: Promise<unknown>): Promise<{ code: string; message: string } | null> => {
  try { await p; return null; } catch (e) { return { code: (e as { code?: string }).code || '', message: (e as Error).message }; }
};
const r1 = await smtp.sendMail({ host: '127.0.0.1', port: relay.port, secure: false }, msg);
const d1 = relay.got[relay.got.length - 1];
check(r1.accepted.length === 2 && r1.rejected.length === 1 && r1.rejected[0].address === 'nobody@ekc.test', 'a refused recipient is reported; the others still get it');
check(d1.mailFrom === 'reports@ekc.test' && d1.rcpt.join() === 'head@ekc.test,qa@ekc.test' && bytes(leaves(d1.data).find((p) => /attachment/i.test(p.headers)) as Leaf).equals(blob),
  'the server received the whole message, attachment intact');
relay.got.length = 0; relay.seen.length = 0;
const noTls = await fakeSmtp({ auth: ['PLAIN', 'LOGIN'] });
let e = await fail(smtp.sendMail({ host: '127.0.0.1', port: noTls.port, secure: false, user: 'u', pass: 'secret' }, msg));
check(e?.code === 'ENOTLS' && !noTls.seen.some((g) => g.commands.some((c) => c.startsWith('AUTH'))), 'no STARTTLS on offer → the password is never sent');
await noTls.close();
e = await fail(smtp.sendMail({ host: '127.0.0.1', port: relay.port, secure: false }, { ...msg, to: ['nobody@ekc.test'], cc: [] }));
check(e?.code === 'ERECIPIENTS', 'every recipient refused → a failure that names them');
const small = await fakeSmtp({ size: 1000 });
e = await fail(smtp.sendMail({ host: '127.0.0.1', port: small.port, secure: false }, msg));
check(e?.code === 'ESIZE' && !small.seen.some((g) => g.commands.includes('DATA')), 'too large for the server → said before DATA is sent');
await small.close();
e = await fail(smtp.sendMail({ host: '127.0.0.1', port: await deadPort(), secure: false }, msg));
check(e?.code === 'ECONNREFUSED' && /firewall/.test(e.message), `nothing listening → "${e?.message}"`);
const silent = await fakeSmtp({ silent: true });
const t0 = Date.now();
e = await fail(smtp.sendMail({ host: '127.0.0.1', port: silent.port, secure: false, timeoutMs: 1500 }, msg));
check(e?.code === 'ETIMEDOUT' && Date.now() - t0 < 5000 && /firewall/.test(e.message), 'a server that never answers → a timeout that blames the likely firewall');
await silent.close();
const cert = selfSigned();
if (!cert) {
  console.log('--  openssl not found: the TLS checks are skipped');
} else {
  const tlsBox = await fakeSmtp({ startTls: cert, auth: ['PLAIN', 'LOGIN'], badPassword: 'wrong' });
  const cfg = { host: '127.0.0.1', port: tlsBox.port, secure: false, user: 'reports@ekc.test', pass: 'app-pass', rejectUnauthorized: false };
  await smtp.sendMail(cfg, msg);
  const g = tlsBox.got[0];
  check(!!g && g.tls && g.user === 'reports@ekc.test' && g.pass === 'app-pass'
    && g.commands.indexOf('STARTTLS') >= 0 && g.commands.indexOf('STARTTLS') < g.commands.indexOf('AUTH PLAIN'), 'STARTTLS first, then the login (AUTH PLAIN), then the message');
  e = await fail(smtp.sendMail({ ...cfg, pass: 'wrong' }, msg));
  check(e?.code === 'EAUTH' && /App Password/.test(e.message), 'a wrong password says how to get the right one');
  e = await fail(smtp.sendMail({ ...cfg, rejectUnauthorized: true }, msg));
  check(e?.code === 'ECERT' && /SMTP_TLS_REJECT_UNAUTHORIZED/.test(e.message), 'a certificate the server cannot verify → the firewall setting is named');
  await tlsBox.close();
  const loginBox = await fakeSmtp({ startTls: cert, auth: ['LOGIN'] });
  await smtp.sendMail({ ...cfg, port: loginBox.port }, msg);
  check(loginBox.got[0]?.user === 'reports@ekc.test' && loginBox.got[0]?.pass === 'app-pass', 'AUTH LOGIN where PLAIN is not offered');
  await loginBox.close();
  const implicit = await fakeSmtp({ implicitTls: cert, auth: ['PLAIN'] });
  await smtp.sendMail({ ...cfg, port: implicit.port, secure: true }, msg);
  check(implicit.got[0]?.tls === true && implicit.got[0]?.pass === 'app-pass', 'port 465 style: TLS from the first byte');
  await implicit.close();
}

// ── 5 · the runner, on a real database ───────────────────────────────────────
const mem = await MongoMemoryServer.create({ instance: { launchTimeout: 90_000 } });
await mongoose.connect(mem.getUri(), { dbName: 'test' });
await AppConfig.create({ key: 'global', shifts: SHIFTS });

// The last shift that has ended, and a machine that worked through it.
const now = Date.now();
const shiftS = sched({ frequency: 'shift', delayMin: 10 });
let due = svc.nextRunAfter(shiftS, now - 30 * HOUR, SHIFTS) as number;
for (let n = svc.nextRunAfter(shiftS, due, SHIFTS); n !== null && n <= now; n = svc.nextRunAfter(shiftS, due, SHIFTS)) due = n;
const shiftWin = svc.windowFor(shiftS, due, SHIFTS);
const docs = [];
for (let t = +shiftWin.from - 10 * MIN; t <= Math.min(+shiftWin.to + 5 * MIN, now); t += MIN) {
  const made = Math.max(0, Math.min(Math.floor((t - +shiftWin.from) / (5 * MIN)), Math.floor((+shiftWin.to - +shiftWin.from) / (5 * MIN))));
  docs.push({ machineId: 'SPG05', timestamp: new Date(t), receivedAt: new Date(t), status: 'running', data: { production_count: 1000 + made, status: 'running' } });
}
await Telemetry.collection.insertMany(docs);
await Machine.create({ code: 'SPG05', name: 'SPG05', status: 'running', currentParameters: docs[docs.length - 1].data, lastReadingAt: docs[docs.length - 1].timestamp, lastSeenAt: new Date() });

// A CNC line whose codes do not agree about what it is, for section 8: CNC01
// and CNC06 spell CNC, CNCLATHE04 an alias of it, and LATHE05 — the plant's
// CNC-05 — a family of its own. Two of them worked the shift, so the section
// totals hold pieces that have to move with the machine. Stored before the
// first workbook is built: the activity scan is cached per window.
const worked = (machineId: string, everyMin: number): { machineId: string; timestamp: Date; receivedAt: Date; status: string; data: { production_count: number; status: string } }[] => {
  const out = [];
  for (let t = +shiftWin.from - 10 * MIN; t <= Math.min(+shiftWin.to + 5 * MIN, now); t += MIN) {
    const n = Math.max(0, Math.min(Math.floor((t - +shiftWin.from) / (everyMin * MIN)), Math.floor((+shiftWin.to - +shiftWin.from) / (everyMin * MIN))));
    out.push({ machineId, timestamp: new Date(t), receivedAt: new Date(t), status: 'running', data: { production_count: 500 + n, status: 'running' } });
  }
  return out;
};
for (const [code, everyMin] of [['CNC01', 10], ['CNCLATHE04', 0], ['LATHE05', 15], ['CNC06', 0], ['NECKDRILLING1', 0]] as const) {
  const d = everyMin ? worked(code, everyMin) : [];
  if (d.length) await Telemetry.collection.insertMany(d);
  await Machine.create({ code, name: code, status: d.length ? 'running' : 'idle',
    ...(d.length ? { currentParameters: d[d.length - 1].data, lastReadingAt: d[d.length - 1].timestamp, lastSeenAt: new Date() } : {}) });
}

const s1 = await ReportSchedule.create({ name: 'Shift report', to: ['head@ekc.test'], cc: ['qa@ekc.test'], frequency: 'shift', delayMin: 10, nextRunAt: new Date(due) });
await svc.runDueReportMails();
const got1 = relay.got[0];
const att = got1 ? leaves(got1.data).find((p) => /attachment/i.test(p.headers)) : undefined;
const html = got1 ? bytes(leaves(got1.data).find((p) => /text\/html/i.test(p.headers)) as Leaf).toString() : '';
check(relay.got.length === 1 && words(header(got1.data, 'Subject')).includes(shiftWin.label), `one email, for the shift that ended — "${words(header(got1?.data || '', 'Subject'))}"`);
check(!!att && /filename="EKC_SmartFactory_[^"]+\.xlsx"/.test(att.headers) && bytes(att).subarray(0, 2).toString() === 'PK', 'the workbook is attached — a real .xlsx (a zip)');
check(/Pieces made/.test(html) && /Spinning|SPG/i.test(html), 'the summary is in the body, by section');
let run = await ReportMailRun.findOne({ scheduleId: s1._id }).lean();
let s1b = await ReportSchedule.findById(s1._id).lean();
check(run?.status === 'sent' && run?.trigger === 'schedule' && +(run?.window?.from || 0) === +shiftWin.from && s1b?.lastRun?.status === 'sent', 'logged as sent, for exactly that period');
check(!!s1b?.nextRunAt && +s1b.nextRunAt > now && +s1b.nextRunAt === svc.nextRunAfter(shiftS, now, SHIFTS) && !s1b.claimedAt, 'and the next send is the next shift end');

// Two ticks at once: one email.
relay.got.length = 0;
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { nextRunAt: new Date(due) } });
await Promise.all([svc.runDueReportMails(), svc.runDueReportMails()]);
check(relay.got.length === 1, 'two ticks at once send it once');

// A server off for three days: one email, for the latest.
relay.got.length = 0;
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { nextRunAt: new Date(due - 72 * HOUR) } });
await svc.runDueReportMails();
s1b = await ReportSchedule.findById(s1._id).lean();
check(relay.got.length === 1 && /9 earlier sends were missed/.test(s1b?.lastRun?.detail || ''), `three days missed → one email, for the latest shift (${s1b?.lastRun?.detail})`);

// Claimed by another process: left alone — until its claim goes stale.
relay.got.length = 0;
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { nextRunAt: new Date(due), claimedAt: new Date() } });
await svc.runDueReportMails();
check(relay.got.length === 0, 'a schedule another process holds is not sent twice');
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { claimedAt: new Date(Date.now() - 16 * MIN) } });
await svc.runDueReportMails();
check(relay.got.length === 1, '…and one whose process died holding it is sent');

// The mail server down: retried for the SAME period.
relay.got.length = 0;
const goodPort = env.smtp.port;
env.smtp.port = await deadPort();
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { nextRunAt: new Date(due) } });
await svc.runDueReportMails();
s1b = await ReportSchedule.findById(s1._id).lean();
check(s1b?.attempt === 1 && +(s1b?.due || 0) === due && Math.abs(+(s1b?.nextRunAt || 0) - (Date.now() + 5 * MIN)) < 30_000 && /trying again/.test(s1b?.lastRun?.detail || ''),
  `the mail server down → tried again in 5 minutes (${s1b?.lastRun?.detail})`);
env.smtp.port = goodPort;
await svc.runDueReportMails(new Date(Date.now() + 6 * MIN));
s1b = await ReportSchedule.findById(s1._id).lean();
run = await ReportMailRun.findOne({ scheduleId: s1._id }).sort({ at: -1 }).lean();
check(relay.got.length === 1 && run?.status === 'sent' && +(run?.window?.from || 0) === +shiftWin.from && !s1b?.due && s1b?.attempt === 0,
  'the retry reports the period it was for, then the schedule moves on');

// A setting missing is not retried — it is for the admin to fix.
env.smtp.from = '';
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { nextRunAt: new Date(due) } });
await svc.runDueReportMails();
s1b = await ReportSchedule.findById(s1._id).lean();
check(s1b?.lastRun?.status === 'failed' && /not set up/.test(s1b.lastRun.detail) && !s1b.due && +(s1b.nextRunAt || 0) > now, 'mail not set up → logged, not retried every few minutes');
env.smtp.from = 'EKC SmartFactory <reports@ekc.test>';

// The review copy never sends.
relay.got.length = 0;
env.readOnly = true;
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { nextRunAt: new Date(due) } });
check(await svc.runDueReportMails() === 0 && relay.got.length === 0, 'READ_ONLY (the cloud review copy) sends nothing');
env.readOnly = false;
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { enabled: false } });
await svc.runDueReportMails();
check(relay.got.length === 0, 'a paused schedule sends nothing');

// ── 6 · the screens' endpoints ───────────────────────────────────────────────
function call(fn: any, opts: { query?: any; params?: any; body?: any; user?: any } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = { query: opts.query || {}, body: opts.body || {}, params: opts.params || {}, user: opts.user || { _id: 'u1', name: 'Admin', email: 'admin@ekc.test', isSuperAdmin: true } } as any;
    const res = {
      code: 200,
      status(c: number) { this.code = c; return this; },
      json(b: any) { b?.success ? resolve(b.data) : reject(new Error(`${this.code}: ${b?.error?.message}`)); },
    } as any;
    Promise.resolve(fn(req, res, ((x: any) => reject(x)) as any)).catch(reject);
  });
}
const err = async (p: Promise<unknown>): Promise<string> => { try { await p; return ''; } catch (x) { return (x as Error).message; } };
// Audit rows are written fire-and-forget (a change never fails on its log) —
// so they are looked for, not expected the same instant.
const eventually = async (f: () => Promise<unknown>): Promise<boolean> => {
  for (let i = 0; i < 40; i += 1) { if (await f()) return true; await new Promise((r) => setTimeout(r, 50)); }
  return false;
};
check(/400: Not an email address: nope/.test(await err(call(ctl.createSchedule, { body: { name: 'x', to: ['nope'], frequency: 'daily' } }))), 'a bad address is refused, by name');
check(/400: Add at least one person/.test(await err(call(ctl.createSchedule, { body: { name: 'x', to: [], frequency: 'daily' } }))), 'nobody to send to is refused');
const made = await call(ctl.createSchedule, { body: { name: 'Daily to head', to: ['Head@EKC.test', 'head@ekc.test'], cc: ['head@ekc.test', 'qa@ekc.test'], frequency: 'daily', time: '07:30' } });
check(made.to.join() === 'Head@EKC.test' && made.cc.join() === 'qa@ekc.test', 'each person once — and someone in To is not copied again');
check(made.describe.when === 'Every day at 07:30' && /production day/.test(made.describe.covers) && +new Date(made.nextRunAt) > Date.now(), `it reads "${made.describe.when} · ${made.describe.covers}"`);
check(await eventually(() => AuditLog.exists({ action: 'report_mail.create', 'user.name': 'Admin' })), 'creating it is in the audit log, with who did it');
const pv = await call(ctl.previewSchedule, { query: { draft: JSON.stringify({ frequency: 'hours', everyHours: 12, time: '07:00' }) } });
check(pv.next.length === 3 && pv.next.every((x: any) => /^Last 12 hours/.test(x.window.label)), 'the preview shows the next three sends and what each covers');
relay.got.length = 0;
const sent = await call(ctl.sendNow, { params: { id: String(made._id) } });
check(sent.status === 'sent' && relay.got.length === 1, 'Send now sends it now');
check(/429/.test(await err(call(ctl.sendNow, { params: { id: String(made._id) } }))), '…and a second click within the minute is refused');
const tst = await call(ctl.sendTest, { body: { to: 'it@ekc.test' } });
check(tst.status === 'sent' && words(header(relay.got[relay.got.length - 1].data, 'Subject')) === 'EKC SmartFactory — test email', 'a test email');
const paused = await call(ctl.updateSchedule, { params: { id: String(made._id) }, body: { ...made, enabled: false } });
check(paused.enabled === false && paused.nextRunAt === null, 'pausing clears the next send');
const runs = await call(ctl.listRuns, { query: {} });
check(['schedule', 'manual', 'test'].every((k) => runs.some((r: any) => r.trigger === k)), 'the history holds scheduled, by-hand and test sends');
await call(ctl.deleteSchedule, { params: { id: String(made._id) } });
check(!(await ReportSchedule.findById(made._id)) && await eventually(() => AuditLog.exists({ action: 'report_mail.delete' })), 'deleting it is in the audit log too');
const st = await call(ctl.mailStatus);
check(st.configured === true && !('pass' in st), 'the mail status never carries the password');

// ── 7 · the Roles grid, and Export Excel as before ───────────────────────────
const row = PERMISSION_CATALOG.find((c) => c.module === 'report_mail');
check(MODULES.includes('report_mail') && FULL_PERMISSIONS.report_mail?.length > 0 && row?.parent === 'reports' && row.strict === true
  && JSON.stringify(normalizePermissions({ report_mail: ['view', 'update', 'delete'] })) === JSON.stringify({ report_mail: ['view', 'update'] }),
  'Report emails is its own row under Reports: View and Update');
const download = await new Promise<{ headers: Record<string, string>; body: Buffer }>((resolve, reject) => {
  const headers: Record<string, string> = {};
  const res = {
    code: 200,
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
    status(c: number) { this.code = c; return this; },
    send(b: Buffer) { resolve({ headers, body: b }); },
    json(b: any) { reject(new Error(`${this.code}: ${b?.error?.message}`)); },
  } as any;
  const req = { query: { from: shiftWin.from.toISOString(), to: shiftWin.to.toISOString(), machineId: 'SPG05' }, user: { isSuperAdmin: true, name: 'Admin' } } as any;
  Promise.resolve(exportWorkbook(req, res, reject as any)).catch(reject);
});
check(/filename="EKC_SmartFactory_SPG05_/.test(download.headers['content-disposition'] || '') && download.body.subarray(0, 2).toString() === 'PK',
  'Export Excel downloads as before — and a machine with no dia assigned no longer fails it (BY DIA sheet)');

// ── 8 · the workbook files a machine where the admin put it ──────────────────
// The Dashboard's cards have followed the saved groups since they existed; the
// workbook went on reading codes, so CNC-05 (LATHE05) sat on the CNC card and
// under a "Lathe" section of its own in the file downloaded from that screen.
const { buildWorkbook } = await import('../src/controllers/export.controller.js');
const groupsCtl = await import('../src/controllers/machine.controller.js');
/** One part of the .xlsx — a zip of deflated XML. */
const part = (book: Buffer, name: string): string => {
  let off = 0;
  while (off < book.length && book.readUInt32LE(off) === 0x04034b50) {
    const nameLen = book.readUInt16LE(off + 26), extraLen = book.readUInt16LE(off + 28), packed = book.readUInt32LE(off + 18);
    const data = book.subarray(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + packed);
    if (book.toString('utf8', off + 30, off + 30 + nameLen) === name) return inflateRawSync(data).toString('utf8');
    off += 30 + nameLen + extraLen + packed;
  }
  throw new Error(`${name} not found`);
};
/** A sheet's rows, each as column letter → the cell's text (or cached value). */
const sheetRows = (book: Buffer, sheet: string): Record<string, string>[] => {
  const names = [...part(book, 'xl/workbook.xml').matchAll(/<sheet name="([^"]+)"/g)].map((m) => m[1]);
  const xml = part(book, `xl/worksheets/sheet${names.indexOf(sheet) + 1}.xml`);
  const text = (c: string): string => ((/<t[^>]*>(.*?)<\/t>/s.exec(c) || /<v>(.*?)<\/v>/s.exec(c) || [])[1] || '').replace(/&amp;/g, '&');
  return [...xml.matchAll(/<row [^>]*>(.*?)<\/row>/gs)].map((r) =>
    Object.fromEntries([...r[1].matchAll(/<c r="([A-Z]+)\d+"[^>]*?(?:\/>|>(.*?)<\/c>)/gs)].map((c) => [c[1], text(c[2] || '')])));
};
/** How one workbook files its machines, read back off the file itself. */
const filing = async (machines?: string[]): Promise<{ machines: string; matrix: string; daily: string; sections: Record<string, { machines: number; production: number | null }>; production: number }> => {
  const { book, digest } = await buildWorkbook({ from: shiftWin.from, to: shiftWin.to, machines, user: { isSuperAdmin: true, name: 'Admin' } });
  const matrix = sheetRows(book, 'PRODUCTION ANALYSIS').map((r) => r.A || '');
  return {
    // Machines sheet: B is the code, C the section, one row per machine in the workbook's order.
    machines: sheetRows(book, 'Machines').filter((r) => r.B && r.B !== 'Code').map((r) => `${r.B}=${r.C}`).join(' | '),
    // The month grid: a row per counting machine, a TOTAL per section, a grand TOTAL.
    matrix: matrix.slice(matrix.lastIndexOf('M/C SECTION') + 1).join(' | '),
    // The daily log: B is the machine, C its section, a row per day.
    daily: [...new Set(sheetRows(book, 'DAILY LOG').filter((r) => r.B && r.B !== 'M/C SECTION' && r.C).map((r) => `${r.B}=${r.C}`))].join(' | '),
    sections: Object.fromEntries(digest.sections.map((s) => [s.name, { machines: s.machines, production: s.production }])),
    production: digest.production,
  };
};
const CNC = 'CNC MACHINING', SPGS = 'SPINNING (SPG)';
const before = await filing();
check(before.machines === `SPG05=${SPGS} | CNC01=${CNC} | CNCLATHE04=${CNC} | CNC06=${CNC} | LATHE05=Lathe | NECKDRILLING1=Neckdrilling`,
  `no group saved: every machine under the family its code spells, as before (${before.machines})`);
const cncAlone = before.sections[CNC]?.production || 0, lathe = before.sections.Lathe?.production || 0;
check(cncAlone > 0 && lathe > 0 && before.sections[CNC]?.machines === 3 && before.sections.Lathe?.machines === 1, `…and LATHE05's ${lathe} pieces are a "Lathe" section, apart from the CNC line's ${cncAlone}`);

// The admin ticks it into the CNC card — typed any way a person types a ref.
const cncRefs = ['CNC01', 'cnclathe04', 'lathe-05', 'CNC06'];
const card = await call(groupsCtl.saveMachineGroup, { body: { label: 'CNC', machineRefs: cncRefs } });
check(card.machineRefs.join() === 'CNC01,CNCLATHE04,LATHE05,CNC06', 'the group holds each machine in the spelling it posts under');
let after = await filing();
const withTheLine = `SPG05=${SPGS} | CNC01=${CNC} | CNCLATHE04=${CNC} | LATHE05=${CNC} | CNC06=${CNC} | NECKDRILLING1=Neckdrilling`;
check(after.machines === withTheLine, `in the CNC group: LATHE05 is filed under ${CNC}, between 04 and 06 (${after.machines})`);
check(after.matrix === `SPG05 | ${SPGS} — TOTAL | CNC01 | LATHE05 | ${CNC} — TOTAL | TOTAL` && before.matrix === `SPG05 | ${SPGS} — TOTAL | CNC01 | ${CNC} — TOTAL | LATHE05 | Lathe — TOTAL | TOTAL`,
  `the month grid totals it with the CNC line — no "Lathe" section left (${after.matrix})`);
check(after.daily.includes(`LATHE05=${CNC}`) && !after.daily.includes('=Lathe') && before.daily.includes('LATHE05=Lathe'), 'the daily log says so on every day');
check(after.sections[CNC]?.machines === 4 && after.sections[CNC]?.production === cncAlone + lathe && !('Lathe' in after.sections) && after.production === before.production,
  `the email's summary too: ${CNC} is 4 machines and ${cncAlone} + ${lathe} pieces; the plant's total does not move`);
const alone = await filing(['LATHE05']);
check(alone.machines === `LATHE05=${CNC}`, 'a one-machine workbook files it the same way');

// A card the plant's book has no name for keeps the admin's — where its machines sit in the process.
await call(groupsCtl.saveMachineGroup, { params: { id: String(card._id) }, body: { label: 'Machining cell', machineRefs: cncRefs } });
after = await filing();
check(after.machines === 'SPG05=SPINNING (SPG) | CNC01=Machining cell | CNCLATHE04=Machining cell | LATHE05=Machining cell | CNC06=Machining cell | NECKDRILLING1=Neckdrilling'
  && after.sections['Machining cell']?.production === cncAlone + lathe, `a group named anything else is a section under that name (${after.machines})`);
// …and one named the way the book names the section IS that section.
await call(groupsCtl.saveMachineGroup, { params: { id: String(card._id) }, body: { label: 'cnc machining', machineRefs: ['LATHE05'] } });
after = await filing();
check(after.machines === withTheLine, `a group that spells a plant section joins it — with the machines whose codes spell it (${after.machines})`);
// Two cards are two sections, even when both names spell the same one.
await call(groupsCtl.saveMachineGroup, { params: { id: String(card._id) }, body: { label: 'CNC', machineRefs: ['CNC01', 'CNC06'] } });
const second = await call(groupsCtl.saveMachineGroup, { body: { label: 'CNC Lathe', machineRefs: ['CNCLATHE04', 'LATHE05'] } });
after = await filing();
check(after.machines === `SPG05=${SPGS} | CNCLATHE04=CNC Lathe | LATHE05=CNC Lathe | CNC01=${CNC} | CNC06=${CNC} | NECKDRILLING1=Neckdrilling`,
  `a "CNC" group and a "CNC Lathe" group are not run together (${after.machines})`);
// A card that spans steps of the process lists them in that order, not by number.
await call(groupsCtl.saveMachineGroup, { params: { id: String(second._id) }, body: { label: 'Cell 1', machineRefs: ['CNC01', 'SPG05'] } });
after = await filing();
check(after.machines === `SPG05=Cell 1 | CNC01=Cell 1 | CNCLATHE04=${CNC} | CNC06=${CNC} | LATHE05=Lathe | NECKDRILLING1=Neckdrilling`,
  `a group across the process: SPG before CNC, and it sits where its first machine does (${after.machines})`);
for (const g of [card, second]) await call(groupsCtl.deleteMachineGroup, { params: { id: String(g._id) } });
after = await filing();
check(after.machines === before.machines && after.matrix === before.matrix, 'the groups deleted: back under what the codes spell');

// ── 9 · a machine entered by hand ────────────────────────────────────────────
// Added from the screen, no collector on it. Its pieces are typed in, a shift
// at a time; its time is measured by nobody. So it has pieces and a shift, and
// no runtime, idle, stopped, downtime or availability — not even as a zero.
const { createCorrection } = await import('../src/controllers/corrections.controller.js');
const { MachineCorrection } = await import('../src/models/MachineCorrection.js');
const { DowntimeEvent } = await import('../src/models/DowntimeEvent.js');
const { computeActivity } = await import('../src/services/activity.service.js');
const { getFleetSnapshot } = await import('../src/services/fleet.service.js');
const { sweepDowntime } = await import('../src/services/downtime.service.js');
const { listAlerts } = await import('../src/controllers/alerts.controller.js');
const { MachineEvent } = await import('../src/models/MachineEvent.js');
const PC = 'CUTTINGMACHINE09';
const shiftName = shiftWin.label.split(' · ')[0];
const quarter = new Date(+shiftWin.from + 2 * HOUR), halfway = new Date(+shiftWin.from + 4 * HOUR);
const person = (id: string, name: string, corrections: string[]): any => ({ _id: id, name, role: { permissions: { machines: ['view'], corrections } } });
const ravi = person('op1', 'Ravi', ['create']), sunil = person('op2', 'Sunil', ['create']);
const boss = person('sup', 'Supervisor', ['view', 'create', 'delete']), viewer = person('v1', 'Viewer', []);
const book = (machines?: string[]): ReturnType<typeof buildWorkbook> => buildWorkbook({ from: shiftWin.from, to: shiftWin.to, machines, user: { isSuperAdmin: true, name: 'Admin' } });
const without = (await book()).digest;

// A machine of that code was on the system once: it was taken off, and the
// readings and the open stop its collector left behind are still in the record.
const longAgo = new Date(+shiftWin.from - 72 * HOUR);
await Telemetry.collection.insertOne({ machineId: PC, timestamp: longAgo, receivedAt: longAgo, status: 'running', data: { production_count: 900, status: 'running' } } as any);
const left = await DowntimeEvent.create({ machineId: PC, type: 'stopped', startedAt: longAgo, endedAt: null });
const leftState = await MachineEvent.create({ machineId: PC, kind: 'state', state: 'stopped', startedAt: longAgo, endedAt: null });
await call(groupsCtl.createMachine, { body: { code: PC, name: 'PC09' } });
const addedAt = new Date(+shiftWin.from - 48 * HOUR);   // …a day after that, and two before the shift looked at below
await Machine.collection.updateOne({ code: PC }, { $set: { createdAt: addedAt } });
check((await call(groupsCtl.listMachineLabels)).some((l: any) => l.machineRef === PC && l.displayName === 'PC09'), 'the name typed when adding a machine is the name every screen shows');

const rowOf = async (from = shiftWin.from, to = shiftWin.to): Promise<any> => (await computeActivity(null, from, to)).rows.find((r) => r.code === PC);
const noTime = (r: any): boolean => r.runningMs === 0 && r.idleMs === 0 && r.stoppedMs === 0 && r.offlineMs === 0 && !r.unaccountedMs;
const shiftOf = async (user: any, from = shiftWin.from, to = shiftWin.to): Promise<any> => {
  const h = await call(groupsCtl.machineHourly, { params: { code: PC }, query: { from: from.toISOString(), to: to.toISOString() }, user });
  if (h.manual !== true || h.hours.length || h.shifts.length !== 1) throw new Error(`expected one shift: ${JSON.stringify(h)}`);
  return h.shifts[0];
};
const enter = (user: any, pieces: number | null, o: { to?: Date; replaces?: string[]; time?: unknown } = {}): Promise<any> => call(createCorrection, { user,
  body: { machineRef: PC, from: shiftWin.from.toISOString(), to: (o.to || shiftWin.to).toISOString(), time: o.time ?? null, pieces, reason: 'Hand-entered production', replaces: o.replaces } });

let hand = await rowOf();
check(hand.manual === true && hand.status === 'manual' && hand.production === null && noTime(hand),
  'nothing entered: "manual", no pieces and no time — whatever a dead collector of the same code left open');
let one = await shiftOf(ravi);
const unfilled = svc.composeEmail(s1 as any, shiftWin, (await book([PC])).digest, { file: 'x.xlsx', attached: true, tooBig: false, sentAt: due, shifts: SHIFTS });
check([unfilled.text, unfilled.html].every((m) => /nothing entered/.test(m) && !/no counter/.test(m)), 'an email sent before anybody typed says "nothing entered", not "no counter"');
check(one.name === shiftName && +new Date(one.from) === +shiftWin.from && +new Date(one.to) === +shiftWin.to && one.pieces === null && one.upTo === null && one.entries.length === 0,
  `it answers with the shift itself — ${one.name}, its own hours, nothing entered`);
const listed = (await call(groupsCtl.listMachines, { query: { limit: '200' } })).find((m: any) => m.code === PC);
const opened = await call(groupsCtl.getMachine, { params: { code: PC } });
check(listed.manual === true && !listed.lastReadingAt && !Object.keys(listed.latestData).length && opened.manual === true && !opened.lastReadingAt && !opened.lastSeenAt && opened.telemetryCount === 0,
  'neither the list nor its own page shows the old machine\'s readings as its own');
check(opened.id === PC && opened.machineId === PC, 'its page goes by its code — a dia set on it is found there');
const inFleet = (await getFleetSnapshot()).find((m) => m.machineId === PC);
check(inFleet?.status === 'manual' && inFleet.health.alerts.length === 0, 'and no "offline — not reporting" alert is raised about it');
const alerting = await call(listAlerts, { query: {} });
check(alerting.machines.length > 0 && !alerting.machines.some((m: any) => m.machineId === PC) && !alerting.alerts.some((a: any) => a.machineId === PC), 'the Alerts page gives it no health score either — nothing measures it');

// Typed at eleven, and again at the end of the shift.
const first = await enter(ravi, 20, { to: halfway });
one = await shiftOf(ravi);
check(one.pieces === 20 && +new Date(one.upTo) === +halfway && one.entries.length === 1 && one.entries[0].mine === true && one.entries[0].by === 'Ravi', '20 pieces typed mid-shift: the shift says 20, up to the hour they were typed');
const seen = await shiftOf(viewer);
check(seen.pieces === 20 && !('entries' in seen), 'who may only look sees the figure, not the entries behind it');
check(/409: Overlaps a correction/.test(await err(enter(ravi, 45))), 'a second figure that does not name the first is refused — nobody\'s entry is overwritten unseen');
const second45 = await enter(ravi, 45, { replaces: [String(first._id)] });
const old = await MachineCorrection.findById(first._id).lean();
one = await shiftOf(ravi);
check(one.pieces === 45 && one.entries.length === 1 && +new Date(one.upTo) === +shiftWin.to && !!old?.revokedAt && old.revokedBy?.name === 'Ravi' && /Replaced/.test(old.revokeReason || ''),
  'naming it, 45 takes its place — 45 and not 65 — with only the right to add; the 20 stays in the book, marked');
hand = await rowOf();
check(hand.production === 45 && hand.manual === true && hand.live === false && noTime(hand), 'the dashboard\'s row: 45 pieces, still no time');

// Whose figure it is.
check(/403: Ravi entered this period/.test(await err(enter(sunil, 5, { replaces: [String(second45._id)] }))) && (await shiftOf(ravi)).pieces === 45, 'another operator cannot change Ravi\'s figure');
check((await shiftOf(sunil)).entries[0].mine === false, '…and is told beforehand that it is not theirs');
const byBoss = await enter(boss, 44, { replaces: [String(second45._id)] });
check((await shiftOf(ravi)).pieces === 44, 'whoever may withdraw entries can');
check(/409/.test(await err(enter(ravi, 50, { replaces: [String(second45._id)] }))) && !(await MachineCorrection.findById(byBoss._id).lean())?.revokedAt, 'a save made against a figure that has changed since is refused, and drops nothing');
check(/400: .*entered by hand/.test(await err(enter(boss, 44, { replaces: [String(byBoss._id)], time: { runningMs: HOUR, idleMs: 0, stoppedMs: 0 } }))), 'a running time typed for it is refused');
const none = await enter(boss, 0, { replaces: [String(byBoss._id)] });
hand = await rowOf();
check((await shiftOf(ravi)).pieces === 0 && hand.production === 0, 'zero is an answer: "made none" is not "nothing entered"');
const perShift = sheetRows((await book([PC])).book, 'PER SHIFT');
const dayCols = Object.entries(perShift.find((r) => r.B === 'SHIFT') || {}).filter(([, v]) => /^\d+$/.test(v)).map(([k]) => k);
const printed = perShift.filter((r) => r.A === 'PC09').map((r) => `${r.B} "${dayCols.map((k) => r[k] || '').join('')}"`);
check(dayCols.length > 0 && printed.length === SHIFTS.length && printed.every((p) => p === `${p.split(' "')[0]} "${p.startsWith(shiftName) ? '0' : ''}"`),
  `the workbook keeps them apart too: 0 where 0 was typed, blank for the shifts nobody typed in (${printed.join(', ')})`);
await enter(boss, 45, { replaces: [String(none._id)] });

// A window that cuts the shift gets its share, and every surface the same share.
const cut = await shiftOf(ravi, quarter, halfway), cutRow = await rowOf(quarter, halfway);
check(cut.pieces === 45 && cut.inWindow === cutRow.production && cut.inWindow >= 10 && cut.inWindow <= 13 && noTime(cutRow), `two of the shift's eight hours: ${cut.inWindow} of the 45, on the tile and in the total alike`);

// The workbook and the email.
const { book: withHand, digest } = await book();
const machineRows = sheetRows(withHand, 'Machines');
const heads = machineRows.find((r) => r.B === 'Code') || {};
const cell = (code: string, title: string): string => (machineRows.find((r) => r.B === code) || {})[Object.keys(heads).find((k) => heads[k] === title) || ''] || '';
const TIMES = Object.values(heads).filter((x) => /^(runtime|idle|stopped|signal lost|availability|downtime|mtbf|mttr|down events)/i.test(x));
check(cell(PC, 'Status now') === 'Manual' && cell(PC, 'Production') === '45' && TIMES.length >= 5 && TIMES.every((x) => cell(PC, x) === '') && TIMES.some((x) => cell('SPG05', x) !== ''),
  `Machines sheet: 45 pieces, and blank under ${TIMES.join(', ')}`);
check(digest.production === without.production + 45 && digest.machines === without.machines + 1 && digest.availability === without.availability && digest.downtimeMs === without.downtimeMs
  && digest.offlineMs === without.offlineMs && digest.openNow === without.openNow && digest.downtimeEvents === without.downtimeEvents,
  `the plant's total gains its 45 pieces; availability stays ${digest.availability}, and no downtime is added`);
const itsSection = digest.sections.find((s) => s.production === 45);
check(itsSection?.downtimeHours === null && itsSection.availability === null, `its section (${itsSection?.name}) has pieces, and no hours`);
relay.got.length = 0;
await ReportSchedule.updateOne({ _id: s1._id }, { $set: { enabled: true, nextRunAt: new Date(due) } });
await svc.runDueReportMails();
const mailed = relay.got[0] ? bytes(leaves(relay.got[0].data).find((p) => /text\/html/i.test(p.headers)) as Leaf).toString() : '';
check(relay.got.length === 1 && mailed.includes(String(itsSection?.name)) && /by hand/i.test(mailed), 'the email counts it, and says it is entered by hand');

// The sweep opens nothing for it, and closes what its old collector left open.
await sweepDowntime();
const closed = [await DowntimeEvent.findById(left._id).lean(), await MachineEvent.findById(leftState._id).lean()];
check(closed.every((c) => +new Date(c!.endedAt as Date) === +addedAt && c!.durationMs === 24 * HOUR)
  && !(await DowntimeEvent.exists({ machineId: PC, endedAt: null })) && !(await MachineEvent.exists({ machineId: PC, kind: 'state', endedAt: null })),
  'the stop left open by the old collector ends the day the machine was added by hand, and no new one is opened');

// A collector is fitted at last: from then on it is measured like any other,
// and the shifts from before it are still what was typed.
const wired = new Date(Date.now() - 2 * MIN);
await Telemetry.collection.insertOne({ machineId: PC, timestamp: wired, receivedAt: wired, status: 'running', data: { production_count: 7, status: 'running' } } as any);
await Machine.updateOne({ code: PC }, { $set: { lastReadingAt: wired, status: 'running' } });
const sinceWired = await rowOf(new Date(+wired - 10 * MIN), new Date());
hand = await rowOf(quarter, halfway);
check(sinceWired.manual === false && sinceWired.live === true && hand.manual === true && hand.production === cut.inWindow, 'once a collector reports, its windows are measured — and the earlier shifts stay as typed');

await mongoose.disconnect();
await mem.stop();
await relay.close();
console.log(bad ? `\n${bad} check(s) FAILED` : '\nall checks passed');
process.exit(bad ? 1 : 0);
