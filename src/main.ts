import { app, BrowserWindow, ipcMain, dialog, shell, Menu, safeStorage } from 'electron';
import { autoUpdater } from 'electron-updater';
import initSqlJs from 'sql.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';

const APP_NAME = 'رضوان';
const APP_ID = 'com.resa.meeting-desktop';
const PUBLISH_OWNER = 'RESA100x';
const PUBLISH_REPO = 'meeting-desktop';

/* Keep the internal app name stable so existing user data in %APPDATA%\MeetingMaker is preserved. */
app.setName('MeetingMaker');

let mainWindow: BrowserWindow | null = null;
let sqlDb: any = null;
let dbReady: Promise<void> = Promise.resolve();

function getDataDir(): string {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getDbPath(): string {
  const user = profileUsername();
  if (user) return path.join(getDataDir(), 'meeting-data-' + safeProfileName(user) + '.sqlite3');
  return path.join(getDataDir(), 'meeting-data.sqlite3');
}

function profileUsername(): string {
  try {
    const cfg = readSyncConfig();
    if (cfg.user && cfg.user.username) return cfg.user.username;
  } catch {
    /* ignore */
  }
  return '';
}

function safeProfileName(username: string): string {
  return String(username).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 40) || 'user';
}

async function reloadDatabase(): Promise<void> {
  if (sqlDb) {
    try {
      sqlDb.close();
    } catch {
      /* ignore */
    }
    sqlDb = null;
  }
  dbReady = initDatabase();
  await dbReady;
}

/* پروفایل تازه (مثلاً نخستین ورود یک حساب روی این سیستم) تا زمانی که چیزی ذخیره
   نشود فایل دیتابیس ندارد؛ در آن حالت در ورودهای بعدی همین حساب دوباره سؤال
   «دادهٔ آفلاین این سیستم مال شماست؟» تکرار می‌شد. پس بلافاصله بعد از ورود، فایل
   دیتابیسِ همان حساب را می‌سازیم تا تصمیم کاربر یک‌بار برای همیشه ثبت شود. */
function persistDbIfMissing(): void {
  try {
    const dbPath = getDbPath();
    if (!fs.existsSync(dbPath) && sqlDb) saveDbToFile();
  } catch {
    /* ignore */
  }
}

function peopleCachePath(): string {
  return path.join(getDataDir(), 'people-cache.json');
}

function readPeopleCache(): { people: any[]; updatedAt: string | null } {
  try {
    const raw = JSON.parse(fs.readFileSync(peopleCachePath(), 'utf-8'));
    return {
      people: Array.isArray(raw.people) ? raw.people : [],
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return { people: [], updatedAt: null };
  }
}

function writePeopleCache(people: any[], updatedAt: string | null): void {
  try {
    fs.writeFileSync(peopleCachePath(), JSON.stringify({ people, updatedAt }, null, 2), 'utf-8');
  } catch {
    /* ignore */
  }
}

/* کش دفتر تلفن مشترک برای نمایش در حالت آفلاین */
function phonebookCachePath(): string {
  return path.join(getDataDir(), 'phonebook-cache.json');
}

function readPhonebookCache(): { entries: any[]; updatedAt: string | null } {
  try {
    const raw = JSON.parse(fs.readFileSync(phonebookCachePath(), 'utf-8'));
    return {
      entries: Array.isArray(raw.entries) ? raw.entries : [],
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return { entries: [], updatedAt: null };
  }
}

function writePhonebookCache(entries: any[], updatedAt: string | null): void {
  try {
    fs.writeFileSync(phonebookCachePath(), JSON.stringify({ entries, updatedAt }, null, 2), 'utf-8');
  } catch {
    /* ignore */
  }
}

/* پس از هر تغییر، فهرست کامل را از سرور می‌گیریم و کش را تازه می‌کنیم. */
async function reloadPhonebook(): Promise<{ entries: any[]; updatedAt: string | null }> {
  const resp = await serverRequest('GET', '/api/phonebook');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  const entries = resp.data.entries || [];
  const updatedAt = resp.data.updatedAt || null;
  writePhonebookCache(entries, updatedAt);
  return { entries, updatedAt };
}

function getSqlJsDir(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'sql.js');
  }
  return path.join(__dirname, '..', 'node_modules', 'sql.js');
}

function getRendererPath(): string {
  return path.join(__dirname, '..', 'src', 'renderer', 'app.html');
}

function migrateLegacyDb(): void {
  const target = getDbPath();
  if (fs.existsSync(target)) return;
  const legacy = path.join(path.dirname(process.execPath), 'meeting-data.sqlite3');
  if (legacy !== target && fs.existsSync(legacy)) {
    try {
      fs.copyFileSync(legacy, target);
    } catch {
      /* ignore */
    }
  }
}

async function initDatabase(): Promise<void> {
  const SQL = await initSqlJs({
    locateFile: (file: string) => path.join(getSqlJsDir(), 'dist', file),
  });

  migrateLegacyDb();

  let existing: Uint8Array | null = null;
  try {
    existing = fs.readFileSync(getDbPath());
  } catch {
    existing = null;
  }

  const db = new SQL.Database(existing);
  db.run('CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, payload TEXT NOT NULL)');
  sqlDb = db;
}

function getPayload(): { revision: number; data: any } {
  if (!sqlDb) return { revision: 0, data: null };
  const rows: any[] = sqlDb.exec('SELECT revision, payload FROM workspace WHERE id=1') as any[];
  if (!rows || rows.length === 0 || rows[0].values.length === 0) {
    return { revision: 0, data: null };
  }
  const row = rows[0].values[0];
  return { revision: row[0], data: JSON.parse(row[1]) };
}

function saveDbToFile(): void {
  const dbPath = getDbPath();
  const tmp = dbPath + '.tmp';
  fs.writeFileSync(tmp, Buffer.from(sqlDb.export()));
  fs.renameSync(tmp, dbPath);
}

function setPayload(revision: number, data: any): number {
  const current = getPayload().revision;
  if (current !== revision) {
    throw new Error('CONFLICT');
  }
  sqlDb.run('INSERT OR REPLACE INTO workspace (id, revision, payload) VALUES (1, ?, ?)', [
    revision + 1,
    JSON.stringify(data),
  ]);
  saveDbToFile();
  return revision + 1;
}

function resolveWindowIcon(): string | undefined {
  try {
    const candidate = path.join(__dirname, '..', 'build', 'icon.ico');
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    /* ignore */
  }
  return undefined;
}

