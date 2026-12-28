// RIDAP API on Cloudflare Workers + Turso. Phase 2a: ESP32 endpoints.
import { createClient } from '@libsql/client/web';
import { admin } from './admin.js';
import { login, logout, read, session } from './portal.js';
import { writes } from './manage.js';
import { verify, webhook, queueAlert, flushOutbox } from './bot.js';

const OFFSET = 8 * 3600; // Asia/Manila
const dayStart = ts => Math.floor((ts + OFFSET) / 86400) * 86400 - OFFSET;
const dayKey = ts => Number(new Date((ts + OFFSET) * 1000).toISOString().slice(0, 10).replaceAll('-', ''));
const reply = (success, message, data = {}) => Response.json({ success, message, ...data });
const connect = env => createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
const alertsLater = (env, db, ctx) => ctx?.waitUntil(flushOutbox({ ...env, db }).catch(e => console.error('alerts', e.message)));
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

async function device(db, apiKey) {
  if (typeof apiKey !== 'string' || !apiKey) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey));
  const hex = [...new Uint8Array(hash)].map(b => b.toString(16).padStart(2, '0')).join('');
  const r = await db.execute({ sql: 'SELECT id, last_seen FROM devices WHERE key_hash = ? AND active = 1', args: [hex] });
  const dev = r.rows[0] ?? null, now = Math.floor(Date.now() / 1000);
  if (dev && (dev.last_seen ?? 0) < now - 300) {
    await db.execute({ sql: 'UPDATE devices SET last_seen = ? WHERE id = ?', args: [now, dev.id] });
  }
  return dev;
}

async function whitelist(db) {
  const now = Math.floor(Date.now() / 1000), today = dayStart(now);
  const r = await db.execute(`SELECT s.card_uid, s.student_no, s.name, c.name AS cls, s.last_status, s.last_ts
    FROM students s LEFT JOIN classes c ON c.id = s.class_id
    WHERE s.active = 1 AND s.card_uid IS NOT NULL`);
  const students = r.rows.map(s => ({
    cardUID: s.card_uid, studentId: s.student_no, name: s.name, class: s.cls ?? '',
    lastStatus: s.last_ts >= today && s.last_status ? 'IN' : 'OUT',
    lastTimestamp: s.last_ts >= today ? s.last_ts : 0,
  }));
  return reply(true, 'Whitelist retrieved', { students, count: students.length, timestamp: now });
}

async function batchMark(db, dev, logs) {
  // queueAlert goes first: it skips taps that are already saved
  if (!Array.isArray(logs) || !logs.length) return reply(false, 'No logs provided');
  if (logs.length > 100) return reply(false, 'Batch too large');
  const stmts = [], inserts = [];
  let errorCount = 0;

  for (const log of logs) {
    const no = clean(log?.studentId, 32), cls = clean(log?.class, 64);
    const ts = Number(log?.timestamp);
    if (!no || !Number.isInteger(ts) || ts <= 0 || !['IN', 'OUT'].includes(log.status)) { errorCount++; continue; }
    const status = log.status === 'IN' ? 1 : 0;

    // Keep taps from students no longer on the roster, as inactive
    stmts.push({ sql: `INSERT OR IGNORE INTO students(student_no, name, active, updated_at) VALUES (?, ?, 0, ?)`,
      args: [no, clean(log.name, 128) || no, ts] });

    stmts.push(queueAlert(no, status, ts));

    // First IN of the day counts as present (must run before the log insert)
    if (status === 1) stmts.push({
      sql: `INSERT INTO daily(day, class_id, present)
        SELECT ?, COALESCE((SELECT id FROM classes WHERE name = ?), s.class_id), 1
        FROM students s WHERE s.student_no = ?
          AND COALESCE((SELECT id FROM classes WHERE name = ?), s.class_id) IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM logs l WHERE l.student_id = s.id AND l.status = 1 AND l.ts >= ? AND l.ts < ?)
        ON CONFLICT(day, class_id) DO UPDATE SET present = present + 1`,
      args: [dayKey(ts), cls, no, cls, dayStart(ts), dayStart(ts) + 86400] });

    inserts.push(stmts.length);
    stmts.push({ sql: `INSERT OR IGNORE INTO logs(student_id, ts, status, class_id, source)
        SELECT id, ?, ?, COALESCE((SELECT id FROM classes WHERE name = ?), class_id), ?
        FROM students WHERE student_no = ?`,
      args: [ts, status, cls, dev.id, no] });

    stmts.push({ sql: `UPDATE students SET last_status = ?, last_ts = ? WHERE student_no = ? AND last_ts < ?`,
      args: [status, ts, no, ts] });
  }

  // One transaction: all saved, or none (the device then keeps its queue)
  const results = stmts.length ? await db.batch(stmts, 'write') : [];
  const successCount = inserts.reduce((n, i) => n + results[i].rowsAffected, 0);
  return reply(true, 'Batch processed', {
    successCount, duplicateCount: inserts.length - successCount, errorCount, totalLogs: logs.length,
  });
}

export default {
  // Retries alerts that were not sent right away
  async scheduled(event, env, ctx) {
    alertsLater(env, connect(env), ctx);
  },

  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);
      // Meta calls these. No IP limit: the signature is checked instead.
      if (url.pathname === '/webhook') {
        return request.method === 'GET' ? verify(url, env) : await webhook(request, { ...env, db: connect(env) }, ctx);
      }
      if (url.pathname === '/status') return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
      // Portal traffic all comes from Vercel, so trust the visitor IP it forwards
      const proxied = !!env.PROXY_SECRET && request.headers.get('X-Proxy-Secret') === env.PROXY_SECRET;
      const ip = (proxied && request.headers.get('X-Client-IP')) || request.headers.get('CF-Connecting-IP') || 'local';
      const token = request.headers.get('X-Session-Token');
      if (env.LIMITER && !(await env.LIMITER.limit({ key: ip })).success) {
        return Response.json({ success: false, message: 'Rate limit exceeded' }, { status: 429 });
      }
      if (Number(request.headers.get('Content-Length')) > 65536) {
        return Response.json({ success: false, message: 'Request too large' }, { status: 413 });
      }
      const db = connect(env);

      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) return await admin(request, env, db);

      if (request.method === 'GET') {
        const action = url.searchParams.get('action');
        if (!action) return reply(true, 'RIDAP API');
        if (action !== 'getStudentWhitelist') return await read(db, action, token, url.searchParams);
        if (!await device(db, request.headers.get('X-Device-Key'))) return reply(false, 'Unauthorized device');
        return await whitelist(db);
      }

      if (request.method === 'POST') {
        const data = await request.json();
        if (data.action === 'authenticateUser') return await login(env, db, data, ip);
        if (data.action === 'logout') return await logout(db, data.sessionToken);
        if (Object.hasOwn(writes, data.action)) {
          const user = await session(db, data.sessionToken);
          if (!user) return reply(false, 'Session expired or invalid');
          const res = await writes[data.action](env, db, user, data);
          if (data.action === 'portalMarkAttendance') alertsLater(env, db, ctx);
          return res;
        }
        if (data.action !== 'batchMarkAttendance') return reply(false, 'Invalid action');
        const dev = await device(db, data.apiKey);
        if (!dev) return reply(false, 'Unauthorized device');
        const res = await batchMark(db, dev, data.logs);
        alertsLater(env, db, ctx);
        return res;
      }

      return reply(false, 'Method not allowed');
    } catch (error) {
      console.error(error.message);
      return reply(false, 'Server error');
    }
  },
};
