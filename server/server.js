#!/usr/bin/env node
'use strict';

/*
 * Meeting Maker sync server
 * Requires Node.js >= 22.13 (built-in node:sqlite). No npm dependencies.
 *
 * Usage:
 *   node server.js
 *   node server.js --set-password <username> [--role admin|manager|user] [--name "Display Name"] [--password <pw>]
 *   node server.js --list-users
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const SERVER_VERSION = '1.0.0';
const SERVER_DIR = __dirname;
const CONFIG_PATH = path.join(SERVER_DIR, 'config.json');
const ADMIN_HTML_PATH = path.join(SERVER_DIR, 'admin.html');

const DEFAULT_CONFIG = {
  port: 8787,
  host: '0.0.0.0',
  dbFile: 'data/meeting.db',
  sessionDays: 30,
  maxBodyBytes: 32 * 1024 * 1024,
};

const ROLES = ['user', 'manager', 'admin'];
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('config.json: ' + err.message);
  }
  return Object.assign({}, DEFAULT_CONFIG, cfg);
}

function nowIso() {
  return new Date().toISOString();
}

function openDb(cfg) {
  const dbPath = path.resolve(SERVER_DIR, cfg.dbFile);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','manager','admin')),
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0,
      payload TEXT NOT NULL,
      device_name TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
  `);
  return db;
}

/* ---------------- password + session helpers ---------------- */

function makeSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function verifyPassword(password, salt, expectedHex) {
  const actual = Buffer.from(hashPassword(password, salt), 'hex');
  const expected = Buffer.from(String(expectedHex), 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSession(db, userId, sessionDays) {
  const token = crypto.randomBytes(32).toString('hex');
  const created = new Date();
  const expires = new Date(created.getTime() + sessionDays * 24 * 60 * 60 * 1000);
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(tokenHash(token), userId, created.toISOString(), expires.toISOString());
  return token;
}

function authenticate(req, db) {
  const header = req.headers['authorization'] || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return null;
  const th = tokenHash(match[1].trim());
  const row = db.prepare(`
    SELECT s.expires_at, u.id, u.username, u.display_name, u.role, u.disabled
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(th);
  if (!row) return null;
  if (row.disabled) return null;
  if (row.expires_at <= nowIso()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(th);
    return null;
  }
  return { tokenHash: th, id: row.id, username: row.username, displayName: row.display_name, role: row.role };
}

/* ---------------- http helpers ---------------- */

function sendJson(res, status, obj) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(raw);
}

function sendText(res, status, text, contentType) {
  const raw = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': (contentType || 'text/plain') + '; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(raw);
}

function readJson(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('TOO_LARGE'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('BAD_JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    disabled: Boolean(row.disabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* ---------------- route handlers ---------------- */

function makeApp(cfg, db) {
  const loginAttempts = new Map();
  const maxBody = cfg.maxBodyBytes;

  function checkLoginRate(ip, username) {
    const key = ip + '|' + String(username || '').toLowerCase();
    const now = Date.now();
    const entry = loginAttempts.get(key);
    if (!entry || entry.resetAt < now) {
      loginAttempts.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 });
      return true;
    }
    entry.count += 1;
    if (entry.count > 10) return false;
    return true;
  }

  function clearLoginRate(ip, username) {
    loginAttempts.delete(ip + '|' + String(username || '').toLowerCase());
  }

  function requireAuth(req, res) {
    const user = authenticate(req, db);
    if (!user) {
      sendJson(res, 401, { error: 'ورود لازم است یا نشست منقضی شده است.' });
      return null;
    }
    return user;
  }

  function requireRole(req, res, roles) {
    const user = requireAuth(req, res);
    if (!user) return null;
    if (!roles.includes(user.role)) {
      sendJson(res, 403, { error: 'دسترسی مجاز نیست.' });
      return null;
    }
    return user;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const ip = req.socket.remoteAddress || '';

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, name: 'meeting-desktop-server', version: SERVER_VERSION, time: nowIso() });
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/admin' || pathname === '/admin/')) {
      if (pathname === '/') {
        res.writeHead(302, { Location: '/admin' });
        return res.end();
      }
      try {
        return sendText(res, 200, fs.readFileSync(ADMIN_HTML_PATH, 'utf8'), 'text/html');
      } catch {
        return sendText(res, 500, 'admin.html not found');
      }
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (!checkLoginRate(ip, 'login')) {
        return sendJson(res, 429, { error: 'تلاش‌های ناموفق زیاد بود؛ چند دقیقه بعد دوباره امتحان کنید.' });
      }
      const body = await readJson(req, maxBody);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) {
        return sendJson(res, 400, { error: 'نام کاربری و رمز عبور لازم است.' });
      }
      const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
      if (!row || row.disabled || !verifyPassword(password, row.password_salt, row.password_hash)) {
        return sendJson(res, 401, { error: 'نام کاربری یا رمز عبور درست نیست.' });
      }
      clearLoginRate(ip, 'login');
      const token = createSession(db, row.id, cfg.sessionDays);
      return sendJson(res, 200, {
        token,
        user: { id: row.id, username: row.username, displayName: row.display_name, role: row.role },
      });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const user = requireAuth(req, res);
      if (!user) return;
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(user.tokenHash);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/me') {
      const user = requireAuth(req, res);
      if (!user) return;
      return sendJson(res, 200, { id: user.id, username: user.username, displayName: user.displayName, role: user.role });
    }

    if (method === 'POST' && pathname === '/api/me/password') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const current = String(body.currentPassword || '');
      const next = String(body.newPassword || '');
      if (next.length < 6) return sendJson(res, 400, { error: 'رمز جدید باید حداقل ۶ کاراکتر باشد.' });
      const row = db.prepare('SELECT password_hash, password_salt FROM users WHERE id = ?').get(user.id);
      if (!row || !verifyPassword(current, row.password_salt, row.password_hash)) {
        return sendJson(res, 400, { error: 'رمز فعلی درست نیست.' });
      }
      const salt = makeSalt();
      db.prepare('UPDATE users SET password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?')
        .run(hashPassword(next, salt), salt, nowIso(), user.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(user.id, user.tokenHash);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/workspace') {
      const user = requireAuth(req, res);
      if (!user) return;
      if (method === 'GET') {
        const row = db.prepare('SELECT revision, payload, device_name, updated_at FROM workspaces WHERE user_id = ?').get(user.id);
        if (!row) return sendJson(res, 200, { revision: 0, data: null, deviceName: '', updatedAt: null });
        return sendJson(res, 200, {
          revision: row.revision,
          data: JSON.parse(row.payload),
          deviceName: row.device_name,
          updatedAt: row.updated_at,
        });
      }
      if (method === 'PUT') {
        const body = await readJson(req, maxBody);
        const revision = body.revision;
        const data = body.data;
        const deviceName = String(body.deviceName || '').slice(0, 100);
        if (!Number.isInteger(revision) || revision < 0) {
          return sendJson(res, 400, { error: 'revision نامعتبر است.' });
        }
        if (!data || data.format !== 'resa-meeting-minutes' || !Array.isArray(data.meetings)) {
          return sendJson(res, 400, { error: 'ساختار داده نامعتبر است.' });
        }
        const row = db.prepare('SELECT revision FROM workspaces WHERE user_id = ?').get(user.id);
        const current = row ? row.revision : 0;
        if (current !== revision) {
          return sendJson(res, 409, { error: 'CONFLICT', revision: current });
        }
        const next = revision + 1;
        const updatedAt = nowIso();
        db.prepare(`
          INSERT INTO workspaces (user_id, revision, payload, device_name, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            revision = excluded.revision,
            payload = excluded.payload,
            device_name = excluded.device_name,
            updated_at = excluded.updated_at
        `).run(user.id, next, JSON.stringify(data), deviceName, updatedAt);
        return sendJson(res, 200, { revision: next, updatedAt });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    /* ---------------- admin / manager ---------------- */

    if (method === 'GET' && pathname === '/api/admin/users') {
      const user = requireRole(req, res, ['admin', 'manager']);
      if (!user) return;
      const rows = db.prepare(`
        SELECT u.*, w.revision AS ws_revision, w.updated_at AS ws_updated_at, w.device_name AS ws_device
        FROM users u LEFT JOIN workspaces w ON w.user_id = u.id
        ORDER BY u.id
      `).all();
      return sendJson(res, 200, {
        users: rows.map((r) => Object.assign(publicUser(r), {
          hasData: r.ws_revision != null,
          revision: r.ws_revision || 0,
          lastSync: r.ws_updated_at || null,
          deviceName: r.ws_device || '',
        })),
      });
    }

    if (method === 'POST' && pathname === '/api/admin/users') {
      const user = requireRole(req, res, ['admin']);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const username = String(body.username || '').trim();
      const displayName = String(body.displayName || '').trim().slice(0, 100);
      const role = ROLES.includes(body.role) ? body.role : 'user';
      const password = String(body.password || '');
      if (!USERNAME_RE.test(username)) {
        return sendJson(res, 400, { error: 'نام کاربری باید ۳ تا ۳۲ کاراکتر لاتین/عدد/._- باشد.' });
      }
      if (password.length < 6) return sendJson(res, 400, { error: 'رمز عبور باید حداقل ۶ کاراکتر باشد.' });
      const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (exists) return sendJson(res, 409, { error: 'این نام کاربری قبلاً ثبت شده است.' });
      const salt = makeSalt();
      const ts = nowIso();
      const info = db.prepare(`
        INSERT INTO users (username, display_name, role, password_hash, password_salt, disabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `).run(username, displayName || username, role, hashPassword(password, salt), salt, ts, ts);
      const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, { user: publicUser(created) });
    }

    const userMatch = /^\/api\/admin\/users\/(\d+)$/.exec(pathname);
    if (userMatch) {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      const targetId = Number(userMatch[1]);
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
      if (!target) return sendJson(res, 404, { error: 'کاربر پیدا نشد.' });

      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        if (typeof body.displayName === 'string') {
          updates.push('display_name = ?');
          params.push(body.displayName.trim().slice(0, 100));
        }
        if (body.role !== undefined) {
          if (!ROLES.includes(body.role)) return sendJson(res, 400, { error: 'نقش نامعتبر است.' });
          if (targetId === actor.id && body.role !== 'admin') {
            return sendJson(res, 400, { error: 'نمی‌توانید نقش مدیر را از خودتان بگیرید.' });
          }
          updates.push('role = ?');
          params.push(body.role);
        }
        if (body.disabled !== undefined) {
          if (targetId === actor.id && body.disabled) {
            return sendJson(res, 400, { error: 'نمی‌توانید حساب خودتان را غیرفعال کنید.' });
          }
          updates.push('disabled = ?');
          params.push(body.disabled ? 1 : 0);
          if (body.disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
        }
        if (body.password !== undefined) {
          const pw = String(body.password || '');
          if (pw.length < 6) return sendJson(res, 400, { error: 'رمز عبور باید حداقل ۶ کاراکتر باشد.' });
          const salt = makeSalt();
          updates.push('password_hash = ?', 'password_salt = ?');
          params.push(hashPassword(pw, salt), salt);
          db.prepare('DELETE FROM sessions WHERE user_id = ?').run(targetId);
        }
        if (!updates.length) return sendJson(res, 400, { error: 'چیزی برای تغییر ارسال نشد.' });
        updates.push('updated_at = ?');
        params.push(nowIso(), targetId);
        db.prepare('UPDATE users SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
        const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
        return sendJson(res, 200, { user: publicUser(updated) });
      }

      if (method === 'DELETE') {
        if (targetId === actor.id) return sendJson(res, 400, { error: 'نمی‌توانید حساب خودتان را حذف کنید.' });
        db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
        return sendJson(res, 200, { ok: true });
      }
    }

    if (method === 'GET' && pathname === '/api/admin/workspaces') {
      const user = requireRole(req, res, ['admin', 'manager']);
      if (!user) return;
      const rows = db.prepare(`
        SELECT u.id AS user_id, u.username, u.display_name, u.role, u.disabled,
               w.revision, w.payload, w.device_name, w.updated_at
        FROM users u JOIN workspaces w ON w.user_id = u.id
        ORDER BY u.id
      `).all();
      return sendJson(res, 200, {
        workspaces: rows.map((r) => ({
          userId: r.user_id,
          username: r.username,
          displayName: r.display_name,
          role: r.role,
          disabled: Boolean(r.disabled),
          revision: r.revision,
          deviceName: r.device_name,
          updatedAt: r.updated_at,
          data: JSON.parse(r.payload),
        })),
      });
    }

    return sendJson(res, 404, { error: 'Not found' });
  }

  return function listener(req, res) {
    Promise.resolve()
      .then(() => handle(req, res))
      .catch((err) => {
        const status = err && err.status ? err.status : 500;
        if (status >= 500) console.error(new Date().toISOString(), req.method, req.url, err);
        if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'خطای داخلی سرور' : err.message });
        else res.end();
      });
  };
}

/* ---------------- CLI ---------------- */

function readPasswordMasked(promptText) {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (c) => { data += c; });
      stdin.on('end', () => resolve(data.split(/\r?\n/)[0] || ''));
      return;
    }
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch) => {
      if (ch === '\u0003') { stdin.setRawMode(false); stdout.write('\n'); process.exit(130); }
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        stdout.write('\n');
        resolve(value);
        return;
      }
      if (ch === '\u007f' || ch === '\b') {
        if (value) { value = value.slice(0, -1); stdout.write('\b \b'); }
        return;
      }
      value += ch;
      stdout.write('*');
    };
    stdin.on('data', onData);
  });
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

async function runCli(args, cfg, db) {
  if (args.help) {
    console.log([
      'Meeting Maker sync server',
      '',
      '  node server.js                                   اجرای سرور',
      '  node server.js --set-password <user> [--role admin|manager|user] [--name "نام"] [--password <pw>]',
      '  node server.js --list-users',
      '  node server.js --backup <file.db>                  بکاپ امن دیتابیس (VACUUM INTO)',
      '  node server.js --port <n>                        اجرا روی پورت دیگر',
    ].join('\n'));
    return true;
  }

  if (args['list-users']) {
    const rows = db.prepare('SELECT id, username, display_name, role, disabled, updated_at FROM users ORDER BY id').all();
    if (!rows.length) console.log('هیچ کاربری ثبت نشده است.');
    for (const r of rows) {
      console.log(`${r.id}\t${r.username}\t${r.role}\t${r.disabled ? 'disabled' : 'active'}\t${r.display_name}\t${r.updated_at}`);
    }
    return true;
  }

  if (args.backup) {
    const target = path.resolve(String(args.backup));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) {
      console.error('فایل بکاپ از قبل وجود دارد: ' + target);
      process.exitCode = 1;
      return true;
    }
    db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'");
    console.log('بکاپ ساخته شد: ' + target);
    return true;
  }

  if (args['set-password']) {
    const username = String(args['set-password']);
    if (!USERNAME_RE.test(username)) {
      console.error('نام کاربری باید ۳ تا ۳۲ کاراکتر لاتین/عدد/._- باشد.');
      process.exitCode = 1;
      return true;
    }
    const role = args.role !== undefined ? String(args.role) : undefined;
    if (role !== undefined && !ROLES.includes(role)) {
      console.error('نقش باید یکی از user, manager, admin باشد.');
      process.exitCode = 1;
      return true;
    }
    const displayName = args.name !== undefined ? String(args.name).slice(0, 100) : undefined;
    let password = args.password !== undefined ? String(args.password) : '';
    if (!password) {
      password = await readPasswordMasked('رمز عبور برای ' + username + ': ');
      const again = await readPasswordMasked('تکرار رمز عبور: ');
      if (password !== again) {
        console.error('رمزها یکسان نیستند.');
        process.exitCode = 1;
        return true;
      }
    }
    if (password.length < 6) {
      console.error('رمز عبور باید حداقل ۶ کاراکتر باشد.');
      process.exitCode = 1;
      return true;
    }
    const existing = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    const salt = makeSalt();
    const ts = nowIso();
    if (existing) {
      db.prepare('UPDATE users SET password_hash = ?, password_salt = ?, role = ?, display_name = ?, updated_at = ? WHERE id = ?')
        .run(hashPassword(password, salt), salt, role || existing.role, displayName !== undefined ? displayName : existing.display_name, ts, existing.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(existing.id);
      console.log('رمز عبور کاربر ' + username + ' به‌روز شد (نقش: ' + (role || existing.role) + ').');
    } else {
      const finalRole = role || 'user';
      db.prepare(`
        INSERT INTO users (username, display_name, role, password_hash, password_salt, disabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `).run(username, displayName !== undefined ? displayName : username, finalRole, hashPassword(password, salt), salt, ts, ts);
      console.log('کاربر ' + username + ' با نقش ' + finalRole + ' ساخته شد.');
    }
    return true;
  }

  return false;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  if (args.port !== undefined) cfg.port = Number(args.port);
  const db = openDb(cfg);

  const handled = await runCli(args, cfg, db);
  if (handled) {
    db.close();
    return;
  }

  const server = http.createServer(makeApp(cfg, db));
  server.on('error', (err) => {
    console.error('سرور اجرا نشد: ' + err.message);
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    console.log('Meeting Maker sync server v' + SERVER_VERSION);
    console.log('Listening on http://' + cfg.host + ':' + cfg.port + '  (dashboard: /admin)');
    console.log('Database: ' + path.resolve(SERVER_DIR, cfg.dbFile));
    console.log('Press Ctrl+C to stop.');
  });

  const shutdown = () => {
    server.close(() => {
      try { db.close(); } catch { /* ignore */ }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
