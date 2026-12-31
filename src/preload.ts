import { contextBridge, ipcRenderer } from 'electron';

const api: Record<string, (...args: any[]) => any> = {
  getData: () => ipcRenderer.invoke('get-data'),
  saveData: (revision: number, data: any) => ipcRenderer.invoke('save-data', { revision, data }),
  saveFile: (filename: string, html: string) => ipcRenderer.invoke('save-file', { filename, html }),
  backupJson: (payload: any) => ipcRenderer.invoke('backup-json', { payload }),
  getVersion: () => ipcRenderer.invoke('get-version'),
  windowMinimize: () => ipcRenderer.invoke('window-minimize'),
  windowToggleMaximize: () => ipcRenderer.invoke('window-toggle-maximize'),
  windowClose: () => ipcRenderer.invoke('window-close'),
  windowRefocus: () => ipcRenderer.invoke('window-refocus'),
  onWindowMaximized: (func: (maximized: boolean) => void) => {
    const handler = (_event: any, maximized: boolean) => func(maximized);
    ipcRenderer.on('window-maximized', handler);
    return () => ipcRenderer.removeListener('window-maximized', handler);
  },
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateDownload: () => ipcRenderer.invoke('update-download'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  syncStatus: () => ipcRenderer.invoke('sync-status'),
  tlsProbe: (serverUrl: string) => ipcRenderer.invoke('tls-probe', { serverUrl }),
  tlsTrust: (serverUrl: string, fingerprint: string) => ipcRenderer.invoke('tls-trust', { serverUrl, fingerprint }),
  tlsClearPin: () => ipcRenderer.invoke('tls-clear-pin'),
  syncLogin: (serverUrl: string, username: string, password: string, remember?: boolean) =>
    ipcRenderer.invoke('sync-login', { serverUrl, username, password, remember }),
  legacyOfflineInfo: () => ipcRenderer.invoke('legacy-offline-info'),
  legacyOfflineTake: () => ipcRenderer.invoke('legacy-offline-take'),
  loginGetSaved: () => ipcRenderer.invoke('login-get-saved'),
  loginClearSaved: () => ipcRenderer.invoke('login-clear-saved'),
  syncLogout: () => ipcRenderer.invoke('sync-logout'),
  syncPull: () => ipcRenderer.invoke('sync-pull'),
  syncPush: (data: any) => ipcRenderer.invoke('sync-push', { data }),
  syncMarkClean: () => ipcRenderer.invoke('sync-mark-clean'),
  adminUsers: () => ipcRenderer.invoke('admin-users'),
  adminWorkspaces: () => ipcRenderer.invoke('admin-workspaces'),
  adminCreateUser: (payload: any) => ipcRenderer.invoke('admin-create-user', payload),
  adminUpdateUser: (id: number, patch: any) => ipcRenderer.invoke('admin-update-user', { id, patch }),
  adminDeleteUser: (id: number) => ipcRenderer.invoke('admin-delete-user', { id }),
  adminMeetingUpdate: (userId: number, meetingId: string, patch: any) =>
    ipcRenderer.invoke('admin-meeting-update', { userId, meetingId, patch }),
  adminMeetingReopen: (userId: number, meetingId: string) =>
    ipcRenderer.invoke('admin-meeting-reopen', { userId, meetingId }),
  adminMeetingDelete: (userId: number, meetingId: string) =>
    ipcRenderer.invoke('admin-meeting-delete', { userId, meetingId }),
  adminResolutionUpdate: (userId: number, meetingId: string, resolutionId: string, patch: any) =>
    ipcRenderer.invoke('admin-resolution-update', { userId, meetingId, resolutionId, patch }),
  adminHistoryUpdate: (userId: number, meetingId: string, resolutionId: string, historyId: string, patch: any) =>
    ipcRenderer.invoke('admin-history-update', { userId, meetingId, resolutionId, historyId, patch }),
  adminHistoryDelete: (userId: number, meetingId: string, resolutionId: string, historyId: string) =>
    ipcRenderer.invoke('admin-history-delete', { userId, meetingId, resolutionId, historyId }),
  serverUpdateCheck: () => ipcRenderer.invoke('server-update-check'),
  serverUpdateApply: () => ipcRenderer.invoke('server-update-apply'),
  serverHealth: () => ipcRenderer.invoke('server-health'),
  changePassword: (currentPassword: string, newPassword: string) =>
    ipcRenderer.invoke('change-password', { currentPassword, newPassword }),
  peopleGet: () => ipcRenderer.invoke('people-get'),
  moduleAccess: () => ipcRenderer.invoke('module-access'),
  adminModuleAccessSave: (policy: any) => ipcRenderer.invoke('admin-module-access', { policy }),
  orgProfileGet: () => ipcRenderer.invoke('org-profile-get'),
  orgProfileSet: (payload: any) => ipcRenderer.invoke('org-profile-set', payload),
  newsPublic: (serverUrl?: string) => ipcRenderer.invoke('news-public', { serverUrl }),
  newsList: () => ipcRenderer.invoke('news-list'),
  newsCreate: (payload: any) => ipcRenderer.invoke('news-create', payload),
  newsUpdate: (id: number, patch: any) => ipcRenderer.invoke('news-update', { id, patch }),
  newsDelete: (id: number) => ipcRenderer.invoke('news-delete', { id }),
  peopleRefresh: () => ipcRenderer.invoke('people-refresh'),
  peopleRequest: (payload: any) => ipcRenderer.invoke('people-request', payload),
  phonebookGet: () => ipcRenderer.invoke('phonebook-get'),
  phonebookRefresh: () => ipcRenderer.invoke('phonebook-refresh'),
  phonebookCreate: (payload: any) => ipcRenderer.invoke('phonebook-create', payload),
  phonebookUpdate: (id: number, patch: any) => ipcRenderer.invoke('phonebook-update', { id, patch }),
  phonebookMerge: (id: number, payload: any) => ipcRenderer.invoke('phonebook-merge', { id, payload }),
  phonebookDelete: (id: number) => ipcRenderer.invoke('phonebook-delete', { id }),
  adminPeople: () => ipcRenderer.invoke('admin-people'),
  adminPersonCreate: (payload: any) => ipcRenderer.invoke('admin-person-create', payload),
  adminPersonUpdate: (id: number, patch: any) => ipcRenderer.invoke('admin-person-update', { id, patch }),
  adminPersonDelete: (id: number) => ipcRenderer.invoke('admin-person-delete', { id }),
  adminPersonTransfer: (id: number, toPersonId: number | null) =>
    ipcRenderer.invoke('admin-person-transfer', { id, toPersonId }),
  adminPersonMerge: (id: number, payload: { sourceId?: number; alias?: string }) =>
    ipcRenderer.invoke('admin-person-merge', { id, ...payload }),
  adminRequestApprove: (id: number) => ipcRenderer.invoke('admin-request-approve', { id }),
  adminRequestReject: (id: number) => ipcRenderer.invoke('admin-request-reject', { id }),
  adminUnitCreate: (payload: { name: string; headPersonId?: number | null }) => ipcRenderer.invoke('admin-unit-create', payload),
  adminUnitUpdate: (id: number, patch: any) => ipcRenderer.invoke('admin-unit-update', { id, patch }),
  adminUnitDelete: (id: number) => ipcRenderer.invoke('admin-unit-delete', { id }),
  adminPositionCreate: (unitId: number, title: string) => ipcRenderer.invoke('admin-position-create', { unitId, title }),
  adminPositionUpdate: (id: number, patch: any) => ipcRenderer.invoke('admin-position-update', { id, patch }),
  adminPositionDelete: (id: number, moveToPositionId?: number | null) =>
    ipcRenderer.invoke('admin-position-delete', { id, moveToPositionId }),
  adminPersonAccount: (payload: { id: number; username: string; password: string; role: string }) =>
    ipcRenderer.invoke('admin-person-account', payload),
  attachmentUpload: (payload: any) => ipcRenderer.invoke('attachment-upload', payload),
  attachmentGet: (id: string) => ipcRenderer.invoke('attachment-get', { id }),
  attachmentDelete: (id: string) => ipcRenderer.invoke('attachment-delete', { id }),
  saveBinary: (filename: string, base64: string, mime?: string) =>
    ipcRenderer.invoke('save-binary', { filename, base64, mime }),
  feedbackSubmit: (payload: any) => ipcRenderer.invoke('feedback-submit', payload),
  adminFeedbackList: () => ipcRenderer.invoke('admin-feedback-list'),
  adminFeedbackUpdate: (id: number, patch: any) => ipcRenderer.invoke('admin-feedback-update', { id, patch }),
  adminFeedbackDelete: (id: number) => ipcRenderer.invoke('admin-feedback-delete', { id }),
  tasksMy: () => ipcRenderer.invoke('tasks-my'),
  tasksWorkspace: () => ipcRenderer.invoke('tasks-workspace'),
  tasksAssignable: (taskId?: string) => ipcRenderer.invoke('tasks-assignable', { taskId }),
  tasksApproved: () => ipcRenderer.invoke('tasks-approved'),
  taskCreate: (payload: any) => ipcRenderer.invoke('task-create', payload),
  taskActionSubmit: (payload: any) => ipcRenderer.invoke('task-action-submit', payload),
  taskActionReview: (payload: { taskId: string; actionId: string; decision: 'approve' | 'return'; progress?: number; note?: string }) =>
    ipcRenderer.invoke('task-action-review', payload),
  taskCancel: (id: string) => ipcRenderer.invoke('task-cancel', { id }),
  taskActionApplied: (id: string) => ipcRenderer.invoke('task-action-applied', { id }),
  accountRequest: (payload: any) => ipcRenderer.invoke('account-request', payload),
  adminAccountRequests: () => ipcRenderer.invoke('admin-account-requests'),
  adminAccountRequestReview: (payload: { id: number; decision: 'approve' | 'reject'; username?: string; password?: string; role?: string }) =>
    ipcRenderer.invoke('admin-account-request-review', payload),
  adminTasks: () => ipcRenderer.invoke('admin-tasks'),
  adminTaskDelete: (id: string) => ipcRenderer.invoke('admin-task-delete', { id }),
  adminTaskUpdate: (id: string, patch: any) => ipcRenderer.invoke('admin-task-update', { id, patch }),
  adminTaskActionDelete: (taskId: string, actionId: string) =>
    ipcRenderer.invoke('admin-task-action-delete', { taskId, actionId }),
  adminTaskActionUpdate: (taskId: string, actionId: string, patch: any) =>
    ipcRenderer.invoke('admin-task-action-update', { taskId, actionId, patch }),
  onUpdateProgress: (func: (progress: { percent: number; transferred: number; total: number }) => void) => {
    const handler = (_event: any, progress: any) => func(progress);
    ipcRenderer.on('update-progress', handler);
    return () => ipcRenderer.removeListener('update-progress', handler);
  },
  onUpdateAvailable: (func: (info: { version: string }) => void) => {
    const handler = (_event: any, info: any) => func(info);
    ipcRenderer.on('update-available', handler);
    return () => ipcRenderer.removeListener('update-available', handler);
  },
  onSessionKicked: (func: () => void) => {
    const handler = () => func();
    ipcRenderer.on('session-kicked', handler);
    return () => ipcRenderer.removeListener('session-kicked', handler);
  },
};

/* Electron خطای پرتاب‌شده در فرایند اصلی را با «Error invoking remote method …: Error: …»
   بسته‌بندی می‌کند. این پوشش را همین‌جا حذف می‌کنیم تا متن خطای نمایش‌داده‌شده به کاربر تمیز باشد
   (و پیشوند TLS_CONFIRM: دست‌نخورده بماند). */
function normalizeIpcError(err: any): never {
  const raw = err && err.message !== undefined && err.message !== null ? String(err.message) : String(err);
  const clean = raw.replace(/^Error invoking remote method[^:]*:\s*/, '').replace(/^Error:\s*/, '');
  if (err && typeof err === 'object' && 'message' in err) {
    try { (err as { message: string }).message = clean; } catch { /* ignore */ }
    throw err;
  }
  throw new Error(clean);
}

/* هر متد API را می‌پیچیم تا خطاهای IPC پیش از رسیدن به رابط کاربری تمیز شوند. */
const friendlyApi: Record<string, (...args: any[]) => any> = {};
Object.keys(api).forEach((key) => {
  friendlyApi[key] = (...args: any[]) => {
    try {
      const result = api[key](...args);
      if (result && typeof result.then === 'function') {
        return result.catch(normalizeIpcError);
      }
      return result;
    } catch (err) {
      normalizeIpcError(err);
    }
  };
});

contextBridge.exposeInMainWorld('electronAPI', friendlyApi);
