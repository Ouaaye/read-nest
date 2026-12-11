/**
 * @module services/backup-restore-controller
 * @description 本地 JSON 与 R2 冷备共用的恢复事务控制器。
 */

import { importAllBackup } from './export-service.js';
import { createR2BackupService } from './r2-backup-service.js';
import {
  applyBackupSettings,
  deepToRaw,
  mirrorSensitiveSettingsToIndexedDb,
  validateBackupSettings,
} from '../ui/settings-controller.js';

const BACKUP_SCHEMA_VERSION = 2;

function assertSupportedBackup(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('冷备份根节点必须是对象。');
  }
  if (payload.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new TypeError(`仅支持 schemaVersion ${BACKUP_SCHEMA_VERSION} 的冷备份。`);
  }
  if (!Array.isArray(payload.books)) {
    throw new TypeError('冷备份 books 必须是数组。');
  }
  if (payload.logs !== undefined && !Array.isArray(payload.logs)) {
    throw new TypeError('冷备份 logs 必须是数组。');
  }
  return payload;
}

/**
 * 创建冷备恢复控制器。
 *
 * @param {Object} context 注入状态、存储、UI 钩子与恢复依赖
 * @returns {Object} 临界区、应用恢复与文件恢复接口
 */
export function createBackupRestoreController(context = {}) {
  const {
    state,
    db,
    shelf,
    bookshelfActions,
    showToast,
    getRestoringLock,
    setRestoringLock,
    onResetControllers = () => {},
    refreshAfterRestore = async () => {},
    onEnterRestore = async () => {},
    syncBookStamps = () => {},
    importBackup = importAllBackup,
    validateSettings = validateBackupSettings,
    applySettings = applyBackupSettings,
    snapshot = deepToRaw,
    getSettings = () => undefined,
    confirmRestore = globalThis.confirm,
    logger = console,
  } = context;

  if (!state || !shelf || !db || typeof db.replaceBackupData !== 'function') {
    throw new TypeError('冷备恢复控制器缺少 state、shelf 或 db.replaceBackupData。');
  }
  if (typeof getRestoringLock !== 'function' || typeof setRestoringLock !== 'function') {
    throw new TypeError('冷备恢复控制器缺少恢复哨兵锁读写函数。');
  }

  /** 当前实际持有恢复锁的所有权令牌；被拒绝的任务不会持有令牌。 */
  let activeRestoreToken = null;

  async function resetControllersSafely() {
    try {
      await onResetControllers();
    } catch (error) {
      logger?.error?.('[backup-restore] 子控制器复位失败', error);
    }
  }

  /** 开启临界区：先置哨兵锁，再停止所有可能写库或续跑的异步链路。 */
  async function enterRestoreCriticalSection() {
    if (getRestoringLock()) throw new Error('已有恢复任务进行中，请稍候再试。');
    const token = Symbol('restoringBackup-owner');
    activeRestoreToken = token;
    setRestoringLock(true);
    try {
      await onEnterRestore();
    } catch (error) {
      if (activeRestoreToken === token) {
        activeRestoreToken = null;
        setRestoringLock(false);
      }
      await resetControllersSafely();
      throw error;
    }
    return token;
  }

  /**
   * 释放临界区并在失败或重载前重新武装可复用的子控制器。
   *
   * 只有持有进入时返回的所有权令牌的任务才能释放；被拒绝的并发任务
   * 没有令牌，不能清掉首个任务仍在使用的哨兵锁。
   *
   * @param {symbol} [token] 进入临界区时返回的所有权令牌。
   * @returns {Promise<boolean>} 是否实际释放。
   */
  async function exitRestoreCriticalSection(token) {
    if (token !== activeRestoreToken) return false;
    activeRestoreToken = null;
    setRestoringLock(false);
    await resetControllersSafely();
    return true;
  }

  /**
   * 应用已校验或已由 R2 服务原子落盘的冷备。
   * databaseReplaced=true 时跳过第二次 IndexedDB 覆写。
   */
  async function applyRestoredColdBackup(payload = {}) {
    let databaseReplaced = payload.databaseReplaced === true;
    const restoreToken = payload.restoreToken;
    let books = Array.isArray(payload.books) ? payload.books : [];
    let logs = Array.isArray(payload.logs) ? payload.logs : [];
    try {
      if (!databaseReplaced) {
        assertSupportedBackup(payload);
        books = snapshot(books);
        logs = snapshot(logs);
        const replaced = await db.replaceBackupData(books, logs);
        for (const book of books) book.updatedAt = replaced.updatedAt;
        databaseReplaced = true;
      }

      const settingEntries = payload.settingEntries ?? validateSettings(payload.settings);
      bookshelfActions?.clearSelection?.();
      shelf.books = books;
      syncBookStamps(books);
      state.currentBook = null;
      state.readSessionSeconds = 0;
      state.toc = [];
      bookshelfActions?.exitBatchMode?.();
      state.menu = null;
      state.detailBookId = null;
      state.noteEditorBookId = null;
      state.tagEditorBookId = null;
      state.mountBookId = null;
      bookshelfActions?.closeMoveFolderModal?.();
      state.readerComment.open = false;
      state.dict.result = null;
      state.syncState = 'idle';
      try {
        applySettings(settingEntries);
      } catch (error) {
        if (error && typeof error === 'object') error.restoreStage = 'settings';
        throw error;
      }
      try {
        await mirrorSensitiveSettingsToIndexedDb(db);
      } catch (error) {
        logger?.warn?.('[backup-restore] 敏感配置快照更新失败', error);
      }
      state.readingLogs = logs;
      state.periodToday = Date.now();
      state.settings.open = false;

      await refreshAfterRestore({ books, logs, databaseReplaced });
      await exitRestoreCriticalSection(restoreToken);
      if (payload.toastMessage) showToast?.(payload.toastMessage, 4200);
      return {
        ok: true,
        books: books.length,
        logs: logs.length,
        databaseReplaced,
      };
    } catch (error) {
      if (error && typeof error === 'object') error.databaseReplaced = databaseReplaced;
      throw error;
    }
  }

  /** 读取、校验并恢复本地 v2 JSON 冷备份；异常时保持原数据库不变。 */
  async function restoreAllBackup(source) {
    const input = source?.target;
    const file = input ? input.files?.[0] : source;
    if (!file) return false;

    let databaseReplaced = false;
    let restoreToken = null;
    try {
      const backup = assertSupportedBackup(await importBackup(file));
      const settingEntries = validateSettings(backup.settings);
      if (typeof confirmRestore === 'function' && !confirmRestore(
        `恢复 ${backup.books.length} 本书与 ${backup.logs?.length || 0} 条阅读日志？\n`
        + '当前书架正文与阅读日志将被替换，本机设备标识会保留。',
      )) return false;

      restoreToken = await enterRestoreCriticalSection();
      const result = await applyRestoredColdBackup({
        ...backup,
        settingEntries,
        restoreToken,
        toastMessage: `冷备份恢复完成：${backup.books.length} 本书，`
          + `${backup.logs?.length || 0} 条日志`,
      });
      databaseReplaced = result.databaseReplaced;
      return result;
    } catch (error) {
      databaseReplaced = error?.databaseReplaced === true;
      if (restoreToken) await exitRestoreCriticalSection(restoreToken);
      logger?.error?.('[backup-restore] 冷备份恢复失败', error);
      showToast?.(
        databaseReplaced
          ? '书籍与日志已恢复，设置未完成。请重新打开设置检查本机偏好。'
          : `恢复失败：${error?.message || error}`,
        databaseReplaced ? 6500 : 5000,
      );
      return { ok: false, databaseReplaced, error };
    } finally {
      if (input) input.value = '';
    }
  }

  const r2Backup = createR2BackupService({
    db,
    deepToRaw: snapshot,
    showToast,
    getBooks: () => shelf.books,
    getReadingLogs: () => db.getReadingLogs(),
    getSettings,
    validateSettings,
    isRestoringBackup: getRestoringLock,
    onBeforeRestore: enterRestoreCriticalSection,
    onRestored: ({ books, logs, settings, settingEntries, databaseReplaced, restoreToken }) =>
      applyRestoredColdBackup({
        books,
        logs,
        settings,
        settingEntries,
        databaseReplaced,
        restoreToken,
      }),
    onRestoreError: ({ restoreToken } = {}) => exitRestoreCriticalSection(restoreToken),
  });

  return {
    enterRestoreCriticalSection,
    exitRestoreCriticalSection,
    applyRestoredColdBackup,
    restoreAllBackup,
    isRestoringBackup: getRestoringLock,
    testR2Connection: r2Backup.testR2Connection,
    uploadToR2: r2Backup.uploadFullBackupToR2,
    restoreFromR2: r2Backup.restoreBackupFromR2,
  };
}

