/**
 * @module services/persistence-coordinator
 * @description 书架/阅读器持久化防抖、偏好沉淀与宿主生命周期路由协调器。
 */

import { DEFAULT_CONFIG, STORAGE_KEYS } from '../config/constants.js';
import {
  configureSettingsPersistence,
  createSyncUserSettings,
  flushSettingsPersistence,
  persistReaderSettings,
  writeLocalJSON,
} from '../ui/settings-controller.js';
import { parseDeepLink } from './export-service.js';
import fsAdapter from '../storage/fs-adapter.js';
import { mirrorOriginalFileToVault, rehydratePendingBooksFromVault } from './vault-rehydrate.js';
import { createBackupStatusController } from './backup-status-controller.js';

/**
 * @param {Object} context
 * @param {Object} context.state Vue 响应式状态
 * @param {Object} context.db IndexedDB 门面
 * @param {Function} [context.showToast]
 * @param {Function} [context.deepToRaw]
 * @param {Object} [context.fsAdapter] 本地工作区镜像适配器
 * @param {Object} [context.syncOrchestrator]
 * @param {Object} [context.readerActions]
 * @param {Object} [context.bookshelfActions]
 * @param {Object} [context.windowObj]
 * @param {Function} [context.flushHighlights] 待决高亮同步冲刷回调，缺省 no-op。
 * @returns {Object} 持久化与生命周期动作集合
 */