function createWindow(): void {
  const windowIcon = resolveWindowIcon();
  const options: any = {
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    backgroundColor: '#f4f5f9',
    show: false,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  };
  if (windowIcon) options.icon = windowIcon;
  mainWindow = new BrowserWindow(options);

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow) return;
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.focus();
    /* روی ویندوز، وقتی برنامه از Task Scheduler در استارتاپ بالا می‌آید،
       اولین درخواست فوکوس معمولاً رد می‌شود و پنجره در پس‌زمینه می‌ماند؛
       آن‌وقت کاربر نمی‌تواند داخل فیلدها تایپ کند. یک درخواست با steal و
       یک تلاش تأخیری، فوکوس را قفل می‌کند. */
    try { app.focus({ steal: true }); } catch { /* not fatal */ }
    const win = mainWindow;
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      if (!win.isFocused()) win.focus();
      if (!win.webContents.isFocused()) win.webContents.focus();
      try { app.focus({ steal: true }); } catch { /* not fatal */ }
    }, 400);
  });
  /* Make sure keyboard focus always lands inside the page when the window is activated. */
  const focusPage = () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.focus();
  };
  mainWindow.on('show', focusPage);
  mainWindow.on('restore', focusPage);
  mainWindow.on('focus', focusPage);
  mainWindow.on('maximize', () => mainWindow?.webContents.send('window-maximized', true));
  mainWindow.on('unmaximize', () => mainWindow?.webContents.send('window-maximized', false));
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadFile(getRendererPath());

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function setupAutoUpdater(): void {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('download-progress', (progress) => {
    mainWindow?.webContents.send('update-progress', {
      percent: progress.percent,
      transferred: progress.transferred,
      total: progress.total,
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    mainWindow?.webContents.send('update-downloaded', { version: info.version });
  });
  autoUpdater.on('update-available', (info) => {
    mainWindow?.webContents.send('update-available', { version: info.version });
  });
  autoUpdater.on('error', () => {
    /* errors are reported through the IPC handlers */
  });
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message?: unknown }).message);
  }
  return String(err);
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_ID);
    Menu.setApplicationMenu(null);
    setupAutoUpdater();
    /* Open the window right away (login screen paints immediately); DB-dependent IPC calls await dbReady. */
    dbReady = initDatabase().catch((err) => {
      dialog.showErrorBox(APP_NAME, 'پایگاه داده بارگیری نشد:\n' + errorMessage(err));
      app.quit();
    });
    createWindow();
    /* اگر کاربر از قبل وارد شده باشد، فایل «دادهٔ بدون حساب» همین حالا کنار گذاشته می‌شود. */
    dbReady
      .then(() => {
        if (readSyncConfig().user) archiveLegacyOfflineDb();
      })
      .catch(() => {
        /* ignore */
      });
    if (app.isPackaged) {
      autoUpdater.checkForUpdates().catch(() => {
        /* silent startup check */
      });
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

ipcMain.handle('get-data', async () => {
  await dbReady;
  return getPayload();
});

ipcMain.handle('save-data', async (_event, { revision, data }: { revision: number; data: any }) => {
  await dbReady;
  try {
    const next = setPayload(revision, data);
    const cfg = readSyncConfig();
    if (cfg.user) {
      if (cfg.user.role !== 'manager') writeDirtyFlag(cfg.user.username, true);
      cfg.lastLocalEditAt = new Date().toISOString();
      writeSyncConfig(cfg);
    }
    return { revision: next };
  } catch (err) {
    if (errorMessage(err) === 'CONFLICT') {
      throw new Error('داده‌ها در جای دیگری تغییر کرده‌اند؛ صفحه را دوباره باز کنید.');
    }
    throw err;
  }
});

/* بعد از بستن دیالوگ بومی (مثل انتخاب محل ذخیره)، ویندوز گاهی فوکوس کیبورد را
   به پنجره برنمی‌گرداند؛ این تابع پنجره را دوباره فوکوس می‌دهد. چند تلاش کوتاه
   لازم است چون ویندوز ممکن است بعد از بسته‌شدن دیالوگ، فعال‌سازی را بازنویسی کند. */
function refocusMainWindow(): void {
  const attempt = () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      if (!mainWindow.isFocused()) mainWindow.focus();
      if (!mainWindow.webContents.isFocused()) mainWindow.webContents.focus();
      if (!mainWindow.isFocused()) {
        try { app.focus({ steal: true }); } catch { /* not fatal */ }
      }
    } catch { /* not fatal */ }
  };
  attempt();
  setTimeout(attempt, 60);
  setTimeout(attempt, 220);
}

ipcMain.handle('save-file', async (_event, { filename, html }: { filename: string; html: string }) => {
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: 'ذخیره صورت‌جلسه',
    defaultPath: path.join(app.getPath('documents'), filename),
    filters: [{ name: 'صورت‌جلسه HTML', extensions: ['html'] }],
  });
  refocusMainWindow();
  if (result.canceled || !result.filePath) {
    return { saved: false };
  }
  fs.writeFileSync(result.filePath, html, 'utf-8');
  return { saved: true };
});

ipcMain.handle('backup-json', async (_event, { payload }: { payload: any }) => {
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: 'ذخیره پشتیبان JSON',
    defaultPath: path.join(app.getPath('documents'), 'resa-backup.json'),
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  refocusMainWindow();
  if (result.canceled || !result.filePath) {
    return { saved: false };
  }
  fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf-8');
  return { saved: true };
});

ipcMain.handle('get-version', () => app.getVersion());

ipcMain.handle('window-minimize', () => {
  mainWindow?.minimize();
});

ipcMain.handle('window-toggle-maximize', () => {
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});

ipcMain.handle('window-close', () => {
  mainWindow?.close();
});

/* درخواست فوکوس مجدد از رندرر (پس از دیالوگ‌های بومی). */
ipcMain.handle('window-refocus', () => {
  refocusMainWindow();
  return true;
});

ipcMain.handle('update-check', async () => {
  const current = app.getVersion();
  if (!app.isPackaged) {
    return { configured: false, current };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    if (!result) {
      return { configured: true, current, latest: current, updateAvailable: false };
    }
    const info: any = result.updateInfo || {};
    let body = '';
    if (typeof info.releaseNotes === 'string') {
      body = info.releaseNotes;
    } else if (Array.isArray(info.releaseNotes)) {
      body = info.releaseNotes.map((n: any) => n?.note ?? '').filter(Boolean).join('\n');
    }
    return {
      configured: true,
      current,
      latest: info.version ?? current,
      updateAvailable: Boolean(result.isUpdateAvailable),
      tag: info.version ?? '',
      name: info.releaseName ?? '',
      body,
      htmlUrl: `https://github.com/${PUBLISH_OWNER}/${PUBLISH_REPO}/releases/latest`,
      publishedAt: info.releaseDate ?? '',
    };
  } catch (err) {
    return { configured: true, current, error: 'بررسی بروز‌رسانی ناموفق بود: ' + errorMessage(err) };
  }
});

ipcMain.handle('update-download', async () => {
  try {
    await autoUpdater.downloadUpdate();
    return { downloaded: true };
  } catch (err) {
    return { error: 'دانلود بروز‌رسانی ناموفق بود: ' + errorMessage(err) };
  }
});

ipcMain.handle('update-install', () => {
  setImmediate(() => autoUpdater.quitAndInstall(false, true));
});

/* ---------------- sync server (optional, off by default) ---------------- */

interface SyncUser {
  username: string;
  displayName: string;
  role: string;
}

interface SyncConfig {
  serverUrl: string;
  token: string;
  user: SyncUser | null;
  serverRevision: number;
  lastSyncAt: string | null;
  lastError: string | null;
  dirty: boolean;
  lastLocalEditAt: string | null;
  /* اثر انگشت گواهی سرور (SHA-256) برای اتصال‌های HTTPS؛ خالی یعنی هنوز تأیید نشده. */
  tlsFingerprint: string;
}

const EMPTY_SYNC: SyncConfig = {
  serverUrl: '',
  token: '',
  user: null,
  serverRevision: 0,
  lastSyncAt: null,
  lastError: null,
  dirty: false,
  lastLocalEditAt: null,
  tlsFingerprint: '',
};

function getSyncConfigPath(): string {
  return path.join(getDataDir(), 'sync-config.json');
}

function readSyncConfig(): SyncConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(getSyncConfigPath(), 'utf-8'));
    return {
      serverUrl: typeof raw.serverUrl === 'string' ? raw.serverUrl : '',
      token: typeof raw.token === 'string' ? raw.token : '',
      user: raw.user && typeof raw.user.username === 'string' ? raw.user : null,
      serverRevision: Number.isInteger(raw.serverRevision) ? raw.serverRevision : 0,
      lastSyncAt: typeof raw.lastSyncAt === 'string' ? raw.lastSyncAt : null,
      lastError: typeof raw.lastError === 'string' ? raw.lastError : null,
      dirty: Boolean(raw.dirty),
      lastLocalEditAt: typeof raw.lastLocalEditAt === 'string' ? raw.lastLocalEditAt : null,
      tlsFingerprint: typeof raw.tlsFingerprint === 'string' ? raw.tlsFingerprint : '',
    };
  } catch {
    return { ...EMPTY_SYNC };
  }
}

