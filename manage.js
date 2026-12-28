// Portal management: parent requests, students, manual attendance, users, data deletion.
import { reply, strongHash, today } from './portal.js';

const OFFSET = 8 * 3600;
const PENDING_SECONDS = 604800;
const now = () => Math.floor(Date.now() / 1000);
const dayStart = ts => Math.floor((ts + OFFSET) / 86400) * 86400 - OFFSET;
const dayKey = ts => Number(new Date((ts + OFFSET) * 1000).toISOString().slice(0, 10).replaceAll('-', ''));
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const clean = (v, max) => String(v ?? '').trim().replace(/<[^>]*>/g, '').slice(0, max);
const names = v => [...new Set((Array.isArray(v) ? v : []).map(x => clean(x, 64)).filter(Boolean))];
const marks = list => list.map(() => '?').join(',');
const denied = () => reply(false, 'Not allowed');

async function classesOf(db, user, advisory) {
  const r = await db.execute({ sql: `SELECT c.name FROM user_classes u JOIN classes c ON c.id = u.class_id
    WHERE u.user_id = ? AND u.advisory = ?`, args: [user.id, advisory] });
  return r.rows.map(x => x.name);
}

/* ---------- parent requests ---------- */
async function parentLinks(db, user) {
  if (user.role === 'parent') return denied();
  const scope = user.role === 'admin' ? '1'
    : 's.class_id IN (SELECT class_id FROM user_classes WHERE user_id = ? AND advisory = 0)';
  const r = await db.execute({ sql: `SELECT p.id, p.code, p.psid, p.student_no, p.status, p.created_at, s.name, c.name AS cls
    FROM parent_links p LEFT JOIN students s ON s.student_no = p.student_no AND s.active = 1
    LEFT JOIN classes c ON c.id = s.class_id
    WHERE (p.status <> 'pending' OR p.created_at > ?) AND ${scope}
    ORDER BY p.id DESC LIMIT 1000`, args: [now() - PENDING_SECONDS, ...(user.role === 'admin' ? [] : [user.id])] });
  return reply(true, 'Parent links', { links: r.rows.map(l => ({
    row: l.id, code: l.code, studentId: l.student_no, status: l.status, name: l.name, class: l.cls,
    psidLast4: String(l.psid).slice(-4),
    createdAt: new Date((l.created_at + OFFSET) * 1000).toISOString().slice(0, 16).replace('T', ' '),
  })) });
}

