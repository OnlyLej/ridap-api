// Portal login and read endpoints. Same JSON as the old Apps Script.
import { reads } from './manage.js';
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const random = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const now = () => Math.floor(Date.now() / 1000);
const OFFSET = 8 * 3600;
export const today = () => Math.floor((now() + OFFSET) / 86400) * 86400 - OFFSET;
const local = ts => new Date((ts + OFFSET) * 1000).toISOString().slice(0, 19).replace('T', ' ');
export const reply = (success, message, data = {}) =>
  Response.json({ success, message, timestamp: new Date().toISOString(), ...data });
const MAX_LOGS = 3000;
let publicCache = { at: 0, n: 0 }; // per Worker instance


// scheme 1: PBKDF2 (kept low for the 10 ms CPU limit) plus a secret pepper
export async function strongHash(env, password, salt) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 10000 }, base, 256);
  const key = await crypto.subtle.importKey('raw', enc.encode(env.PASSWORD_PEPPER), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, bits));
}

export async function login(env, db, body, ip) {
  const { username, password } = body;
  // Shows in `wrangler tail`; never logs the password
  const fail = (reason, message = 'Invalid credentials') => {
    console.log(`login failed for "${String(username).slice(0, 64)}": ${reason}`);
    return reply(false, message);
  };
  if (!env.PASSWORD_PEPPER) return fail('PASSWORD_PEPPER is not set', 'Server not configured');
  if (typeof username !== 'string' || typeof password !== 'string' || !/^[a-zA-Z0-9._@-]{2,64}$/.test(username)
      || password.length < 8 || password.length > 256) return fail('username or password format (password needs 8+ characters)');

  const lock = `fail:${username}:${ip}`;
  const f = await db.execute({ sql: 'SELECT value FROM settings WHERE key = ?', args: [lock] });
  let [count, since] = (f.rows[0]?.value || '0:0').split(':').map(Number);
  if (now() - since > 900) { count = 0; since = now(); }
  if (count >= 5) return fail('locked after 5 attempts', 'Account locked. Try again in 15 minutes.');

  const u = (await db.execute({ sql: 'SELECT id, pass_hash, pass_scheme, role, full_name FROM users WHERE username = ?', args: [username] })).rows[0];
  let ok = false;
  if (u?.pass_scheme === 0 && !env.PW_SALT) return fail('PW_SALT is not set', 'Server not configured');
  if (u?.pass_scheme === 0) ok = (await sha(`${env.PW_SALT}:${username}:${password}`)) === u.pass_hash;
  else if (u) {
    const [salt, hash] = u.pass_hash.split(':');
    ok = (await strongHash(env, password, salt)) === hash;
  }
  if (!ok) {
    await db.execute({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: [lock, `${count + 1}:${since}`] });
    return fail(!u ? 'no such username (case-sensitive)' : u.pass_scheme === 0
      ? 'wrong password, or PW_SALT differs from the one used for this old hash'
      : 'wrong password, or PASSWORD_PEPPER changed since it was set');
  }
  console.log(`login ok for "${username}"`);

  const token = random(32);
  const stmts = [
    { sql: 'DELETE FROM settings WHERE key = ?', args: [lock] },
    { sql: 'DELETE FROM sessions WHERE user_id = ? AND expires_at < ?', args: [u.id, now()] },
    { sql: 'INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)', args: [await sha(token), u.id, now() + 1800] },
  ];
  if (u.pass_scheme === 0) { // upgrade on first login
    const salt = random(16);
    stmts.push({ sql: 'UPDATE users SET pass_hash = ?, pass_scheme = 1 WHERE id = ?', args: [`${salt}:${await strongHash(env, password, salt)}`, u.id] });
  }
  await db.batch(stmts, 'write');
  return reply(true, 'Authentication successful', { sessionToken: token, userType: u.role, fullName: u.full_name, username });
}

export async function logout(db, token) {
  if (token) await db.execute({ sql: 'DELETE FROM sessions WHERE token_hash = ?', args: [await sha(token)] });
  return reply(true, 'Logged out');
}

export async function session(db, token) {
  if (!token) return null;
  const r = await db.execute({ sql: `SELECT u.id, u.role, u.username FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ?`, args: [await sha(token), now()] });
  return r.rows[0] ?? null;
}

