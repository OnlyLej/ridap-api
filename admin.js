// Tech admin at /admin: settings, devices and portal admin users.
import { strongHash } from './portal.js';
import { setupMessenger, checkMessenger } from './bot.js';
const enc = new TextEncoder();
const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const now = () => Math.floor(Date.now() / 1000);
const reply = (success, message, data = {}, init) => Response.json({ success, message, ...data }, init);
const SETTINGS = { ALERTS_ENABLED: 'false', MAX_PENDING: '2', MAX_APPROVED: '5' };

async function sign(env, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode('session:' + env.ADMIN_PASSWORD), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}
// Signing out raises this number, which cancels every earlier session
async function generation(db) {
  const r = await db.execute(`SELECT value FROM settings WHERE key = 'session_gen'`);
  return r.rows[0]?.value ?? '0';
}
async function loggedIn(request, env, db) {
  const m = (request.headers.get('Cookie') || '').match(/(?:^|; )admin=(\d+)\.([0-9a-f]{64})/);
  if (!m || Number(m[1]) <= now()) return false;
  return (await sha(await sign(env, `${m[1]}.${await generation(db)}`))) === (await sha(m[2]));
}
const cookie = (value, age) => `admin=${value}; HttpOnly; Secure; SameSite=Strict; Path=/admin; Max-Age=${age}`;

async function login(request, env, db, body) {
  const id = 'login:' + (request.headers.get('CF-Connecting-IP') || 'local');
  const r = await db.execute({ sql: 'SELECT value FROM settings WHERE key = ?', args: [id] });
  let [count, since] = (r.rows[0]?.value || '0:0').split(':').map(Number);
  if (now() - since > 900) { count = 0; since = now(); }
  if (count >= 5) return reply(false, 'Too many attempts. Try again in 15 minutes.');

  const ok = (await sha(String(body.username))) === (await sha(env.ADMIN_USERNAME))
          && (await sha(String(body.password))) === (await sha(env.ADMIN_PASSWORD));
  if (!ok) {
    await db.execute({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args: [id, `${count + 1}:${since}`] });
    return reply(false, 'Invalid credentials');
  }
  await db.execute({ sql: 'DELETE FROM settings WHERE key = ?', args: [id] });
  const exp = now() + 3600;
  return reply(true, 'Signed in', {}, { headers: { 'Set-Cookie': cookie(`${exp}.${await sign(env, `${exp}.${await generation(db)}`)}`, 3600) } });
}

const newKey = () => hex(crypto.getRandomValues(new Uint8Array(32)));

