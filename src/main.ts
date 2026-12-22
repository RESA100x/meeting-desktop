import { app, BrowserWindow, ipcMain, dialog, shell, Menu } from 'electron';
import { autoUpdater } from 'electron-updater';
import initSqlJs from 'sql.js';
import fs from 'fs';
import path from 'path';

const APP_NAME = 'جلسه‌ساز';
const APP_ID = 'com.resa.meeting-desktop';
const PUBLISH_OWNER = 'RESA100x';
const PUBLISH_REPO = 'meeting-desktop';

app.setName('MeetingMaker');

let mainWindow: BrowserWindow | null = null;
let sqlDb: any = null;

function getDataDir(): string {
  const dir = app.getPath('userData');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getDbPath(): string {
  return path.join(getDataDir(), 'meeting-data.sqlite3');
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

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    backgroundColor: '#f4f5f9',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow?.show());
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
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_ID);
    Menu.setApplicationMenu(null);
    setupAutoUpdater();
    try {
      await initDatabase();
    } catch (err) {
      dialog.showErrorBox(APP_NAME, 'پایگاه داده بارگیری نشد:\n' + errorMessage(err));
      app.quit();
      return;
    }
    createWindow();
    if (app.isPackaged) {
      autoUpdater.checkForUpdates().catch(() => {
        /* silent startup check */
      });
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && sqlDb) createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

ipcMain.handle('get-data', () => getPayload());

ipcMain.handle('save-data', (_event, { revision, data }: { revision: number; data: any }) => {
  try {
    return { revision: setPayload(revision, data) };
  } catch (err) {
    if (errorMessage(err) === 'CONFLICT') {
      throw new Error('داده‌ها در جای دیگری تغییر کرده‌اند؛ صفحه را دوباره باز کنید.');
    }
    throw err;
  }
});

ipcMain.handle('save-file', async (_event, { filename, html }: { filename: string; html: string }) => {
  const result = await dialog.showSaveDialog(mainWindow!, {
    title: 'ذخیره صورت‌جلسه',
    defaultPath: path.join(app.getPath('documents'), filename),
    filters: [{ name: 'صورت‌جلسه HTML', extensions: ['html'] }],
  });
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
  if (result.canceled || !result.filePath) {
    return { saved: false };
  }
  fs.writeFileSync(result.filePath, JSON.stringify(payload, null, 2), 'utf-8');
  return { saved: true };
});

ipcMain.handle('get-version', () => app.getVersion());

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