// SQL picking the students this user may see; "?" is bound to the user id
function scope(user) {
  if (user.role === 'parent') return { where: 's.id IN (SELECT student_id FROM user_students WHERE user_id = ?)', args: [user.id] };
  if (user.role === 'teacher') return { where: 's.class_id IN (SELECT class_id FROM user_classes WHERE user_id = ? AND advisory = 0)', args: [user.id] };
  return { where: '0', args: [] };
}

async function students(db, user) {
  const q = scope(user);
  const r = await db.execute({ sql: `SELECT s.student_no AS studentId, s.name, c.name AS class
    FROM students s JOIN classes c ON c.id = s.class_id WHERE s.active = 1 AND ${q.where}`, args: q.args });
  return r.rows.map(x => ({ studentId: x.studentId, name: x.name, class: x.class }));
}

const dateTs = (value, time) => {
  const t = Date.parse(`${value}T${time}+08:00`);
  return Number.isNaN(t) ? null : Math.floor(t / 1000);
};

async function logs(db, user, params) {
  const q = scope(user);
  const from = dateTs(params.get('startDate'), '00:00:00') ?? today() - 7 * 86400;
  const to = dateTs(params.get('endDate'), '23:59:59') ?? today() + 86399;
  const where = [q.where, 'l.ts BETWEEN ? AND ?'];
  const args = [...q.args, from, to];
  if (params.get('studentId')) { where.push('s.student_no = ?'); args.push(params.get('studentId')); }
  if (params.get('class')) { where.push('c.name = ?'); args.push(params.get('class')); }
  // CROSS JOIN makes SQLite start from the students, so only their logs are read
  const r = await db.execute({ sql: `SELECT l.ts, s.student_no AS studentId, s.name, c.name AS class, l.status
    FROM students s CROSS JOIN logs l ON l.student_id = s.id LEFT JOIN classes c ON c.id = l.class_id
    WHERE ${where.join(' AND ')} ORDER BY l.ts DESC LIMIT ${MAX_LOGS + 1}`, args });
  const truncated = r.rows.length > MAX_LOGS;
  const list = r.rows.slice(0, MAX_LOGS).reverse().map(x => ({
    timestamp: local(x.ts), studentId: x.studentId, name: x.name, class: x.class ?? '', status: x.status ? 'IN' : 'OUT',
  }));
  return { logs: list, truncated };
}

async function liveCounts(db, user) {
  const q = scope(user);
  const where = user.role === 'admin' ? '1' : q.where;
  const day = today();
  const r = await db.execute({ sql: `SELECT COUNT(*) AS total,
      COALESCE(SUM(s.last_ts >= ? AND s.last_status = 1), 0) AS inNow,
      COALESCE(SUM(s.last_ts >= ? AND s.last_status = 0), 0) AS outNow,
      COALESCE(SUM(s.last_ts >= ?), 0) AS present
    FROM students s WHERE s.active = 1 AND ${where}`, args: [day, day, day, ...(user.role === 'admin' ? [] : q.args)] });
  const { total, inNow, outNow, present } = r.rows[0];
  return reply(true, 'Live counts', { total, present, inNow, outNow, timestamp: now() });
}

export async function read(db, action, token, params) {
  if (action === 'getPublicLiveStats') {
    if (now() - publicCache.at > 300 || publicCache.at < today()) {
      const r = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM logs WHERE ts >= ?', args: [today()] });
      publicCache = { at: now(), n: r.rows[0].n };
    }
    return reply(true, 'Live stats', { logsToday: publicCache.n });
  }
  const user = await session(db, token);
  if (!user) return reply(false, 'Session expired or invalid');

  switch (action) {
    case 'getStudents': return reply(true, 'Students retrieved', { students: await students(db, user) });
    case 'getClasses': {
      const list = await students(db, user);
      return reply(true, 'Classes retrieved', { classes: [...new Set(list.map(s => s.class))].sort() });
    }
    case 'getLogs': return reply(true, 'Logs retrieved', await logs(db, user, params));
    case 'getDashboardStats': {
      const list = await students(db, user);
      const result = await logs(db, user, params);
      const live = await (await liveCounts(db, user)).json();
      const total = list.length, present = user.role === 'admin' ? 0 : live.present;
      const stats = { totalStudents: total, presentToday: present, absentToday: total - present,
        attendanceRate: total ? Math.round(present / total * 100) : 0 };
      return reply(true, 'Dashboard stats retrieved', { stats, students: list, ...result });
    }
    case 'getLiveCounts': return liveCounts(db, user);
    default: return reads[action] ? reads[action](db, user) : reply(false, 'Invalid action');
  }
}