// Adds columns missing from databases imported before the admin page existed
async function upgrade(db) {
  const r = await db.execute(`SELECT name FROM pragma_table_info('devices')`);
  const have = r.rows.map(c => c.name);
  if (!have.includes('active')) await db.execute('ALTER TABLE devices ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
  if (!have.includes('last_seen')) await db.execute('ALTER TABLE devices ADD COLUMN last_seen INTEGER');
}

async function api(env, db, body) {
  const name = String(body.name ?? '').trim();
  const id = Number(body.id);
  const validName = /^[\w -]{2,32}$/.test(name);

  switch (body.op) {
    case 'load': {
      await upgrade(db);
      const [devices, rows, admins] = await db.batch([
        `SELECT id, name, active, last_seen, key_hash NOT LIKE 'unset:%' AS has_key FROM devices ORDER BY name`,
        `SELECT key, value FROM settings WHERE key IN ('ALERTS_ENABLED','MAX_PENDING','MAX_APPROVED')`,
        `SELECT id, username, full_name FROM users WHERE role = 'admin' ORDER BY username`,
      ], 'read');
      const settings = { ...SETTINGS };
      rows.rows.forEach(r => { settings[r.key] = r.value; });
      return reply(true, '', { devices: devices.rows, settings, admins: admins.rows });
    }
    case 'saveSettings': {
      const limit = v => String(Math.min(20, Math.max(1, parseInt(v, 10) || 1)));
      const values = {
        ALERTS_ENABLED: body.ALERTS_ENABLED ? 'true' : 'false',
        MAX_PENDING: limit(body.MAX_PENDING),
        MAX_APPROVED: limit(body.MAX_APPROVED),
      };
      await db.batch(Object.entries(values).map(args => ({ sql: 'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', args })), 'write');
      return reply(true, 'Settings saved');
    }
    case 'addDevice': {
      if (!validName) return reply(false, 'Name: 2 to 32 letters, numbers, spaces, - or _');
      const key = newKey();
      const r = await db.execute({ sql: 'INSERT OR IGNORE INTO devices(name,key_hash) VALUES(?,?)', args: [name, await sha(key)] });
      return r.rowsAffected ? reply(true, 'Device added', { key }) : reply(false, 'That name already exists');
    }
    case 'renameDevice': {
      if (!validName) return reply(false, 'Invalid name');
      const r = await db.execute({ sql: 'UPDATE OR IGNORE devices SET name = ? WHERE id = ?', args: [name, id] });
      return r.rowsAffected ? reply(true, 'Renamed') : reply(false, 'Could not rename');
    }
    case 'newKey': {
      const key = newKey();
      const r = await db.execute({ sql: 'UPDATE devices SET key_hash = ? WHERE id = ?', args: [await sha(key), id] });
      return r.rowsAffected ? reply(true, 'New key made. The old one no longer works.', { key }) : reply(false, 'Device not found');
    }
    case 'setActive': {
      await db.execute({ sql: 'UPDATE devices SET active = ? WHERE id = ?', args: [body.active ? 1 : 0, id] });
      return reply(true, body.active ? 'Device enabled' : 'Device disabled');
    }
    case 'saveAdmin': {
      const username = String(body.username ?? '').trim(), password = String(body.password ?? '');
      const fullName = String(body.fullName ?? '').trim().slice(0, 128);
      if (!env.PASSWORD_PEPPER) return reply(false, 'Set PASSWORD_PEPPER first');
      if (!/^[a-zA-Z0-9._@-]{2,64}$/.test(username)) return reply(false, 'Username: 2 to 64 letters, numbers, . _ @ -');
      if (password.length < 8 || password.length > 256) return reply(false, 'Password: 8 to 256 characters');
      const found = (await db.execute({ sql: 'SELECT id, role FROM users WHERE username = ?', args: [username] })).rows[0];
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const hash = `${salt}:${await strongHash(env, password, salt)}`;
      const clearLock = { sql: 'DELETE FROM settings WHERE key >= ? AND key < ?', args: [`fail:${username}:`, `fail:${username};`] };
      if (found) {
        await db.batch([
          { sql: `UPDATE users SET pass_hash = ?, pass_scheme = 1, full_name = COALESCE(NULLIF(?, ''), full_name) WHERE id = ?`, args: [hash, fullName, found.id] },
          { sql: 'DELETE FROM sessions WHERE user_id = ?', args: [found.id] },
          clearLock,
        ], 'write');
        return reply(true, `Password reset for ${username} (${found.role})`);
      }
      await db.batch([
        { sql: `INSERT INTO users(username,pass_hash,pass_scheme,role,full_name) VALUES(?,?,1,'admin',?)`, args: [username, hash, fullName || username] },
        clearLock,
      ], 'write');
      return reply(true, 'Admin ' + username + ' created');
    }
    case 'deleteAdmin': {
      const [, r] = await db.batch([
        { sql: `DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE id = ? AND role = 'admin')`, args: [id] },
        { sql: `DELETE FROM users WHERE id = ? AND role = 'admin'`, args: [id] },
      ], 'write');
      return r.rowsAffected ? reply(true, 'Admin removed') : reply(false, 'Admin not found');
    }
    case 'botSetup': return reply(true, 'Messenger setup finished', { result: await setupMessenger(env) });
    case 'botCheck': return reply(true, 'Check finished', { result: await checkMessenger(env) });
    default: return reply(false, 'Invalid action');
  }
}

const PAGE = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RIDAP Tech Admin</title>
<style>
body{font-family:system-ui,sans-serif;background:#0a0c10;color:#e8eaf0;max-width:480px;margin:0 auto;padding:20px}
section{background:#12151c;border:1px solid #252a38;border-radius:12px;padding:16px;margin-bottom:14px}
h1{font-size:18px}h2{font-size:14px;margin-top:0}
label{display:block;font-size:12px;color:#9ca3af;margin:8px 0 4px}
input{box-sizing:border-box;width:100%;padding:9px;border-radius:8px;border:1px solid #252a38;background:#1a1e28;color:#e8eaf0}
input[type=checkbox]{width:auto}
button{margin:8px 6px 0 0;padding:8px 12px;border:0;border-radius:8px;background:#4f8ef7;color:#fff;font-weight:600;cursor:pointer}
.dev{border-top:1px solid #252a38;padding:10px 0;font-size:13px}
code{display:block;word-break:break-all;background:#1a1e28;padding:10px;border-radius:8px}
#msg{color:#f79c4f;font-size:13px;min-height:18px}
</style></head><body>
<h1>RIDAP Tech Admin</h1>
<p id="msg"></p>
<section id="login">
  <form id="loginForm">
    <label>Username</label><input id="user" autocapitalize="off" autocomplete="username">
    <label>Password</label><input id="pass" type="password" autocomplete="current-password">
    <button>Sign in</button>
  </form>
</section>
<div id="main" hidden>
  <section id="keyBox" hidden><h2>Device key (shown once)</h2><code id="key"></code><button id="hideKey">Done</button></section>
  <section><h2>Devices</h2><div id="devices"></div>
    <label>New device name</label><input id="newName" placeholder="ESP32-002">
    <button id="add">Add device</button>
  </section>
  <section><h2>Portal users</h2><p>Lists admins. Enter any existing username to reset it; a new username creates an admin.</p><div id="admins"></div>
    <label>Username</label><input id="aUser" autocapitalize="off" autocomplete="off">
    <label>Full name</label><input id="aName" autocomplete="off">
    <label>Password (8+ characters)</label><input id="aPass" type="password" autocomplete="new-password">
    <button id="saveAdmin">Reset password or create admin</button>
  </section>
  <section><h2>Messenger alerts</h2>
    <label><input type="checkbox" id="ALERTS_ENABLED"> Alerts enabled</label>
    <label>Max pending requests per parent</label><input id="MAX_PENDING" type="number" min="1" max="20">
    <label>Max approved children per parent</label><input id="MAX_APPROVED" type="number" min="1" max="20">
    <button id="save">Save settings</button>
    <button id="botCheck">Check Messenger</button><button id="botSetup">Set up Messenger</button>
    <pre id="botResult" style="white-space:pre-wrap;word-break:break-all;font-size:11px"></pre>
  </section>
  <button id="logout">Sign out</button>
</div>
<script>
const $ = id => document.getElementById(id);
async function call(path, data) {
  try {
    const res = await fetch('/admin/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data || {}) });
    const out = await res.json();
    $('msg').textContent = out.message || '';
    if (out.expired) show(false);
    return out;
  } catch (e) { $('msg').textContent = 'Network error'; return { success: false }; }
}
function show(signedIn) { $('login').hidden = signedIn; $('main').hidden = !signedIn; if (!signedIn) hideKey(); }
function hideKey() { $('key').textContent = ''; $('keyBox').hidden = true; }
function button(label, onClick) { const b = document.createElement('button'); b.textContent = label; b.onclick = onClick; return b; }
async function change(data) {
  const out = await call('api', data);
  if (!out.success) return false;
  if (out.key) { $('key').textContent = out.key; $('keyBox').hidden = false; scrollTo(0, 0); }
  await load(out.message);
  return true;
}
async function load(message) {
  const out = await call('api', { op: 'load' });
  if (!out.success) return show(false);
  show(true);
  $('msg').textContent = message || '';
  $('ALERTS_ENABLED').checked = out.settings.ALERTS_ENABLED === 'true';
  $('MAX_PENDING').value = out.settings.MAX_PENDING;
  $('MAX_APPROVED').value = out.settings.MAX_APPROVED;
  $('admins').replaceChildren(...out.admins.map(u => {
    const row = document.createElement('div'); row.className = 'dev';
    const text = document.createElement('div'); text.textContent = u.username + ' · ' + u.full_name;
    row.append(text,
      button('Edit', () => { $('aUser').value = u.username; $('aName').value = u.full_name; $('aPass').focus(); }),
      button('Remove', () => { if (confirm('Remove ' + u.username + '?')) change({ op: 'deleteAdmin', id: u.id }); }));
    return row;
  }));
  $('devices').replaceChildren(...out.devices.map(d => {
    const row = document.createElement('div'); row.className = 'dev';
    const seen = d.last_seen ? new Date(d.last_seen * 1000).toLocaleString() : 'never';
    const text = document.createElement('div');
    text.textContent = d.name + ' · ' + (!d.has_key ? 'no key' : d.active ? 'enabled' : 'disabled') + ' · last seen ' + seen;
    row.append(text,
      button('Rename', () => { const name = prompt('New name', d.name); if (name) change({ op: 'renameDevice', id: d.id, name }); }),
      button('New key', () => { if (confirm('Replace the key for ' + d.name + '?')) change({ op: 'newKey', id: d.id }); }),
      button(d.active ? 'Disable' : 'Enable', () => change({ op: 'setActive', id: d.id, active: !d.active })));
    return row;
  }));
}
$('loginForm').onsubmit = async e => { e.preventDefault(); const out = await call('login', { username: $('user').value, password: $('pass').value }); $('pass').value = ''; if (out.success) load(); };
$('add').onclick = async () => { if (await change({ op: 'addDevice', name: $('newName').value })) $('newName').value = ''; };
$('save').onclick = () => change({ op: 'saveSettings', ALERTS_ENABLED: $('ALERTS_ENABLED').checked, MAX_PENDING: $('MAX_PENDING').value, MAX_APPROVED: $('MAX_APPROVED').value });
$('saveAdmin').onclick = async () => {
  if (await change({ op: 'saveAdmin', username: $('aUser').value, fullName: $('aName').value, password: $('aPass').value })) {
    $('aUser').value = $('aName').value = $('aPass').value = '';
  }
};
async function bot(op) {
  const out = await call('api', { op });
  $('botResult').textContent = out.result ? JSON.stringify(out.result, null, 1) : '';
}
$('botCheck').onclick = () => bot('botCheck');
$('botSetup').onclick = () => { if (confirm('Change the menu and templates on your Facebook Page?')) bot('botSetup'); };
$('hideKey').onclick = hideKey;
$('logout').onclick = async () => { await call('logout'); show(false); };
load();
</script></body></html>`;

export async function admin(request, env, db) {
  const url = new URL(request.url);
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 12) {
    return new Response('Set ADMIN_USERNAME and an ADMIN_PASSWORD of 12+ characters.', { status: 503 });
  }
  if (request.method === 'GET' && url.pathname === '/admin') {
    return new Response(PAGE, { headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
    } });
  }
  if (request.method !== 'POST' || request.headers.get('Origin') !== url.origin) return reply(false, 'Not allowed', {}, { status: 403 });
  const body = await request.json();
  if (url.pathname === '/admin/login') return login(request, env, db, body);
  if (!await loggedIn(request, env, db)) return reply(false, '', { expired: true });
  if (url.pathname === '/admin/logout') {
    await db.execute(`INSERT INTO settings(key,value) VALUES('session_gen','1')
      ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`);
    return reply(true, 'Signed out', {}, { headers: { 'Set-Cookie': cookie('', 0) } });
  }
  return api(env, db, body);
}