/** 纯内存自测：临界区、版本/JSON 防线与数据库不变性。 */
export async function __testBackupRestoreControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[backup-restore] ${message}`);
  };
  const clone = value => JSON.parse(JSON.stringify(value));
  let locked = false;
  let replaceCalls = 0;
  let resetCalls = 0;
  let enterCalls = 0;
  let refreshCalls = 0;
  let rows = [{ id: 'keep', title: '原书' }];
  const shelf = { books: clone(rows) };
  const state = {
    currentBook: { id: 'keep' }, readSessionSeconds: 5, toc: [{}], menu: 'x',
    detailBookId: 'keep', noteEditorBookId: 'keep', tagEditorBookId: 'keep', mountBookId: 'keep',
    readerComment: { open: true }, dict: { result: {} }, syncState: 'syncing',
    readingLogs: [], periodToday: 0, settings: { open: true },
  };
  let nextBackup = { schemaVersion: 2, books: [], logs: [], settings: {} };
  const controller = createBackupRestoreController({
    state,
    shelf,
    bookshelfActions: {
      clearSelection() {}, exitBatchMode() {}, closeMoveFolderModal() {},
    },
    db: {
      async replaceBackupData(books) {
        replaceCalls += 1;
        rows = clone(books);
        return { updatedAt: 123 };
      },
    },
    showToast() {},
    getRestoringLock: () => locked,
    setRestoringLock: value => { locked = value; },
    onEnterRestore: async () => { enterCalls += 1; },
    onResetControllers: () => { resetCalls += 1; },
    refreshAfterRestore: async () => { refreshCalls += 1; },
    syncBookStamps() {},
    importBackup: async () => nextBackup,
    validateSettings: () => [],
    applySettings() {},
    snapshot: clone,
    confirmRestore: () => true,
  });

  const enterToken = await controller.enterRestoreCriticalSection();
  assert(locked === true && enterCalls === 1, '进入临界区必须置位哨兵锁并停止旧任务');
  await controller.exitRestoreCriticalSection(enterToken);
  assert(locked === false && resetCalls === 1, '退出临界区必须释放锁并复位控制器');

  const before = JSON.stringify(rows);
  nextBackup = { schemaVersion: 1, books: [{ id: 'bad', title: '坏版本' }] };
  const stale = await controller.restoreAllBackup({ name: 'stale.json' });
  assert(stale.ok === false && replaceCalls === 0, '无效版本必须在事务前拒绝');
  assert(JSON.stringify(rows) === before, '无效版本不得破坏已有 DB 状态');
  let staleThrown = false;
  try {
    await controller.applyRestoredColdBackup({ schemaVersion: 1, books: [] });
  } catch {
    staleThrown = true;
  }
  assert(staleThrown && replaceCalls === 0, '无效版本在应用入口必须抛错');

  const brokenController = createBackupRestoreController({
    state, shelf, bookshelfActions: {}, showToast() {}, getRestoringLock: () => locked,
    setRestoringLock: value => { locked = value; }, syncBookStamps() {},
    importBackup: async () => { throw new SyntaxError('损坏 JSON'); },
    validateSettings: () => [], applySettings() {}, snapshot: clone,
    db: { async replaceBackupData() { replaceCalls += 1; } },
  });
  const broken = await brokenController.restoreAllBackup({ name: 'broken.json' });
  assert(
    broken.ok === false && broken.error instanceof SyntaxError && replaceCalls === 0 && locked === false,
    '损坏 JSON 必须安全失败并保留原始错误',
  );
  assert(JSON.stringify(rows) === before, '损坏 JSON 不得破坏已有 DB 状态');

  nextBackup = { schemaVersion: 2, books: [{ id: 'restored', title: '恢复书' }], logs: [], settings: {} };
  const restored = await controller.restoreAllBackup({ name: 'valid.json' });
  assert(restored.ok === true && rows[0].id === 'restored' && refreshCalls === 1, '有效备份应完成原子写入与刷新');
  assert(locked === false, '成功恢复后必须释放哨兵锁');
  return true;
}