export function createPersistenceCoordinator(context = {}) {
  const state = context.state;
  if (!state || typeof state !== 'object') throw new TypeError('缺少持久化响应式状态');
  const db = context.db;
  configureSettingsPersistence(db);
  const showToast = typeof context.showToast === 'function' ? context.showToast : () => {};
  const deepToRaw = typeof context.deepToRaw === 'function' ? context.deepToRaw : value => value;
  const vaultAdapter = context.fsAdapter || fsAdapter;
  const usesDesktopVault = typeof context.usesDesktopVault === 'function'
    ? Boolean(context.usesDesktopVault())
    : typeof globalThis.readnestDesktop?.vault?.status === 'function';
  const loadVaultProgressFlusher = typeof context.loadVaultProgressFlusher === 'function'
    ? context.loadVaultProgressFlusher
    : async () => (await import('/vault-bookshelf.mjs')).flushVaultProgress;
  let vaultProgressFlusherPromise = null;
  function getVaultProgressFlusher() {
    if (!vaultProgressFlusherPromise) {
      vaultProgressFlusherPromise = Promise.resolve().then(loadVaultProgressFlusher);
    }
    return vaultProgressFlusherPromise;
  }
  const windowObj = context.windowObj || globalThis.window || globalThis;
  const documentRef = context.document || windowObj?.document || globalThis.document;
  const syncOrchestrator = context.syncOrchestrator || null;
  const readerActions = context.readerActions || null;
  const bookshelfActions = context.bookshelfActions || null;
  const getBooks = typeof context.getBooks === 'function' ? context.getBooks : () => [];
  const getDefaultAIProfile = typeof context.getDefaultAIProfile === 'function'
    ? context.getDefaultAIProfile
    : () => null;
  const getReaderShell = typeof context.getReaderShell === 'function' ? context.getReaderShell : () => null;
  const isRestoringBackup = typeof context.isRestoringBackup === 'function'
    ? context.isRestoringBackup
    : () => false;
  const nextTick = typeof context.nextTick === 'function'
    ? context.nextTick
    : fn => Promise.resolve().then(fn);
  const setTimer = typeof context.setTimeout === 'function' ? context.setTimeout : globalThis.setTimeout;
  const clearTimer = typeof context.clearTimeout === 'function' ? context.clearTimeout : globalThis.clearTimeout;
  const flushAIPersistence = typeof context.flushAIPersistence === 'function'
    ? context.flushAIPersistence
    : () => {};
  const flushReadingSessionTime = typeof context.flushReadingSessionTime === 'function'
    ? context.flushReadingSessionTime
    : () => {};
  const flushHighlights = typeof context.flushHighlights === 'function'
    ? context.flushHighlights
    : () => {};
  const backupStatusController = createBackupStatusController({
    adapter: vaultAdapter,
    state,
    ref: context.ref,
    watch: context.watch,
    nextTick,
    documentRef,
  });

  const pendingReadingSaves = new Map();
  const activeReadingSaves = new Map();
  const readingFields = [
    'lastPage', 'lastCfi', 'currentChapter', 'currentChapterTrusted', 'lastChapterTitle',
    'progress', 'progressUpdatedAt', 'lastReadAt', 'readMinutes',
    ...(usesDesktopVault ? [] : ['readingStatus', 'isFinished']),
  ];
  const stamps = new Map();
  const pendingShelfDeletions = new Set();
  let lifecycleBound = false;

  /**
   * 桌面由 Main 提交，不重复派发网页镜像，也不把绑定视为写入成功。
   * 本地保存胶囊的状态由 Main 提交回执经 `reportVaultCommit` 回灌，不用网页镜像结果冒充。
   */
  function mirrorBook(book) {
    if (usesDesktopVault) return;
    if (!book?.id || typeof vaultAdapter?.saveBookMeta !== 'function') return;
    try {
      backupStatusController.track(() => vaultAdapter.saveBookMeta(book.id, book)).then(result => {
        if (result?.rejected) console.warn('[persistence] 单书镜像写入失败', result.error);
      });
    } catch (error) {
      console.warn('[persistence] 单书镜像写入失败', error);
    }
  }

  function mirrorShelf(books) {
    if (usesDesktopVault) return;
    if (typeof vaultAdapter?.saveShelfIndex !== 'function') return;
    const deletedIds = [...pendingShelfDeletions];
    const options = deletedIds.length ? { allowShrink: true, deletedIds } : undefined;
    try {
      backupStatusController.track(() => vaultAdapter.saveShelfIndex(books, options)).then(result => {
        if (result?.ok) {
          for (const id of deletedIds) pendingShelfDeletions.delete(id);
        }
        if (result?.rejected) console.warn('[persistence] 书架索引镜像写入失败', result.error);
      });
    } catch (error) {
      console.warn('[persistence] 书架索引镜像写入失败', error);
    }
  }

  /**
   * 跟踪桌面金库 Main 命令，原回执及异常继续交给调用方处理。
   *
   * @param {Function} task 返回 Main 回执的命令。
   * @returns {Promise<Object>} Main 原回执。
   */
  async function reportVaultCommit(task) {
    const result = Promise.resolve().then(task);
    if (usesDesktopVault) {
      await backupStatusController.trackVaultCommit(result.then(receipt => {
        const kind = receipt?.result;
        return ['already-exists', 'conflict', 'cancelled'].includes(kind) ? null : receipt;
      }));
    }
    return result;
  }

  /**
   * 登记数据库删除成功的书籍 ID，只允许下一次索引镜像缩减这些 ID。
   * 取消或删除失败不得调用；成功镜像后自动消费，失败保留以便重试。
   *
   * @param {string[]} ids 已成功删除的书籍 ID。
   */
  function allowShelfShrink(ids) {
    if (usesDesktopVault) return;
    for (const id of Array.isArray(ids) ? ids : []) {
      const normalized = String(id ?? '').trim();
      if (normalized) pendingShelfDeletions.add(normalized);
    }
  }

  /**
   * 原书二进制镜像：后台异步派发至 database/files，绝不阻塞前台阅读。
   *
   * @param {string} bookId 书籍指纹 ID。
   * @param {Blob|File} file 导入时的原书文件。
   * @returns {Promise<boolean>} 是否成功落盘（异常一律降级为 warning）。
   */
  function mirrorOriginalFile(bookId, file) {
    if (usesDesktopVault) return Promise.resolve(false);
    const task = mirrorOriginalFileToVault(bookId, file, vaultAdapter);
    backupStatusController.track(task);
    return task;
  }

  /**
   * 冷源自愈：从本地金库 database/files 反灌待挂载占位书正文。
   *
   * @param {Object[]} [books] 待扫描图书列表，缺省取当前书架。
   * @param {Function} [parseBookFn] 解析函数，缺省懒加载 core/file-importer。
   * @returns {Promise<number>} 成功自愈的书籍数量。
   */
  async function rehydratePendingBooks(books = getBooks(), parseBookFn = null) {
    try {
      return await rehydratePendingBooksFromVault({
        books,
        parseBookFn,
        resolveParseFn: async () => (await import('../core/file-importer.js')).parseBookFile,
        db,
        adapter: vaultAdapter,
        deepToRaw,
      });
    } catch (error) {
      console.warn('[persistence] 金库冷源自愈失败', error);
      return 0;
    }
  }

  function syncBookStamps(books) {
    stamps.clear();
    for (const book of Array.isArray(books) ? books : []) {
      if (book?.id) stamps.set(book.id, book.updatedAt);
    }
  }

  syncBookStamps(getBooks());

  function persistPrefs() {
    if (isRestoringBackup()) return;
    writeLocalJSON(STORAGE_KEYS.SHELF_PREFS, {
      shelfTheme: state.shelfTheme,
      shelfView: state.viewMode,
      enableArchiveFolder: state.enableArchiveFolder,
      readingPeriod: state.readingPeriod,
      sort: context.shelf?.sort,
      folders: context.shelf?.folders,
    });
  }

  function persistLayout() {
    if (isRestoringBackup()) return;
    persistReaderSettings(state);
  }

  async function saveBookNow(book) {
    if (!book || isRestoringBackup()) return;
    cancelReadingTimer(book.id);
    const snapshot = deepToRaw(book);
    // 桌面态笔记按条走 notes 门面写金库；旧 IndexedDB 副本不得再随整书回写，
    // 否则重启回灌后会被旧副本覆盖。其余字段本轮保留现有落盘行为。
    let persisted = snapshot;
    if (usesDesktopVault && snapshot && typeof snapshot === 'object') {
      persisted = { ...snapshot };
      delete persisted.notes;
      // R024 全迁移完成：笔记、进度、时长与读完标记以金库 JSON 为唯一真源（SPEC §28），
      // IndexedDB 只保留书源与展示缓存，重启后不得用旧副本覆盖金库回灌结果。
      delete persisted.position;
      delete persisted.readingStatus;
      delete persisted.isFinished;
    }
    await db.saveBook(persisted);
    stamps.set(book.id, book.updatedAt);
    mirrorBook(book);
    const known = getBooks();
    mirrorShelf(known.some(item => item.id === book.id) ? known : [...known, book]);
  }

  /** 窄字段事务：只提交变动元数据，避免复制章节正文。 */
  async function updateBookFields(id, patch) {
    if (!id || !db || typeof db.updateBookFields !== 'function' || isRestoringBackup()) return false;
    const snapshot = deepToRaw({ ...patch, updatedAt: Date.now() });
    const saved = await db.updateBookFields(id, snapshot);
    if (saved === false) return false;
    const updatedAt = saved?.updatedAt || snapshot.updatedAt;
    stamps.set(id, updatedAt);
    return { ...snapshot, updatedAt };
  }

  function cancelReadingTimer(id) {
    const pending = pendingReadingSaves.get(id);
    if (pending) clearTimer(pending.timer);
    pendingReadingSaves.delete(id);
    return pending;
  }

  function flushReadingSave(id) {
    const pending = cancelReadingTimer(id);
    if (!pending) return activeReadingSaves.get(id) ?? Promise.resolve();
    if (isRestoringBackup()) return Promise.resolve();
    const { book } = pending;
    const updatedAt = book.updatedAt;
    const patch = Object.fromEntries(readingFields.filter(key => Object.hasOwn(book, key)).map(key => [key, book[key]]));
    const writing = updateBookFields(id, patch).then(result => {
      if (!result) throw new Error('阅读进度未写入。');
      stamps.set(id, updatedAt);
      mirrorBook(book);
      mirrorShelf(getBooks());
    }).finally(() => {
      if (activeReadingSaves.get(id) === writing) activeReadingSaves.delete(id);
    });
    activeReadingSaves.set(id, writing);
    return writing;
  }

  function reportReadingSaveFailure(error) {
    showToast(`保存失败：${error?.message || error}`);
  }

  /**
   * 合并同一本书的位置与阅读时长，关书时可等待积压或已发出的补丁。
   * @param {Object} book 活动书籍。
   * @param {{flush?: boolean}} [options] 要求立即冲刷本书。
   * @returns {Promise<void>|undefined} 立即冲刷时返回其保存结果。
   */
  function scheduleSave(book, { flush = false } = {}) {
    if (!book?.id || isRestoringBackup()) return;
    if (flush) return flushReadingSave(book.id);
    cancelReadingTimer(book.id);
    const timer = setTimer(() => {
      void flushReadingSave(book.id).catch(reportReadingSaveFailure);
    }, DEFAULT_CONFIG.DEBOUNCE_MS);
    pendingReadingSaves.set(book.id, { timer, book });
  }

  function flushSaves() {
    flushAIPersistence();
    void flushSettingsPersistence();
    if (usesDesktopVault) {
      // 退出/切书/关窗前冲刷 Main 进度合并缓冲，经 reportVaultCommit 暴露真实失败，不伪装成功。
      Promise.resolve()
        .then(() => getVaultProgressFlusher())
        .then(flushVaultProgress => reportVaultCommit(() => flushVaultProgress(globalThis.readnestDesktop?.vault)))
        .catch(error => {
          console.warn('[persistence] 桌面进度冲刷失败', error);
        });
    }
    for (const id of pendingReadingSaves.keys()) {
      void flushReadingSave(id).catch(reportReadingSaveFailure);
    }
  }

  function onShelfChange() {
    if (isRestoringBackup()) return;
    persistPrefs();
    for (const book of getBooks()) {
      if (stamps.get(book.id) !== book.updatedAt) {
        if (book.isDeleted) { book.file = null; book.readerFile = null; }
        saveBookNow(book).catch(error => showToast(`保存失败：${error.message}`));
      }
    }
    mirrorShelf(getBooks());
    nextTick(() => bookshelfActions?.refreshHeatmap?.());
    scheduleSync();
  }

  function currentUserSettings() {
    return createSyncUserSettings(state, getDefaultAIProfile());
  }

  function scheduleSync() {
    if (isRestoringBackup()) return;
    syncOrchestrator?.scheduleSync?.();
  }

  function toggleReaderFullscreen() {
    const target = getReaderShell() || documentRef?.documentElement;
    return context.fullscreenManager?.toggleFullscreen?.(target);
  }

  async function openOmniSearch() {
    if (state.view === 'reader') await readerActions?.closeReader?.();
    await nextTick();
    documentRef?.querySelector?.('[data-omni-search]')?.focus?.();
  }

  /**
   * 宿主生命周期统一冲刷：先结算阅读时长，再同步冲刷待决高亮，最后落盘保存。
   * 高亮渲染失败只留下可观测告警，不改变后续保存链路，也不冒充保存成功。
   */
  function flushReadingSessionAndSaves() {
    if (isRestoringBackup()) return;
    flushReadingSessionTime();
    try {
      flushHighlights();
    } catch (error) {
      console.warn('[persistence] 生命周期高亮冲刷失败', error);
    }
    flushSaves();
  }

  function onVisibility() {
    if (documentRef?.visibilityState === 'hidden') flushReadingSessionAndSaves();
  }

  async function handleDeepLink() {
    const link = parseDeepLink(windowObj?.location?.search || '');
    if (!link) return;
    const book = getBooks().find(item => item.id === link.book && !item.isDeleted);
    if (!book) {
      showToast('Deep Link 指向的书籍不在本机书架，请先导入对应文件或执行云同步', 4500);
      return;
    }
    await readerActions?.openBook?.(book, { chapter: link.ch, noteId: link.note });
  }

  function bindLifecycle() {
    if (lifecycleBound) return;
    documentRef?.addEventListener?.('visibilitychange', onVisibility);
    windowObj?.addEventListener?.('pagehide', flushReadingSessionAndSaves);
    windowObj?.addEventListener?.('beforeunload', flushReadingSessionAndSaves);
    lifecycleBound = true;
  }

  function unbindLifecycle() {
    if (!lifecycleBound) return;
    documentRef?.removeEventListener?.('visibilitychange', onVisibility);
    windowObj?.removeEventListener?.('pagehide', flushReadingSessionAndSaves);
    windowObj?.removeEventListener?.('beforeunload', flushReadingSessionAndSaves);
    lifecycleBound = false;
  }

  function cancelPendingSaves(ids) {
    const requested = ids == null ? null : new Set(ids);
    for (const id of pendingReadingSaves.keys()) {
      if (requested && !requested.has(id)) continue;
      cancelReadingTimer(id);
      stamps.delete(id);
    }
  }

  return {
    persistPrefs,
    persistLayout,
    saveBookNow,
    updateBookFields,
    scheduleSave,
    flushSaves,
    onShelfChange,
    currentUserSettings,
    scheduleSync,
    toggleReaderFullscreen,
    openOmniSearch,
    flushReadingSessionAndSaves,
    onVisibility,
    handleDeepLink,
    bindLifecycle,
    unbindLifecycle,
    cancelPendingSaves,
    syncBookStamps,
    allowShelfShrink,
    mirrorOriginalFile,
    rehydratePendingBooks,
    reportVaultCommit,
    backupStatus: backupStatusController.viewModel,
    focusLocalWorkspaceCard: backupStatusController.focusLocalWorkspaceCard,
  };
}

