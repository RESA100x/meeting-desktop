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
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const SERVER_DIR = __dirname;
const CONFIG_PATH = path.join(SERVER_DIR, 'config.json');
const ADMIN_HTML_PATH = path.join(SERVER_DIR, 'admin.html');
const VERSION_PATH = path.join(SERVER_DIR, 'VERSION');
const PEOPLE_SEED_PATH = path.join(SERVER_DIR, 'people.seed.json');
const UPDATES_DIR = path.join(SERVER_DIR, 'updates');
const LAST_UPDATE_PATH = path.join(UPDATES_DIR, 'last-update.json');

/* Source of server updates (GitHub). Desktop releases live in the same repo. */
const UPDATE_OWNER = 'RESA100x';
const UPDATE_REPO = 'meeting-desktop';
const UPDATE_BRANCH = 'main';

function readServerVersion() {
  try {
    const raw = fs.readFileSync(VERSION_PATH, 'utf8').trim().split(/\s+/)[0];
    if (/^v?\d+\.\d+\.\d+/.test(raw)) return raw.replace(/^v/, '');
  } catch { /* fall through */ }
  return '1.2.0';
}

const SERVER_VERSION = readServerVersion();

const DEFAULT_CONFIG = {
  port: 8787,
  host: '0.0.0.0',
  dbFile: 'data/meeting.db',
  sessionDays: 30,
  maxBodyBytes: 32 * 1024 * 1024,
  /* امنیت: TLS (HTTPS) روی همین پورت. برای استفاده از بیرون شبکه باید فعال باشد. */
  tls: {
    enabled: true,
    certFile: '',
    keyFile: '',
    autoGenerate: true,
    names: [],
    commonName: 'Rezvan Server',
    org: 'Rezvan',
    days: 3650,
  },
  /* پنل وب مدیریت روی /admin؛ برای سرورِ در معرض اینترنت می‌توانید خاموشش کنید. */
  adminPanel: true,
  passwordMinLength: 8,
  loginRateMax: 10,
  loginRateIpMax: 60,
  loginRateWindowMs: 5 * 60 * 1000,
  loginRateIpWindowMs: 10 * 60 * 1000,
};

/* secretary = «دبیر جلسه»: کاربر عادی است که اجازهٔ ثبت/مدیریت صورت‌جلسه دارد.
   pr = «روابط عمومی»: اجازهٔ مدیریت ماژول اخبار و بنرهای مناسبتی را دارد. */
const ROLES = ['user', 'secretary', 'pr', 'manager', 'admin'];
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;

function loadConfig() {
  let cfg = {};
  try {
    cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('config.json: ' + err.message);
  }
  const merged = Object.assign({}, DEFAULT_CONFIG, cfg);
  merged.tls = Object.assign({}, DEFAULT_CONFIG.tls, (cfg && cfg.tls) || {});
  if (!Array.isArray(merged.tls.names)) merged.tls.names = merged.tls.names ? [String(merged.tls.names)] : [];
  return merged;
}

function nowIso() {
  return new Date().toISOString();
}

function safeDecodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/* تاریخ شمسی امروز به شکل YYYY/MM/DD (برای ثبت در تاریخچهٔ اقدامات). */
function todayJalaliStr(date) {
  const d = date instanceof Date ? date : new Date();
  const gy = d.getFullYear(), gm = d.getMonth() + 1, gd = d.getDate();
  const gdm = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  let jy = gy <= 1600 ? 0 : 979;
  const gy2 = gy <= 1600 ? gy - 621 : gy - 1600;
  let days = (365 * gy2) + Math.floor((gy2 + 3) / 4) - Math.floor((gy2 + 99) / 100)
    + Math.floor((gy2 + 399) / 400) - 80 + gd + gdm[gm - 1];
  jy += 33 * Math.floor(days / 12053);
  days %= 12053;
  jy += 4 * Math.floor(days / 1461);
  days %= 1461;
  if (days > 365) {
    jy += Math.floor((days - 1) / 365);
    days = (days - 1) % 365;
  }
  let jm, jd;
  if (days < 186) {
    jm = 1 + Math.floor(days / 31);
    jd = 1 + (days % 31);
  } else {
    jm = 7 + Math.floor((days - 186) / 30);
    jd = 1 + ((days - 186) % 30);
  }
  const pad = (n) => (n < 10 ? '0' + n : String(n));
  return jy + '/' + pad(jm) + '/' + pad(jd);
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
      role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','secretary','pr','manager','admin')),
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
    CREATE TABLE IF NOT EXISTS people (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT '',
      org TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'internal' CHECK(kind IN ('internal','external')),
      aliases TEXT NOT NULL DEFAULT '[]',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS people_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      full_name TEXT NOT NULL,
      position TEXT NOT NULL DEFAULT '',
      org TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'internal' CHECK(kind IN ('internal','external')),
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      person_id INTEGER,
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewed_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_people_requests_status ON people_requests(status);
    CREATE TABLE IF NOT EXISTS units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      head_person_id INTEGER,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS unit_positions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      unit_id INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_unit_positions_unit ON unit_positions(unit_id);
    /* یک فرد می‌تواند چند پست داشته باشد (مثلاً دبیر جلسات هیئت‌مدیره و رئیس دفتر
       مدیرعامل). ستون قدیمی people.position_id فقط «پست اصلی» را نگه می‌دارد و
       این جدول همهٔ پست‌های هر فرد را ثبت می‌کند. */
    CREATE TABLE IF NOT EXISTS person_positions (
      person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
      position_id INTEGER NOT NULL REFERENCES unit_positions(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (person_id, position_id)
    );
    CREATE INDEX IF NOT EXISTS idx_person_positions_person ON person_positions(person_id);
    CREATE INDEX IF NOT EXISTS idx_person_positions_position ON person_positions(position_id);
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS phonebook (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      org TEXT NOT NULL DEFAULT '',
      position TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'internal' CHECK(kind IN ('internal','external')),
      email TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      tags TEXT NOT NULL DEFAULT '[]',
      created_by INTEGER,
      updated_by INTEGER,
      created_by_name TEXT NOT NULL DEFAULT '',
      updated_by_name TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS phonebook_numbers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id INTEGER NOT NULL REFERENCES phonebook(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT '',
      number TEXT NOT NULL,
      normalized TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_phonebook_numbers_norm ON phonebook_numbers(normalized);
    CREATE INDEX IF NOT EXISTS idx_phonebook_numbers_entry ON phonebook_numbers(entry_id);
    /* بازخورد کاربران: گزارش خطا و پیشنهاد توسعه (برای دورهٔ استفادهٔ آزمایشی) */
    CREATE TABLE IF NOT EXISTS feedback (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      username TEXT NOT NULL DEFAULT '',
      display_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'suggestion' CHECK(kind IN ('error','suggestion')),
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      context TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','reviewed','done')),
      admin_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status);
    CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at);
    /* پیوست فایل‌های جلسه (دستور کار / مصوبه / اقدام / سطح جلسه) — فایل روی دیسک سرور
       در پوشهٔ data/attachments ذخیره و مسیر آن در همین جدول ثبت می‌شود. */
    CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      meeting_id TEXT NOT NULL DEFAULT '',
      target_kind TEXT NOT NULL DEFAULT 'meeting',
      target_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '',
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      size INTEGER NOT NULL DEFAULT 0,
      rel_path TEXT NOT NULL DEFAULT '',
      uploaded_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_user ON attachments(user_id);
    CREATE INDEX IF NOT EXISTS idx_attachments_meeting ON attachments(meeting_id);
    /* ارجاع مصوبه به فرد دیگر (کارتابل): هر ارجاع یک «تسک» است که به مصوبهٔ
       داخل ورک‌اسپیس دبیر اشاره می‌کند؛ اقدام‌های ارسالی فرد در task_actions
       ثبت و پس از تأیید دبیر، در تاریخچهٔ همان مصوبه اعمال می‌شوند. */
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      workspace_user_id INTEGER NOT NULL,
      meeting_id TEXT NOT NULL,
      resolution_id TEXT NOT NULL,
      resolution_title TEXT NOT NULL DEFAULT '',
      meeting_title TEXT NOT NULL DEFAULT '',
      meeting_date TEXT NOT NULL DEFAULT '',
      assigned_to_user_id INTEGER,
      assignee_name TEXT NOT NULL DEFAULT '',
      created_by_user_id INTEGER NOT NULL,
      creator_name TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      due TEXT NOT NULL DEFAULT '',
      progress_from INTEGER NOT NULL DEFAULT 0,
      progress_to INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL DEFAULT 'open',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assigned_to_user_id);
    CREATE INDEX IF NOT EXISTS idx_tasks_workspace ON tasks(workspace_user_id);
    CREATE TABLE IF NOT EXISTS task_actions (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      actor_user_id INTEGER,
      actor_name TEXT NOT NULL DEFAULT '',
      date TEXT NOT NULL DEFAULT '',
      progress INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      attachments TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'pending',
      review_note TEXT NOT NULL DEFAULT '',
      reviewed_by_user_id INTEGER,
      reviewed_by_name TEXT NOT NULL DEFAULT '',
      reviewed_at TEXT,
      applied_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_actions_task ON task_actions(task_id);
    /* ارجاع‌هایی که مدیر/دبیر حذف یا لغو کرده تا هم‌گام‌سازی دوباره آن‌ها را نسازد. */
    CREATE TABLE IF NOT EXISTS task_suppressions (
      workspace_user_id INTEGER NOT NULL,
      resolution_id TEXT NOT NULL,
      assigned_to_user_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (workspace_user_id, resolution_id, assigned_to_user_id)
    );
    /* درخواست ساخت حساب کاربری برای فردی که در چارت است ولی حساب ندارد */
    CREATE TABLE IF NOT EXISTS account_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person_id INTEGER,
      person_name TEXT NOT NULL DEFAULT '',
      requested_by INTEGER,
      requested_by_name TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      reviewed_at TEXT,
      reviewed_by INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_account_requests_status ON account_requests(status);
    /* اخبار و رویدادها و بنرهای مناسبتی — برای اسلایدر صفحهٔ ورود و ماژول اخبار.
       kind: news = خبر/رویداد، banner = بنر مناسبتی. بازهٔ نمایش (starts_at/ends_at) تاریخ جلالی 'YYYY/MM/DD' است. */
    CREATE TABLE IF NOT EXISTS news (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      image TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'news',
      active INTEGER NOT NULL DEFAULT 1,
      pinned INTEGER NOT NULL DEFAULT 0,
      starts_at TEXT NOT NULL DEFAULT '',
      ends_at TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureColumn(db, 'people', 'unit_id', 'unit_id INTEGER');
  ensureColumn(db, 'people', 'position_id', 'position_id INTEGER');
  ensureColumn(db, 'people', 'user_id', 'user_id INTEGER');
  ensureColumn(db, 'units', 'parent_id', 'parent_id INTEGER');
  ensureColumn(db, 'phonebook', 'birth_date', "birth_date TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'phonebook', 'dates', "dates TEXT NOT NULL DEFAULT '[]'");
  ensureColumn(db, 'tasks', 'source', "source TEXT NOT NULL DEFAULT 'referral'");
  ensureColumn(db, 'tasks', 'parent_task_id', 'parent_task_id TEXT');
  migrateUsersRoleCheck(db);
  /* مهاجرت یک‌باره: پست‌های تکی قدیمی به جدول چندپستی منتقل می‌شوند. */
  try {
    const ts = nowIso();
    db.prepare(`
      INSERT OR IGNORE INTO person_positions (person_id, position_id, created_at)
      SELECT p.id, p.position_id, ? FROM people p
      LEFT JOIN unit_positions up ON up.id = p.position_id
      WHERE p.position_id IS NOT NULL AND up.id IS NOT NULL
    `).run(ts);
  } catch {
    /* ignore */
  }
  seedPeople(db);
  return db;
}

/* هم‌راستایی ارجاع‌ها با صورت‌جلسه‌ها: برای هر ورک‌اسپیس مجموعهٔ کلیدهای
   «meeting_id|resolution_id» مصوبه‌های موجود ساخته می‌شود. ارجاعی که مصوبه‌اش دیگر
   در صورت‌جلسهٔ همان کاربر نیست «یتیم» است و نباید در کارتابل، فهرست مدیریت یا آمار بماند. */
function aliveResolutionKeysByWorkspace(db) {
  const map = new Map();
  db.prepare('SELECT user_id, payload FROM workspaces').all().forEach((w) => {
    const set = new Set();
    try {
      const data = JSON.parse(w.payload || '{}');
      for (const m of (data.meetings || [])) {
        for (const r of ((m && m.resolutions) || [])) {
          if (r && r.id) set.add(m.id + '|' + r.id);
        }
      }
    } catch { /* ignore */ }
    map.set(w.user_id, set);
  });
  return map;
}

function taskIsAlive(aliveMap, task) {
  const set = aliveMap.get(task.workspace_user_id);
  return !!set && set.has(task.meeting_id + '|' + task.resolution_id);
}

/* پاک‌سازی ارجاع‌های یتیم در زمان راه‌اندازی سرور تا داده‌های قدیمی (حذف‌شده‌های قبلی)
   هم با صورت‌جلسه‌ها هم‌راستا شوند و در هیچ فهرست یا آماری نیایند. */
function pruneOrphanTasks(db) {
  let removed = 0;
  try {
    const aliveMap = aliveResolutionKeysByWorkspace(db);
    const rows = db.prepare('SELECT id, workspace_user_id, meeting_id, resolution_id FROM tasks').all();
    for (const t of rows) {
      if (taskIsAlive(aliveMap, t)) continue;
      db.prepare('DELETE FROM task_actions WHERE task_id = ?').run(t.id);
      db.prepare('DELETE FROM tasks WHERE id = ?').run(t.id);
      removed++;
    }
  } catch (e) {
    console.error('pruneOrphanTasks', e);
  }
  if (removed) console.log('[cleanup] ' + removed + ' ارجاع یتیم (مصوبهٔ حذف‌شده) پاک شد.');
  return removed;
}

function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare('PRAGMA table_info(' + table + ')').all().map((c) => c.name);
  if (!cols.includes(column)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl);
}

/* مهاجرت یک‌باره: محدودیت CHECK ستون role در جدول users باید نقش‌های «secretary» (دبیر جلسه)
   و «pr» (روابط عمومی) را هم بپذیرد. SQLite امکان تغییر CHECK را نمی‌دهد، پس جدول بازسازی می‌شود؛
   کلیدهای خارجی موقتاً خاموش می‌شوند تا داده‌های وابسته (sessions/workspaces) پاک نشوند. */
function migrateUsersRoleCheck(db) {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
    if (!row || !row.sql || (row.sql.includes("'secretary'") && row.sql.includes("'pr'"))) return;
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    try {
      db.exec(`
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT NOT NULL UNIQUE COLLATE NOCASE,
          display_name TEXT NOT NULL DEFAULT '',
          role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','secretary','pr','manager','admin')),
          password_hash TEXT NOT NULL,
          password_salt TEXT NOT NULL,
          disabled INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
      db.exec(`
        INSERT INTO users_new (id, username, display_name, role, password_hash, password_salt, disabled, created_at, updated_at)
        SELECT id, username, display_name, role, password_hash, password_salt, disabled, created_at, updated_at FROM users;
      `);
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users_new RENAME TO users');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    } finally {
      db.exec('PRAGMA foreign_keys = ON');
    }
    console.log('[migrate] جدول users برای نقش «دبیر جلسه» بازسازی شد.');
  } catch (e) {
    console.error('migrateUsersRoleCheck', e);
  }
}

/* ---------------- سطح دسترسی ماژول‌ها (سیاست ذخیره‌شده روی سرور) ---------------- */
const MODULE_ACCESS_KEY = 'module_access';
const MODULE_ACCESS_VERSION_KEY = 'module_access_v';
const MODULE_ACCESS_VERSION = '2';
const ROLE_VALUES = ['user', 'secretary', 'pr', 'manager', 'admin'];
/* پیش‌فرض‌ها همان چیزی است که در رجیستری برنامه هم هست؛ مدیر سیستم می‌تواند آن‌ها را ویرایش کند. */
const MODULE_DEFAULTS = {
  /* جلسه‌ساز فقط برای مدیر سیستم، مدیرعامل و «دبیر جلسه» باز است؛ کاربران عادی فقط
     در صورت افزوده‌شدن نامشان به فهرست حساب‌های مجاز به آن دسترسی پیدا می‌کنند. */
  meeting: { title: 'جلسه‌ساز', roles: ['admin', 'manager', 'secretary'] },
  inbox: { title: 'کارتابل', roles: ['admin', 'manager', 'user', 'secretary', 'pr'] },
  phonebook: { title: 'دفتر تلفن', roles: ['admin', 'manager', 'user', 'secretary', 'pr'] },
  tools: { title: 'ابزارها', roles: ['admin', 'manager', 'user', 'secretary', 'pr'] },
  hr: { title: 'منابع انسانی', roles: ['admin', 'manager'] },
  settings: { title: 'تنظیمات', roles: ['admin', 'user', 'secretary', 'pr'] },
  news: { title: 'اخبار و روابط عمومی', roles: ['admin', 'manager', 'pr'] },
  manage: { title: 'مدیریت و جمع‌بندی', roles: ['admin'], locked: true },
};

function readSetting(db, key) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function writeSetting(db, key, value) {
  db.prepare(`
    INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, nowIso());
}

/* ---------------- پروفایل سازمان (نام و لوگوی شرکت) ----------------
   فقط مدیر سیستم آن را تعیین می‌کند و برای همهٔ کاربران یکسان است تا هر کس
   برای خودش لوگو/نام شرکت عوض نکند. */
const ORG_PROFILE_KEY = 'org_profile';
function readOrgProfile(db) {
  const stored = readSetting(db, ORG_PROFILE_KEY);
  let p = null;
  if (stored) { try { p = JSON.parse(stored); } catch { p = null; } }
  const obj = (p && typeof p === 'object') ? p : {};
  return {
    configured: !!stored,
    companyTitle: typeof obj.companyTitle === 'string' ? obj.companyTitle.slice(0, 200) : '',
    companyLogo: typeof obj.companyLogo === 'string' ? obj.companyLogo : '',
  };
}

/* ---------------- اخبار و روابط عمومی ----------------
   اخبار/رویدادها و بنرهای مناسبتی روی سرور ذخیره می‌شوند. صفحهٔ ورود (بدون ورود)
   فقط موارد فعال را می‌بیند؛ مدیریت آن‌ها در ماژول «اخبار و روابط عمومی» است. */
function newsRowToJson(row) {
  return {
    id: row.id,
    title: row.title || '',
    body: row.body || '',
    image: row.image || '',
    kind: row.kind === 'banner' ? 'banner' : 'news',
    active: !!row.active,
    pinned: !!row.pinned,
    startsAt: row.starts_at || '',
    endsAt: row.ends_at || '',
    createdBy: row.created_by || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function normalizeNewsInput(body, prev) {
  const src = body && typeof body === 'object' ? body : {};
  const base = prev || {};
  const pick = (key, fallback) => (src[key] !== undefined ? src[key] : fallback);
  const title = String(pick('title', base.title || '') || '').trim().slice(0, 200);
  const bodyText = String(pick('body', base.body || '') || '').trim().slice(0, 5000);
  let image = String(pick('image', base.image || '') || '').trim();
  if (image.length > 900000) image = '';
  const kind = String(pick('kind', base.kind || 'news') || 'news') === 'banner' ? 'banner' : 'news';
  const active = pick('active', base.active !== undefined ? base.active : true) ? 1 : 0;
  const pinned = pick('pinned', base.pinned !== undefined ? base.pinned : false) ? 1 : 0;
  const startsAt = String(pick('startsAt', base.startsAt || '') || '').trim().slice(0, 20);
  const endsAt = String(pick('endsAt', base.endsAt || '') || '').trim().slice(0, 20);
  return { title, body: bodyText, image, kind, active, pinned, startsAt, endsAt };
}

/* ورودی دلخواه را به یک سیاست کامل و امن تبدیل می‌کند. */
function normalizeModulePolicy(input) {
  const src = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const id of Object.keys(MODULE_DEFAULTS)) {
    const def = MODULE_DEFAULTS[id];
    const raw = src[id] && typeof src[id] === 'object' ? src[id] : {};
    const wanted = Array.isArray(raw.roles)
      ? raw.roles.map((r) => String(r || '').toLowerCase())
      : def.roles.slice();
    let roles = ROLE_VALUES.filter((r) => wanted.includes(r));
    const users = Array.isArray(raw.users)
      ? raw.users
          .map((u) => String(u || '').trim().toLowerCase())
          .filter((u) => u && u.length <= 64)
          .slice(0, 300)
      : [];
    /* مدیر سیستم نباید دسترسی خودش را از دست بدهد؛ ماژول مدیریت هم فقط برای اوست. */
    if (!roles.includes('admin')) roles.push('admin');
    if (def.locked) roles = ['admin'];
    out[id] = { title: def.title, locked: Boolean(def.locked), roles, users };
  }
  return out;
}

function readModulePolicy(db) {
  const stored = readSetting(db, MODULE_ACCESS_KEY);
  let parsed = null;
  if (stored) {
    try {
      parsed = JSON.parse(stored);
    } catch {
      parsed = null;
    }
  }
  /* مهاجرت یک‌باره (نسخهٔ ۲): در نسخه‌های قبلی «جلسه‌ساز» برای همهٔ کاربران عادی اجباری بود.
     از این نسخه دسترسی جلسه‌ساز بر اساس نقش «دبیر جلسه» و فهرست حساب‌های مجاز تعیین می‌شود. */
  if (parsed && typeof parsed === 'object' && readSetting(db, MODULE_ACCESS_VERSION_KEY) !== MODULE_ACCESS_VERSION) {
    if (parsed.meeting && Array.isArray(parsed.meeting.roles)) {
      const kept = parsed.meeting.roles
        .map((r) => String(r || '').toLowerCase())
        .filter((r) => r && r !== 'user');
      if (!kept.includes('secretary')) kept.push('secretary');
      parsed.meeting.roles = kept;
    }
    try {
      writeSetting(db, MODULE_ACCESS_KEY, JSON.stringify(parsed));
      writeSetting(db, MODULE_ACCESS_VERSION_KEY, MODULE_ACCESS_VERSION);
    } catch { /* ignore */ }
  }
  return normalizeModulePolicy(parsed);
}

function userCanModule(user, policy, id) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const entry = policy[id];
  if (!entry) return false;
  if (entry.roles.includes(user.role)) return true;
  return entry.users.includes(String(user.username || '').toLowerCase());
}

function normalizeName(value) {
  return String(value || '')
    .replace(/\u200c/g, '')
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ة/g, 'ه')
    .replace(/\u0640/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function seedPeople(db) {
  try {
    const count = db.prepare('SELECT COUNT(*) AS n FROM people').get().n;
    if (count > 0) return;
    const seed = JSON.parse(fs.readFileSync(PEOPLE_SEED_PATH, 'utf8'));
    if (!Array.isArray(seed) || !seed.length) return;
    const ts = nowIso();
    const stmt = db.prepare(`
      INSERT INTO people (full_name, position, org, kind, aliases, active, created_at, updated_at)
      VALUES (?, ?, ?, ?, '[]', 1, ?, ?)
    `);
    for (const p of seed) {
      const fullName = String(p.fullName || '').trim();
      if (!fullName) continue;
      stmt.run(fullName, String(p.position || '').trim(), String(p.org || '').trim(),
        p.kind === 'external' ? 'external' : 'internal', ts, ts);
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('people seed: ' + err.message);
  }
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

/* ---------------- TLS (HTTPS) ----------------
   بدون وابستگی npm: اگر cert/key داده نشده باشد یک گواهی self-signed می‌سازیم
   و «اثر انگشت» آن را چاپ می‌کنیم تا در برنامهٔ کلاینت پین شود. */

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) { bytes.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function derNode(tag, body) {
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}
function derSeq(...parts) { return derNode(0x30, Buffer.concat(parts)); }
function derSet(...parts) { return derNode(0x31, Buffer.concat(parts)); }
function derNull() { return Buffer.from([0x05, 0x00]); }
function derBool(v) { return Buffer.concat([Buffer.from([0x01, 0x01]), Buffer.from([v ? 0xff : 0x00])]); }
function derBitString(buf, unused) {
  return derNode(0x03, Buffer.concat([Buffer.from([unused || 0]), buf]));
}
function derOctet(body) { return derNode(0x04, body); }
function derUtf8(text) { return derNode(0x0c, Buffer.from(String(text), 'utf8')); }
function derExplicit(num, body) { return derNode(0xa0 + num, body); }
function derInt(value) {
  let b = Buffer.isBuffer(value) ? value : Buffer.from([value]);
  let start = 0;
  while (start < b.length - 1 && b[start] === 0 && (b[start + 1] & 0x80) === 0) start += 1;
  b = b.subarray(start);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derNode(0x02, b);
}
function derOid(oid) {
  const parts = String(oid).split('.').map(Number);
  const body = [40 * parts[0] + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    const bytes = [];
    let v = parts[i];
    do { bytes.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v > 0);
    for (let j = 0; j < bytes.length - 1; j += 1) bytes[j] |= 0x80;
    body.push(...bytes);
  }
  return derNode(0x06, Buffer.from(body));
}
function derUtcTime(date) {
  const p = (n) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  const text =
    p(year % 100) + p(date.getUTCMonth() + 1) + p(date.getUTCDate()) +
    p(date.getUTCHours()) + p(date.getUTCMinutes()) + p(date.getUTCSeconds()) + 'Z';
  return derNode(0x17, Buffer.from(text, 'ascii'));
}
function derExtension(oid, critical, valueDer) {
  const parts = [derOid(oid)];
  if (critical) parts.push(derBool(true));
  parts.push(derOctet(valueDer));
  return derSeq(...parts);
}
function toPem(label, derBuffer) {
  const base64 = Buffer.from(derBuffer).toString('base64');
  const lines = [];
  for (let i = 0; i < base64.length; i += 64) lines.push(base64.slice(i, i + 64));
  return '-----BEGIN ' + label + '-----\n' + lines.join('\n') + '\n-----END ' + label + '-----\n';
}
function isIPv4(text) { return /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(text)); }
function generalNames(names) {
  const items = [];
  names.forEach((name) => {
    if (isIPv4(name)) {
      const n = String(name).split('.').map((x) => Number(x) & 0xff);
      items.push(derNode(0x87, Buffer.from(n)));
    } else {
      items.push(derNode(0x82, Buffer.from(String(name), 'ascii')));
    }
  });
  return derSeq(...items);
}

/* گواهی self-signed با RSA-2048 و sha256WithRSAEncryption، مشابه `openssl req -x509 -newkey rsa:2048`. */
function createSelfSignedCert(options) {
  const opts = options || {};
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const algId = derSeq(derOid('1.2.840.113549.1.1.11'), derNull());
  const commonName = opts.commonName || 'Rezvan Server';
  const org = opts.org || 'Rezvan';
  const subject = derSeq(derSet(
    derSeq(derOid('2.5.4.10'), derUtf8(org)),
    derSeq(derOid('2.5.4.3'), derUtf8(commonName)),
  ));
  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const days = Number(opts.days) > 0 ? Number(opts.days) : 3650;
  const notAfter = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
  if (notAfter.getUTCFullYear() > 2049) notAfter.setUTCFullYear(2049);

  const extensions = [
    derExtension('2.5.29.19', true, derSeq(derBool(true), derInt(Buffer.from([0])))),
    derExtension('2.5.29.15', true, derBitString(Buffer.from([0xa4]), 2)),
    derExtension('2.5.29.37', false, derSeq(derOid('1.3.6.1.5.5.7.3.1'))),
  ];
  const altNames = (opts.names || []).filter(Boolean);
  if (altNames.length) extensions.push(derExtension('2.5.29.17', false, generalNames(altNames)));

  const tbs = derSeq(
    derExplicit(0, derInt(Buffer.from([2]))),
    derInt(crypto.randomBytes(8)),
    algId,
    subject,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    subject,
    spki,
    derExplicit(3, derSeq(...extensions)),
  );
  const signature = crypto.sign('sha256', tbs, privateKey);
  const cert = derSeq(tbs, algId, derBitString(signature, 0));
  return {
    certPem: toPem('CERTIFICATE', cert),
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}
function certFingerprint(certPem) {
  return new crypto.X509Certificate(certPem).fingerprint256;
}
function localIPv4Addresses() {
  const list = [];
  const ifaces = os.networkInterfaces();
  Object.keys(ifaces).forEach((name) => {
    (ifaces[name] || []).forEach((addr) => {
      if (addr.family === 'IPv4' && !addr.internal) list.push(addr.address);
    });
  });
  return list;
}

/* خواندن/ساخت گواهی سرور؛ اگر فایل‌ها نبودند و autoGenerate روشن باشد ساخته می‌شوند. */
function ensureTlsMaterial(cfg, serverDir) {
  const tls = cfg.tls || {};
  if (!tls.enabled) return null;
  const certFile = tls.certFile
    ? path.resolve(serverDir, tls.certFile)
    : path.join(serverDir, 'data', 'tls', 'server-cert.pem');
  const keyFile = tls.keyFile
    ? path.resolve(serverDir, tls.keyFile)
    : path.join(serverDir, 'data', 'tls', 'server-key.pem');
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    const cert = fs.readFileSync(certFile, 'utf8');
    const key = fs.readFileSync(keyFile, 'utf8');
    return { cert, key, fingerprint: certFingerprint(cert), certFile, keyFile, generated: false };
  }
  if (tls.certFile || tls.keyFile) {
    throw new Error('فایل گواهی/کلید پیدا نشد: ' + certFile + ' / ' + keyFile);
  }
  if (!tls.autoGenerate) throw new Error('TLS فعال است ولی گواهی وجود ندارد و autoGenerate خاموش است.');
  const names = ['localhost', '127.0.0.1']
    .concat(localIPv4Addresses())
    .concat(tls.names || [])
    .concat(typeof cfg.host === 'string' && isIPv4(cfg.host) ? [cfg.host] : []);
  const uniqueNames = Array.from(new Set(names.filter(Boolean)));
  const made = createSelfSignedCert({
    commonName: tls.commonName || 'Rezvan Server',
    org: tls.org || 'Rezvan',
    days: tls.days,
    names: uniqueNames,
  });
  fs.mkdirSync(path.dirname(certFile), { recursive: true });
  fs.writeFileSync(certFile, made.certPem, { encoding: 'utf8', mode: 0o644 });
  fs.writeFileSync(keyFile, made.keyPem, { encoding: 'utf8', mode: 0o600 });
  return { cert: made.certPem, key: made.keyPem, fingerprint: certFingerprint(made.certPem), certFile, keyFile, generated: true, names: uniqueNames };
}

/* ---------------- http helpers ---------------- */

function sendJson(res, status, obj, onDone) {
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(raw, onDone);
}

function sendText(res, status, text, contentType) {
  const raw = Buffer.from(text, 'utf8');
  const headers = {
    'Content-Type': (contentType || 'text/plain') + '; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (/text\/html/i.test(contentType || '')) {
    headers['X-Frame-Options'] = 'DENY';
    headers['Referrer-Policy'] = 'no-referrer';
    headers['Content-Security-Policy'] =
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
      "script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'";
  }
  res.writeHead(status, headers);
  res.end(raw);
}

function sendBinary(res, status, buf, contentType) {
  res.writeHead(status, {
    'Content-Type': contentType || 'application/octet-stream',
    'Content-Length': buf.length,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(buf);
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

function publicPerson(row) {
  let aliases = [];
  try {
    const parsed = JSON.parse(row.aliases || '[]');
    if (Array.isArray(parsed)) aliases = parsed.map((a) => String(a).trim()).filter(Boolean);
  } catch { /* ignore */ }
  return {
    id: row.id,
    fullName: row.full_name,
    position: row.position,
    org: row.org,
    kind: row.kind,
    aliases,
    unitId: row.unit_id || null,
    positionId: row.position_id || null,
    userId: row.user_id || null,
    active: Boolean(row.active),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* پست‌های یک فرد از جدول چندپستی. */
function personPositionIds(db, personId) {
  return db
    .prepare('SELECT position_id FROM person_positions WHERE person_id = ? ORDER BY position_id')
    .all(personId)
    .map((r) => Number(r.position_id))
    .filter((n) => Number.isFinite(n) && n > 0);
}

/* نقشهٔ personId → [positionId] برای همهٔ افراد (یک کوئری، بدون N+1). */
function personPositionsMap(db) {
  const rows = db.prepare('SELECT person_id, position_id FROM person_positions ORDER BY position_id').all();
  const map = new Map();
  for (const r of rows) {
    const id = Number(r.person_id);
    const pid = Number(r.position_id);
    if (!Number.isFinite(id) || !Number.isFinite(pid)) continue;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(pid);
  }
  return map;
}

/* جایگزینی پست‌های یک فرد. ستون قدیمی position_id = «پست اصلی» (اولین پست) نگه داشته
   می‌شود تا نسخه‌های قدیمی برنامه هم چیزی برای نمایش داشته باشند. */
function setPersonPositions(db, personId, ids, ts) {
  const clean = [];
  const seen = new Set();
  for (const raw of (ids || [])) {
    const id = Number(raw);
    if (!Number.isFinite(id) || id <= 0 || seen.has(id)) continue;
    const exists = db.prepare('SELECT id FROM unit_positions WHERE id = ?').get(id);
    if (!exists) continue;
    seen.add(id);
    clean.push(id);
  }
  db.prepare('DELETE FROM person_positions WHERE person_id = ?').run(personId);
  for (const id of clean) {
    db.prepare('INSERT OR IGNORE INTO person_positions (person_id, position_id, created_at) VALUES (?, ?, ?)').run(personId, id, ts);
  }
  db.prepare('UPDATE people SET position_id = ?, updated_at = ? WHERE id = ?').run(clean.length ? clean[0] : null, ts, personId);
  return clean;
}

function listUnits(db) {
  const units = db.prepare('SELECT * FROM units ORDER BY name').all();
  const positions = db.prepare('SELECT * FROM unit_positions ORDER BY title').all();
  const people = db.prepare('SELECT id, full_name FROM people').all();
  const nameById = new Map(people.map((p) => [p.id, p.full_name]));
  return units.map((u) => ({
    id: u.id,
    name: u.name,
    active: Boolean(u.active),
    parentId: u.parent_id || null,
    parentName: u.parent_id ? ((units.find((x) => x.id === u.parent_id) || {}).name || '') : '',
    headPersonId: u.head_person_id || null,
    headPersonName: u.head_person_id ? (nameById.get(u.head_person_id) || '') : '',
    positions: positions.filter((p) => p.unit_id === u.id).map((p) => ({
      id: p.id, unitId: p.unit_id, title: p.title, active: Boolean(p.active),
    })),
    createdAt: u.created_at,
    updatedAt: u.updated_at,
  }));
}

function peopleWithRelations(db, rows) {
  const units = db.prepare('SELECT * FROM units').all();
  const unitById = new Map(units.map((u) => [u.id, u]));
  const posById = new Map(db.prepare('SELECT * FROM unit_positions').all().map((p) => [p.id, p]));
  const userById = new Map(db.prepare('SELECT id, username, display_name, role, disabled FROM users').all().map((u) => [u.id, u]));
  const posMap = personPositionsMap(db);
  return rows.map((row) => {
    const p = publicPerson(row);
    const unit = p.unitId ? unitById.get(p.unitId) : null;
    const usr = p.userId ? userById.get(p.userId) : null;
    p.unitName = unit ? unit.name : '';
    /* پست‌ها: چندپستی از جدول پیوند، و اگر خالی بود همان ستون قدیمی. */
    p.positionIds = posMap.get(p.id) || (p.positionId ? [Number(p.positionId)] : []);
    p.positionTitles = p.positionIds.map((id) => (posById.get(id) || {}).title || '').filter(Boolean);
    const primary = p.positionId ? posById.get(p.positionId) : (p.positionIds[0] ? posById.get(p.positionIds[0]) : null);
    p.positionTitle = primary ? primary.title : '';
    if (!p.positionId && p.positionIds.length) p.positionId = p.positionIds[0];
    if (!p.positionTitles.length && p.position) p.positionTitles = [p.position];
    p.isHead = !!(unit && unit.head_person_id === p.id);
    p.username = usr ? usr.username : '';
    p.userRole = usr ? usr.role : '';
    return p;
  });
}

/* آیا unitId جدّ (بالادستی) candidateId است؟ برای جلوگیری از چرخه در سلسله‌مراتب واحدها. */
function unitIsAncestorOf(db, unitId, candidateId) {
  let cur = candidateId;
  let guard = 0;
  while (cur && guard++ < 200) {
    if (cur === unitId) return true;
    const row = db.prepare('SELECT parent_id FROM units WHERE id = ?').get(cur);
    cur = row ? row.parent_id : null;
  }
  return false;
}

function publicPersonRequest(row) {
  return {
    id: row.id,
    fullName: row.full_name,
    position: row.position,
    org: row.org,
    kind: row.kind,
    note: row.note,
    status: row.status,
    personId: row.person_id,
    requestedBy: row.requested_by,
    requestedByName: row.req_display || row.req_username || '',
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
  };
}

function findPersonByName(db, name, excludeId) {
  const target = normalizeName(name);
  if (!target) return null;
  const rows = db.prepare('SELECT * FROM people').all();
  for (const row of rows) {
    if (excludeId && row.id === excludeId) continue;
    if (normalizeName(row.full_name) === target) return row;
    let aliases = [];
    try { aliases = JSON.parse(row.aliases || '[]'); } catch { aliases = []; }
    if (Array.isArray(aliases) && aliases.some((a) => normalizeName(a) === target)) return row;
  }
  return null;
}

function cleanAliases(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const alias = String(item || '').trim().slice(0, 120);
    const key = normalizeName(alias);
    if (!alias || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  return out;
}

/* ---------------- دفتر تلفن مشترک (phonebook) ----------------
   شماره‌ها به شکل نرمال‌شده (فقط رقم، با یکسان‌سازی پیش‌شمارهٔ +98/0098) ذخیره می‌شوند
   تا بتوان جلوی ثبت تکراری یک شماره برای دو مخاطب مختلف را گرفت. */

function normalizePhoneNumber(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  s = s.replace(/[^\d+]/g, '');
  if (s.startsWith('+98')) s = '0' + s.slice(3);
  else if (s.startsWith('0098')) s = '0' + s.slice(4);
  else if (s.startsWith('98') && s.length === 12) s = '0' + s.slice(2);
  return s.replace(/^\+/, '');
}

function isValidPhoneNormalized(normalized) {
  return /^\d{3,15}$/.test(normalized);
}

function cleanPhones(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? { number: item } : (item || {});
    const number = String(raw.number == null ? '' : raw.number).trim().slice(0, 40);
    const normalized = normalizePhoneNumber(number);
    if (!number || !isValidPhoneNormalized(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    const label = String(raw.label || '').trim().slice(0, 30) || 'سایر';
    out.push({ label, number, normalized });
  }
  return out;
}

function cleanTags(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[,،]/);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = String(item || '').trim().slice(0, 30);
    const key = normalizeName(tag);
    if (!tag || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 20) break;
  }
  return out;
}

/* تاریخ‌های خاص هر مخاطب: [{ label, date }] — تاریخ‌ها به‌صورت رشته (مثلاً 1370/05/12) نگه‌داری می‌شوند. */
function cleanDates(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const raw = typeof item === 'string' ? { date: item } : (item || {});
    const label = String(raw.label || '').trim().slice(0, 60);
    const date = String(raw.date || '').trim().slice(0, 40);
    if (!date) continue;
    const key = normalizeName(label) + '|' + date;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ label: label || 'تاریخ', date });
    if (out.length >= 20) break;
  }
  return out;
}

function publicPhonebookEntry(db, row) {
  const phones = db.prepare('SELECT id, label, number FROM phonebook_numbers WHERE entry_id = ? ORDER BY id').all(row.id)
    .map((p) => ({ id: p.id, label: p.label, number: p.number }));
  let tags = [];
  try { tags = JSON.parse(row.tags || '[]'); } catch { tags = []; }
  let dates = [];
  try { dates = JSON.parse(row.dates || '[]'); } catch { dates = []; }
  return {
    id: row.id,
    name: row.name,
    org: row.org,
    position: row.position,
    kind: row.kind,
    email: row.email,
    address: row.address,
    notes: row.notes,
    tags: Array.isArray(tags) ? tags : [],
    birthDate: row.birth_date || '',
    dates: Array.isArray(dates) ? dates : [],
    phones,
    createdBy: row.created_by_name || '',
    updatedBy: row.updated_by_name || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function phonebookEntryById(db, id) {
  const row = db.prepare('SELECT * FROM phonebook WHERE id = ?').get(id);
  return row ? publicPhonebookEntry(db, row) : null;
}

/* مالک یک شمارهٔ نرمال‌شده را برمی‌گرداند (با امکان نادیده‌گرفتن یک مخاطب خاص هنگام ویرایش). */
function findPhoneOwner(db, normalized, excludeEntryId) {
  const row = db.prepare(`
    SELECT n.entry_id AS entryId, n.number AS number, e.name AS name
    FROM phonebook_numbers n JOIN phonebook e ON e.id = n.entry_id
    WHERE n.normalized = ? LIMIT 1
  `).get(normalized);
  if (!row) return null;
  if (excludeEntryId && Number(row.entryId) === Number(excludeEntryId)) return null;
  return row;
}

function phoneConflictPayload(db, owner, attemptedNumber) {
  return {
    error: 'این شماره قبلاً در دفتر تلفن ثبت شده است: ' + owner.number + ' — ' + owner.name,
    conflict: {
      number: attemptedNumber || owner.number,
      normalized: normalizePhoneNumber(attemptedNumber || owner.number),
      entry: phonebookEntryById(db, owner.entryId),
    },
  };
}

/* ---------------- server self-update (GitHub) ---------------- */

function parseVersion(value) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 20000);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function readLastUpdate() {
  try {
    return JSON.parse(fs.readFileSync(LAST_UPDATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function writeLastUpdate(info) {
  try {
    fs.mkdirSync(UPDATES_DIR, { recursive: true });
    fs.writeFileSync(LAST_UPDATE_PATH, JSON.stringify(info, null, 2), 'utf8');
  } catch (err) {
    console.warn('last-update.json: ' + err.message);
  }
}

async function checkServerUpdate() {
  const url = 'https://raw.githubusercontent.com/' + UPDATE_OWNER + '/' + UPDATE_REPO + '/' +
    UPDATE_BRANCH + '/server/VERSION?t=' + Date.now();
  const res = await fetchWithTimeout(url, {
    headers: { 'User-Agent': 'meeting-desktop-server/' + SERVER_VERSION, 'Cache-Control': 'no-cache' },
  }, 15000);
  if (!res.ok) throw new Error('بررسی نسخه در گیت‌هاب ناموفق بود (HTTP ' + res.status + ')');
  const latest = (await res.text()).trim().split(/\s+/)[0].replace(/^v/, '');
  if (!parseVersion(latest)) throw new Error('فایل نسخه در گیت‌هاب نامعتبر است.');
  return {
    currentVersion: SERVER_VERSION,
    latestVersion: latest,
    updateAvailable: compareVersions(latest, SERVER_VERSION) > 0,
    checkedAt: nowIso(),
    source: UPDATE_OWNER + '/' + UPDATE_REPO + '@' + UPDATE_BRANCH,
  };
}

const UPDATE_PROTECTED_NAMES = new Set([
  'config.json',
  'data',
  'logs',
  'updates',
  'node_modules',
  '.git',
  'run-server.cmd',
]);

function isProtectedUpdateName(name) {
  return UPDATE_PROTECTED_NAMES.has(name) || /\.(db|sqlite3)(-wal|-shm)?$/i.test(name);
}

function copyServerFiles(srcDir, destDir, copied) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const name = entry.name;
    if (isProtectedUpdateName(name)) continue;
    const src = path.join(srcDir, name);
    const dest = path.join(destDir, name);
    if (entry.isDirectory()) {
      copyServerFiles(src, dest, copied);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dest);
      if (copied) copied.push(name);
    }
  }
}

function extractZip(zipPath, destDir) {
  if (process.platform === 'win32') {
    try {
      execFileSync('tar.exe', ['-xf', zipPath, '-C', destDir], { stdio: 'pipe', timeout: 120000 });
      return;
    } catch { /* fall back to PowerShell */ }
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
    execFileSync(psExe, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      'Expand-Archive -LiteralPath ' + q(zipPath) + ' -DestinationPath ' + q(destDir) + ' -Force',
    ], { stdio: 'pipe', timeout: 120000 });
    return;
  }
  execFileSync('unzip', ['-o', '-q', zipPath, '-d', destDir], { stdio: 'pipe', timeout: 120000 });
}

async function applyServerUpdate() {
  const check = await checkServerUpdate();
  if (!check.updateAvailable) {
    return { ok: true, upToDate: true, currentVersion: check.currentVersion, latestVersion: check.latestVersion };
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const workDir = path.join(UPDATES_DIR, 'work-' + stamp);
  const zipPath = path.join(workDir, 'source.zip');
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const zipUrl = 'https://github.com/' + UPDATE_OWNER + '/' + UPDATE_REPO + '/archive/refs/heads/' + UPDATE_BRANCH + '.zip';
    const res = await fetchWithTimeout(zipUrl, {
      headers: { 'User-Agent': 'meeting-desktop-server/' + SERVER_VERSION },
    }, 120000);
    if (!res.ok) throw new Error('دریافت بستهٔ به‌روزرسانی ناموفق بود (HTTP ' + res.status + ')');
    fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));

    extractZip(zipPath, workDir);

    let srcServer = null;
    for (const entry of fs.readdirSync(workDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(workDir, entry.name, 'server');
      if (fs.existsSync(path.join(candidate, 'server.js'))) { srcServer = candidate; break; }
    }
    if (!srcServer) throw new Error('ساختار بستهٔ به‌روزرسانی نامعتبر است (پوشهٔ server پیدا نشد).');

    let newVersion = check.latestVersion;
    try {
      const v = fs.readFileSync(path.join(srcServer, 'VERSION'), 'utf8').trim().split(/\s+/)[0].replace(/^v/, '');
      if (parseVersion(v)) newVersion = v;
    } catch { /* keep latest from check */ }
    if (compareVersions(newVersion, SERVER_VERSION) <= 0) {
      throw new Error('بستهٔ دریافتی نسخهٔ جدیدتری ندارد (' + newVersion + ').');
    }

    /* Keep a rollback copy of the current server files. */
    const rollbackDir = path.join(UPDATES_DIR, 'rollback-' + stamp);
    copyServerFiles(SERVER_DIR, rollbackDir, null);

    const copied = [];
    copyServerFiles(srcServer, SERVER_DIR, copied);
    if (copied.indexOf('server.js') === -1) throw new Error('فایل server.js در بستهٔ به‌روزرسانی نبود.');

    writeLastUpdate({ at: nowIso(), ok: true, from: SERVER_VERSION, to: newVersion, files: copied.length });
    return { ok: true, upToDate: false, from: SERVER_VERSION, to: newVersion, restarting: true };
  } catch (err) {
    writeLastUpdate({ at: nowIso(), ok: false, from: SERVER_VERSION, to: check.latestVersion, error: err.message });
    throw err;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function pruneUpdatesDir() {
  try {
    const dirs = fs.readdirSync(UPDATES_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => ({ name: e.name, time: fs.statSync(path.join(UPDATES_DIR, e.name)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    for (const d of dirs.slice(3)) {
      try { fs.rmSync(path.join(UPDATES_DIR, d.name), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function scheduleServerRestart(db) {
  const finish = () => {
    try { db.close(); } catch { /* ignore */ }
    /* Under run-server.cmd (MM_SUPERVISED=1) the loop restarts us. Otherwise re-exec ourselves. */
    if (process.env.MM_SUPERVISED !== '1') {
      try {
        const child = spawn(process.execPath, [path.join(SERVER_DIR, 'server.js')].concat(process.argv.slice(2)), {
          cwd: SERVER_DIR,
          detached: true,
          stdio: 'inherit',
          windowsHide: true,
        });
        child.unref();
      } catch (err) {
        console.error('restart failed: ' + err.message);
      }
    }
    process.exit(0);
  };
  setTimeout(finish, 500);
}

/* ---------------- route handlers ---------------- */

function makeApp(cfg, db, tlsInfo) {
  const loginAttempts = new Map();
  const ipAttempts = new Map();
  const maxBody = cfg.maxBodyBytes;
  let updateInProgress = false;
  /* پوشهٔ پیوست‌های جلسات در کنار پایگاه‌داده (data/attachments) */
  const ATTACH_DIR = path.join(path.dirname(path.resolve(SERVER_DIR, cfg.dbFile)), 'attachments');

  function publicFeedback(r) {
    if (!r) return null;
    return {
      id: r.id,
      userId: r.user_id,
      username: r.username,
      displayName: r.display_name,
      kind: r.kind,
      title: r.title,
      body: r.body,
      context: r.context,
      status: r.status,
      adminNote: r.admin_note,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  function bumpAttempt(map, key, windowMs) {
    const now = Date.now();
    if (map.size > 2000) {
      for (const [k, v] of map) if (v.resetAt < now) map.delete(k);
    }
    const entry = map.get(key);
    if (!entry || entry.resetAt < now) {
      map.set(key, { count: 1, resetAt: now + windowMs });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }

  function checkLoginRate(ip, username) {
    const perUser = bumpAttempt(loginAttempts, ip + '|' + String(username || '').toLowerCase(), cfg.loginRateWindowMs);
    const perIp = bumpAttempt(ipAttempts, ip, cfg.loginRateIpWindowMs);
    if (perUser > cfg.loginRateMax || perIp > cfg.loginRateIpMax) return false;
    return true;
  }

  function clearLoginRate(ip, username) {
    loginAttempts.delete(ip + '|' + String(username || '').toLowerCase());
    ipAttempts.delete(ip);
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

  /* نقش مجاز یا دارندهٔ دسترسی همان ماژول (مثلاً منابع انسانی = مدیریت چارت). */
  function requireRoleOrModule(req, res, roles, moduleId) {
    const user = requireAuth(req, res);
    if (!user) return null;
    if (roles.includes(user.role) || userCanModule(user, readModulePolicy(db), moduleId)) return user;
    sendJson(res, 403, { error: 'دسترسی به این بخش برای حساب شما مجاز نیست.' });
    return null;
  }

  /* ---------------- کارتابل و ارجاع مصوبه ----------------
     هر ارجاع (task) به یک مصوبهٔ داخل ورک‌اسپیس دبیر اشاره می‌کند. فرد مسئول
     اقدام‌هایش را ثبت می‌کند، دبیر (صاحب ورک‌اسپیس) تأیید یا برگشت می‌زند و
     اقدام تأییدشده در تاریخچهٔ همان مصوبه اعمال می‌شود. */
  function parseJsonArray(text) {
    try {
      const v = JSON.parse(text || '[]');
      return Array.isArray(v) ? v : [];
    } catch {
      return [];
    }
  }

  function resolutionContext(db, task) {
    try {
      const row = db.prepare('SELECT payload FROM workspaces WHERE user_id = ?').get(task.workspace_user_id);
      if (!row) return null;
      const data = JSON.parse(row.payload);
      const m = (data.meetings || []).find((x) => x && x.id === task.meeting_id);
      if (!m) return null;
      const r = (m.resolutions || []).find((x) => x && x.id === task.resolution_id);
      if (!r) return null;
      const owners = (Array.isArray(r.owners) && r.owners.length
        ? r.owners.map((o) => (typeof o === 'string' ? o : (o && o.name) || ''))
        : (r.owner ? [r.owner] : [])).filter(Boolean);
      return {
        resolution: {
          title: r.title || '',
          note: r.note || '',
          owners,
          due: r.due || '',
          status: r.status || 'open',
          progress: Number(r.progress) || 0,
        },
        meeting: {
          title: m.title || '',
          date: m.date || '',
          location: m.location || '',
          type: m.type || '',
        },
        /* دستور کارها و توضیحاتشان همراه با متن کامل مصوبه به فرد ارجاع‌شده نشان داده می‌شود. */
        agendas: (m.agendas || []).map((a) => ({
          title: (a && a.title) || '',
          note: (a && a.note) || '',
          presenter: (a && a.presenter) || '',
          status: (a && a.status) || 'open',
        })).filter((a) => a.title || a.note),
        history: (r.history || []).map((h) => ({
          date: h.date || '',
          actor: h.actor || '',
          progress: Number(h.progress) || 0,
          note: h.note || '',
        })),
      };
    } catch {
      return null;
    }
  }

  /* نام کامل فرد از چارت (نه نام کاربری) برای نمایش در اقدام‌ها و ارجاع‌ها. */
  function personFullNameByUser(db, userId) {
    if (!userId) return '';
    const row = db.prepare('SELECT full_name FROM people WHERE user_id = ?').get(Number(userId));
    return row ? String(row.full_name || '') : '';
  }

  function personRowByUser(db, userId) {
    if (!userId) return null;
    return db.prepare('SELECT * FROM people WHERE user_id = ?').get(Number(userId)) || null;
  }

  /* واحدهای یک فرد: ستون قدیمی unit_id + واحدِ همهٔ پست‌هایش. */
  function personUnitIds(db, person) {
    const ids = new Set();
    if (!person) return [];
    if (person.unit_id) ids.add(Number(person.unit_id));
    const rows = db.prepare(`
      SELECT up.unit_id FROM person_positions pp JOIN unit_positions up ON up.id = pp.position_id
      WHERE pp.person_id = ?
    `).all(person.id);
    rows.forEach((r) => { if (r.unit_id) ids.add(Number(r.unit_id)); });
    return Array.from(ids).filter((n) => Number.isFinite(n) && n > 0);
  }

  /* همهٔ واحدهای زیرمجموعهٔ یک یا چند واحد (خودِ واحدها هم شامل می‌شوند). */
  function unitSubtreeIds(db, rootIds) {
    const units = db.prepare('SELECT id, parent_id FROM units').all();
    const children = new Map();
    units.forEach((u) => {
      const p = u.parent_id ? Number(u.parent_id) : null;
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(Number(u.id));
    });
    const out = new Set();
    const stack = rootIds.map(Number).filter((n) => Number.isFinite(n) && n > 0);
    let guard = 0;
    while (stack.length && guard++ < 5000) {
      const id = stack.pop();
      if (out.has(id)) continue;
      out.add(id);
      (children.get(id) || []).forEach((c) => stack.push(c));
    }
    return out;
  }

  /* افراد دارای حساب کاربری که در زیرمجموعهٔ واحدهای یک فرد هستند. */
  function subtreeUserIds(db, person) {
    const result = new Set();
    if (!person) return result;
    const subtree = unitSubtreeIds(db, personUnitIds(db, person));
    if (!subtree.size) return result;
    const people = db.prepare('SELECT id, user_id, unit_id FROM people WHERE user_id IS NOT NULL').all();
    const posRows = db.prepare(`
      SELECT pp.person_id, up.unit_id FROM person_positions pp JOIN unit_positions up ON up.id = pp.position_id
    `).all();
    const unitsByPerson = new Map();
    people.forEach((p) => {
      if (p.unit_id) {
        if (!unitsByPerson.has(p.id)) unitsByPerson.set(p.id, new Set());
        unitsByPerson.get(p.id).add(Number(p.unit_id));
      }
    });
    posRows.forEach((r) => {
      if (!unitsByPerson.has(r.person_id)) unitsByPerson.set(r.person_id, new Set());
      unitsByPerson.get(r.person_id).add(Number(r.unit_id));
    });
    for (const p of people) {
      const us = unitsByPerson.get(p.id);
      if (!us) continue;
      for (const u of us) {
        if (subtree.has(u)) { result.add(Number(p.user_id)); break; }
      }
    }
    return result;
  }

  /* افراد مجاز برای ارجاع:
     - دبیر/صاحب صورت‌جلسه: همهٔ کاربران فعال.
     - گیرندهٔ ارجاع: فقط افراد زیرمجموعهٔ واحد خودش + دبیر جلسه (برای برگرداندن کار).
     خروجی null یعنی محدودیتی نیست. */
  function allowedReferralTargetIds(db, actor, task) {
    if (Number(task.workspace_user_id) === Number(actor.id)) return null;
    const allowed = new Set();
    allowed.add(Number(task.workspace_user_id));
    const person = personRowByUser(db, actor.id);
    subtreeUserIds(db, person).forEach((id) => allowed.add(id));
    allowed.delete(Number(actor.id));
    return allowed;
  }

  function taskWithDetails(db, t) {
    const nameByUser = (uid, fallback) => personFullNameByUser(db, uid) || fallback || '';
    const actions = db.prepare('SELECT * FROM task_actions WHERE task_id = ? ORDER BY created_at ASC').all(t.id)
      .map((a) => ({
        id: a.id,
        actorName: nameByUser(a.actor_user_id, a.actor_name),
        actorUserId: a.actor_user_id,
        date: a.date,
        progress: a.progress,
        note: a.note,
        attachments: parseJsonArray(a.attachments),
        status: a.status,
        reviewNote: a.review_note,
        reviewedByName: a.reviewed_by_name,
        reviewedAt: a.reviewed_at,
        appliedAt: a.applied_at,
        createdAt: a.created_at,
      }));
    const ctx = resolutionContext(db, t);
    return {
      id: t.id,
      workspaceUserId: t.workspace_user_id,
      meetingId: t.meeting_id,
      resolutionId: t.resolution_id,
      resolutionTitle: t.resolution_title,
      meetingTitle: t.meeting_title,
      meetingDate: t.meeting_date,
      assignedToUserId: t.assigned_to_user_id,
      assigneeName: nameByUser(t.assigned_to_user_id, t.assignee_name),
      createdByUserId: t.created_by_user_id,
      creatorName: nameByUser(t.created_by_user_id, t.creator_name),
      title: t.title,
      description: t.description,
      due: t.due,
      progressFrom: t.progress_from,
      progressTo: t.progress_to,
      status: t.status,
      source: t.source || 'referral',
      parentTaskId: t.parent_task_id || null,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
      actions,
      resolution: ctx ? ctx.resolution : null,
      meeting: ctx ? ctx.meeting : null,
      agendas: ctx ? ctx.agendas : [],
      resolutionHistory: ctx ? ctx.history : [],
    };
  }

  /* مسئولان هر مصوبه به‌صورت خودکار در کارتابلشان یک «تسک پیگیری» می‌گیرند.
     این تابع پس از هر ذخیرهٔ ورک‌اسپیس، تسک‌های مسئولان را هم‌گام می‌کند:
     برای مسئولِ دارای حساب که تسک ندارد، تسک ساخته می‌شود؛ عنوان/توضیح/مهلت
     تسک‌های باز با مصوبه هم‌گام می‌شود و اگر فرد از مسئولان حذف شد، تسک بازش لغو می‌شود. */
  function syncOwnerTasks(db, workspaceUserId, data) {
    if (!data || !Array.isArray(data.meetings)) return;
    const ts = nowIso();
    const existing = db.prepare("SELECT * FROM tasks WHERE workspace_user_id = ? AND source = 'owner'").all(workspaceUserId);
    const byKey = new Map();
    existing.forEach((t) => byKey.set(t.resolution_id + '|' + t.assigned_to_user_id, t));
    const wanted = new Map();
    const suppressions = new Set(
      db.prepare('SELECT resolution_id, assigned_to_user_id FROM task_suppressions WHERE workspace_user_id = ?').all(workspaceUserId)
        .map((s) => s.resolution_id + '|' + s.assigned_to_user_id)
    );
    const existingRes = new Set();
    for (const m of data.meetings) {
      if (!m || !Array.isArray(m.resolutions)) continue;
      for (const r of m.resolutions) {
        if (!r || !r.id) continue;
        existingRes.add(r.id);
        const owners = (Array.isArray(r.owners) && r.owners.length)
          ? r.owners
          : ((r.owner || r.ownerId) ? [{ id: r.ownerId || '', name: r.owner || '' }] : []);
        for (const o of owners) {
          if (!o) continue;
          const person = (o.id ? db.prepare('SELECT * FROM people WHERE id = ?').get(Number(o.id)) : null)
            || findPersonByName(db, o.name || '');
          if (!person || !person.user_id) continue;
          const uid = Number(person.user_id);
          if (uid === Number(workspaceUserId)) continue;
          const key = r.id + '|' + uid;
          if (wanted.has(key)) continue;
          if (suppressions.has(key)) continue;
          wanted.set(key, {
            meetingId: m.id, resolutionId: r.id, userId: uid,
            title: String(r.title || '').slice(0, 300),
            note: String(r.note || '').slice(0, 3000),
            due: String(r.due || '').slice(0, 30),
            progress: Math.max(0, Math.min(100, Math.round(Number(r.progress) || 0))),
            meetingTitle: String(m.title || '').slice(0, 300),
            meetingDate: String(m.date || '').slice(0, 30),
          });
        }
      }
    }
    for (const [key, w] of wanted) {
      const cur = byKey.get(key);
      if (!cur) {
        const id = 'tsk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
        db.prepare(`
          INSERT INTO tasks (id, workspace_user_id, meeting_id, resolution_id, resolution_title, meeting_title,
            meeting_date, assigned_to_user_id, assignee_name, created_by_user_id, creator_name, title, description,
            due, progress_from, progress_to, status, source, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 100, 'open', 'owner', ?, ?)
        `).run(
          id, workspaceUserId, w.meetingId, w.resolutionId, w.title, w.meetingTitle, w.meetingDate,
          w.userId, personFullNameByUser(db, w.userId) || '', workspaceUserId,
          personFullNameByUser(db, workspaceUserId) || '', w.title, w.note, w.due, w.progress, ts, ts
        );
      } else if (cur.status === 'cancelled') {
        db.prepare(`
          UPDATE tasks SET status = 'open', title = ?, description = ?, due = ?, resolution_title = ?,
            meeting_title = ?, meeting_date = ?, progress_from = ?, updated_at = ? WHERE id = ?
        `).run(w.title, w.note, w.due, w.title, w.meetingTitle, w.meetingDate, w.progress, ts, cur.id);
      } else {
        db.prepare(`
          UPDATE tasks SET title = ?, description = ?, due = ?, resolution_title = ?,
            meeting_title = ?, meeting_date = ?, updated_at = ? WHERE id = ?
        `).run(w.title, w.note, w.due, w.title, w.meetingTitle, w.meetingDate, ts, cur.id);
      }
    }
    for (const [key, t] of byKey) {
      if (wanted.has(key) || t.status === 'cancelled') continue;
      const pending = db.prepare("SELECT COUNT(*) AS c FROM task_actions WHERE task_id = ? AND status = 'pending'").get(t.id).c;
      if (pending > 0) continue;
      db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?").run(ts, t.id);
    }
    /* ارجاع‌هایی که مصوبه‌شان از صورت‌جلسه حذف شده دیگر معتبر نیستند و لغو می‌شوند
       (هم ارجاع‌های مسئول و هم ارجاع‌های دستی) تا در کارتابل و آمار باقی نمانند. */
    const allActive = db.prepare("SELECT * FROM tasks WHERE workspace_user_id = ? AND status != 'cancelled'").all(workspaceUserId);
    for (const t of allActive) {
      if (existingRes.has(t.resolution_id)) continue;
      db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?").run(ts, t.id);
    }
  }

  /* ثبت «سرکوب» برای تسک مسئول تا هم‌گام‌سازی بعدی آن را دوباره نسازد
     (وقتی مدیر یا دبیر آن را حذف/لغو می‌کند). */
  function suppressOwnerTask(db, task) {
    if (!task || task.source !== 'owner') return;
    try {
      db.prepare(`
        INSERT OR IGNORE INTO task_suppressions (workspace_user_id, resolution_id, assigned_to_user_id, created_at)
        VALUES (?, ?, ?, ?)
      `).run(task.workspace_user_id, task.resolution_id, task.assigned_to_user_id, nowIso());
    } catch { /* ignore */ }
  }

  /* حذف اقدام‌های تأییدشدهٔ یک ارجاع از تاریخچهٔ مصوبه (وقتی مدیر ارجاع/اقدام را حذف می‌کند). */
  function unapplyTaskHistory(db, workspaceUserId, actionIds) {
    if (!actionIds || !actionIds.length) return;
    const ids = new Set(actionIds);
    try {
      const ws = db.prepare('SELECT revision, payload FROM workspaces WHERE user_id = ?').get(workspaceUserId);
      if (!ws) return;
      const data = JSON.parse(ws.payload);
      let changed = false;
      for (const m of (data.meetings || [])) {
        for (const r of (m.resolutions || [])) {
          if (!Array.isArray(r.history)) continue;
          const before = r.history.length;
          r.history = r.history.filter((h) => !h || !ids.has(h.taskActionId));
          if (r.history.length === before) continue;
          changed = true;
          const sorted = r.history.slice().sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));
          const last = sorted[sorted.length - 1];
          if (last) {
            const p = Math.max(0, Math.min(100, Math.round(Number(last.progress) || 0)));
            r.progress = p;
            if (r.status !== 'cancelled') r.status = p >= 100 ? 'done' : (p > 0 ? 'in_progress' : 'open');
          } else if (r.status !== 'cancelled') {
            r.progress = 0;
            r.status = 'open';
          }
          m.updatedAt = nowIso();
        }
      }
      if (changed) {
        db.prepare('UPDATE workspaces SET revision = ?, payload = ?, updated_at = ? WHERE user_id = ?')
          .run(ws.revision + 1, JSON.stringify(data), nowIso(), workspaceUserId);
      }
    } catch (e) {
      console.error('unapplyTaskHistory', e);
    }
  }

  /* درصد پیشرفت و وضعیت مصوبه را از آخرین اقدام تاریخچه بازمحاسبه می‌کند
     (هم‌راستا با syncResolutionFromHistory در برنامهٔ دسکتاپ). */
  function recomputeResolutionFromHistory(r) {
    if (!r) return;
    const hist = Array.isArray(r.history) ? r.history : [];
    const sorted = hist.slice().sort((a, b) => String((a && a.date) || '').localeCompare(String((b && b.date) || '')));
    const last = sorted[sorted.length - 1];
    if (last) {
      const p = Math.max(0, Math.min(100, Math.round(Number(last.progress) || 0)));
      r.progress = p;
      if (r.status !== 'cancelled') r.status = p >= 100 ? 'done' : (p > 0 ? 'in_progress' : 'open');
    } else if (r.status !== 'cancelled') {
      r.progress = 0;
      r.status = 'open';
    }
  }

  /* وقتی مدیر سیستم اقدام یک ارجاع (task action) را ویرایش می‌کند، اگر همان اقدام
     در تاریخچهٔ مصوبه اعمال شده باشد، نسخهٔ تاریخچه هم به‌روز می‌شود. */
  function updateAppliedTaskHistory(db, workspaceUserId, actionId, patch) {
    try {
      const ws = db.prepare('SELECT revision, payload FROM workspaces WHERE user_id = ?').get(workspaceUserId);
      if (!ws) return;
      const data = JSON.parse(ws.payload);
      let changed = false;
      for (const m of (data.meetings || [])) {
        for (const r of (m.resolutions || [])) {
          if (!Array.isArray(r.history)) continue;
          for (const h of r.history) {
            if (!h || h.taskActionId !== actionId) continue;
            if (patch.date !== undefined) h.date = patch.date;
            if (patch.progress !== undefined) h.progress = patch.progress;
            if (patch.note !== undefined) h.note = patch.note;
            recomputeResolutionFromHistory(r);
            m.updatedAt = nowIso();
            changed = true;
          }
        }
      }
      if (changed) {
        db.prepare('UPDATE workspaces SET revision = ?, payload = ?, updated_at = ? WHERE user_id = ?')
          .run(ws.revision + 1, JSON.stringify(data), nowIso(), workspaceUserId);
      }
    } catch (e) {
      console.error('updateAppliedTaskHistory', e);
    }
  }

  /* فیلدهای صورت‌جلسه که مدیر سیستم می‌تواند مستقیماً ویرایش کند. */
  const ADMIN_MEETING_FIELDS = [
    'title', 'number', 'date', 'startTime', 'endTime', 'location', 'secretary',
    'meetingTypeId', 'status', 'minutes',
  ];

  function applyAdminMeetingPatch(meeting, patch, actor, at) {
    const changed = [];
    for (const key of ADMIN_MEETING_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      const raw = patch[key];
      const value = raw === null || raw === undefined ? '' : String(raw).slice(0, key === 'minutes' ? 200000 : 300);
      if (String(meeting[key] === null || meeting[key] === undefined ? '' : meeting[key]) === value) continue;
      meeting[key] = value;
      changed.push(key);
    }
    if (changed.length) {
      meeting.updatedAt = at;
      meeting.adminEditedAt = at;
      meeting.adminEditedBy = actor;
    }
    return changed;
  }

  function pushWorkspaceAudit(data, action, detail, meetingId, actor, at) {
    data.audit = Array.isArray(data.audit) ? data.audit : [];
    data.audit.unshift({
      id: 'au-adm-' + at.replace(/[^0-9]/g, '').slice(0, 14) + '-' + Math.random().toString(36).slice(2, 7),
      at: at,
      by: actor,
      action: action,
      detail: detail,
      meetingId: meetingId,
    });
    if (data.audit.length > 300) data.audit.length = 300;
  }

  /* ادغام دادهٔ ذخیره‌شده روی سرور با دادهٔ ارسالی کلاینت.
     صورت‌جلسه‌ها بر اساس updatedAt و حذف‌ها بر اساس tombstone حل اختلاف می‌شوند تا
     ویرایش/حذف مدیر سیستم با ارسال نسخهٔ قدیمی از سمت کاربر از بین نرود. */
  /* ترتیب آرایه‌های بازساخته‌شده باید دقیقاً مثل کلاینت باشد؛ وگرنه مقایسهٔ
     JSON در همین تابع همیشه «متفاوت» می‌شود و پاسخ merged:true بی‌پایان تکرار
     می‌گردد (پیام «تغییرات مدیر سیستم روی صورت‌جلسه‌های شما اعمال شد»). */
  function cmpStr(a, b) {
    a = String(a == null ? '' : a);
    b = String(b == null ? '' : b);
    return a < b ? -1 : a > b ? 1 : 0;
  }
  function canonicalMeetings(list) {
    return (list || [])
      .slice()
      .sort((a, b) => cmpStr(b && b.updatedAt, a && a.updatedAt) || cmpStr(a && a.id, b && b.id));
  }
  function canonicalTombstones(list) {
    return (list || []).slice().sort((a, b) => cmpStr(a && a.id, b && b.id));
  }
  function canonicalAudit(list) {
    return (list || [])
      .slice()
      .sort((a, b) => cmpStr(b && b.at, a && a.at) || cmpStr(a && a.id, b && b.id))
      .slice(0, 300);
  }
  /* مقایسهٔ محتوا با نادیده‌گرفتن «ترتیب کلیدهای شیء» (ترتیب آرایه مهم است).
     ادغام سمت سرور بعضی اشیاء را بازنویسی می‌کند و ترتیب کلیدها را عوض می‌کند؛
     چون تشخیص «ادغام» با JSON.stringify انجام می‌شود، همین تفاوت ظاهری باعث
     می‌شد هر ارسال merged:true بگیرد و پیام «تغییرات مدیر سیستم روی صورت‌جلسه‌های
     شما اعمال شد» بی‌پایان تکرار شود. */
  function sameJsonContent(a, b) {
    if (a === b) return true;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!sameJsonContent(a[i], b[i])) return false;
      return true;
    }
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!sameJsonContent(a[k], b[k])) return false;
    }
    return true;
  }

  function mergeWorkspacePayload(prev, incoming) {
    const out = Object.assign({}, incoming);
    const tombstones = {};
    (prev.deletedMeetings || []).concat(incoming.deletedMeetings || []).forEach((t) => {
      if (!t || !t.id) return;
      const at = String(t.at || '');
      if (!tombstones[t.id] || at > tombstones[t.id]) tombstones[t.id] = at;
    });
    const byId = {};
    const order = [];
    const addMeeting = (m) => {
      if (!m || !m.id) return;
      if (!byId[m.id]) {
        byId[m.id] = m;
        order.push(m.id);
        return;
      }
      const cur = byId[m.id];
      const a = String(cur.updatedAt || '');
      const b = String(m.updatedAt || '');
      if (b > a) byId[m.id] = m;
      else if (b === a && m.locked && !cur.locked) byId[m.id] = m;
    };
    (prev.meetings || []).forEach(addMeeting);
    (incoming.meetings || []).forEach(addMeeting);
    out.meetings = canonicalMeetings(
      order
        .map((id) => byId[id])
        .filter((m) => {
          const t = tombstones[m.id];
          return !t || String(m.updatedAt || '') > t;
        })
    );
    /* سازگاری مسئولان چندگانه: اگر کلاینت قدیمی فقط owner/ownerId فرستاده، owners ساخته شود. */
    out.meetings.forEach((m) => {
      if (!m || !Array.isArray(m.resolutions)) return;
      for (const r of m.resolutions) {
        if (!r) continue;
        if (!Array.isArray(r.owners) || !r.owners.length) {
          r.owners = (r.owner || r.ownerId)
            ? [{ id: r.ownerId || '', name: String(r.owner || '').trim() }]
            : [];
        }
        if (r.owners.length) {
          r.owner = r.owners[0].name || '';
          r.ownerId = r.owners[0].id || '';
        }
      }
    });
    out.deletedMeetings = canonicalTombstones(
      Object.keys(tombstones).map((id) => ({ id: id, at: tombstones[id] }))
    );
    const auditById = {};
    (prev.audit || []).concat(incoming.audit || []).forEach((a) => {
      if (a && a.id) auditById[a.id] = a;
    });
    out.audit = canonicalAudit(Object.keys(auditById).map((k) => auditById[k]));
    out.format = incoming.format || prev.format || 'resa-meeting-minutes';
    /* لوگوی شرکت: اگر کلاینت قدیمی کلید companyLogo را نفرستاده باشد، مقدار قبلی حفظ می‌شود. */
    if (!Object.prototype.hasOwnProperty.call(incoming, 'companyLogo') && prev && prev.companyLogo) {
      out.companyLogo = prev.companyLogo;
    }
    if (out.companyLogo === undefined) out.companyLogo = '';
    return out;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';
    const ip = req.socket.remoteAddress || '';

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        name: 'meeting-desktop-server',
        version: SERVER_VERSION,
        time: nowIso(),
        tls: Boolean(tlsInfo),
        fingerprint: tlsInfo ? tlsInfo.fingerprint : null,
      });
    }

    /* اخبار عمومی برای اسلایدر صفحهٔ ورود (بدون نیاز به ورود). فقط موارد فعال. */
    if (method === 'GET' && pathname === '/api/news/public') {
      try {
        const rows = db.prepare('SELECT * FROM news WHERE active = 1 ORDER BY pinned DESC, created_at DESC LIMIT 50').all();
        return sendJson(res, 200, { news: rows.map(newsRowToJson) });
      } catch {
        return sendJson(res, 200, { news: [] });
      }
    }

    /* دارایی‌های پنل مدیریت: فونت‌ها + قالب چاپ مشترک (همراه سرور بسته‌بندی می‌شوند
       تا روی هر سیستمی و در همهٔ کاربران یکسان دیده شوند). */
    if (method === 'GET' && pathname.indexOf('/admin-assets/') === 0) {
      const assetName = pathname.slice('/admin-assets/'.length);
      if (!/^[A-Za-z0-9._-]+$/.test(assetName)) return sendText(res, 400, 'bad request');
      const shared = {
        'print-doc.js': 'application/javascript; charset=utf-8',
        'zip-lite.js': 'application/javascript; charset=utf-8',
      };
      const candidates = shared[assetName]
        ? [path.join(SERVER_DIR, assetName)]
        : [path.join(SERVER_DIR, 'fonts', assetName)];
      try {
        const buf = fs.readFileSync(candidates[0]);
        const type = shared[assetName]
          ? shared[assetName]
          : (/\.woff2$/i.test(assetName) ? 'font/woff2' : 'application/octet-stream');
        return sendBinary(res, 200, buf, type);
      } catch {
        return sendText(res, 404, 'not found');
      }
    }

    if (method === 'GET' && (pathname === '/' || pathname === '/admin' || pathname === '/admin/' ||
        pathname === '/manager' || pathname === '/manager/')) {
      if (cfg.adminPanel === false) {
        return sendText(res, 404, 'admin panel disabled');
      }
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
        console.warn('[auth] ورود ناموفق — ip=' + ip + ' user=' + username + ' at=' + nowIso());
        return sendJson(res, 401, { error: 'نام کاربری یا رمز عبور درست نیست.' });
      }
      clearLoginRate(ip, 'login');
      /* Single active session per account: a new login invalidates all previous sessions. */
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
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

    /* سیاست دسترسی ماژول‌ها برای همهٔ کاربران واردشده (رابط کاربری از همین پیروی می‌کند). */
    if (method === 'GET' && pathname === '/api/module-access') {
      const user = requireAuth(req, res);
      if (!user) return;
      return sendJson(res, 200, { policy: readModulePolicy(db) });
    }

    /* پروفایل سازمان (نام و لوگوی شرکت) برای همهٔ کاربران واردشده؛ فقط مدیر آن را تغییر می‌دهد. */
    if (method === 'GET' && pathname === '/api/org-profile') {
      const user = requireAuth(req, res);
      if (!user) return;
      return sendJson(res, 200, readOrgProfile(db));
    }

    /* ---------------- اخبار و روابط عمومی (مدیریت) ---------------- */
    if (method === 'GET' && pathname === '/api/news') {
      const user = requireRoleOrModule(req, res, ['admin', 'manager'], 'news');
      if (!user) return;
      const rows = db.prepare('SELECT * FROM news ORDER BY pinned DESC, created_at DESC LIMIT 200').all();
      return sendJson(res, 200, { news: rows.map(newsRowToJson) });
    }
    if (method === 'POST' && pathname === '/api/news') {
      const user = requireRoleOrModule(req, res, ['admin', 'manager'], 'news');
      if (!user) return;
      const body = await readJson(req, maxBody);
      const n = normalizeNewsInput(body, null);
      if (!n.title) return sendJson(res, 400, { error: 'عنوان خبر لازم است.' });
      const ts = nowIso();
      const info = db.prepare(`
        INSERT INTO news (title, body, image, kind, active, pinned, starts_at, ends_at, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(n.title, n.body, n.image, n.kind, n.active, n.pinned, n.startsAt, n.endsAt, user.displayName || user.username, ts, ts);
      const row = db.prepare('SELECT * FROM news WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, { news: newsRowToJson(row) });
    }
    const newsMatch = /^\/api\/news\/(\d+)$/.exec(pathname);
    if (newsMatch) {
      const user = requireRoleOrModule(req, res, ['admin', 'manager'], 'news');
      if (!user) return;
      const row = db.prepare('SELECT * FROM news WHERE id = ?').get(Number(newsMatch[1]));
      if (!row) return sendJson(res, 404, { error: 'خبر پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const n = normalizeNewsInput(body, newsRowToJson(row));
        if (!n.title) return sendJson(res, 400, { error: 'عنوان خبر لازم است.' });
        db.prepare(`
          UPDATE news SET title = ?, body = ?, image = ?, kind = ?, active = ?, pinned = ?,
            starts_at = ?, ends_at = ?, updated_at = ? WHERE id = ?
        `).run(n.title, n.body, n.image, n.kind, n.active, n.pinned, n.startsAt, n.endsAt, nowIso(), row.id);
        return sendJson(res, 200, { news: newsRowToJson(db.prepare('SELECT * FROM news WHERE id = ?').get(row.id)) });
      }
      if (method === 'DELETE') {
        db.prepare('DELETE FROM news WHERE id = ?').run(row.id);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (method === 'POST' && pathname === '/api/me/password') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const current = String(body.currentPassword || '');
      const next = String(body.newPassword || '');
      if (next.length < cfg.passwordMinLength) {
        return sendJson(res, 400, { error: 'رمز جدید باید حداقل ' + cfg.passwordMinLength + ' کاراکتر باشد.' });
      }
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
        const row = db.prepare('SELECT revision, payload FROM workspaces WHERE user_id = ?').get(user.id);
        const current = row ? row.revision : 0;
        if (current !== revision) {
          return sendJson(res, 409, { error: 'CONFLICT', revision: current });
        }
        /* حل اختلاف سمت سرور: تغییرات مدیر سیستم و حذف‌های ثبت‌شده حفظ می‌شوند. */
        let previous = null;
        if (row) {
          try {
            previous = JSON.parse(row.payload || 'null');
          } catch {
            previous = null;
          }
        }
        let storeData = data;
        let mergedByServer = false;
        if (previous && Array.isArray(previous.meetings)) {
          storeData = mergeWorkspacePayload(previous, data);
          /* اگر تفاوت ادغام فقط در ترتیب کلیدهای اشیاء است (نه در محتوا)، همان
             دادهٔ ارسالی کلاینت را ذخیره می‌کنیم تا دو طرف JSON یکسان ببینند. */
          if (sameJsonContent(storeData, data)) storeData = data;
          mergedByServer = JSON.stringify(storeData) !== JSON.stringify(data);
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
        `).run(user.id, next, JSON.stringify(storeData), deviceName, updatedAt);
        try { syncOwnerTasks(db, user.id, storeData); } catch (e) { console.error('syncOwnerTasks', e); }
        return sendJson(res, 200, { revision: next, updatedAt, merged: mergedByServer });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    /* ---------------- کارتابل و ارجاع مصوبه ---------------- */

    if (method === 'GET' && pathname === '/api/tasks/my') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare('SELECT * FROM tasks WHERE assigned_to_user_id = ? ORDER BY created_at DESC').all(user.id);
      /* ارجاع‌های یتیم (مصوبه‌شان حذف شده) در کارتابل هم نمایش داده نمی‌شوند. */
      const aliveMap = aliveResolutionKeysByWorkspace(db);
      const alive = rows.filter((t) => taskIsAlive(aliveMap, t));
      return sendJson(res, 200, { tasks: alive.map((t) => taskWithDetails(db, t)) });
    }

    if (method === 'GET' && pathname === '/api/tasks/workspace') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare('SELECT * FROM tasks WHERE workspace_user_id = ? ORDER BY created_at DESC').all(user.id);
      const aliveMap = aliveResolutionKeysByWorkspace(db);
      const alive = rows.filter((t) => taskIsAlive(aliveMap, t));
      return sendJson(res, 200, { tasks: alive.map((t) => taskWithDetails(db, t)) });
    }

    if (method === 'GET' && pathname === '/api/tasks/assignable-users') {
      const user = requireAuth(req, res);
      if (!user) return;
      const taskId = url.searchParams.get('taskId') || '';
      let allowed = null;
      if (taskId) {
        const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
        if (!task) return sendJson(res, 404, { error: 'تسک پیدا نشد.' });
        if (task.assigned_to_user_id !== user.id && task.workspace_user_id !== user.id) {
          return sendJson(res, 403, { error: 'دسترسی مجاز نیست.' });
        }
        allowed = allowedReferralTargetIds(db, user, task);
      }
      const rows = db.prepare('SELECT id, username, display_name, role FROM users WHERE disabled = 0 ORDER BY display_name').all();
      const people = db.prepare('SELECT id, user_id FROM people WHERE user_id IS NOT NULL').all();
      const personByUser = {};
      people.forEach((p) => { personByUser[p.user_id] = p.id; });
      const personNameByUser = {};
      db.prepare('SELECT user_id, full_name FROM people WHERE user_id IS NOT NULL').all()
        .forEach((p) => { personNameByUser[p.user_id] = p.full_name; });
      return sendJson(res, 200, {
        users: rows
          .filter((u) => u.id !== user.id && (allowed === null || allowed.has(Number(u.id))))
          .map((u) => ({
            id: u.id,
            username: u.username,
            displayName: personNameByUser[u.id] || u.display_name || u.username,
            role: u.role,
            personId: personByUser[u.id] || null,
          })),
      });
    }

    if (method === 'GET' && pathname === '/api/tasks/approved') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare(`
        SELECT a.*, t.meeting_id, t.resolution_id, t.workspace_user_id
        FROM task_actions a JOIN tasks t ON t.id = a.task_id
        WHERE t.workspace_user_id = ? AND a.status = 'approved' AND a.applied_at IS NULL
        ORDER BY a.reviewed_at ASC
      `).all(user.id);
      const people = db.prepare('SELECT id, user_id FROM people WHERE user_id IS NOT NULL').all();
      const personByUser = {};
      people.forEach((p) => { personByUser[p.user_id] = p.id; });
      return sendJson(res, 200, {
        actions: rows.map((a) => ({
          actionId: a.id,
          taskId: a.task_id,
          meetingId: a.meeting_id,
          resolutionId: a.resolution_id,
          actorName: a.actor_name,
          actorUserId: a.actor_user_id,
          actorPersonId: personByUser[a.actor_user_id] || null,
          date: a.date,
          progress: a.progress,
          note: a.note,
          attachments: parseJsonArray(a.attachments),
          reviewedAt: a.reviewed_at,
        })),
      });
    }

    if (method === 'POST' && pathname === '/api/tasks') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const assignedTo = Number(body.assignedToUserId);
      const target = db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(assignedTo);
      if (!target) return sendJson(res, 400, { error: 'فرد مسئول اقدام پیدا نشد یا حساب او غیرفعال است.' });
      if (target.id === user.id) return sendJson(res, 400, { error: 'ارجاع به خودتان لازم نیست؛ اقدام را مستقیم ثبت کنید.' });
      const fromTaskId = String(body.fromTaskId || '').trim().slice(0, 80);
      let workspaceUserId = user.id;
      let parentTaskId = null;
      let meetingId = String(body.meetingId || '').trim().slice(0, 120);
      let resolutionId = String(body.resolutionId || '').trim().slice(0, 120);
      if (fromTaskId) {
        /* ارجاع از روی یک تسک موجود: گیرندهٔ تسک می‌تواند کار را به زیرمجموعهٔ واحد خودش
           یا به دبیر جلسه (برای برگرداندن کار) ارجاع دهد. */
        const parent = db.prepare('SELECT * FROM tasks WHERE id = ?').get(fromTaskId);
        if (!parent) return sendJson(res, 404, { error: 'تسک مبدأ پیدا نشد.' });
        if (parent.assigned_to_user_id !== user.id) {
          return sendJson(res, 403, { error: 'فقط گیرندهٔ همین تسک می‌تواند آن را ارجاع دهد.' });
        }
        if (parent.status === 'cancelled') return sendJson(res, 409, { error: 'این ارجاع لغو شده است.' });
        const allowed = allowedReferralTargetIds(db, user, parent);
        if (allowed !== null && !allowed.has(Number(assignedTo))) {
          return sendJson(res, 403, {
            error: 'فقط به افراد زیرمجموعهٔ واحد خودتان یا دبیر جلسه می‌توانید ارجاع دهید؛ برای بیرون از واحد، کار را به دبیر برگردانید.',
          });
        }
        workspaceUserId = parent.workspace_user_id;
        parentTaskId = parent.id;
        meetingId = parent.meeting_id;
        resolutionId = parent.resolution_id;
      } else {
        if (!meetingId || !resolutionId) return sendJson(res, 400, { error: 'مصوبه مشخص نیست.' });
      }
      /* مصوبه باید در صورت‌جلسه‌های دبیر (صاحب ورک‌اسپیس) وجود داشته باشد. */
      const wsRow = db.prepare('SELECT payload FROM workspaces WHERE user_id = ?').get(workspaceUserId);
      let found = null;
      try {
        if (wsRow) {
          const data = JSON.parse(wsRow.payload);
          const m = (data.meetings || []).find((x) => x && x.id === meetingId);
          const r = m && (m.resolutions || []).find((x) => x && x.id === resolutionId);
          if (m && r) found = { meeting: m, resolution: r };
        }
      } catch { found = null; }
      if (!found) return sendJson(res, 404, { error: 'مصوبه در صورت‌جلسه‌های شما پیدا نشد.' });
      const progressFrom = Math.max(0, Math.min(100, Math.round(Number(body.progressFrom) || 0)));
      const progressTo = Math.max(progressFrom, Math.min(100, Math.round(Number(body.progressTo) || 100)));
      const id = 'tsk-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const ts = nowIso();
      db.prepare(`
        INSERT INTO tasks (id, workspace_user_id, meeting_id, resolution_id, resolution_title, meeting_title,
          meeting_date, assigned_to_user_id, assignee_name, created_by_user_id, creator_name, title, description,
          due, progress_from, progress_to, status, source, parent_task_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 'referral', ?, ?, ?)
      `).run(
        id, workspaceUserId, meetingId, resolutionId,
        String(found.resolution.title || body.resolutionTitle || '').slice(0, 300),
        String(found.meeting.title || body.meetingTitle || '').slice(0, 300),
        String(found.meeting.date || body.meetingDate || '').slice(0, 30),
        target.id, personFullNameByUser(db, target.id) || target.display_name || target.username,
        user.id, personFullNameByUser(db, user.id) || user.display_name || user.username,
        String(body.title || '').trim().slice(0, 300),
        String(body.description || '').trim().slice(0, 3000),
        String(body.due || '').trim().slice(0, 30),
        progressFrom, progressTo, parentTaskId, ts, ts
      );
      return sendJson(res, 201, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)) });
    }

    const taskActionMatch = /^\/api\/tasks\/([A-Za-z0-9_-]+)\/actions$/.exec(pathname);
    if (taskActionMatch && method === 'POST') {
      const user = requireAuth(req, res);
      if (!user) return;
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskActionMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'تسک پیدا نشد.' });
      if (task.assigned_to_user_id !== user.id) return sendJson(res, 403, { error: 'این تسک به حساب شما ارجاع نشده است.' });
      if (task.status === 'cancelled') return sendJson(res, 409, { error: 'این ارجاع لغو شده است.' });
      if (task.status === 'approved') return sendJson(res, 409, { error: 'این ارجاع قبلاً تأیید و بسته شده است.' });
      const body = await readJson(req, maxBody);
      const note = String(body.note || '').trim().slice(0, 2000);
      if (!note) return sendJson(res, 400, { error: 'شرح اقدام لازم است.' });
      const progress = Math.max(0, Math.min(100, Math.round(Number(body.progress) || 0)));
      const date = String(body.date || '').trim().slice(0, 20);
      let attachments = [];
      if (Array.isArray(body.attachments)) {
        attachments = body.attachments.slice(0, 20).map((a) => ({
          id: String((a && a.id) || ''),
          name: String((a && a.name) || ''),
          size: Number(a && a.size) || 0,
          mime: String((a && a.mime) || ''),
        })).filter((a) => a.id);
      }
      const id = 'tac-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      const ts = nowIso();
      const actorName = personFullNameByUser(db, user.id) || user.display_name || user.username;
      db.prepare(`
        INSERT INTO task_actions (id, task_id, actor_user_id, actor_name, date, progress, note, attachments, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(id, task.id, user.id, actorName, date, progress, note, JSON.stringify(attachments), ts);
      db.prepare("UPDATE tasks SET status = 'submitted', updated_at = ? WHERE id = ?").run(ts, task.id);
      return sendJson(res, 201, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) });
    }

    const taskReviewMatch = /^\/api\/tasks\/([A-Za-z0-9_-]+)\/actions\/([A-Za-z0-9_-]+)\/(approve|return)$/.exec(pathname);
    if (taskReviewMatch && method === 'POST') {
      const user = requireAuth(req, res);
      if (!user) return;
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskReviewMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'تسک پیدا نشد.' });
      if (task.workspace_user_id !== user.id) {
        return sendJson(res, 403, { error: 'تأیید اقدام فقط توسط دبیر/صاحب صورت‌جلسه انجام می‌شود.' });
      }
      const action = db.prepare('SELECT * FROM task_actions WHERE id = ? AND task_id = ?').get(taskReviewMatch[2], task.id);
      if (!action) return sendJson(res, 404, { error: 'اقدام پیدا نشد.' });
      if (action.status !== 'pending') return sendJson(res, 409, { error: 'این اقدام قبلاً بررسی شده است.' });
      const body = await readJson(req, maxBody);
      const ts = nowIso();
      const reviewer = user.display_name || user.username;
      if (taskReviewMatch[3] === 'approve') {
        let progress = action.progress;
        if (body.progress !== undefined && body.progress !== null && body.progress !== '') {
          progress = Math.max(0, Math.min(100, Math.round(Number(body.progress) || 0)));
        }
        db.prepare("UPDATE task_actions SET status = 'approved', progress = ?, reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ? WHERE id = ?")
          .run(progress, user.id, reviewer, ts, action.id);
        /* تسک «مسئول پیگیری مصوبه» پس از تأیید باز می‌ماند تا مسئول بتواند اقدام بعدی را ثبت کند. */
        const nextStatus = task.source === 'owner' ? 'open' : 'approved';
        db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(nextStatus, ts, task.id);
      } else {
        const note = String(body.note || '').trim().slice(0, 1000);
        db.prepare("UPDATE task_actions SET status = 'returned', review_note = ?, reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = ? WHERE id = ?")
          .run(note, user.id, reviewer, ts, action.id);
        db.prepare("UPDATE tasks SET status = 'open', updated_at = ? WHERE id = ?").run(ts, task.id);
      }
      return sendJson(res, 200, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) });
    }

    const taskCancelMatch = /^\/api\/tasks\/([A-Za-z0-9_-]+)\/cancel$/.exec(pathname);
    if (taskCancelMatch && method === 'POST') {
      const user = requireAuth(req, res);
      if (!user) return;
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskCancelMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'تسک پیدا نشد.' });
      if (task.workspace_user_id !== user.id) return sendJson(res, 403, { error: 'لغو ارجاع فقط توسط دبیر/صاحب صورت‌جلسه انجام می‌شود.' });
      db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), task.id);
      suppressOwnerTask(db, task);
      return sendJson(res, 200, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) });
    }

    const taskAppliedMatch = /^\/api\/tasks\/actions\/([A-Za-z0-9_-]+)\/applied$/.exec(pathname);
    if (taskAppliedMatch && method === 'POST') {
      const user = requireAuth(req, res);
      if (!user) return;
      const action = db.prepare(`
        SELECT a.id, t.workspace_user_id FROM task_actions a JOIN tasks t ON t.id = a.task_id WHERE a.id = ?
      `).get(taskAppliedMatch[1]);
      if (!action) return sendJson(res, 404, { error: 'اقدام پیدا نشد.' });
      if (action.workspace_user_id !== user.id) return sendJson(res, 403, { error: 'دسترسی مجاز نیست.' });
      db.prepare('UPDATE task_actions SET applied_at = ? WHERE id = ?').run(nowIso(), action.id);
      return sendJson(res, 200, { ok: true });
    }

    /* ---------------- درخواست ساخت حساب کاربری ---------------- */

    if (method === 'POST' && pathname === '/api/account-requests') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      let person = null;
      if (body.personId) person = db.prepare('SELECT * FROM people WHERE id = ?').get(Number(body.personId));
      if (!person && body.personName) person = findPersonByName(db, String(body.personName));
      if (!person) return sendJson(res, 400, { error: 'فرد در چارت افراد پیدا نشد.' });
      if (person.user_id) return sendJson(res, 409, { error: 'برای این فرد حساب کاربری وجود دارد.' });
      const pending = db.prepare("SELECT * FROM account_requests WHERE status = 'pending' AND person_id = ?").get(person.id);
      if (pending) return sendJson(res, 200, { pending: true, request: pending });
      const info = db.prepare(`
        INSERT INTO account_requests (person_id, person_name, requested_by, requested_by_name, note, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'pending', ?)
      `).run(person.id, person.full_name, user.id, user.display_name || user.username,
        String(body.note || '').trim().slice(0, 300), nowIso());
      return sendJson(res, 201, { request: db.prepare('SELECT * FROM account_requests WHERE id = ?').get(info.lastInsertRowid) });
    }

    if (method === 'GET' && pathname === '/api/admin/account-requests') {
      const user = requireRole(req, res, ['admin', 'manager']);
      if (!user) return;
      const rows = db.prepare('SELECT * FROM account_requests ORDER BY created_at DESC LIMIT 200').all();
      return sendJson(res, 200, { requests: rows });
    }

    const acctReqMatch = /^\/api\/admin\/account-requests\/(\d+)\/(approve|reject)$/.exec(pathname);
    if (acctReqMatch && method === 'POST') {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      const reqRow = db.prepare('SELECT * FROM account_requests WHERE id = ?').get(Number(acctReqMatch[1]));
      if (!reqRow) return sendJson(res, 404, { error: 'درخواست پیدا نشد.' });
      if (reqRow.status !== 'pending') return sendJson(res, 409, { error: 'این درخواست قبلاً بررسی شده است.' });
      const ts = nowIso();
      if (acctReqMatch[2] === 'reject') {
        db.prepare("UPDATE account_requests SET status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(ts, actor.id, reqRow.id);
        return sendJson(res, 200, { ok: true });
      }
      const person = db.prepare('SELECT * FROM people WHERE id = ?').get(reqRow.person_id);
      if (!person) return sendJson(res, 404, { error: 'فرد پیدا نشد.' });
      if (person.user_id) return sendJson(res, 409, { error: 'برای این فرد قبلاً حساب ساخته شده است.' });
      const body = await readJson(req, maxBody);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const role = ROLES.includes(body.role) ? body.role : 'user';
      if (!USERNAME_RE.test(username)) return sendJson(res, 400, { error: 'نام کاربری باید ۳ تا ۳۲ کاراکتر لاتین/عدد/._- باشد.' });
      if (password.length < cfg.passwordMinLength) {
        return sendJson(res, 400, { error: 'رمز عبور باید حداقل ' + cfg.passwordMinLength + ' کاراکتر باشد.' });
      }
      const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (exists) return sendJson(res, 409, { error: 'این نام کاربری قبلاً ثبت شده است.' });
      const salt = makeSalt();
      const info = db.prepare(`
        INSERT INTO users (username, display_name, role, password_hash, password_salt, disabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `).run(username, person.full_name, role, hashPassword(password, salt), salt, ts, ts);
      db.prepare('UPDATE people SET user_id = ?, updated_at = ? WHERE id = ?').run(info.lastInsertRowid, ts, person.id);
      db.prepare("UPDATE account_requests SET status = 'approved', reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(ts, actor.id, reqRow.id);
      const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, { user: publicUser(created), ok: true });
    }

    if (method === 'GET' && pathname === '/api/admin/tasks') {
      const user = requireRole(req, res, ['admin', 'manager']);
      if (!user) return;
      const rows = db.prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT 500').all();
      /* فقط ارجاع‌هایی که مصوبه‌شان هنوز در صورت‌جلسهٔ کاربر وجود دارد؛ ارجاع‌های
         یتیم (بعد از حذف صورت‌جلسه/مصوبه) در فهرست و آمار مدیریت نمی‌آیند. */
      const aliveMap = aliveResolutionKeysByWorkspace(db);
      const alive = rows.filter((t) => taskIsAlive(aliveMap, t));
      return sendJson(res, 200, { tasks: alive.map((t) => taskWithDetails(db, t)) });
    }

    /* ویرایش/حذف ارجاع‌ها توسط مدیر سیستم (برای پاک‌سازی ارجاع‌های اشتباه یا تستی). */
    const adminTaskMatch = /^\/api\/admin\/tasks\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (adminTaskMatch) {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(adminTaskMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'ارجاع پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        if (typeof body.title === 'string') {
          updates.push('title = ?'); params.push(body.title.trim().slice(0, 300));
        }
        if (typeof body.description === 'string') {
          updates.push('description = ?'); params.push(body.description.trim().slice(0, 3000));
        }
        if (typeof body.due === 'string') {
          updates.push('due = ?'); params.push(body.due.trim().slice(0, 30));
        }
        if (typeof body.status === 'string' && ['open', 'submitted', 'approved', 'cancelled'].includes(body.status)) {
          updates.push('status = ?'); params.push(body.status);
        }
        if (!updates.length) return sendJson(res, 400, { error: 'چیزی برای تغییر ارسال نشد.' });
        updates.push('updated_at = ?'); params.push(nowIso(), task.id);
        db.prepare('UPDATE tasks SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
        return sendJson(res, 200, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) });
      }
      if (method === 'DELETE') {
        const actionIds = db.prepare('SELECT id FROM task_actions WHERE task_id = ?').all(task.id).map((a) => a.id);
        db.prepare('DELETE FROM task_actions WHERE task_id = ?').run(task.id);
        db.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
        suppressOwnerTask(db, task);
        unapplyTaskHistory(db, task.workspace_user_id, actionIds);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    const adminTaskActionMatch = /^\/api\/admin\/tasks\/([A-Za-z0-9_-]+)\/actions\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (adminTaskActionMatch && (method === 'DELETE' || method === 'PATCH')) {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(adminTaskActionMatch[1]);
      if (!task) return sendJson(res, 404, { error: 'ارجاع پیدا نشد.' });
      const action = db.prepare('SELECT * FROM task_actions WHERE id = ? AND task_id = ?').get(adminTaskActionMatch[2], task.id);
      if (!action) return sendJson(res, 404, { error: 'اقدام پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        const appliedPatch = {};
        if (typeof body.date === 'string' && body.date.trim() !== String(action.date || '')) {
          const date = body.date.trim().slice(0, 30);
          updates.push('date = ?'); params.push(date); appliedPatch.date = date;
        }
        if (body.progress !== undefined && body.progress !== null && body.progress !== '') {
          const progress = Math.max(0, Math.min(100, Math.round(Number(body.progress) || 0)));
          if (progress !== Number(action.progress || 0)) {
            updates.push('progress = ?'); params.push(progress); appliedPatch.progress = progress;
          }
        }
        if (typeof body.note === 'string' && body.note.trim() !== String(action.note || '')) {
          const note = body.note.trim().slice(0, 2000);
          updates.push('note = ?'); params.push(note); appliedPatch.note = note;
        }
        if (typeof body.status === 'string' && ['pending', 'approved', 'returned'].includes(body.status) && body.status !== action.status) {
          updates.push('status = ?'); params.push(body.status);
        }
        if (!updates.length) return sendJson(res, 400, { error: 'چیزی برای تغییر ارسال نشد.' });
        db.prepare('UPDATE task_actions SET ' + updates.join(', ') + ' WHERE id = ?').run(...params, action.id);
        if (action.applied_at && Object.keys(appliedPatch).length) {
          updateAppliedTaskHistory(db, task.workspace_user_id, action.id, appliedPatch);
        }
        return sendJson(res, 200, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) });
      }
      db.prepare('DELETE FROM task_actions WHERE id = ?').run(action.id);
      if (action.applied_at) unapplyTaskHistory(db, task.workspace_user_id, [action.id]);
      /* اگر تسک در انتظار تأیید یا تأییدشده بود، به حالت باز برگردد. */
      if (task.status === 'submitted' || task.status === 'approved') {
        db.prepare("UPDATE tasks SET status = 'open', updated_at = ? WHERE id = ?").run(nowIso(), task.id);
      }
      return sendJson(res, 200, { task: taskWithDetails(db, db.prepare('SELECT * FROM tasks WHERE id = ?').get(task.id)) });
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
      if (password.length < cfg.passwordMinLength) {
        return sendJson(res, 400, { error: 'رمز عبور باید حداقل ' + cfg.passwordMinLength + ' کاراکتر باشد.' });
      }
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
          if (pw.length < cfg.passwordMinLength) {
            return sendJson(res, 400, { error: 'رمز عبور باید حداقل ' + cfg.passwordMinLength + ' کاراکتر باشد.' });
          }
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

    /* ---------------- admin: ویرایش/حذف/بازگشایی صورت‌جلسهٔ کاربران ---------------- */

    const adminMeetingMatch = /^\/api\/admin\/workspaces\/(\d+)\/meetings\/([A-Za-z0-9_%.:-]+)(?:\/(reopen))?$/.exec(pathname);
    if (adminMeetingMatch) {
      const user = requireRole(req, res, ['admin']);
      if (!user) return;
      const targetUserId = Number(adminMeetingMatch[1]);
      let meetingId = adminMeetingMatch[2];
      try {
        meetingId = decodeURIComponent(meetingId);
      } catch {
        /* keep raw id */
      }
      const isReopen = Boolean(adminMeetingMatch[3]);
      const wsRow = db.prepare('SELECT revision, payload, device_name FROM workspaces WHERE user_id = ?').get(targetUserId);
      if (!wsRow) return sendJson(res, 404, { error: 'این کاربر دادهٔ همگام‌شده روی سرور ندارد.' });
      let data = null;
      try {
        data = JSON.parse(wsRow.payload || '{}');
      } catch {
        data = null;
      }
      if (!data || !Array.isArray(data.meetings)) {
        return sendJson(res, 400, { error: 'دادهٔ این کاربر ساختار معتبری ندارد.' });
      }
      const idx = data.meetings.findIndex((m) => m && m.id === meetingId);
      if (idx === -1) return sendJson(res, 404, { error: 'صورت‌جلسه در دادهٔ این کاربر پیدا نشد.' });
      const meeting = data.meetings[idx];
      const title = String(meeting.title || 'بدون عنوان');
      const now = nowIso();
      const actor = user.display_name || user.username;

      if (method === 'DELETE' && !isReopen) {
        data.meetings.splice(idx, 1);
        data.deletedMeetings = Array.isArray(data.deletedMeetings) ? data.deletedMeetings : [];
        data.deletedMeetings.push({ id: meetingId, at: now, by: actor });
        if (data.deletedMeetings.length > 500) data.deletedMeetings = data.deletedMeetings.slice(-500);
        pushWorkspaceAudit(data, 'delete', 'حذف صورت‌جلسه توسط مدیر سیستم: ' + title, meetingId, actor, now);
        /* ارجاع‌های همین صورت‌جلسه هم حذف می‌شوند تا در کارتابل و آمار مدیریت نمانند. */
        const goneTasks = db.prepare('SELECT id FROM tasks WHERE workspace_user_id = ? AND meeting_id = ?').all(targetUserId, meetingId);
        for (const gt of goneTasks) {
          db.prepare('DELETE FROM task_actions WHERE task_id = ?').run(gt.id);
          db.prepare('DELETE FROM tasks WHERE id = ?').run(gt.id);
        }
      } else if (isReopen && method === 'POST') {
        meeting.locked = false;
        meeting.lockedAt = null;
        meeting.lockedBy = null;
        meeting.reopenedBy = actor;
        meeting.reopenedAt = now;
        meeting.updatedAt = now;
        pushWorkspaceAudit(data, 'reopen', 'بازگشایی صورت‌جلسه برای ویرایش توسط مدیر سیستم: ' + title, meetingId, actor, now);
      } else if (method === 'PATCH' && !isReopen) {
        if (meeting.locked) {
          return sendJson(res, 409, { error: 'این صورت‌جلسه نهایی و ابلاغ شده است؛ برای ویرایش ابتدا «بازگشایی» را بزنید.' });
        }
        const body = await readJson(req, maxBody);
        const patch = (body && body.patch) ? body.patch : (body || {});
        const changed = applyAdminMeetingPatch(meeting, patch, actor, now);
        if (!changed.length) return sendJson(res, 400, { error: 'تغییری برای ثبت ارسال نشد.' });
        pushWorkspaceAudit(data, 'admin-edit', 'ویرایش صورت‌جلسه توسط مدیر سیستم (' + changed.join('، ') + '): ' + title, meetingId, actor, now);
      } else {
        return sendJson(res, 405, { error: 'Method not allowed' });
      }

      const nextRevision = Number(wsRow.revision || 0) + 1;
      db.prepare('UPDATE workspaces SET revision = ?, payload = ?, updated_at = ?, device_name = ? WHERE user_id = ?')
        .run(nextRevision, JSON.stringify(data), now, wsRow.device_name || '', targetUserId);
      return sendJson(res, 200, {
        ok: true,
        revision: nextRevision,
        updatedAt: now,
        userId: targetUserId,
        meetingId,
        deleted: method === 'DELETE',
        meeting: data.meetings.find((m) => m && m.id === meetingId) || null,
      });
    }

    /* ---------------- admin: ویرایش مصوبه و اقدام‌های تاریخچهٔ مصوبه ---------------- */

    const adminHistoryMatch = /^\/api\/admin\/workspaces\/(\d+)\/meetings\/([A-Za-z0-9_%.:-]+)\/resolutions\/([A-Za-z0-9_%.:-]+)\/history\/([A-Za-z0-9_%.:-]+)$/.exec(pathname);
    const adminResolutionMatch = /^\/api\/admin\/workspaces\/(\d+)\/meetings\/([A-Za-z0-9_%.:-]+)\/resolutions\/([A-Za-z0-9_%.:-]+)$/.exec(pathname);
    if (adminHistoryMatch || adminResolutionMatch) {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      const match = adminHistoryMatch || adminResolutionMatch;
      const targetUserId = Number(match[1]);
      const meetingId = safeDecodeSegment(match[2]);
      const resolutionId = safeDecodeSegment(match[3]);
      const wsRow = db.prepare('SELECT revision, payload, device_name FROM workspaces WHERE user_id = ?').get(targetUserId);
      if (!wsRow) return sendJson(res, 404, { error: 'این کاربر دادهٔ همگام‌شده روی سرور ندارد.' });
      let data = null;
      try {
        data = JSON.parse(wsRow.payload || '{}');
      } catch {
        data = null;
      }
      if (!data || !Array.isArray(data.meetings)) {
        return sendJson(res, 400, { error: 'دادهٔ این کاربر ساختار معتبری ندارد.' });
      }
      const meeting = data.meetings.find((x) => x && x.id === meetingId);
      if (!meeting) return sendJson(res, 404, { error: 'صورت‌جلسه در دادهٔ این کاربر پیدا نشد.' });
      const resolution = (meeting.resolutions || []).find((r) => r && r.id === resolutionId);
      if (!resolution) return sendJson(res, 404, { error: 'مصوبه در این صورت‌جلسه پیدا نشد.' });
      const now = nowIso();
      const actorName = actor.display_name || actor.username;
      const resTitle = String(resolution.title || 'بدون عنوان');

      if (adminHistoryMatch) {
        const hid = safeDecodeSegment(adminHistoryMatch[4]);
        resolution.history = Array.isArray(resolution.history) ? resolution.history : [];
        let hIdx = resolution.history.findIndex((h) => h && h.id === hid);
        if (hIdx === -1 && /^idx:\d+$/.test(hid)) hIdx = Number(hid.slice(4));
        if (hIdx < 0 || hIdx >= resolution.history.length) {
          return sendJson(res, 404, { error: 'اقدام موردنظر در تاریخچهٔ مصوبه پیدا نشد.' });
        }
        const entry = resolution.history[hIdx];
        if (method === 'DELETE') {
          resolution.history.splice(hIdx, 1);
          recomputeResolutionFromHistory(resolution);
          pushWorkspaceAudit(data, 'admin-edit', 'حذف اقدام از تاریخچهٔ مصوبه توسط مدیر سیستم: ' + resTitle, meetingId, actorName, now);
        } else if (method === 'PATCH') {
          const body = await readJson(req, maxBody);
          const changed = [];
          if (typeof body.date === 'string' && body.date.trim() !== String(entry.date || '')) {
            entry.date = body.date.trim().slice(0, 30); changed.push('date');
          }
          if (body.progress !== undefined && body.progress !== null && body.progress !== '') {
            const p = Math.max(0, Math.min(100, Math.round(Number(body.progress) || 0)));
            if (p !== Number(entry.progress || 0)) { entry.progress = p; changed.push('progress'); }
          }
          if (typeof body.note === 'string' && body.note.trim() !== String(entry.note || '')) {
            entry.note = body.note.trim().slice(0, 3000); changed.push('note');
          }
          if (typeof body.actor === 'string' && body.actor.trim() !== String(entry.actor || '')) {
            entry.actor = body.actor.trim().slice(0, 120); changed.push('actor');
          }
          if (!changed.length) return sendJson(res, 400, { error: 'تغییری برای ثبت ارسال نشد.' });
          recomputeResolutionFromHistory(resolution);
          pushWorkspaceAudit(data, 'admin-edit', 'ویرایش اقدام تاریخچهٔ مصوبه توسط مدیر سیستم (' + changed.join('، ') + '): ' + resTitle, meetingId, actorName, now);
        } else {
          return sendJson(res, 405, { error: 'Method not allowed' });
        }
      } else {
        if (method !== 'PATCH') return sendJson(res, 405, { error: 'Method not allowed' });
        const body = await readJson(req, maxBody);
        const changed = [];
        if (typeof body.title === 'string' && body.title.trim() !== String(resolution.title || '')) {
          resolution.title = body.title.trim().slice(0, 300); changed.push('title');
        }
        if (typeof body.note === 'string' && body.note.trim() !== String(resolution.note || '')) {
          resolution.note = body.note.trim().slice(0, 3000); changed.push('note');
        }
        if (typeof body.due === 'string' && body.due.trim() !== String(resolution.due || '')) {
          resolution.due = body.due.trim().slice(0, 30); changed.push('due');
        }
        if (body.progress !== undefined && body.progress !== null && body.progress !== '') {
          const p = Math.max(0, Math.min(100, Math.round(Number(body.progress) || 0)));
          if (p !== Number(resolution.progress || 0)) { resolution.progress = p; changed.push('progress'); }
        }
        if (typeof body.status === 'string' && ['open', 'in_progress', 'done', 'cancelled'].includes(body.status) && body.status !== String(resolution.status || 'open')) {
          resolution.status = body.status; changed.push('status');
        }
        if (!changed.length) return sendJson(res, 400, { error: 'تغییری برای ثبت ارسال نشد.' });
        pushWorkspaceAudit(data, 'admin-edit', 'ویرایش مصوبه توسط مدیر سیستم (' + changed.join('، ') + '): ' + resTitle, meetingId, actorName, now);
      }

      meeting.updatedAt = now;
      meeting.adminEditedAt = now;
      meeting.adminEditedBy = actorName;
      const nextRevision = Number(wsRow.revision || 0) + 1;
      db.prepare('UPDATE workspaces SET revision = ?, payload = ?, updated_at = ?, device_name = ? WHERE user_id = ?')
        .run(nextRevision, JSON.stringify(data), now, wsRow.device_name || '', targetUserId);
      return sendJson(res, 200, {
        ok: true,
        revision: nextRevision,
        updatedAt: now,
        userId: targetUserId,
        meetingId,
        resolutionId,
        resolution,
      });
    }

    /* ---------------- people directory (چارت افراد) ---------------- */

    if (method === 'GET' && pathname === '/api/people') {
      const user = requireAuth(req, res);
      if (!user) return;
      const rows = db.prepare('SELECT * FROM people WHERE active = 1 ORDER BY full_name').all();
      let updatedAt = null;
      for (const r of rows) if (!updatedAt || r.updated_at > updatedAt) updatedAt = r.updated_at;
      return sendJson(res, 200, { people: peopleWithRelations(db, rows), updatedAt });
    }

    if (method === 'POST' && pathname === '/api/people-requests') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const fullName = String(body.fullName || '').trim().slice(0, 120);
      if (!fullName) return sendJson(res, 400, { error: 'نام و نام خانوادگی لازم است.' });
      const existing = findPersonByName(db, fullName);
      if (existing) return sendJson(res, 200, { alreadyExists: true, person: publicPerson(existing) });
      const pending = db.prepare("SELECT * FROM people_requests WHERE status = 'pending'").all()
        .find((r) => normalizeName(r.full_name) === normalizeName(fullName));
      if (pending) return sendJson(res, 200, { pending: true, request: publicPersonRequest(pending) });
      const info = db.prepare(`
        INSERT INTO people_requests (requested_by, full_name, position, org, kind, note, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(user.id, fullName, String(body.position || '').trim().slice(0, 120),
        String(body.org || '').trim().slice(0, 120), body.kind === 'external' ? 'external' : 'internal',
        String(body.note || '').trim().slice(0, 300), nowIso());
      const row = db.prepare('SELECT * FROM people_requests WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, { request: publicPersonRequest(row) });
    }

    /* ---------------- دفتر تلفن مشترک (phonebook) ---------------- */

    if (method === 'GET' && pathname === '/api/phonebook') {
      const user = requireRoleOrModule(req, res, [], 'phonebook');
      if (!user) return;
      const rows = db.prepare('SELECT * FROM phonebook ORDER BY name COLLATE NOCASE').all();
      let updatedAt = null;
      for (const r of rows) if (!updatedAt || r.updated_at > updatedAt) updatedAt = r.updated_at;
      return sendJson(res, 200, { entries: rows.map((r) => publicPhonebookEntry(db, r)), updatedAt });
    }

    if (method === 'POST' && pathname === '/api/phonebook') {
      const user = requireRoleOrModule(req, res, [], 'phonebook');
      if (!user) return;
      const body = await readJson(req, maxBody);
      const name = String(body.name || '').trim().slice(0, 120);
      if (!name) return sendJson(res, 400, { error: 'نام مخاطب یا سازمان لازم است.' });
      const phones = cleanPhones(body.phones);
      if (!phones.length) return sendJson(res, 400, { error: 'حداقل یک شمارهٔ تماس معتبر وارد کنید.' });
      /* جلوگیری از ثبت تکراری: اگر شماره از قبل برای مخاطب دیگری ثبت شده باشد،
         به‌جای ساخت رکورد جدید، همان مخاطب را برمی‌گردانیم تا اطلاعات به آن اضافه شود. */
      for (const p of phones) {
        const owner = findPhoneOwner(db, p.normalized);
        if (owner) return sendJson(res, 409, phoneConflictPayload(db, owner, p.number));
      }
      const ts = nowIso();
      const actorName = user.displayName || user.username || '';
      const info = db.prepare(`
        INSERT INTO phonebook (name, org, position, kind, email, address, notes, tags, birth_date, dates,
          created_by, updated_by, created_by_name, updated_by_name, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        name,
        String(body.org || '').trim().slice(0, 120),
        String(body.position || '').trim().slice(0, 120),
        body.kind === 'external' ? 'external' : 'internal',
        String(body.email || '').trim().slice(0, 120),
        String(body.address || '').trim().slice(0, 200),
        String(body.notes || '').trim().slice(0, 1000),
        JSON.stringify(cleanTags(body.tags)),
        String(body.birthDate || '').trim().slice(0, 40),
        JSON.stringify(cleanDates(body.dates)),
        user.id, user.id, actorName, actorName, ts, ts,
      );
      const entryId = Number(info.lastInsertRowid);
      const ins = db.prepare('INSERT INTO phonebook_numbers (entry_id, label, number, normalized, created_at) VALUES (?, ?, ?, ?, ?)');
      for (const p of phones) ins.run(entryId, p.label, p.number, p.normalized, ts);
      return sendJson(res, 201, { entry: phonebookEntryById(db, entryId) });
    }

    const pbMergeMatch = /^\/api\/phonebook\/(\d+)\/merge$/.exec(pathname);
    if (pbMergeMatch && method === 'POST') {
      const user = requireRoleOrModule(req, res, [], 'phonebook');
      if (!user) return;
      const entryId = Number(pbMergeMatch[1]);
      const row = db.prepare('SELECT * FROM phonebook WHERE id = ?').get(entryId);
      if (!row) return sendJson(res, 404, { error: 'مخاطب پیدا نشد.' });
      const body = await readJson(req, maxBody);
      const phones = cleanPhones(body.phones);
      for (const p of phones) {
        const owner = findPhoneOwner(db, p.normalized, entryId);
        if (owner) return sendJson(res, 409, phoneConflictPayload(db, owner, p.number));
      }
      const ts = nowIso();
      const existingNorm = new Set(
        db.prepare('SELECT normalized FROM phonebook_numbers WHERE entry_id = ?').all(entryId).map((r) => r.normalized),
      );
      const ins = db.prepare('INSERT INTO phonebook_numbers (entry_id, label, number, normalized, created_at) VALUES (?, ?, ?, ?, ?)');
      let addedPhones = 0;
      for (const p of phones) {
        if (existingNorm.has(p.normalized)) continue;
        ins.run(entryId, p.label, p.number, p.normalized, ts);
        existingNorm.add(p.normalized);
        addedPhones += 1;
      }
      /* فقط فیلدهای خالی را پر می‌کنیم تا اطلاعات موجود از بین نرود. */
      const updates = [];
      const params = [];
      const fillIfEmpty = (col, value) => {
        const val = String(value || '').trim();
        if (val && !String(row[col] || '').trim()) { updates.push(col + ' = ?'); params.push(val); }
      };
      fillIfEmpty('org', String(body.org || '').slice(0, 120));
      fillIfEmpty('position', String(body.position || '').slice(0, 120));
      fillIfEmpty('email', String(body.email || '').slice(0, 120));
      fillIfEmpty('address', String(body.address || '').slice(0, 200));
      fillIfEmpty('birth_date', String(body.birthDate || '').slice(0, 40));
      let notes = String(row.notes || '');
      const incomingNotes = String(body.notes || '').trim().slice(0, 1000);
      if (incomingNotes && notes.indexOf(incomingNotes) === -1) notes = notes ? (notes + '\n' + incomingNotes) : incomingNotes;
      const incomingName = String(body.name || '').trim().slice(0, 120);
      if (incomingName && normalizeName(incomingName) !== normalizeName(row.name)) {
        const aliasNote = 'نام دیگر: ' + incomingName;
        if (notes.indexOf(aliasNote) === -1) notes = notes ? (notes + '\n' + aliasNote) : aliasNote;
      }
      updates.push('notes = ?');
      params.push(notes.slice(0, 1000));
      let tags = [];
      try { tags = JSON.parse(row.tags || '[]'); } catch { tags = []; }
      const mergedTags = cleanTags(tags.concat(Array.isArray(body.tags) ? body.tags : []));
      updates.push('tags = ?');
      params.push(JSON.stringify(mergedTags));
      let dates = [];
      try { dates = JSON.parse(row.dates || '[]'); } catch { dates = []; }
      const mergedDates = cleanDates((Array.isArray(dates) ? dates : []).concat(Array.isArray(body.dates) ? body.dates : []));
      updates.push('dates = ?');
      params.push(JSON.stringify(mergedDates));
      updates.push('updated_at = ?', 'updated_by = ?', 'updated_by_name = ?');
      params.push(ts, user.id, user.displayName || user.username || '', entryId);
      db.prepare('UPDATE phonebook SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
      return sendJson(res, 200, { entry: phonebookEntryById(db, entryId), addedPhones });
    }

    const pbEntryMatch = /^\/api\/phonebook\/(\d+)$/.exec(pathname);
    if (pbEntryMatch) {
      const user = requireRoleOrModule(req, res, [], 'phonebook');
      if (!user) return;
      const entryId = Number(pbEntryMatch[1]);
      const row = db.prepare('SELECT * FROM phonebook WHERE id = ?').get(entryId);
      if (!row) return sendJson(res, 404, { error: 'مخاطب پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        if (typeof body.name === 'string') {
          const name = body.name.trim().slice(0, 120);
          if (!name) return sendJson(res, 400, { error: 'نام مخاطب یا سازمان لازم است.' });
          updates.push('name = ?'); params.push(name);
        }
        if (typeof body.org === 'string') { updates.push('org = ?'); params.push(body.org.trim().slice(0, 120)); }
        if (typeof body.position === 'string') { updates.push('position = ?'); params.push(body.position.trim().slice(0, 120)); }
        if (body.kind !== undefined) { updates.push('kind = ?'); params.push(body.kind === 'external' ? 'external' : 'internal'); }
        if (typeof body.email === 'string') { updates.push('email = ?'); params.push(body.email.trim().slice(0, 120)); }
        if (typeof body.address === 'string') { updates.push('address = ?'); params.push(body.address.trim().slice(0, 200)); }
        if (typeof body.notes === 'string') { updates.push('notes = ?'); params.push(body.notes.trim().slice(0, 1000)); }
        if (body.tags !== undefined) { updates.push('tags = ?'); params.push(JSON.stringify(cleanTags(body.tags))); }
        if (typeof body.birthDate === 'string') { updates.push('birth_date = ?'); params.push(body.birthDate.trim().slice(0, 40)); }
        if (body.dates !== undefined) { updates.push('dates = ?'); params.push(JSON.stringify(cleanDates(body.dates))); }
        let phonesToSet = null;
        if (body.phones !== undefined) {
          phonesToSet = cleanPhones(body.phones);
          if (!phonesToSet.length) return sendJson(res, 400, { error: 'حداقل یک شمارهٔ تماس معتبر وارد کنید.' });
          for (const p of phonesToSet) {
            const owner = findPhoneOwner(db, p.normalized, entryId);
            if (owner) return sendJson(res, 409, phoneConflictPayload(db, owner, p.number));
          }
        }
        const ts = nowIso();
        updates.push('updated_at = ?', 'updated_by = ?', 'updated_by_name = ?');
        params.push(ts, user.id, user.displayName || user.username || '', entryId);
        db.prepare('UPDATE phonebook SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
        if (phonesToSet) {
          db.prepare('DELETE FROM phonebook_numbers WHERE entry_id = ?').run(entryId);
          const ins = db.prepare('INSERT INTO phonebook_numbers (entry_id, label, number, normalized, created_at) VALUES (?, ?, ?, ?, ?)');
          for (const p of phonesToSet) ins.run(entryId, p.label, p.number, p.normalized, ts);
        }
        return sendJson(res, 200, { entry: phonebookEntryById(db, entryId) });
      }
      if (method === 'DELETE') {
        if (user.role !== 'admin' && user.role !== 'manager' && Number(row.created_by || 0) !== Number(user.id)) {
          return sendJson(res, 403, { error: 'حذف این مخاطب فقط توسط ثبت‌کننده یا مدیر امکان‌پذیر است.' });
        }
        db.prepare('DELETE FROM phonebook WHERE id = ?').run(entryId);
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (method === 'GET' && pathname === '/api/admin/people') {
      const user = requireRoleOrModule(req, res, ['admin', 'manager'], 'hr');
      if (!user) return;
      const people = peopleWithRelations(db, db.prepare('SELECT * FROM people ORDER BY active DESC, full_name').all());
      const requests = db.prepare(`
        SELECT r.*, u.username AS req_username, u.display_name AS req_display
        FROM people_requests r LEFT JOIN users u ON u.id = r.requested_by
        WHERE r.status = 'pending' ORDER BY r.created_at
      `).all().map(publicPersonRequest);
      return sendJson(res, 200, { people, requests, units: listUnits(db) });
    }

    if (method === 'POST' && pathname === '/api/admin/people') {
      const user = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!user) return;
      const body = await readJson(req, maxBody);
      const fullName = String(body.fullName || '').trim().slice(0, 120);
      if (!fullName) return sendJson(res, 400, { error: 'نام و نام خانوادگی لازم است.' });
      const existing = findPersonByName(db, fullName);
      if (existing) return sendJson(res, 409, { error: 'این فرد از قبل در چارت هست: ' + existing.full_name, existing: publicPerson(existing) });
      const ts = nowIso();
      const unitId = body.unitId ? Number(body.unitId) : null;
      const wantedPositions = Array.isArray(body.positionIds)
        ? body.positionIds
        : body.positionId
          ? [body.positionId]
          : [];
      const positionId = wantedPositions.length ? Number(wantedPositions[0]) : null;
      const info = db.prepare(`
        INSERT INTO people (full_name, position, org, kind, aliases, active, unit_id, position_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(fullName, String(body.position || '').trim().slice(0, 120), String(body.org || '').trim().slice(0, 120),
        body.kind === 'external' ? 'external' : 'internal', JSON.stringify(cleanAliases(body.aliases)), unitId, positionId, ts, ts);
      const row = db.prepare('SELECT * FROM people WHERE id = ?').get(info.lastInsertRowid);
      if (wantedPositions.length) setPersonPositions(db, row.id, wantedPositions, ts);
      if (body.isHead && unitId) db.prepare('UPDATE units SET head_person_id = ?, updated_at = ? WHERE id = ?').run(row.id, ts, unitId);
      return sendJson(res, 201, { person: peopleWithRelations(db, [row])[0] });
    }

    const personMatch = /^\/api\/admin\/people\/(\d+)$/.exec(pathname);
    if (personMatch) {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const personId = Number(personMatch[1]);
      const target = db.prepare('SELECT * FROM people WHERE id = ?').get(personId);
      if (!target) return sendJson(res, 404, { error: 'فرد پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        if (typeof body.fullName === 'string') {
          const fullName = body.fullName.trim().slice(0, 120);
          if (!fullName) return sendJson(res, 400, { error: 'نام و نام خانوادگی لازم است.' });
          const clash = findPersonByName(db, fullName, personId);
          if (clash) return sendJson(res, 409, { error: 'فرد دیگری با این نام در چارت هست: ' + clash.full_name });
          updates.push('full_name = ?'); params.push(fullName);
        }
        if (typeof body.position === 'string') { updates.push('position = ?'); params.push(body.position.trim().slice(0, 120)); }
        if (typeof body.org === 'string') { updates.push('org = ?'); params.push(body.org.trim().slice(0, 120)); }
        if (body.kind !== undefined) { updates.push('kind = ?'); params.push(body.kind === 'external' ? 'external' : 'internal'); }
        if (body.aliases !== undefined) { updates.push('aliases = ?'); params.push(JSON.stringify(cleanAliases(body.aliases))); }
        if (body.active !== undefined) { updates.push('active = ?'); params.push(body.active ? 1 : 0); }
        if (body.unitId !== undefined) { updates.push('unit_id = ?'); params.push(body.unitId ? Number(body.unitId) : null); }
        const wantsPositions = body.positionIds !== undefined || body.positionId !== undefined;
        if (!updates.length && body.isHead === undefined && !wantsPositions) return sendJson(res, 400, { error: 'چیزی برای تغییر ارسال نشد.' });
        if (updates.length) {
          updates.push('updated_at = ?'); params.push(nowIso(), personId);
          db.prepare('UPDATE people SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
        }
        if (wantsPositions) {
          const list = Array.isArray(body.positionIds)
            ? body.positionIds
            : body.positionId
              ? [body.positionId]
              : [];
          setPersonPositions(db, personId, list, nowIso());
        }
        if (body.unitId !== undefined && target.unit_id && Number(body.unitId || 0) !== target.unit_id) {
          db.prepare('UPDATE units SET head_person_id = NULL, updated_at = ? WHERE id = ? AND head_person_id = ?').run(nowIso(), target.unit_id, personId);
        }
        if (body.isHead !== undefined) {
          const unitId = body.unitId !== undefined ? (body.unitId ? Number(body.unitId) : null) : target.unit_id;
          if (unitId) {
            if (body.isHead) db.prepare('UPDATE units SET head_person_id = ?, updated_at = ? WHERE id = ?').run(personId, nowIso(), unitId);
            else db.prepare('UPDATE units SET head_person_id = NULL, updated_at = ? WHERE id = ? AND head_person_id = ?').run(nowIso(), unitId, personId);
          }
        }
        return sendJson(res, 200, { person: peopleWithRelations(db, [db.prepare('SELECT * FROM people WHERE id = ?').get(personId)])[0] });
      }
      if (method === 'DELETE') {
        db.prepare('UPDATE units SET head_person_id = NULL, updated_at = ? WHERE head_person_id = ?').run(nowIso(), personId);
        db.prepare('DELETE FROM person_positions WHERE person_id = ?').run(personId);
        db.prepare('DELETE FROM people WHERE id = ?').run(personId);
        return sendJson(res, 200, { ok: true });
      }
    }

    /* انتقال مسئولیت همهٔ مصوبه‌های یک فرد به فرد دیگر (در همهٔ ورک‌اسپیس‌های همگام‌شده).
       اگر toPersonId نبود، فرد از فهرست مسئولان حذف می‌شود (بدون جانشین). */
    const transferMatch = /^\/api\/admin\/people\/(\d+)\/transfer$/.exec(pathname);
    if (transferMatch && method === 'POST') {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const sourceId = Number(transferMatch[1]);
      const source = db.prepare('SELECT * FROM people WHERE id = ?').get(sourceId);
      if (!source) return sendJson(res, 404, { error: 'فرد پیدا نشد.' });
      const body = await readJson(req, maxBody);
      const toId = body && body.toPersonId ? Number(body.toPersonId) : null;
      let target = null;
      if (toId) {
        target = db.prepare('SELECT * FROM people WHERE id = ?').get(toId);
        if (!target) return sendJson(res, 404, { error: 'فرد مقصد پیدا نشد.' });
        if (target.id === sourceId) return sendJson(res, 400, { error: 'نمی‌توان مسئولیت را به خود فرد منتقل کرد.' });
      }
      const sourceNames = new Set();
      sourceNames.add(normalizeName(source.full_name));
      try {
        for (const a of JSON.parse(source.aliases || '[]')) sourceNames.add(normalizeName(a));
      } catch { /* ignore */ }
      const now = nowIso();
      const todayJ = todayJalaliStr();
      const actorName = actor.display_name || actor.username;
      const targetOwner = target ? { id: target.id, name: target.full_name } : null;
      let transferred = 0;
      let workspacesChanged = 0;

      const wsRows = db.prepare('SELECT user_id, revision, payload, device_name FROM workspaces').all();
      const updateWs = db.prepare('UPDATE workspaces SET revision = ?, payload = ?, updated_at = ?, device_name = ? WHERE user_id = ?');
      for (const wsRow of wsRows) {
        let data = null;
        try { data = JSON.parse(wsRow.payload || '{}'); } catch { data = null; }
        if (!data || !Array.isArray(data.meetings)) continue;
        let wsTransferred = 0;
        for (const meeting of data.meetings) {
          if (!meeting || !Array.isArray(meeting.resolutions)) continue;
          let meetingTouched = false;
          for (const r of meeting.resolutions) {
            if (!r) continue;
            let owners = [];
            if (Array.isArray(r.owners) && r.owners.length) {
              owners = r.owners.map((o) => (typeof o === 'string'
                ? { id: '', name: String(o).trim() }
                : { id: (o && o.id) || '', name: String((o && o.name) || '').trim() }))
                .filter((o) => o.name || o.id);
            } else if (r.owner || r.ownerId) {
              owners = [{ id: r.ownerId || '', name: String(r.owner || '').trim() }];
            }
            const legacyMatch = r.ownerId && Number(r.ownerId) === sourceId;
            const isSource = (o) => (o.id && Number(o.id) === sourceId)
              || (!o.id && sourceNames.has(normalizeName(o.name)))
              || (legacyMatch && normalizeName(o.name) === normalizeName(r.owner || ''));
            if (!owners.some(isSource) && !legacyMatch) continue;
            const before = owners.map((o) => (o.id || '') + '|' + o.name).join(';');
            const next = [];
            const seen = new Set();
            for (const o of owners) {
              const item = isSource(o) ? targetOwner : o;
              if (!item) continue;
              const key = item.id ? ('id:' + item.id) : ('n:' + normalizeName(item.name));
              if (seen.has(key)) continue;
              seen.add(key);
              next.push({ id: item.id || '', name: item.name || '' });
            }
            const after = next.map((o) => (o.id || '') + '|' + o.name).join(';');
            if (before === after) continue;
            r.owners = next;
            r.owner = next.length ? next[0].name : '';
            r.ownerId = next.length ? (next[0].id || '') : '';
            r.history = Array.isArray(r.history) ? r.history : [];
            r.history.push({
              actor: actorName,
              actorId: '',
              date: todayJ,
              progress: Number(r.progress) || 0,
              note: target
                ? ('انتقال مسئولیت از ' + source.full_name + ' به ' + target.full_name + ' توسط ' + actorName)
                : ('حذف مسئولیت ' + source.full_name + ' توسط ' + actorName),
            });
            wsTransferred += 1;
            meetingTouched = true;
          }
          if (meetingTouched) meeting.updatedAt = now;
        }
        if (wsTransferred > 0) {
          pushWorkspaceAudit(data, 'transfer',
            'انتقال ' + wsTransferred + ' مورد از ' + source.full_name + (target ? ' به ' + target.full_name : '') + ' توسط مدیر سیستم',
            null, actorName, now);
          const nextRevision = Number(wsRow.revision || 0) + 1;
          updateWs.run(nextRevision, JSON.stringify(data), now, wsRow.device_name || '', wsRow.user_id);
          transferred += wsTransferred;
          workspacesChanged += 1;
        }
      }

      if (target) {
        db.prepare('UPDATE units SET head_person_id = ?, updated_at = ? WHERE head_person_id = ?').run(target.id, now, sourceId);
      } else {
        db.prepare('UPDATE units SET head_person_id = NULL, updated_at = ? WHERE head_person_id = ?').run(now, sourceId);
      }

      return sendJson(res, 200, { ok: true, transferred, workspaces: workspacesChanged });
    }

    /* ---------------- units & positions (سلسله مراتب چارت) ---------------- */

    if (method === 'POST' && pathname === '/api/admin/units') {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const body = await readJson(req, maxBody);
      const name = String(body.name || '').trim().slice(0, 120);
      if (!name) return sendJson(res, 400, { error: 'نام واحد لازم است.' });
      const dup = db.prepare('SELECT id FROM units WHERE lower(name) = lower(?)').get(name);
      if (dup) return sendJson(res, 409, { error: 'واحدی با این نام وجود دارد.' });
      let parentId = body.parentId ? Number(body.parentId) : null;
      if (parentId) {
        const parent = db.prepare('SELECT id FROM units WHERE id = ?').get(parentId);
        if (!parent) parentId = null;
      }
      const ts = nowIso();
      const info = db.prepare('INSERT INTO units (name, head_person_id, parent_id, active, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run(name, body.headPersonId ? Number(body.headPersonId) : null, parentId, ts, ts);
      return sendJson(res, 201, { units: listUnits(db), unitId: info.lastInsertRowid });
    }

    const unitMatch = /^\/api\/admin\/units\/(\d+)$/.exec(pathname);
    if (unitMatch) {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const unitId = Number(unitMatch[1]);
      const unit = db.prepare('SELECT * FROM units WHERE id = ?').get(unitId);
      if (!unit) return sendJson(res, 404, { error: 'واحد پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        if (typeof body.name === 'string') {
          const name = body.name.trim().slice(0, 120);
          if (!name) return sendJson(res, 400, { error: 'نام واحد لازم است.' });
          updates.push('name = ?'); params.push(name);
        }
        if (body.headPersonId !== undefined) { updates.push('head_person_id = ?'); params.push(body.headPersonId ? Number(body.headPersonId) : null); }
        if (body.parentId !== undefined) {
          const parentId = body.parentId ? Number(body.parentId) : null;
          if (parentId) {
            if (parentId === unitId) return sendJson(res, 400, { error: 'یک واحد نمی‌تواند واحد بالادستی خودش باشد.' });
            const parent = db.prepare('SELECT id FROM units WHERE id = ?').get(parentId);
            if (!parent) return sendJson(res, 404, { error: 'واحد بالادستی پیدا نشد.' });
            if (unitIsAncestorOf(db, unitId, parentId)) {
              return sendJson(res, 400, { error: 'این واحد در زیرمجموعهٔ همان واحد است؛ سلسله‌مراتب چرخه‌ای می‌شود.' });
            }
          }
          updates.push('parent_id = ?'); params.push(parentId);
        }
        if (body.active !== undefined) { updates.push('active = ?'); params.push(body.active ? 1 : 0); }
        if (!updates.length) return sendJson(res, 400, { error: 'چیزی برای تغییر ارسال نشد.' });
        updates.push('updated_at = ?'); params.push(nowIso(), unitId);
        db.prepare('UPDATE units SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
        return sendJson(res, 200, { units: listUnits(db) });
      }
      if (method === 'DELETE') {
        db.prepare('UPDATE units SET parent_id = NULL WHERE parent_id = ?').run(unitId);
        /* پیوندهای پست‌های این واحد هم پاک می‌شوند (پست‌ها با CASCADE حذف می‌شوند). */
        const affected = db
          .prepare('SELECT DISTINCT person_id FROM person_positions WHERE position_id IN (SELECT id FROM unit_positions WHERE unit_id = ?)')
          .all(unitId)
          .map((r) => Number(r.person_id));
        db.prepare(`
          DELETE FROM person_positions
          WHERE position_id IN (SELECT id FROM unit_positions WHERE unit_id = ?)
        `).run(unitId);
        db.prepare('UPDATE people SET unit_id = NULL, position_id = NULL WHERE unit_id = ?').run(unitId);
        /* «پست اصلی» هر فردِ آسیب‌دیده از پست‌های باقی‌مانده بازمحاسبه می‌شود. */
        const tsU = nowIso();
        for (const pid of affected) {
          const rest = personPositionIds(db, pid);
          db.prepare('UPDATE people SET position_id = ?, updated_at = ? WHERE id = ?').run(rest.length ? rest[0] : null, tsU, pid);
        }
        db.prepare('DELETE FROM unit_positions WHERE unit_id = ?').run(unitId);
        db.prepare('DELETE FROM units WHERE id = ?').run(unitId);
        return sendJson(res, 200, { ok: true, units: listUnits(db) });
      }
    }

    const unitPosMatch = /^\/api\/admin\/units\/(\d+)\/positions$/.exec(pathname);
    if (unitPosMatch && method === 'POST') {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const unitId = Number(unitPosMatch[1]);
      const unit = db.prepare('SELECT * FROM units WHERE id = ?').get(unitId);
      if (!unit) return sendJson(res, 404, { error: 'واحد پیدا نشد.' });
      const body = await readJson(req, maxBody);
      const title = String(body.title || '').trim().slice(0, 120);
      if (!title) return sendJson(res, 400, { error: 'عنوان پست لازم است.' });
      const ts = nowIso();
      db.prepare('INSERT INTO unit_positions (unit_id, title, active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').run(unitId, title, ts, ts);
      return sendJson(res, 201, { units: listUnits(db) });
    }

    const posMatch = /^\/api\/admin\/positions\/(\d+)$/.exec(pathname);
    if (posMatch) {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const posId = Number(posMatch[1]);
      const pos = db.prepare('SELECT * FROM unit_positions WHERE id = ?').get(posId);
      if (!pos) return sendJson(res, 404, { error: 'پست پیدا نشد.' });
      if (method === 'PATCH') {
        const body = await readJson(req, maxBody);
        const updates = [];
        const params = [];
        if (typeof body.title === 'string') {
          const title = body.title.trim().slice(0, 120);
          if (!title) return sendJson(res, 400, { error: 'عنوان پست لازم است.' });
          updates.push('title = ?'); params.push(title);
        }
        if (body.active !== undefined) { updates.push('active = ?'); params.push(body.active ? 1 : 0); }
        if (!updates.length) return sendJson(res, 400, { error: 'چیزی برای تغییر ارسال نشد.' });
        updates.push('updated_at = ?'); params.push(nowIso(), posId);
        db.prepare('UPDATE unit_positions SET ' + updates.join(', ') + ' WHERE id = ?').run(...params);
        return sendJson(res, 200, { units: listUnits(db) });
      }
      if (method === 'DELETE') {
        const moveToRaw = url.searchParams.get('moveTo');
        const moveTo = moveToRaw ? Number(moveToRaw) : null;
        let moved = 0;
        const ts = nowIso();
        const linked = db.prepare('SELECT person_id FROM person_positions WHERE position_id = ?').all(posId).map((r) => Number(r.person_id));
        const destOk = moveTo && moveTo !== posId && db.prepare('SELECT id FROM unit_positions WHERE id = ?').get(moveTo);
        if (destOk) {
          /* افراد این پست به پست مقصد منتقل می‌شوند (پیوند، نه فقط ستون قدیمی). */
          for (const pid of linked) {
            db.prepare('INSERT OR IGNORE INTO person_positions (person_id, position_id, created_at) VALUES (?, ?, ?)').run(pid, moveTo, ts);
          }
          moved = linked.length;
        }
        /* پست حذف‌شده از پیوند همهٔ افراد جدا می‌شود. */
        db.prepare('DELETE FROM person_positions WHERE position_id = ?').run(posId);
        /* ستون «پست اصلی» برای همهٔ افرادی که این پست را داشتند بازمحاسبه می‌شود. */
        for (const pid of linked) {
          const rest = personPositionIds(db, pid);
          const next = (destOk && rest.indexOf(Number(moveTo)) !== -1) ? Number(moveTo) : (rest.length ? rest[0] : null);
          db.prepare('UPDATE people SET position_id = ?, updated_at = ? WHERE id = ?').run(next, ts, pid);
        }
        db.prepare('UPDATE people SET position_id = NULL WHERE position_id = ?').run(posId);
        db.prepare('DELETE FROM unit_positions WHERE id = ?').run(posId);
        return sendJson(res, 200, { ok: true, moved, units: listUnits(db) });
      }
    }

    const acctMatch = /^\/api\/admin\/people\/(\d+)\/account$/.exec(pathname);
    if (acctMatch && method === 'POST') {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const personId = Number(acctMatch[1]);
      const person = db.prepare('SELECT * FROM people WHERE id = ?').get(personId);
      if (!person) return sendJson(res, 404, { error: 'فرد پیدا نشد.' });
      if (person.user_id) return sendJson(res, 409, { error: 'برای این فرد قبلاً حساب کاربری ساخته شده است.' });
      const body = await readJson(req, maxBody);
      const username = String(body.username || '').trim();
      const requestedRole = ROLES.includes(body.role) ? body.role : 'user';
      /* دارندهٔ دسترسی منابع انسانی فقط می‌تواند «کاربر عادی» بسازد؛
         ساخت حساب دبیر جلسه/مدیر/مدیرعامل فقط با نقش مدیر سیستم مجاز است (جلوگیری از ارتقای سطح دسترسی). */
      if (actor.role !== 'admin' && requestedRole !== 'user') {
        return sendJson(res, 403, { error: 'ساخت حساب با نقشی جز «کاربر عادی» فقط توسط مدیر سیستم مجاز است.' });
      }
      const role = actor.role === 'admin' ? requestedRole : 'user';
      const password = String(body.password || '');
      if (!USERNAME_RE.test(username)) return sendJson(res, 400, { error: 'نام کاربری باید ۳ تا ۳۲ کاراکتر لاتین/عدد/._- باشد.' });
      if (password.length < cfg.passwordMinLength) {
        return sendJson(res, 400, { error: 'رمز عبور باید حداقل ' + cfg.passwordMinLength + ' کاراکتر باشد.' });
      }
      const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
      if (exists) return sendJson(res, 409, { error: 'این نام کاربری قبلاً ثبت شده است.' });
      const salt = makeSalt();
      const ts = nowIso();
      const info = db.prepare(`
        INSERT INTO users (username, display_name, role, password_hash, password_salt, disabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
      `).run(username, person.full_name, role, hashPassword(password, salt), salt, ts, ts);
      db.prepare('UPDATE people SET user_id = ?, updated_at = ? WHERE id = ?').run(info.lastInsertRowid, ts, personId);
      const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, { user: publicUser(created), person: peopleWithRelations(db, [db.prepare('SELECT * FROM people WHERE id = ?').get(personId)])[0] });
    }

    const mergeMatch = /^\/api\/admin\/people\/(\d+)\/merge$/.exec(pathname);
    if (mergeMatch && method === 'POST') {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const targetId = Number(mergeMatch[1]);
      const target = db.prepare('SELECT * FROM people WHERE id = ?').get(targetId);
      if (!target) return sendJson(res, 404, { error: 'فرد پیدا نشد.' });
      const body = await readJson(req, maxBody);
      let aliases = [];
      try { aliases = JSON.parse(target.aliases || '[]'); } catch { aliases = []; }
      const targetKey = normalizeName(target.full_name);
      const addAlias = (value) => {
        const alias = String(value || '').trim();
        if (!alias || normalizeName(alias) === targetKey) return;
        if (aliases.some((a) => normalizeName(a) === normalizeName(alias))) return;
        aliases.push(alias);
      };
      if (body.sourceId !== undefined) {
        const source = db.prepare('SELECT * FROM people WHERE id = ?').get(Number(body.sourceId));
        if (!source) return sendJson(res, 404, { error: 'فرد مبدأ پیدا نشد.' });
        if (source.id === targetId) return sendJson(res, 400, { error: 'نمی‌توان فرد را با خودش ادغام کرد.' });
        addAlias(source.full_name);
        let srcAliases = [];
        try { srcAliases = JSON.parse(source.aliases || '[]'); } catch { srcAliases = []; }
        for (const a of srcAliases) addAlias(a);
        /* پست‌های فرد مبدأ به مقصد اضافه می‌شوند (قبل از حذف و CASCADE). */
        const tsMerge = nowIso();
        for (const pos of personPositionIds(db, source.id)) {
          db.prepare('INSERT OR IGNORE INTO person_positions (person_id, position_id, created_at) VALUES (?, ?, ?)').run(targetId, pos, tsMerge);
        }
        const merged = personPositionIds(db, targetId);
        db.prepare('UPDATE people SET position_id = ?, updated_at = ? WHERE id = ?').run(merged.length ? merged[0] : null, tsMerge, targetId);
        db.prepare('DELETE FROM people WHERE id = ?').run(source.id);
      }
      if (body.alias !== undefined) addAlias(body.alias);
      db.prepare('UPDATE people SET aliases = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(cleanAliases(aliases)), nowIso(), targetId);
      return sendJson(res, 200, { person: publicPerson(db.prepare('SELECT * FROM people WHERE id = ?').get(targetId)) });
    }

    const reqMatch = /^\/api\/admin\/people-requests\/(\d+)\/(approve|reject)$/.exec(pathname);
    if (reqMatch && method === 'POST') {
      const actor = requireRoleOrModule(req, res, ['admin'], 'hr');
      if (!actor) return;
      const reqId = Number(reqMatch[1]);
      const action = reqMatch[2];
      const request = db.prepare('SELECT * FROM people_requests WHERE id = ?').get(reqId);
      if (!request) return sendJson(res, 404, { error: 'درخواست پیدا نشد.' });
      if (request.status !== 'pending') return sendJson(res, 409, { error: 'این درخواست قبلاً بررسی شده است.' });
      const ts = nowIso();
      if (action === 'reject') {
        db.prepare("UPDATE people_requests SET status = 'rejected', reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(ts, actor.id, reqId);
        return sendJson(res, 200, { ok: true });
      }
      let person = findPersonByName(db, request.full_name);
      if (!person) {
        const info = db.prepare(`
          INSERT INTO people (full_name, position, org, kind, aliases, active, created_at, updated_at)
          VALUES (?, ?, ?, ?, '[]', 1, ?, ?)
        `).run(request.full_name, request.position || '', request.org || '', request.kind === 'external' ? 'external' : 'internal', ts, ts);
        person = db.prepare('SELECT * FROM people WHERE id = ?').get(info.lastInsertRowid);
      }
      db.prepare("UPDATE people_requests SET status = 'approved', person_id = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?").run(person.id, ts, actor.id, reqId);
      return sendJson(res, 200, { person: publicPerson(person) });
    }

    /* ---------------- server self-update ---------------- */

    if (pathname === '/api/admin/module-access') {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      if (method === 'GET') {
        return sendJson(res, 200, { policy: readModulePolicy(db) });
      }
      if (method === 'PUT') {
        const body = await readJson(req, maxBody);
        const policy = normalizeModulePolicy(body && body.policy ? body.policy : body);
        writeSetting(db, MODULE_ACCESS_KEY, JSON.stringify(policy));
        writeSetting(db, MODULE_ACCESS_VERSION_KEY, MODULE_ACCESS_VERSION);
        console.log('[admin] سطح دسترسی ماژول‌ها توسط ' + actor.username + ' به‌روزرسانی شد.');
        return sendJson(res, 200, { policy });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (pathname === '/api/admin/org-profile') {
      const actor = requireRole(req, res, ['admin']);
      if (!actor) return;
      if (method === 'GET') {
        return sendJson(res, 200, readOrgProfile(db));
      }
      if (method === 'PUT') {
        const body = await readJson(req, maxBody);
        const companyTitle = String(body.companyTitle || '').trim().slice(0, 200);
        const companyLogo = typeof body.companyLogo === 'string' ? body.companyLogo : '';
        if (companyLogo && !/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,/i.test(companyLogo)) {
          return sendJson(res, 400, { error: 'فرمت لوگوی شرکت نامعتبر است.' });
        }
        if (companyLogo.length > 600 * 1024) {
          return sendJson(res, 413, { error: 'حجم لوگوی شرکت زیاد است (حداکثر ۳۰۰ کیلوبایت).' });
        }
        writeSetting(db, ORG_PROFILE_KEY, JSON.stringify({ companyTitle, companyLogo }));
        console.log('[admin] نام/لوگوی شرکت توسط ' + actor.username + ' به‌روزرسانی شد.');
        return sendJson(res, 200, { configured: true, companyTitle, companyLogo });
      }
      return sendJson(res, 405, { error: 'Method not allowed' });
    }

    if (method === 'GET' && pathname === '/api/admin/server-update') {
      const user = requireRole(req, res, ['admin', 'manager']);
      if (!user) return;
      let check;
      let checkError = null;
      try {
        check = await checkServerUpdate();
      } catch (err) {
        checkError = err.message;
        check = { currentVersion: SERVER_VERSION, latestVersion: null, updateAvailable: false, checkedAt: nowIso() };
      }
      return sendJson(res, 200, Object.assign({}, check, {
        checkError,
        lastUpdate: readLastUpdate(),
        updateInProgress,
        supervised: process.env.MM_SUPERVISED === '1',
      }));
    }

    if (method === 'POST' && pathname === '/api/admin/server-update') {
      const user = requireRole(req, res, ['admin']);
      if (!user) return;
      if (updateInProgress) {
        return sendJson(res, 409, { error: 'به‌روزرسانی دیگری در حال انجام است.' });
      }
      updateInProgress = true;
      try {
        const result = await applyServerUpdate();
        if (result.upToDate) {
          updateInProgress = false;
          return sendJson(res, 200, result);
        }
        return sendJson(res, 200, result, () => scheduleServerRestart(db));
      } catch (err) {
        updateInProgress = false;
        return sendJson(res, 500, { error: err.message || 'به‌روزرسانی سرور ناموفق بود.' });
      }
    }

    /* ---------------- بازخورد کاربران: گزارش خطا / پیشنهاد توسعه ---------------- */

    if (method === 'POST' && pathname === '/api/feedback') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const kind = body.kind === 'error' ? 'error' : 'suggestion';
      const title = String(body.title || '').trim().slice(0, 200);
      const text = String(body.body || '').trim().slice(0, 8000);
      if (!title && !text) return sendJson(res, 400, { error: 'متن گزارش یا پیشنهاد لازم است.' });
      let ctx = '';
      if (typeof body.context === 'string') ctx = body.context.slice(0, 8000);
      else if (body.context && typeof body.context === 'object') {
        try { ctx = JSON.stringify(body.context).slice(0, 8000); } catch { ctx = ''; }
      }
      const ts = nowIso();
      const info = db.prepare(`
        INSERT INTO feedback (user_id, username, display_name, kind, title, body, context, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
      `).run(user.id, user.username, user.displayName || '', kind, title, text, ctx, ts, ts);
      return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid) });
    }

    if (method === 'GET' && pathname === '/api/admin/feedback') {
      const user = requireRole(req, res, ['admin', 'manager']);
      if (!user) return;
      const rows = db.prepare('SELECT * FROM feedback ORDER BY created_at DESC, id DESC LIMIT 500').all();
      return sendJson(res, 200, { feedback: rows.map(publicFeedback) });
    }

    const fbMatch = /^\/api\/admin\/feedback\/(\d+)$/.exec(pathname);
    if (fbMatch && method === 'PATCH') {
      const user = requireRole(req, res, ['admin']);
      if (!user) return;
      const id = Number(fbMatch[1]);
      const row = db.prepare('SELECT * FROM feedback WHERE id = ?').get(id);
      if (!row) return sendJson(res, 404, { error: 'پیام پیدا نشد.' });
      const body = await readJson(req, maxBody);
      const status = ['open', 'reviewed', 'done'].includes(body.status) ? body.status : row.status;
      const note = body.adminNote !== undefined ? String(body.adminNote || '').slice(0, 2000) : row.admin_note;
      db.prepare('UPDATE feedback SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?')
        .run(status, note, nowIso(), id);
      return sendJson(res, 200, { feedback: publicFeedback(db.prepare('SELECT * FROM feedback WHERE id = ?').get(id)) });
    }

    if (fbMatch && method === 'DELETE') {
      const user = requireRole(req, res, ['admin']);
      if (!user) return;
      db.prepare('DELETE FROM feedback WHERE id = ?').run(Number(fbMatch[1]));
      return sendJson(res, 200, { ok: true });
    }

    /* ---------------- پیوست فایل‌های جلسه (ذخیره روی دیسک سرور) ---------------- */

    if (method === 'POST' && pathname === '/api/attachments') {
      const user = requireAuth(req, res);
      if (!user) return;
      const body = await readJson(req, maxBody);
      const name = String(body.name || '').trim().slice(0, 200);
      const dataBase64 = String(body.dataBase64 || '');
      if (!name || !dataBase64) return sendJson(res, 400, { error: 'نام و محتوای فایل لازم است.' });
      let buf = null;
      try { buf = Buffer.from(dataBase64, 'base64'); } catch { buf = null; }
      if (!buf || !buf.length) return sendJson(res, 400, { error: 'محتوای فایل نامعتبر است.' });
      const MAX_ATTACH = 20 * 1024 * 1024;
      if (buf.length > MAX_ATTACH) return sendJson(res, 413, { error: 'حجم فایل پیوست نباید بیش از ۲۰ مگابایت باشد.' });
      const meetingId = String(body.meetingId || '').trim().slice(0, 120);
      const targetKind = ['meeting', 'agenda', 'resolution', 'action', 'task_action'].includes(body.targetKind) ? body.targetKind : 'meeting';
      const targetId = String(body.targetId || '').trim().slice(0, 120);
      const mime = String(body.mime || 'application/octet-stream').slice(0, 120);
      const id = 'att-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
      const safeName = name.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120) || 'file';
      const meetingDir = (meetingId.replace(/[^A-Za-z0-9_-]/g, '_') || 'misc');
      const dir = path.join(ATTACH_DIR, String(user.id), meetingDir);
      fs.mkdirSync(dir, { recursive: true });
      const fullPath = path.join(dir, id + '_' + safeName);
      const relPath = path.relative(ATTACH_DIR, fullPath);
      fs.writeFileSync(fullPath, buf);
      const ts = nowIso();
      const uploadedBy = user.displayName || user.username || '';
      db.prepare(`
        INSERT INTO attachments (id, user_id, meeting_id, target_kind, target_id, name, mime, size, rel_path, uploaded_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, user.id, meetingId, targetKind, targetId, name, mime, buf.length, relPath, uploadedBy, ts);
      return sendJson(res, 201, {
        attachment: { id, name, size: buf.length, mime, createdAt: ts, uploadedBy, targetKind, targetId },
      });
    }

    const attMatch = /^\/api\/attachments\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (attMatch && method === 'GET') {
      const user = requireAuth(req, res);
      if (!user) return;
      const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(attMatch[1]);
      if (!row) return sendJson(res, 404, { error: 'پیوست پیدا نشد.' });
      const privileged = user.role === 'admin' || user.role === 'manager';
      let allowed = row.user_id === user.id || privileged;
      /* پیوست اقدام‌های کارتابل: دبیر/صاحب صورت‌جلسه هم باید بتواند دانلود کند. */
      if (!allowed && row.target_kind === 'task_action') {
        const task = db.prepare('SELECT workspace_user_id, created_by_user_id, assigned_to_user_id FROM tasks WHERE id = ?').get(row.target_id);
        if (task && (task.workspace_user_id === user.id || task.created_by_user_id === user.id || task.assigned_to_user_id === user.id)) {
          allowed = true;
        }
      }
      if (!allowed) return sendJson(res, 403, { error: 'دسترسی به این پیوست مجاز نیست.' });
      let buf = null;
      try { buf = fs.readFileSync(path.join(ATTACH_DIR, row.rel_path)); } catch { buf = null; }
      if (!buf) return sendJson(res, 404, { error: 'فایل پیوست روی سرور پیدا نشد.' });
      return sendJson(res, 200, {
        id: row.id, name: row.name, mime: row.mime, size: row.size,
        dataBase64: buf.toString('base64'),
      });
    }

    if (attMatch && method === 'DELETE') {
      const user = requireAuth(req, res);
      if (!user) return;
      const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(attMatch[1]);
      if (!row) return sendJson(res, 404, { error: 'پیوست پیدا نشد.' });
      if (row.user_id !== user.id && user.role !== 'admin') return sendJson(res, 403, { error: 'حذف این پیوست مجاز نیست.' });
      try { fs.unlinkSync(path.join(ATTACH_DIR, row.rel_path)); } catch { /* ignore */ }
      db.prepare('DELETE FROM attachments WHERE id = ?').run(row.id);
      return sendJson(res, 200, { ok: true });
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
  if (args.version) {
    console.log(SERVER_VERSION);
    return true;
  }

  if (args.help) {
    console.log([
      'Meeting Maker sync server',
      '',
      '  node server.js                                   اجرای سرور',
      '  node server.js --set-password <user> [--role admin|manager|user] [--name "نام"] [--password <pw>]',
      '  node server.js --list-users',
      '  node server.js --backup <file.db>                  بکاپ امن دیتابیس (VACUUM INTO)',
      '  node server.js --port <n>                        اجرا روی پورت دیگر',
      '  node server.js --version                         نمایش نسخه سرور',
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
      console.error('نقش باید یکی از user, secretary, manager, admin باشد.');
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
    if (password.length < cfg.passwordMinLength) {
      console.error('رمز عبور باید حداقل ' + cfg.passwordMinLength + ' کاراکتر باشد.');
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
  pruneUpdatesDir();
  const db = openDb(cfg);

  const handled = await runCli(args, cfg, db);
  if (handled) {
    db.close();
    return;
  }

  pruneOrphanTasks(db);

  let tlsInfo = null;
  try {
    tlsInfo = ensureTlsMaterial(cfg, SERVER_DIR);
  } catch (err) {
    console.error('TLS راه‌اندازی نشد: ' + err.message);
    db.close();
    process.exit(1);
  }
  const app = makeApp(cfg, db, tlsInfo);
  const server = tlsInfo
    ? https.createServer({ cert: tlsInfo.cert, key: tlsInfo.key, minVersion: 'TLSv1.2' }, app)
    : http.createServer(app);
  server.on('error', (err) => {
    console.error('سرور اجرا نشد: ' + err.message);
    process.exit(1);
  });
  server.listen(cfg.port, cfg.host, () => {
    console.log('Meeting Maker sync server v' + SERVER_VERSION);
    if (tlsInfo) {
      console.log('Listening on https://' + cfg.host + ':' + cfg.port + '  (dashboard: /admin)');
      console.log('TLS fingerprint (SHA-256): ' + tlsInfo.fingerprint);
      if (tlsInfo.generated) console.log('Self-signed certificate created: ' + tlsInfo.certFile);
      console.log('در برنامه همین اثر انگشت را هنگام اولین اتصال تأیید کنید.');
    } else {
      console.log('Listening on http://' + cfg.host + ':' + cfg.port + '  (dashboard: /admin)');
      console.warn('هشدار امنیتی: TLS خاموش است؛ رمز عبور و توکن روی شبکه به‌صورت متن ساده منتقل می‌شوند.');
    }
    if ((cfg.host === '0.0.0.0' || cfg.host === '::') ) {
      console.warn('هشدار: سرور روی همهٔ رابط‌های شبکه گوش می‌دهد (' + cfg.host + '). برای اینترنت، پورت را فقط به همان مسیر موردنیاز باز کنید.');
    }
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