// Optional: tells the parent through the current Messenger bot
async function tellBot(env, body) {
  if (!env.BOT_URL || !env.BOT_SECRET) return;
  try {
    await fetch(env.BOT_URL.replace(/\/+$/, '') + '/notify', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Bot-Secret': env.BOT_SECRET }, body: JSON.stringify(body) });
  } catch (e) { console.log('notify failed: ' + e.message); }
}

async function reviewLink(env, db, user, data) {
  if (user.role === 'parent') return denied();
  const decision = data.decision;
  if (!['approved', 'rejected', 'removed'].includes(decision)) return reply(false, 'Invalid decision');
  const link = (await db.execute({ sql: `SELECT p.*, s.name, s.class_id, m.lang FROM parent_links p
    LEFT JOIN students s ON s.student_no = p.student_no AND s.active = 1
    LEFT JOIN messenger m ON m.psid = p.psid WHERE p.id = ? AND p.code = ?`,
    args: [Number(data.row), String(data.code)] })).rows[0];
  if (!link) return reply(false, 'Request not found. Refresh and try again.');
  if (user.role === 'teacher') {
    const ok = await db.execute({ sql: 'SELECT 1 FROM user_classes WHERE user_id = ? AND advisory = 0 AND class_id = ?', args: [user.id, link.class_id] });
    if (!ok.rows.length) return denied();
  }
  if (decision === 'approved') {
    if (link.name === null) return reply(false, 'No student has this ID');
    if (link.status !== 'pending' || link.created_at <= now() - PENDING_SECONDS) return reply(false, 'Request is no longer pending');
    const max = (await db.execute(`SELECT value FROM settings WHERE key = 'MAX_APPROVED'`)).rows[0]?.value ?? 5;
    const ids = (await db.execute({ sql: `SELECT DISTINCT student_no FROM parent_links WHERE psid = ? AND status = 'approved'`, args: [link.psid] })).rows.map(x => x.student_no);
    if (!ids.includes(link.student_no) && ids.length >= Number(max)) return reply(false, 'This parent has reached the approved children limit');
  }
  await db.execute({ sql: 'UPDATE parent_links SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?',
    args: [decision, now(), user.username, link.id] });
  if (decision === 'approved') await tellBot(env, { approved: [{ psid: link.psid, name: link.name, lang: link.lang || 'en' }] });
  return reply(true, 'Updated');
}

/* ---------- students ---------- */
async function roster(db, user) {
  if (user.role === 'parent') return denied();
  const advisory = user.role === 'teacher' ? await classesOf(db, user, 1) : null;
  const where = advisory ? 'AND s.class_id IN (SELECT class_id FROM user_classes WHERE user_id = ? AND advisory = 1)' : '';
  const r = await db.execute({ sql: `SELECT s.card_uid, s.student_no, s.name, c.name AS cls FROM students s
    LEFT JOIN classes c ON c.id = s.class_id WHERE s.active = 1 ${where} ORDER BY c.name, s.name`,
    args: advisory ? [user.id] : [] });
  return reply(true, 'Roster', { advisory, students: r.rows.map(s => ({
    cardUID: s.card_uid ?? '', studentId: s.student_no, name: s.name, class: s.cls ?? '' })) });
}

async function saveStudent(db, user, data) {
  if (user.role === 'parent') return denied();
  const st = data.student || {}, isNew = !!data.isNew;
  const id = clean(st.studentId, 64), name = clean(st.name, 128), cls = clean(st.class, 64);
  const card = clean(st.cardUID, 64).toUpperCase();
  if (!/^[A-Za-z0-9-]+$/.test(id) || !name || !cls || !card) return reply(false, 'Fill in student ID, name, class and card number');
  const advisory = user.role === 'teacher' ? await classesOf(db, user, 1) : null;
  if (advisory && !advisory.includes(cls)) return reply(false, 'You can only use your advisory classes');

  const found = (await db.execute({ sql: `SELECT s.id, s.active, c.name AS cls FROM students s
    LEFT JOIN classes c ON c.id = s.class_id WHERE s.student_no = ?`, args: [id] })).rows[0];
  if (isNew && found?.active) return reply(false, 'That student ID already exists');
  if (!isNew && !found?.active) return reply(false, 'Student not found. Refresh and try again.');
  if (advisory && !isNew && !advisory.includes(found.cls)) return reply(false, 'This student is not in your advisory class');
  const owner = (await db.execute({ sql: `SELECT name FROM students WHERE student_no <> ? AND card_uid IS NOT NULL
    AND REPLACE(REPLACE(REPLACE(UPPER(card_uid), ':', ''), ' ', ''), '-', '') = ?`,
    args: [id, card.replace(/[^0-9A-Z]/g, '')] })).rows[0];
  if (owner) return reply(false, 'That card is already used by ' + (advisory ? 'another student' : owner.name));

  await db.batch([
    { sql: 'INSERT OR IGNORE INTO classes(name) VALUES (?)', args: [cls] },
    { sql: `INSERT INTO students(student_no, card_uid, name, class_id, active, updated_at)
        VALUES (?, ?, ?, (SELECT id FROM classes WHERE name = ?), 1, ?)
        ON CONFLICT(student_no) DO UPDATE SET card_uid = excluded.card_uid, name = excluded.name,
          class_id = excluded.class_id, active = 1, updated_at = excluded.updated_at`,
      args: [id, card, name, cls, now()] },
  ], 'write');
  return reply(true, 'Student saved');
}

/* ---------- manual attendance ---------- */
async function markManual(env, db, user, data) {
  if (user.role !== 'admin') return denied();
  const entries = Array.isArray(data.entries) ? data.entries : [];
  if (!entries.length || entries.length > 200) return reply(false, 'Send 1 to 200 entries');
  const ids = [...new Set(entries.map(e => String(e.studentId).trim()))];
  const students = new Map((await db.execute({ sql: `SELECT id, student_no, name, class_id FROM students
    WHERE active = 1 AND student_no IN (${marks(ids)})`, args: ids })).rows.map(s => [s.student_no, s]));

  const times = entries.map(e => Number(e.time)).filter(t => t > 0 && t <= now() + 300);
  const known = [];
  if (times.length && students.size) {
    const sids = [...students.values()].map(s => s.id);
    const r = await db.execute({ sql: `SELECT student_id, ts, status FROM logs
      WHERE student_id IN (${marks(sids)}) AND ts >= ? AND ts < ?`,
      args: [...sids, dayStart(Math.min(...times)), dayStart(Math.max(...times)) + 86400] });
    r.rows.forEach(l => known.push({ id: l.student_id, ts: l.ts, status: l.status ? 'IN' : 'OUT' }));
  }

  const results = [], stmts = [];
  for (const e of [...entries].sort((a, b) => a.time - b.time)) {
    const no = String(e.studentId).trim(), s = students.get(no), ts = Math.floor(Number(e.time));
    const done = (saved, extra) => results.push({ key: e.key, studentId: no, name: s?.name ?? '', saved, ...extra });
    if (!s) { done(false, { note: 'Unknown student ID' }); continue; }
    if (!['auto', 'IN', 'OUT'].includes(e.status)) { done(false, { note: 'Invalid status' }); continue; }
    if (!(ts > 0) || ts > now() + 300) { done(false, { note: 'Time is in the future. Check the phone clock.' }); continue; }

    const mine = known.filter(k => k.id === s.id && dayStart(k.ts) === dayStart(ts)).sort((a, b) => a.ts - b.ts);
    if (mine.some(k => k.ts === ts)) { done(false, { note: 'Already saved' }); continue; }
    const last = mine.filter(k => k.ts < ts).pop();
    const status = e.status !== 'auto' ? e.status : (last?.status === 'IN' ? 'OUT' : 'IN');
    if (last && last.status === status && ts - last.ts < 60) { done(false, { note: 'Already ' + status }); continue; }

    const flag = status === 'IN' ? 1 : 0;
    if (flag && s.class_id !== null && !mine.some(k => k.status === 'IN')) {
      stmts.push({ sql: `INSERT INTO daily(day, class_id, present) VALUES (?, ?, 1)
        ON CONFLICT(day, class_id) DO UPDATE SET present = present + 1`, args: [dayKey(ts), s.class_id] });
    }
    stmts.push({ sql: 'INSERT OR IGNORE INTO logs(student_id, ts, status, class_id, source) VALUES (?, ?, ?, ?, ?)',
      args: [s.id, ts, flag, s.class_id, -user.id] });
    stmts.push({ sql: 'UPDATE students SET last_status = ?, last_ts = ? WHERE id = ? AND last_ts < ?', args: [flag, ts, s.id, ts] });
    known.push({ id: s.id, ts, status });
    done(true, { status });
  }
  if (stmts.length) await db.batch(stmts, 'write');
  return reply(true, 'Saved', { results });
}

/* ---------- users ---------- */
async function getUsers(db, user) {
  if (user.role !== 'admin') return denied();
  const [users, links, classes, students, allClasses, parents, psids] = await db.batch([
    'SELECT id, username, role, full_name FROM users ORDER BY username',
    'SELECT u.user_id, s.student_no FROM user_students u JOIN students s ON s.id = u.student_id',
    'SELECT u.user_id, u.advisory, c.name FROM user_classes u JOIN classes c ON c.id = u.class_id',
    `SELECT s.student_no, s.name, c.name AS cls FROM students s JOIN classes c ON c.id = s.class_id WHERE s.active = 1`,
    'SELECT DISTINCT c.name FROM students s JOIN classes c ON c.id = s.class_id WHERE s.active = 1 ORDER BY c.name',
    'SELECT psid, student_no, status, code FROM parent_links',
    'SELECT psid FROM messenger',
  ], 'read');
  const list = new Map(users.rows.map(u => [u.id, { username: u.username, userType: u.role, fullName: u.full_name,
    studentIds: [], assignedClasses: [], advisoryClasses: [] }]));
  links.rows.forEach(r => list.get(r.user_id)?.studentIds.push(r.student_no));
  classes.rows.forEach(r => list.get(r.user_id)?.[r.advisory ? 'advisoryClasses' : 'assignedClasses'].push(r.name));
  const studentList = students.rows.map(s => ({ studentId: s.student_no, name: s.name, class: s.cls }));
  const byName = new Map(studentList.map(s => [s.studentId, s.name]));
  const byPsid = new Map(psids.rows.map(m => [m.psid, []]));
  parents.rows.forEach(p => {
    if (!byPsid.has(p.psid)) byPsid.set(p.psid, []);
    byPsid.get(p.psid).push({ studentId: p.student_no, name: byName.get(p.student_no) || '', status: p.status, code: p.code });
  });
  return reply(true, 'Users', { users: [...list.values()], students: studentList,
    classes: allClasses.rows.map(c => c.name), messengers: [...byPsid].map(([psid, items]) => ({ psid, items })) });
}

async function saveUser(env, db, user, data) {
  if (user.role !== 'admin') return denied();
  const u = data.user || {}, isNew = !!data.isNew;
  if (!['teacher', 'parent'].includes(u.userType)) return reply(false, 'Role must be teacher or parent');
  const username = String(u.username ?? ''), password = String(u.password ?? ''), fullName = clean(u.fullName, 128);
  if (!/^[a-zA-Z0-9._@-]{2,64}$/.test(username)) return reply(false, 'Invalid username');
  if ((isNew || password) && (password.length < 8 || password.length > 256)) return reply(false, 'Password must be at least 8 characters');
  if (isNew && !fullName) return reply(false, 'Full name is required');
  const found = (await db.execute({ sql: 'SELECT id, role FROM users WHERE username = ?', args: [username] })).rows[0];
  if (isNew && found) return reply(false, 'Username already exists');
  if (!isNew && !found) return reply(false, 'User not found');
  if (found?.role === 'admin') return reply(false, 'Admin accounts are managed by the tech admin');

  let hash = null;
  if (password) {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    hash = `${salt}:${await strongHash(env, password, salt)}`;
  }
  const mine = '(SELECT id FROM users WHERE username = ?)';
  const stmts = [isNew
    ? { sql: 'INSERT INTO users(username, pass_hash, pass_scheme, role, full_name) VALUES (?, ?, 1, ?, ?)', args: [username, hash, u.userType, fullName] }
    : { sql: `UPDATE users SET role = ?, full_name = COALESCE(NULLIF(?, ''), full_name), pass_hash = COALESCE(?, pass_hash),
          pass_scheme = CASE WHEN ? IS NULL THEN pass_scheme ELSE 1 END WHERE username = ?`, args: [u.userType, fullName, hash, hash, username] }];
  for (const table of ['sessions', 'user_students', 'user_classes']) stmts.push({ sql: `DELETE FROM ${table} WHERE user_id = ${mine}`, args: [username] });
  for (const no of names(u.studentIds)) stmts.push({ sql: `INSERT OR IGNORE INTO user_students
    SELECT ${mine}, id FROM students WHERE student_no = ?`, args: [username, no] });
  for (const [advisory, list] of [[0, u.assignedClasses], [1, u.advisoryClasses]]) {
    for (const cls of names(list)) stmts.push({ sql: `INSERT OR IGNORE INTO user_classes
      SELECT ${mine}, id, ? FROM classes WHERE name = ?`, args: [username, advisory, cls] });
  }
  await db.batch(stmts, 'write');
  return reply(true, isNew ? 'User created' : 'User updated');
}

async function removeUser(db, user, username, onlyRole) {
  if (user.role !== 'admin') return denied();
  const found = (await db.execute({ sql: 'SELECT id, role FROM users WHERE username = ?', args: [String(username ?? '')] })).rows[0];
  if (!found || (onlyRole && found.role !== onlyRole)) return reply(false, onlyRole ? 'Parent account not found' : 'User not found');
  if (found.role === 'admin') return reply(false, 'Admin accounts are managed by the tech admin');
  await db.batch(['sessions', 'user_students', 'user_classes'].map(t => ({ sql: `DELETE FROM ${t} WHERE user_id = ?`, args: [found.id] }))
    .concat({ sql: 'DELETE FROM users WHERE id = ?', args: [found.id] }), 'write');
  return reply(true, 'User deleted');
}

async function deleteData(db, user, type, rawId) {
  if (user.role !== 'admin') return denied();
  const id = String(rawId ?? '').trim();
  if (!id) return reply(false, 'Nothing selected');
  if (type === 'parent') return removeUser(db, user, id, 'parent');
  let stmts;
  if (type === 'messenger') {
    stmts = ['parent_links', 'outbox', 'messenger'].map(t => ({ sql: `DELETE FROM ${t} WHERE psid = ?`, args: [id] }));
  } else if (type === 'student') {
    const s = '(SELECT id FROM students WHERE student_no = ?)';
    stmts = [
      { sql: 'DELETE FROM parent_links WHERE student_no = ?', args: [id] },
      { sql: `DELETE FROM sessions WHERE user_id IN (SELECT user_id FROM user_students WHERE student_id = ${s})`, args: [id] },
      ...['user_students', 'outbox', 'logs', 'students'].map(t => ({
        sql: `DELETE FROM ${t} WHERE ${t === 'students' ? 'id' : 'student_id'} = ${s}`, args: [id] })),
    ];
  } else return reply(false, 'Invalid type');
  const done = await db.batch(stmts, 'write');
  return reply(true, 'Data deleted', { count: done.reduce((n, r) => n + r.rowsAffected, 0) });
}

export const reads = { getParentLinks: parentLinks, portalRoster: roster, portalGetUsers: getUsers };

export const writes = {
  reviewParentLink: (env, db, user, d) => reviewLink(env, db, user, d),
  portalSaveStudent: (env, db, user, d) => saveStudent(db, user, d),
  portalMarkAttendance: markManual,
  portalSaveUser: saveUser,
  portalDeleteUser: (env, db, user, d) => removeUser(db, user, d.username),
  portalDeleteData: (env, db, user, d) => deleteData(db, user, d.type, d.id),
};