function writeSyncConfig(cfg: SyncConfig): void {
  fs.writeFileSync(getSyncConfigPath(), JSON.stringify(cfg, null, 2), 'utf-8');
}

function syncStatus() {
  const cfg = readSyncConfig();
  return {
    serverUrl: cfg.serverUrl,
    loggedIn: Boolean(cfg.user),
    online: Boolean(cfg.token && cfg.user),
    user: cfg.user,
    serverRevision: cfg.serverRevision,
    lastSyncAt: cfg.lastSyncAt,
    lastError: cfg.lastError,
    dirty: cfg.user ? Boolean(readDirtyFlags()[cfg.user.username]) : false,
    lastLocalEditAt: cfg.lastLocalEditAt,
    insecure: Boolean(cfg.serverUrl) && !/^https:\/\//i.test(cfg.serverUrl),
    tlsPinned: Boolean(cfg.tlsFingerprint),
    tlsFingerprint: cfg.tlsFingerprint || '',
  };
}

/* Per-user "has local changes not yet sent to the server" flags (survive logout/restart). */

function dirtyFlagsPath(): string {
  return path.join(getDataDir(), 'dirty-users.json');
}

function readDirtyFlags(): Record<string, boolean> {
  try {
    const raw = JSON.parse(fs.readFileSync(dirtyFlagsPath(), 'utf-8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeDirtyFlag(username: string, dirty: boolean): void {
  try {
    const map = readDirtyFlags();
    if (dirty) map[username] = true;
    else delete map[username];
    fs.writeFileSync(dirtyFlagsPath(), JSON.stringify(map), 'utf-8');
  } catch {
    /* ignore */
  }
}

/* ---------------- cached credentials (offline login) ---------------- */

interface CachedCredential {
  salt: string;
  hash: string;
  displayName: string;
  role: string;
  updatedAt: string;
}

function credentialsPath(): string {
  return path.join(getDataDir(), 'credentials.json');
}

function readCredentials(): Record<string, CachedCredential> {
  try {
    const raw = JSON.parse(fs.readFileSync(credentialsPath(), 'utf-8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function hashLocalPassword(password: string, salt: string): string {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function saveCachedCredential(username: string, password: string, displayName: string, role: string): void {
  try {
    const map = readCredentials();
    const salt = crypto.randomBytes(16).toString('hex');
    map[username] = {
      salt,
      hash: hashLocalPassword(password, salt),
      displayName: displayName || username,
      role: role || 'user',
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(credentialsPath(), JSON.stringify(map, null, 2), 'utf-8');
  } catch {
    /* ignore */
  }
}

function verifyCachedCredential(username: string, password: string): CachedCredential | null {
  const entry = readCredentials()[username];
  if (!entry || !entry.salt || !entry.hash) return null;
  try {
    const actual = Buffer.from(hashLocalPassword(password, entry.salt), 'hex');
    const expected = Buffer.from(entry.hash, 'hex');
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
    return entry;
  } catch {
    return null;
  }
}

/* ---------------- «به خاطر سپردن» ورود ----------------
   نام کاربری و رمز برای پر کردن خودکار صفحهٔ ورود و ورود مجدد بی‌صدا پس از بروزرسانی
   نگه‌داری می‌شود؛ رمز با safeStorage (روی ویندوز: DPAPI) رمزنگاری می‌شود. */

interface SavedLogin {
  username: string;
  password: string;
  serverUrl: string;
  remember: boolean;
}

function savedLoginPath(): string {
  return path.join(getDataDir(), 'saved-login.json');
}

function readSavedLogin(): SavedLogin {
  try {
    const raw = JSON.parse(fs.readFileSync(savedLoginPath(), 'utf-8'));
    let password = '';
    if (typeof raw.passwordEnc === 'string' && raw.passwordEnc) {
      try {
        password = safeStorage.decryptString(Buffer.from(raw.passwordEnc, 'base64'));
      } catch {
        password = '';
      }
    }
    return {
      username: typeof raw.username === 'string' ? raw.username : '',
      password,
      serverUrl: typeof raw.serverUrl === 'string' ? raw.serverUrl : '',
      remember: raw.remember !== false,
    };
  } catch {
    return { username: '', password: '', serverUrl: '', remember: true };
  }
}

function writeSavedLogin(username: string, password: string, serverUrl: string, remember: boolean): void {
  try {
    let passwordEnc = '';
    if (remember && password) {
      try {
        passwordEnc = safeStorage.encryptString(password).toString('base64');
      } catch {
        passwordEnc = '';
      }
    }
    fs.writeFileSync(
      savedLoginPath(),
      JSON.stringify({ username, passwordEnc, serverUrl, remember, updatedAt: new Date().toISOString() }, null, 2),
      'utf-8',
    );
  } catch {
    /* ignore */
  }
}

let silentReloginAt = 0;

/* اگر توکن ذخیره‌شده باطل شده باشد (مثلاً ورود از دستگاه/پنل دیگر یا پس از بروزرسانی)،
   یک‌بار با نام کاربری و رمز ذخیره‌شده بی‌صدا وارد می‌شویم تا کاربر مجبور به ورود دستی نشود. */
async function trySilentRelogin(): Promise<boolean> {
  const cfg = readSyncConfig();
  if (!cfg.user || !cfg.serverUrl) return false;
  const saved = readSavedLogin();
  if (!saved.username || !saved.password) return false;
  if (saved.username.toLowerCase() !== String(cfg.user.username || '').toLowerCase()) return false;
  const now = Date.now();
  if (now - silentReloginAt < 60000) return false;
  silentReloginAt = now;
  try {
    const resp = await serverRequest('POST', '/api/auth/login', { username: saved.username, password: saved.password }, '');
    if (!resp.ok || !resp.data || !resp.data.token) return false;
    const next = readSyncConfig();
    next.token = resp.data.token;
    next.user = {
      username: resp.data.user.username,
      displayName: resp.data.user.displayName || resp.data.user.username,
      role: resp.data.user.role,
    };
    next.lastError = null;
    writeSyncConfig(next);
    saveCachedCredential(next.user.username, saved.password, next.user.displayName, next.user.role);
    return true;
  } catch {
    return false;
  }
}

function normalizeServerUrl(raw: string): string {
  let url = String(raw || '').trim();
  if (!url) throw new Error('آدرس سرور را وارد کنید.');
  if (!/^https?:\/\//i.test(url)) url = 'http://' + url;
  url = url.replace(/\/+$/, '');
  try {
    const parsed = new URL(url);
    if (!parsed.hostname) throw new Error('bad');
  } catch {
    throw new Error('آدرس سرور نامعتبر است.');
  }
  return url;
}

interface ServerResponse {
  status: number;
  ok: boolean;
  data: any;
}

/* وقتی گواهی سرور self-signed است و هنوز پین نشده، این پیشوند را برمی‌گردانیم تا
   رابط کاربری اثر انگشت را به کاربر نشان دهد و بعد از تأیید، اتصال ادامه پیدا کند. */
const TLS_CONFIRM_PREFIX = 'TLS_CONFIRM:';

interface RawResult {
  status: number;
  body: string;
  tls: {
    enabled: boolean;
    authorized: boolean;
    authorizationError: string;
    fingerprint: string;
    pinned: boolean;
  };
}

function normalizeFingerprint(value: string): string {
  return String(value || '').toUpperCase().replace(/[^0-9A-F]/g, '');
}

function rawServerRequest(
  urlStr: string,
  options: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    pinnedFingerprint?: string;
    /* برای «شناسایی» گواهی: پاسخ را می‌پذیریم تا اثر انگشت را به کاربر نشان دهیم. */
    allowUnpinned?: boolean;
  },
): Promise<RawResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const isHttps = /^https:/i.test(urlStr);
    const lib = isHttps ? https : http;
    const requestOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : (isHttps ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method,
      headers: options.headers,
      agent: false,
    };
    if (isHttps) {
      /* خودمان اعتبار گواهی را بررسی می‌کنیم: اول با CAهای سیستم، بعد با پین اثر انگشت. */
      requestOptions.rejectUnauthorized = false;
      requestOptions.checkServerIdentity = () => undefined;
    }
    const req = lib.request(requestOptions, (res) => {
      const chunks: Buffer[] = [];
      let tlsInfo: RawResult['tls'] = {
        enabled: false, authorized: true, authorizationError: '', fingerprint: '', pinned: false,
      };
      const socket = res.socket as tls.TLSSocket | null;
      if (isHttps && socket && typeof socket.getPeerCertificate === 'function') {
        let fingerprint = '';
        try { fingerprint = socket.getPeerCertificate()?.fingerprint256 || ''; } catch { /* ignore */ }
        tlsInfo = {
          enabled: true,
          authorized: socket.authorized === true,
          authorizationError: socket.authorizationError ? String(socket.authorizationError) : '',
          fingerprint,
          pinned: false,
        };
      }
      if (tlsInfo.enabled && !tlsInfo.authorized) {
        const pinned = normalizeFingerprint(options.pinnedFingerprint || '');
        const actual = normalizeFingerprint(tlsInfo.fingerprint);
        if (pinned && pinned === actual) {
          tlsInfo.pinned = true;
        } else if (options.allowUnpinned) {
          tlsInfo.pinned = false;
        } else {
          res.resume();
          if (pinned) {
            reject(new Error(
              'گواهی سرور با اثر انگشت ذخیره‌شده یکسان نیست؛ ممکن است سرور عوض شده باشد یا کسی وسط راه نشسته باشد. ' +
                'اثر انگشت فعلی: ' + (tlsInfo.fingerprint || '—'),
            ));
          } else {
            reject(new Error(TLS_CONFIRM_PREFIX + JSON.stringify({
              fingerprint: tlsInfo.fingerprint,
              /* فقط ریشهٔ آدرس (پروتکل + میزبان + پورت) را می‌فرستیم؛ مسیر API نباید در
                 آدرس ذخیره‌شدهٔ سرور بنشیند. */
              url: parsed.protocol + '//' + parsed.host,
              reason: tlsInfo.authorizationError,
            })));
          }
          return;
        }
      }
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        body: Buffer.concat(chunks).toString('utf8'),
        tls: tlsInfo,
      }));
      res.on('error', reject);
    });
    req.setTimeout(options.timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

/* اگر کاربر آدرس بدون HTTPS داده ولی سرور حالا روی همان پورت TLS دارد،
   پیام گویا بدهیم تا به‌جای «اتصال برقرار نشد» بداند آدرس را به https تغییر دهد. */
async function serverNowSpeaksTls(serverUrl: string): Promise<boolean> {
  if (!/^http:\/\//i.test(serverUrl)) return false;
  const httpsUrl = serverUrl.replace(/^http:\/\//i, 'https://');
  try {
    const raw = await rawServerRequest(httpsUrl + '/api/health', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 5000,
      pinnedFingerprint: readSyncConfig().tlsFingerprint,
      allowUnpinned: true,
    });
    return raw.tls.enabled === true && raw.status >= 200 && raw.status < 400;
  } catch {
    return false;
  }
}

async function serverRequest(
  method: string,
  apiPath: string,
  body?: any,
  tokenOverride?: string,
  timeoutMs?: number,
): Promise<ServerResponse> {
  let cfg = readSyncConfig();
  if (!cfg.serverUrl) throw new Error('آدرس سرور تنظیم نشده است.');
  const headers: Record<string, string> = { Accept: 'application/json' };
  let token = tokenOverride !== undefined ? tokenOverride : cfg.token;
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let upgradeTried = false;
  let reloginTried = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const url = cfg.serverUrl + apiPath;
    let raw: RawResult;
    try {
      raw = await rawServerRequest(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        timeoutMs: timeoutMs || 20000,
        pinnedFingerprint: cfg.tlsFingerprint,
      });
    } catch (err) {
      const msg = errorMessage(err);
      if (msg.indexOf(TLS_CONFIRM_PREFIX) !== -1 || msg.indexOf('اثر انگشت') !== -1) throw err;
      /* آدرس http ذخیره شده ولی سرور حالا TLS دارد → خودکار به https ارتقا بده و دوباره تلاش کن
         (در اولین اتصال، مرحلهٔ تأیید اثر انگشت گواهی اجرا می‌شود). */
      if (!upgradeTried && /^http:\/\//i.test(cfg.serverUrl) && (await serverNowSpeaksTls(cfg.serverUrl))) {
        upgradeTried = true;
        cfg = readSyncConfig();
        cfg.serverUrl = cfg.serverUrl.replace(/^http:\/\//i, 'https://');
        writeSyncConfig(cfg);
        continue;
      }
      throw new Error('اتصال به سرور برقرار نشد (' + cfg.serverUrl + '): ' + msg);
    }
    /* توکن باطل شده (ورود از دستگاه دیگر یا پس از بروزرسانی) → یک‌بار ورود مجدد بی‌صدا. */
    if (raw.status === 401 && !reloginTried && tokenOverride === undefined && apiPath !== '/api/auth/login') {
      reloginTried = true;
      if (await trySilentRelogin()) {
        cfg = readSyncConfig();
        token = cfg.token;
        if (token) headers.Authorization = 'Bearer ' + token;
        continue;
      }
    }
    let data: any = null;
    try {
      data = raw.body ? JSON.parse(raw.body) : null;
    } catch {
      data = null;
    }
    return { status: raw.status, ok: raw.status >= 200 && raw.status < 300, data };
  }
  throw new Error('اتصال به سرور برقرار نشد (' + cfg.serverUrl + ')');
}

function serverErrorText(resp: ServerResponse): string {
  if (resp.data && typeof resp.data.error === 'string') return resp.data.error;
  return 'خطای سرور (' + resp.status + ')';
}

ipcMain.handle('sync-status', () => syncStatus());

/* ---------------- TLS: شناسایی و پین گواهی سرور ---------------- */

ipcMain.handle('tls-probe', async (_event, { serverUrl }: { serverUrl: string }) => {
  const url = normalizeServerUrl(serverUrl);
  const probe = async (target: string) => {
    const raw = await rawServerRequest(target + '/api/health', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      timeoutMs: 8000,
      pinnedFingerprint: readSyncConfig().tlsFingerprint,
      allowUnpinned: true,
    });
    let health: any = null;
    try { health = raw.body ? JSON.parse(raw.body) : null; } catch { health = null; }
    return { url: target, status: raw.status, health, tls: raw.tls };
  };
  try {
    return await probe(url);
  } catch (err) {
    /* آدرس http داده شده ولی سرور TLS دارد → با https دوباره بررسی کن. */
    if (/^http:\/\//i.test(url)) {
      try { return await probe(url.replace(/^http:\/\//i, 'https://')); } catch { /* fall through */ }
    }
    throw err;
  }
});

ipcMain.handle('tls-trust', async (_event, { serverUrl, fingerprint }: { serverUrl: string; fingerprint: string }) => {
  const cfg = readSyncConfig();
  cfg.serverUrl = normalizeServerUrl(serverUrl);
  cfg.tlsFingerprint = String(fingerprint || '').trim();
  writeSyncConfig(cfg);
  return syncStatus();
});

ipcMain.handle('tls-clear-pin', () => {
  const cfg = readSyncConfig();
  cfg.tlsFingerprint = '';
  writeSyncConfig(cfg);
  return syncStatus();
});

/* ---------------- دادهٔ قدیمی «بدون حساب کاربری» ----------------
   نسخه‌های قدیمی برنامه جلسات را در یک دیتابیس مشترکِ بدون حساب ذخیره می‌کردند
   (meeting-data.sqlite3). چون روی یک سیستم ممکن است چند نفر با حساب‌های خودشان
   وارد شوند، این دادهٔ مشترک باعث قاطی‌شدن اطلاعات افراد می‌شد و ممکن بود داده‌ی
   یک نفر با حساب نفر بعدی ترکیب شود. از این پس:
   • هنگام ورود موفق، آن فایل یک‌بار به پوشهٔ «backups/legacy-offline» منتقل
     می‌شود (پاک نمی‌شود) و هیچ‌وقت خودکار با هیچ حسابی ترکیب نمی‌گردد.
   • انتقال دستی همان داده از «تنظیمات ← پشتیبان و داده‌ها» با تأیید کاربر
     انجام می‌شود و فقط همان حساب گیرنده را تغییر می‌دهد. */

function legacyOfflineDbPath(): string {
  return path.join(getDataDir(), 'meeting-data.sqlite3');
}

function legacyArchiveDir(): string {
  return path.join(getDataDir(), 'backups', 'legacy-offline');
}

/* فایل دیتابیس «بدون حساب» را از مسیر فعال برنامه کنار می‌گذارد (حذف نمی‌کند). */
function archiveLegacyOfflineDb(): void {
  const legacy = legacyOfflineDbPath();
  if (!fs.existsSync(legacy)) return;
  try {
    const dir = legacyArchiveDir();
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.renameSync(legacy, path.join(dir, 'meeting-data-legacy-' + stamp + '.sqlite3'));
  } catch {
    /* ignore */
  }
}

function legacyArchiveFiles(): string[] {
  try {
    return fs
      .readdirSync(legacyArchiveDir())
      .filter((name) => /^meeting-data-legacy-.*\.sqlite3$/.test(name))
      .map((name) => path.join(legacyArchiveDir(), name))
      .sort();
  } catch {
    return [];
  }
}

async function readWorkspaceFromDb(dbFile: string): Promise<any | null> {
  try {
    const SQL = await initSqlJs({
      locateFile: (file: string) => path.join(getSqlJsDir(), 'dist', file),
    });
    const db = new SQL.Database(fs.readFileSync(dbFile));
    const rows: any[] = db.exec('SELECT payload FROM workspace WHERE id=1') as any[];
    db.close();
    if (!rows || rows.length === 0 || rows[0].values.length === 0) return null;
    return JSON.parse(rows[0].values[0][0]);
  } catch {
    return null;
  }
}

/* دادهٔ قدیمی چه اندازه دارد؟ (برای نشان‌دادن گزینهٔ انتقال دستی در تنظیمات) */
ipcMain.handle('legacy-offline-info', async () => {
  const files = legacyArchiveFiles();
  if (!files.length) return { available: false, meetings: 0 };
  let meetings = 0;
  for (const file of files) {
    const data = await readWorkspaceFromDb(file);
    if (data && Array.isArray(data.meetings)) meetings += data.meetings.length;
  }
  return { available: true, meetings };
});

/* انتقال دستی دادهٔ قدیمی به حساب کاربر جاری؛ پس از خواندن، فایل آرشیو به پوشهٔ
   «used» منتقل می‌شود تا دوباره پیشنهاد نشود. */
ipcMain.handle('legacy-offline-take', async () => {
  if (!readSyncConfig().user) throw new Error('برای انتقال این داده، ابتدا وارد حساب خود شوید.');
  const files = legacyArchiveFiles();
  if (!files.length) return { payloads: [] };
  const payloads: any[] = [];
  const usedDir = path.join(legacyArchiveDir(), 'used');
  try {
    fs.mkdirSync(usedDir, { recursive: true });
  } catch {
    /* ignore */
  }
  for (const file of files) {
    const data = await readWorkspaceFromDb(file);
    if (data && Array.isArray(data.meetings)) payloads.push(data);
    try {
      fs.renameSync(file, path.join(usedDir, path.basename(file)));
    } catch {
      /* ignore */
    }
  }
  return { payloads };
});

ipcMain.handle('sync-login', async (_event, { serverUrl, username, password, remember }: { serverUrl: string; username: string; password: string; remember?: boolean }) => {
  let url = normalizeServerUrl(serverUrl);
  const cfg = readSyncConfig();
  /* اگر همین سرور قبلاً با HTTPS ذخیره شده ولی کاربر آدرس را بدون https وارد کرده،
     نسخهٔ HTTPS را نگه دار تا اتصال دوباره به http برنگردد. */
  if (/^http:\/\//i.test(url) && /^https:\/\//i.test(cfg.serverUrl || '') &&
      cfg.serverUrl.replace(/^https:\/\//i, 'http://') === url) {
    url = cfg.serverUrl;
  }
  cfg.serverUrl = url;
  writeSyncConfig(cfg);
  let resp: ServerResponse | null = null;
  try {
    resp = await serverRequest('POST', '/api/auth/login', { username, password }, '');
  } catch (err) {
    /* اگر اتصال به‌خاطر گواهی تأییدنشده متوقف شده، نباید آن را به «ورود آفلاین» تبدیل کنیم؛
       کاربر باید اثر انگشت گواهی را ببیند و تأیید کند. */
    const tlsMsg = errorMessage(err);
    if (tlsMsg.indexOf(TLS_CONFIRM_PREFIX) !== -1 || tlsMsg.indexOf('اثر انگشت') !== -1) throw err;
    /* Server unreachable: allow offline login with credentials cached from a previous online login. */
    const cached = verifyCachedCredential(username, password);
    if (!cached) {
      if (readCredentials()[username]) {
        throw new Error('نام کاربری یا رمز عبور درست نیست.');
      }
      throw new Error(
        'سرور در دسترس نیست و ورود آفلاین برای این حساب ممکن نیست؛ برای ورود آفلاین باید قبلاً یک‌بار روی این سیستم با اتصال به سرور وارد شده باشید. (' +
          errorMessage(err) +
          ')',
      );
    }
    const prev = readSyncConfig();
    const sameUser = prev.user && prev.user.username === username;
    const offlineCfg: SyncConfig = {
      serverUrl: prev.serverUrl || url,
      token: '',
      user: { username, displayName: cached.displayName || username, role: cached.role || 'user' },
      serverRevision: sameUser ? prev.serverRevision : 0,
      lastSyncAt: sameUser ? prev.lastSyncAt : null,
      lastError: 'آفلاین — سرور در دسترس نیست؛ پس از اتصال، داده‌ها ارسال می‌شوند.',
      dirty: sameUser ? prev.dirty : false,
      lastLocalEditAt: sameUser ? prev.lastLocalEditAt : null,
      tlsFingerprint: cfg.tlsFingerprint,
    };
    writeSyncConfig(offlineCfg);
    writeSavedLogin(username, password, offlineCfg.serverUrl, remember !== false);
    archiveLegacyOfflineDb();
    await reloadDatabase();
    persistDbIfMissing();
    return syncStatus();
  }
  if (!resp.ok) {
    throw new Error(serverErrorText(resp));
  }
  const previous = readSyncConfig();
  const sameUser = previous.user && previous.user.username === resp.data.user.username;
  const next: SyncConfig = {
    serverUrl: previous.serverUrl || url,
    token: resp.data.token,
    user: {
      username: resp.data.user.username,
      displayName: resp.data.user.displayName || resp.data.user.username,
      role: resp.data.user.role,
    },
    serverRevision: sameUser ? previous.serverRevision : 0,
    lastSyncAt: sameUser ? previous.lastSyncAt : null,
    lastError: null,
    dirty: sameUser ? previous.dirty : false,
    lastLocalEditAt: sameUser ? previous.lastLocalEditAt : null,
    tlsFingerprint: previous.tlsFingerprint,
  };
  writeSyncConfig(next);
  saveCachedCredential(next.user!.username, password, next.user!.displayName, next.user!.role);
  /* «به خاطر سپردن» ورود: رمز به‌صورت رمزنگاری‌شده (DPAPI) ذخیره می‌شود تا صفحهٔ ورود
     از قبل پر باشد و پس از بروزرسانی هم ورود مجدد بی‌صدا انجام شود. */
  writeSavedLogin(next.user!.username, password, next.serverUrl, remember !== false);
  archiveLegacyOfflineDb();
  await reloadDatabase();
  persistDbIfMissing();
  return syncStatus();
});

ipcMain.handle('sync-logout', async () => {
  const cfg = readSyncConfig();
  if (cfg.token) {
    try {
      await serverRequest('POST', '/api/auth/logout', {});
    } catch {
      /* best effort */
    }
  }
  const next: SyncConfig = {
    serverUrl: cfg.serverUrl,
    token: '',
    user: null,
    serverRevision: 0,
    lastSyncAt: null,
    lastError: null,
    dirty: false,
    lastLocalEditAt: null,
    tlsFingerprint: cfg.tlsFingerprint,
  };
  writeSyncConfig(next);
  await reloadDatabase();
  return syncStatus();
});

const SESSION_KICKED_MSG = 'حساب کاربری شما در دستگاه دیگری وارد شده است. لطفاً دوباره وارد شوید.';

async function handleSessionInvalidated(): Promise<void> {
  const cfg = readSyncConfig();
  if (!cfg.token && !cfg.user) return;
  cfg.token = '';
  cfg.user = null;
  cfg.serverRevision = 0;
  cfg.lastError = SESSION_KICKED_MSG;
  cfg.dirty = false;
  writeSyncConfig(cfg);
  try {
    await reloadDatabase();
  } catch {
    /* ignore */
  }
  mainWindow?.webContents.send('session-kicked');
}

ipcMain.handle('sync-pull', async () => {
  if (!readSyncConfig().token) throw new Error('آفلاین هستید؛ پس از اتصال به سرور دریافت انجام می‌شود.');
  const resp = await serverRequest('GET', '/api/workspace');
  if (resp.status === 401) {
    await handleSessionInvalidated();
    throw new Error(SESSION_KICKED_MSG);
  }
  if (!resp.ok) throw new Error(serverErrorText(resp));
  const cfg = readSyncConfig();
  cfg.serverRevision = resp.data.revision || 0;
  cfg.lastError = null;
  writeSyncConfig(cfg);
  return {
    revision: resp.data.revision || 0,
    data: resp.data.data || null,
    updatedAt: resp.data.updatedAt || null,
  };
});

ipcMain.handle('sync-mark-clean', () => {
  const cfg = readSyncConfig();
  if (cfg.user) writeDirtyFlag(cfg.user.username, false);
  cfg.dirty = false;
  writeSyncConfig(cfg);
  return syncStatus();
});

ipcMain.handle('sync-push', async (_event, { data }: { data: any }) => {
  const cfg = readSyncConfig();
  if (!cfg.token) throw new Error('آفلاین هستید؛ پس از اتصال به سرور ارسال می‌شود.');
  if (!data || data.format !== 'resa-meeting-minutes' || !Array.isArray(data.meetings)) {
    throw new Error('ساختار داده نامعتبر است.');
  }
  const resp = await serverRequest('PUT', '/api/workspace', {
    revision: cfg.serverRevision,
    data,
    deviceName: os.hostname(),
  });
  if (resp.status === 409) {
    const server = await serverRequest('GET', '/api/workspace');
    const fresh = readSyncConfig();
    fresh.serverRevision = (server.data && server.data.revision) || 0;
    fresh.lastError = 'تداخل: داده روی سرور تغییر کرده است.';
    writeSyncConfig(fresh);
    return {
      conflict: true,
      server: {
        revision: fresh.serverRevision,
        data: (server.data && server.data.data) || null,
        updatedAt: (server.data && server.data.updatedAt) || null,
      },
    };
  }
  if (resp.status === 401) {
    await handleSessionInvalidated();
    throw new Error(SESSION_KICKED_MSG);
  }
  if (!resp.ok) {
    const fresh = readSyncConfig();
    fresh.lastError = serverErrorText(resp);
    writeSyncConfig(fresh);
    throw new Error(fresh.lastError);
  }
  const updated = readSyncConfig();
  updated.serverRevision = resp.data.revision;
  updated.lastSyncAt = resp.data.updatedAt || new Date().toISOString();
  updated.lastError = null;
  updated.dirty = false;
  writeSyncConfig(updated);
  if (updated.user) writeDirtyFlag(updated.user.username, false);
  if (resp.data.merged) {
    /* سرور هنگام ارسال، نسخهٔ خودش را با نسخهٔ کلاینت ادغام کرده است
       (مثلاً ویرایش/حذف/بازگشایی توسط مدیر سیستم)؛ نسخهٔ نهایی را می‌گیریم. */
    const server = await serverRequest('GET', '/api/workspace');
    return {
      ok: true,
      merged: true,
      revision: updated.serverRevision,
      updatedAt: updated.lastSyncAt,
      server: {
        revision: (server.data && server.data.revision) || 0,
        data: (server.data && server.data.data) || null,
        updatedAt: (server.data && server.data.updatedAt) || null,
      },
    };
  }
  return { ok: true, revision: updated.serverRevision, updatedAt: updated.lastSyncAt };
});

ipcMain.handle('admin-users', async () => {
  const resp = await serverRequest('GET', '/api/admin/users');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.users || [];
});

ipcMain.handle('admin-workspaces', async () => {
  const resp = await serverRequest('GET', '/api/admin/workspaces');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.workspaces || [];
});

ipcMain.handle('admin-create-user', async (_event, payload: { username: string; displayName: string; role: string; password: string }) => {
  const resp = await serverRequest('POST', '/api/admin/users', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.user;
});

ipcMain.handle('admin-update-user', async (_event, payload: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/users/' + payload.id, payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.user;
});

ipcMain.handle('admin-delete-user', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('DELETE', '/api/admin/users/' + payload.id);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

/* مدیریت صورت‌جلسه‌های کاربران توسط مدیر سیستم (فقط روی سرور) */
ipcMain.handle('admin-meeting-update', async (_event, payload: { userId: number; meetingId: string; patch: any }) => {
  const resp = await serverRequest(
    'PATCH',
    '/api/admin/workspaces/' + payload.userId + '/meetings/' + encodeURIComponent(payload.meetingId),
    { patch: payload.patch },
  );
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-meeting-reopen', async (_event, payload: { userId: number; meetingId: string }) => {
  const resp = await serverRequest(
    'POST',
    '/api/admin/workspaces/' + payload.userId + '/meetings/' + encodeURIComponent(payload.meetingId) + '/reopen',
    {},
  );
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-meeting-delete', async (_event, payload: { userId: number; meetingId: string }) => {
  const resp = await serverRequest(
    'DELETE',
    '/api/admin/workspaces/' + payload.userId + '/meetings/' + encodeURIComponent(payload.meetingId),
  );
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

/* ویرایش مصوبه و اقدام‌های تاریخچهٔ مصوبه توسط مدیر سیستم (فقط روی سرور) */
ipcMain.handle('admin-resolution-update', async (_event, payload: { userId: number; meetingId: string; resolutionId: string; patch: any }) => {
  const resp = await serverRequest(
    'PATCH',
    '/api/admin/workspaces/' + payload.userId + '/meetings/' + encodeURIComponent(payload.meetingId) +
      '/resolutions/' + encodeURIComponent(payload.resolutionId),
    payload.patch,
  );
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-history-update', async (_event, payload: { userId: number; meetingId: string; resolutionId: string; historyId: string; patch: any }) => {
  const resp = await serverRequest(
    'PATCH',
    '/api/admin/workspaces/' + payload.userId + '/meetings/' + encodeURIComponent(payload.meetingId) +
      '/resolutions/' + encodeURIComponent(payload.resolutionId) + '/history/' + encodeURIComponent(payload.historyId),
    payload.patch,
  );
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-history-delete', async (_event, payload: { userId: number; meetingId: string; resolutionId: string; historyId: string }) => {
  const resp = await serverRequest(
    'DELETE',
    '/api/admin/workspaces/' + payload.userId + '/meetings/' + encodeURIComponent(payload.meetingId) +
      '/resolutions/' + encodeURIComponent(payload.resolutionId) + '/history/' + encodeURIComponent(payload.historyId),
  );
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('server-update-check', async () => {
  const resp = await serverRequest('GET', '/api/admin/server-update', undefined, undefined, 30000);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('server-update-apply', async () => {
  const resp = await serverRequest('POST', '/api/admin/server-update', {}, undefined, 180000);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('server-health', async () => {
  const cfg = readSyncConfig();
  if (!cfg.serverUrl) throw new Error('آدرس سرور تنظیم نشده است.');
  const raw = await rawServerRequest(cfg.serverUrl + '/api/health', {
    method: 'GET',
    headers: { Accept: 'application/json' },
    timeoutMs: 5000,
    pinnedFingerprint: cfg.tlsFingerprint,
    allowUnpinned: true,
  });
  let health: any = null;
  try { health = raw.body ? JSON.parse(raw.body) : null; } catch { health = null; }
  if (!health) throw new Error('پاسخ سرور نامعتبر است (HTTP ' + raw.status + ').');
  return Object.assign({}, health, {
    needsTlsConfirm: Boolean(raw.tls.enabled && !raw.tls.authorized && !cfg.tlsFingerprint),
    tlsFingerprint: raw.tls.fingerprint || '',
  });
});

ipcMain.handle('change-password', async (_event, payload: { currentPassword: string; newPassword: string }) => {
  const resp = await serverRequest('POST', '/api/me/password', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  const cfg = readSyncConfig();
  if (cfg.user) {
    saveCachedCredential(cfg.user.username, payload.newPassword, cfg.user.displayName, cfg.user.role);
    const saved = readSavedLogin();
    if (saved.username && saved.username.toLowerCase() === cfg.user.username.toLowerCase()) {
      writeSavedLogin(saved.username, payload.newPassword, saved.serverUrl || cfg.serverUrl, saved.remember);
    }
  }
  return { ok: true };
});

/* مشخصات ذخیره‌شدهٔ ورود برای پر کردن خودکار صفحهٔ ورود. */
ipcMain.handle('login-get-saved', () => {
  const saved = readSavedLogin();
  const cfg = readSyncConfig();
  return {
    username: saved.username,
    password: saved.remember ? saved.password : '',
    serverUrl: saved.serverUrl || cfg.serverUrl || '',
    remember: saved.remember,
  };
});

ipcMain.handle('login-clear-saved', () => {
  writeSavedLogin('', '', readSyncConfig().serverUrl || '', false);
  return { ok: true };
});

ipcMain.handle('people-get', () => readPeopleCache());

/* Module access policy from the server (drives which modules the UI shows). */
ipcMain.handle('module-access', async () => {
  const resp = await serverRequest('GET', '/api/module-access');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-module-access', async (_event, payload: { policy: any }) => {
  const resp = await serverRequest('PUT', '/api/admin/module-access', { policy: payload.policy });
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

/* پروفایل سازمان (نام و لوگوی شرکت): خواندن برای همه، نوشتن فقط مدیر. */
ipcMain.handle('org-profile-get', async () => {
  const resp = await serverRequest('GET', '/api/org-profile');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('org-profile-set', async (_event, payload: { companyTitle: string; companyLogo: string }) => {
  const resp = await serverRequest('PUT', '/api/admin/org-profile', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

/* اخبار و روابط عمومی */
ipcMain.handle('news-public', async (_event, payload?: { serverUrl?: string }) => {
  const cfg = readSyncConfig();
  const rawUrl = payload && payload.serverUrl ? String(payload.serverUrl) : (cfg.serverUrl || '');
  let url = normalizeServerUrl(rawUrl);
  if (!url) return { news: [] };
  if (/^http:\/\//i.test(url) && /^https:\/\//i.test(cfg.serverUrl || '') &&
      cfg.serverUrl.replace(/^https:\/\//i, 'http://') === url) {
    url = cfg.serverUrl;
  }
  cfg.serverUrl = url;
  writeSyncConfig(cfg);
  try {
    const resp = await serverRequest('GET', '/api/news/public', undefined, '', 8000);
    if (!resp.ok) return { news: [] };
    return resp.data || { news: [] };
  } catch {
    return { news: [] };
  }
});

ipcMain.handle('news-list', async () => {
  const resp = await serverRequest('GET', '/api/news');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.news || [];
});

ipcMain.handle('news-create', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/news', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.news;
});

ipcMain.handle('news-update', async (_event, payload: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/news/' + encodeURIComponent(String(payload.id)), payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.news;
});

ipcMain.handle('news-delete', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('DELETE', '/api/news/' + encodeURIComponent(String(payload.id)));
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

ipcMain.handle('people-refresh', async () => {
  const resp = await serverRequest('GET', '/api/people');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  const people = resp.data.people || [];
  const updatedAt = resp.data.updatedAt || null;
  writePeopleCache(people, updatedAt);
  return { people, updatedAt };
});

ipcMain.handle('people-request', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/people-requests', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

/* ---------------- دفتر تلفن مشترک (phonebook) ---------------- */

/* پاسخ ۴۰۹ یعنی شماره تکراری است؛ به‌جای خطا، اطلاعات مخاطب موجود را برمی‌گردانیم
   تا رابط کاربری بتواند پیشنهاد «افزودن اطلاعات به همین مخاطب» را نشان دهد. */
function phonebookMutationResult(resp: ServerResponse): any {
  if (resp.status === 409 && resp.data && resp.data.conflict) {
    return { conflict: true, conflictInfo: resp.data.conflict, message: resp.data.error };
  }
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { conflict: false, entry: resp.data ? resp.data.entry : null };
}

ipcMain.handle('phonebook-get', () => readPhonebookCache());

ipcMain.handle('phonebook-refresh', () => reloadPhonebook());

ipcMain.handle('phonebook-create', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/phonebook', payload);
  const result = phonebookMutationResult(resp);
  if (result.conflict) return result;
  const list = await reloadPhonebook();
  return { ...result, ...list };
});

ipcMain.handle('phonebook-update', async (_event, { id, patch }: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/phonebook/' + id, patch);
  const result = phonebookMutationResult(resp);
  if (result.conflict) return result;
  const list = await reloadPhonebook();
  return { ...result, ...list };
});

ipcMain.handle('phonebook-merge', async (_event, { id, payload }: { id: number; payload: any }) => {
  const resp = await serverRequest('POST', '/api/phonebook/' + id + '/merge', payload);
  const result = phonebookMutationResult(resp);
  if (result.conflict) return result;
  const list = await reloadPhonebook();
  return { ...result, ...list };
});

ipcMain.handle('phonebook-delete', async (_event, { id }: { id: number }) => {
  const resp = await serverRequest('DELETE', '/api/phonebook/' + id);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  const list = await reloadPhonebook();
  return { ok: true, ...list };
});

ipcMain.handle('admin-people', async () => {
  const resp = await serverRequest('GET', '/api/admin/people');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-person-create', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/admin/people', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.person;
});

ipcMain.handle('admin-person-update', async (_event, payload: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/people/' + payload.id, payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.person;
});

ipcMain.handle('admin-person-delete', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('DELETE', '/api/admin/people/' + payload.id);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

ipcMain.handle('admin-person-transfer', async (_event, payload: { id: number; toPersonId?: number | null }) => {
  const body: any = { toPersonId: payload.toPersonId ? Number(payload.toPersonId) : null };
  const resp = await serverRequest('POST', '/api/admin/people/' + payload.id + '/transfer', body);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-person-merge', async (_event, payload: { id: number; sourceId?: number; alias?: string }) => {
  const body: any = {};
  if (payload.sourceId !== undefined) body.sourceId = payload.sourceId;
  if (payload.alias !== undefined) body.alias = payload.alias;
  const resp = await serverRequest('POST', '/api/admin/people/' + payload.id + '/merge', body);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.person;
});

ipcMain.handle('admin-request-approve', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('POST', '/api/admin/people-requests/' + payload.id + '/approve', {});
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.person;
});

ipcMain.handle('admin-request-reject', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('POST', '/api/admin/people-requests/' + payload.id + '/reject', {});
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

ipcMain.handle('admin-unit-create', async (_event, payload: { name: string; headPersonId?: number | null }) => {
  const resp = await serverRequest('POST', '/api/admin/units', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-unit-update', async (_event, payload: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/units/' + payload.id, payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-unit-delete', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('DELETE', '/api/admin/units/' + payload.id);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-position-create', async (_event, payload: { unitId: number; title: string }) => {
  const resp = await serverRequest('POST', '/api/admin/units/' + payload.unitId + '/positions', { title: payload.title });
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-position-update', async (_event, payload: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/positions/' + payload.id, payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-position-delete', async (_event, payload: { id: number; moveToPositionId?: number | null }) => {
  const query = payload.moveToPositionId ? ('?moveTo=' + Number(payload.moveToPositionId)) : '';
  const resp = await serverRequest('DELETE', '/api/admin/positions/' + payload.id + query);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-person-account', async (_event, payload: { id: number; username: string; password: string; role: string }) => {
  const resp = await serverRequest('POST', '/api/admin/people/' + payload.id + '/account', {
    username: payload.username,
    password: payload.password,
    role: payload.role,
  });
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

/* ---------------- پیوست فایل‌ها (ذخیره روی سرور، انتقال base64 در JSON) ---------------- */

ipcMain.handle('attachment-upload', async (_event, payload: {
  meetingId: string; targetKind: string; targetId?: string;
  name: string; mime?: string; dataBase64: string;
}) => {
  const resp = await serverRequest('POST', '/api/attachments', payload, undefined, 120000);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('attachment-get', async (_event, payload: { id: string }) => {
  const resp = await serverRequest('GET', '/api/attachments/' + encodeURIComponent(payload.id), undefined, undefined, 60000);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('attachment-delete', async (_event, payload: { id: string }) => {
  const resp = await serverRequest('DELETE', '/api/attachments/' + encodeURIComponent(payload.id));
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

/* ذخیرهٔ فایل باینری (از base64) با دیالوگ ذخیرهٔ فایل */
ipcMain.handle('save-binary', async (_event, payload: { filename: string; base64: string; mime?: string }) => {
  const ext = (String(payload.filename || '').split('.').pop() || '').toLowerCase();
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: 'ذخیرهٔ فایل',
    defaultPath: path.join(app.getPath('documents'), payload.filename || 'file.bin'),
    filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: 'همهٔ فایل‌ها', extensions: ['*'] }]
      : [{ name: 'همهٔ فایل‌ها', extensions: ['*'] }],
  });
  refocusMainWindow();
  if (result.canceled || !result.filePath) return { saved: false };
  fs.writeFileSync(result.filePath, Buffer.from(String(payload.base64 || ''), 'base64'));
  return { saved: true, path: result.filePath };
});

/* ---------------- بازخورد کاربران (گزارش خطا / پیشنهاد توسعه) ---------------- */

ipcMain.handle('feedback-submit', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/feedback', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-feedback-list', async () => {
  const resp = await serverRequest('GET', '/api/admin/feedback');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.feedback || [];
});

ipcMain.handle('admin-feedback-update', async (_event, payload: { id: number; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/feedback/' + payload.id, payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.feedback || resp.data;
});

ipcMain.handle('admin-feedback-delete', async (_event, payload: { id: number }) => {
  const resp = await serverRequest('DELETE', '/api/admin/feedback/' + payload.id);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

/* ---------------- کارتابل و ارجاع مصوبه ---------------- */

ipcMain.handle('tasks-my', async () => {
  const resp = await serverRequest('GET', '/api/tasks/my');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.tasks || [];
});

ipcMain.handle('tasks-workspace', async () => {
  const resp = await serverRequest('GET', '/api/tasks/workspace');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.tasks || [];
});

ipcMain.handle('tasks-assignable', async (_event, payload?: { taskId?: string }) => {
  const q = payload && payload.taskId ? ('?taskId=' + encodeURIComponent(payload.taskId)) : '';
  const resp = await serverRequest('GET', '/api/tasks/assignable-users' + q);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.users || [];
});

ipcMain.handle('tasks-approved', async () => {
  const resp = await serverRequest('GET', '/api/tasks/approved');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.actions || [];
});

ipcMain.handle('task-create', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/tasks', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});

ipcMain.handle('task-action-submit', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/tasks/' + encodeURIComponent(payload.taskId) + '/actions', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});

ipcMain.handle('task-action-review', async (_event, payload: { taskId: string; actionId: string; decision: 'approve' | 'return'; progress?: number; note?: string }) => {
  const decision = payload.decision === 'approve' ? 'approve' : 'return';
  const resp = await serverRequest('POST', '/api/tasks/' + encodeURIComponent(payload.taskId) + '/actions/' + encodeURIComponent(payload.actionId) + '/' + decision, {
    progress: payload.progress,
    note: payload.note,
  });
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});

ipcMain.handle('task-cancel', async (_event, payload: { id: string }) => {
  const resp = await serverRequest('POST', '/api/tasks/' + encodeURIComponent(payload.id) + '/cancel', {});
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});

ipcMain.handle('task-action-applied', async (_event, payload: { id: string }) => {
  const resp = await serverRequest('POST', '/api/tasks/actions/' + encodeURIComponent(payload.id) + '/applied', {});
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

ipcMain.handle('account-request', async (_event, payload: any) => {
  const resp = await serverRequest('POST', '/api/account-requests', payload);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-account-requests', async () => {
  const resp = await serverRequest('GET', '/api/admin/account-requests');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.requests || [];
});

ipcMain.handle('admin-account-request-review', async (_event, payload: { id: number; decision: 'approve' | 'reject'; username?: string; password?: string; role?: string }) => {
  const decision = payload.decision === 'approve' ? 'approve' : 'reject';
  const resp = await serverRequest('POST', '/api/admin/account-requests/' + payload.id + '/' + decision, {
    username: payload.username,
    password: payload.password,
    role: payload.role,
  });
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data;
});

ipcMain.handle('admin-tasks', async () => {
  const resp = await serverRequest('GET', '/api/admin/tasks');
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.tasks || [];
});

ipcMain.handle('admin-task-delete', async (_event, payload: { id: string }) => {
  const resp = await serverRequest('DELETE', '/api/admin/tasks/' + encodeURIComponent(payload.id));
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return { ok: true };
});

ipcMain.handle('admin-task-update', async (_event, payload: { id: string; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/tasks/' + encodeURIComponent(payload.id), payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});

ipcMain.handle('admin-task-action-delete', async (_event, payload: { taskId: string; actionId: string }) => {
  const resp = await serverRequest('DELETE', '/api/admin/tasks/' + encodeURIComponent(payload.taskId) + '/actions/' + encodeURIComponent(payload.actionId));
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});

ipcMain.handle('admin-task-action-update', async (_event, payload: { taskId: string; actionId: string; patch: any }) => {
  const resp = await serverRequest('PATCH', '/api/admin/tasks/' + encodeURIComponent(payload.taskId) + '/actions/' + encodeURIComponent(payload.actionId), payload.patch);
  if (!resp.ok) throw new Error(serverErrorText(resp));
  return resp.data.task;
});