/**
 * 纯内存自测：防抖合并、flush 队列清空、deepToRaw 调用与生命周期成对绑定。
 * @returns {Promise<boolean>}
 */
export async function __testPersistenceCoordinatorSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[persistence-coordinator] ${message}`);
  };
  const timers = new Map();
  let timerSeq = 0;
  let rawCalls = 0;
  let syncCalls = 0;
  let readingFlushes = 0;
  const saved = [];
  const patched = [];
  const mirrored = [];
  const shelfMirrored = [];
  const books = [{ id: 'b1', title: 'A', updatedAt: 1 }, { id: 'b2', title: 'B', updatedAt: 2 }];
  const listeners = new Map();
  const add = (key, fn) => listeners.set(key, (listeners.get(key) || 0) + 1);
  const remove = (key) => listeners.set(key, Math.max(0, (listeners.get(key) || 0) - 1));
  const windowObj = {
    location: { search: '?book=b1&ch=2' },
    addEventListener: (type) => add(type, null),
    removeEventListener: (type) => remove(type),
  };
  const documentRef = {
    visibilityState: 'visible',
    documentElement: {},
    addEventListener: (type) => add(type, null),
    removeEventListener: (type) => remove(type),
    querySelector: () => null,
  };
  const coordinator = createPersistenceCoordinator({
    state: { view: 'shelf', readerTheme: 'ivory', shelfTheme: 'theme-shelf-light', readingPeriod: 'all' },
    db: {
      saveBook: async (book) => { saved.push(book); },
      updateBookFields: async (id, patch) => { patched.push({ id, patch }); return patch; },
    },
    showToast: () => {},
    fsAdapter: {
      async saveBookMeta(id, book) { mirrored.push({ id, book }); return true; },
      async saveShelfIndex(list) { shelfMirrored.push(list.map(book => book.id)); return true; },
    },
    flushReadingSessionTime: () => { readingFlushes += 1; return 0; },
    deepToRaw: (value) => { rawCalls += 1; return value; },
    syncOrchestrator: { scheduleSync: () => { syncCalls += 1; } },
    bookshelfActions: { refreshHeatmap: () => {} },
    getBooks: () => books,
    document: documentRef,
    windowObj,
    setTimeout: (fn) => { const id = ++timerSeq; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
  });

  coordinator.scheduleSave(books[0]);
  coordinator.scheduleSave(books[0]);
  assert(timers.size === 1, '重复 scheduleSave 应合并为单个防抖定时器');
  // R052 契约随动
  coordinator.flushSaves();
  assert(timers.size === 0, 'flushSaves 应同步清空队列');
  await coordinator.scheduleSave(books[0], { flush: true });
  assert(patched.length === 1 && saved.length === 0, 'flushSaves 应触发一次轻量字段写入');
  assert(mirrored.length === 1 && mirrored[0].id === 'b1', '单书写入后应派发本地镜像');
  assert(shelfMirrored.some(ids => ids.includes('b1')), '书籍写入后应刷新书架轻量索引');
  assert(rawCalls > 0, '写入前必须调用 deepToRaw');
  await coordinator.updateBookFields('b1', { tags: ['窄载荷'], updatedAt: 1 });
  assert(patched.length === 2 && patched[1].patch.tags[0] === '窄载荷'
    && !('chapters' in patched[1].patch), '窄字段更新不得携带章节正文');
  coordinator.flushReadingSessionAndSaves();
  assert(readingFlushes === 1, '生命周期冲刷必须先结算阅读碎片时长');
  coordinator.scheduleSave(books[1]);
  coordinator.flushSaves();
  await coordinator.scheduleSave(books[1], { flush: true });
  assert(timers.size === 0 && patched.length === 3 && saved.length === 0, '第二个队列项也应在 flush 后轻量落盘');
  assert(mirrored.length === 2 && mirrored[1].id === 'b2', '后续书籍写入也应派发本地镜像');
  coordinator.bindLifecycle();
  assert(listeners.get('visibilitychange') === 1 && listeners.get('pagehide') === 1 && listeners.get('beforeunload') === 1,
    'bindLifecycle 应成对注册宿主事件');
  coordinator.unbindLifecycle();
  assert(listeners.get('visibilitychange') === 0 && listeners.get('pagehide') === 0 && listeners.get('beforeunload') === 0,
    'unbindLifecycle 应成对注销宿主事件');

  // ── 场景 2/3：待挂载占位书冷源反灌自愈闭环 + Fail-Safe 部分损坏降级 ──
  const mirroredFiles = [];
  const vaultFiles = new Map([
    ['bk_st_placeholder_01', { ext: 'epub', filename: 'bk_st_placeholder_01.epub', handle: { name: 'f1' } }],
    ['bk_st_broken_a', { ext: 'epub', filename: 'bk_st_broken_a.epub', handle: { name: 'fa' } }],
    ['bk_st_healthy_c', { ext: 'epub', filename: 'bk_st_healthy_c.epub', handle: { name: 'fc' } }],
  ]);
  const vaultAdapterMock = {
    async listOriginalBookFiles() { return new Map(vaultFiles); },
    async getOriginalBookFile(bookId) {
      return vaultFiles.has(bookId) ? { name: `${bookId}.epub`, size: 1024 } : null;
    },
    async saveOriginalBookFile(bookId, file, ext) { mirroredFiles.push({ bookId, ext, file }); return true; },
  };
  const healedSaves = [];
  const vaultBooks = [];
  const vaultCoordinator = createPersistenceCoordinator({
    state: { view: 'shelf' },
    db: { saveBook: async (book) => { healedSaves.push(book); } },
    fsAdapter: vaultAdapterMock,
    deepToRaw: (value) => { rawCalls += 1; return value; },
    getBooks: () => vaultBooks,
  });
  const mockParseBookFn = async (file) => {
    if (String(file?.name || '').includes('broken')) throw new Error('模拟解析失败');
    return { chapters: [{ title: '第一章', content: '恢复的正文' }], title: '解析标题', format: 'epub' };
  };

  assert(await vaultCoordinator.rehydratePendingBooks([], mockParseBookFn) === 0, '空书架应直接返回 0');
  assert(await vaultCoordinator.rehydratePendingBooks(
    [{ id: 'x', isPlaceholder: false, chapters: [{ title: 'a' }] }], mockParseBookFn) === 0,
  '无待自愈占位书应直接返回 0');

  const placeholderBook = { id: 'bk_st_placeholder_01', title: '自愈测试书籍', isPlaceholder: true, chapters: [] };
  vaultBooks.push(placeholderBook);
  const healedOne = await vaultCoordinator.rehydratePendingBooks([placeholderBook], mockParseBookFn);
  assert(healedOne === 1, '单本待挂载占位书应自愈成功，计数为 1');
  assert(placeholderBook.isPlaceholder === false, '自愈后 isPlaceholder 必须重置为 false');
  assert(placeholderBook.chapters.length === 1 && placeholderBook.chapters[0].content === '恢复的正文',
    '章节正文应来自冷源解析结果');
  assert(healedSaves.length === 1 && healedSaves[0].id === 'bk_st_placeholder_01',
    'IndexedDB saveBook 门面应被成功调用');
  assert(rawCalls > 0, '入库前必须执行 deepToRaw 脱敏');
  assert(Number.isSafeInteger(placeholderBook.updatedAt) && placeholderBook.updatedAt > 0,
    'updatedAt 必须是 Date.now() 毫秒整数');

  const bookA = { id: 'bk_st_broken_a', title: '损坏书', isPlaceholder: true, chapters: [] };
  const bookB = { id: 'bk_st_missing_b', title: '缺件书', isPlaceholder: true, chapters: [] };
  const bookC = { id: 'bk_st_healthy_c', title: '健康书', isPlaceholder: true, chapters: [] };
  const vaultWarnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => vaultWarnings.push(args.map(String).join(' '));
  let healedMixed = -1;
  try {
    healedMixed = await vaultCoordinator.rehydratePendingBooks([bookA, bookB, bookC], mockParseBookFn);
  } finally {
    console.warn = originalWarn;
  }
  assert(healedMixed === 1, 'A 解析抛错 / B 物理缺件 / C 健康：自愈计数应仅为 1');
  assert(bookA.isPlaceholder === true && bookA.chapters.length === 0, 'A 必须稳固保持占位状态不被污染');
  assert(bookB.isPlaceholder === true && bookB.chapters.length === 0, 'B 必须稳固保持占位状态不被污染');
  assert(bookC.isPlaceholder === false && bookC.chapters.length === 1, 'C 应自愈成功并合入正文');
  assert(vaultWarnings.length === 1 && vaultWarnings[0].includes('bk_st_broken_a'),
    '控制台应仅输出针对 A 的一条 warning，实际：' + JSON.stringify(vaultWarnings));
  assert(healedSaves.length === 2, '仅 C 触发第二次 saveBook 落库');

  assert(await vaultCoordinator.mirrorOriginalFile('bk_st_new', { name: '新书.PDF', size: 10 }) === true,
    'mirrorOriginalFile 应派发落盘并返回 true');
  assert(mirroredFiles[0]?.bookId === 'bk_st_new' && mirroredFiles[0]?.ext === 'pdf',
    '扩展名应从 file.name 后缀安全推导为 pdf');
  assert(await vaultCoordinator.mirrorOriginalFile('', null) === false, '非法入参应静默返回 false 不抛错');
  return true;
}
