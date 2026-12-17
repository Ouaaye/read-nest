/**
 * @module services/app-orchestrator
 * @description 汇总同步、冷备与控制器工厂装配样板，保持 app.js 仅做声明式挂载。
 */

import { createBookshelfActions } from '../ui/bookshelf-actions.js';
import { createModalController } from '../ui/modal-controller.js';
import { createReaderActions } from '../ui/reader-actions.js';
import { createReaderSessionController } from '../ui/reader-session-controller.js';
import { createSyncOrchestrator } from './sync-orchestrator.js';
import { createBackupRestoreController } from './backup-restore-controller.js';
import { readCloudSyncConfig, readSyncPassphrase } from '../ui/settings-controller.js';

/** 书架控制器装配。 */
export function createBookshelfRuntime(context = {}) {
  const create = context.createBookshelfActions || createBookshelfActions;
  const { state, db, shelf, metrics, showToast, nextTick, documentRef, computed } = context;
  const persistence = context.persistence;
  const getModal = () => context.getModal?.() || null;
  const getReaderActions = () => context.getReaderActions?.() || null;
  return create({
    state,
    db,
    showToast,
    nextTick,
    document: documentRef,
    computed,
    shelf,
    metrics,
    getBooks: () => shelf.books,
    setBooks: (newBooks) => { shelf.books = newBooks; },
    getFolders: () => shelf.folders,
    getCandidateBooks: context.getCandidateBooks,
    confirm: (message) => Promise.resolve(context.windowObj?.confirm?.(message)),
    prompt: (message, value) => context.windowObj?.prompt?.(message, value),
    openSettings: () => getModal()?.openSettings?.(),
    HeatmapRenderer: context.HeatmapRenderer,
    computeReadingHeatmap: context.computeReadingHeatmap,
    getHeatmapHost: () => context.heatmapHost?.value,
    getLiveBooks: () => metrics.liveBooks.value,
    exportBookNotesAsFile: context.exportBookNotesAsFile,
    getAIModel: () => context.aiChatController?.currentAIProfile?.value?.model || '',
    parseBookFile: context.parseBookFile,
    generateBookFingerprint: context.generateBookFingerprint,
    requestWishImportDecision: (payload) => getModal()?.requestWishImportMerge?.(payload),
    onWishMergeTombstoneFailed: (payload) => getModal()?.showWishImportMergeRetry?.(payload),
    closeWishImportMerge: () => getModal()?.closeWishImportMerge?.(),
    isWish: context.isWish,
    openBook: (book) => getReaderActions()?.openBook?.(book),
    openMount: (id) => getModal()?.openMount?.(id),
    openDetail: (id) => getModal()?.openDetail?.(id),
    closeMount: () => getModal()?.closeMount?.(),
    closeDetail: () => getModal()?.closeDetail?.(),
    closeFolderView: () => getModal()?.closeFolderView?.(),
    removeFromFolder: (id) => shelf.removeFromFolder(id),
    onBeforeCardClick: () => getModal()?.onDocClick?.(),
    scheduleSync: persistence.scheduleSync,
    persistBook: persistence.saveBookNow,
    saveBookNow: persistence.saveBookNow,
    persistPreferences: persistence.persistPrefs,
    onBooksChanged: persistence.onShelfChange,
    onViewModeChange: context.onViewModeChange,
    beforeDeleteBooks: (ids) => persistence.cancelPendingSaves(ids),
    onBooksDeleted: (ids) => persistence.allowShelfShrink?.(ids),
  });
}

/** 阅读器动作控制器装配。 */
export function createReaderRuntime(context = {}) {
  const create = context.createReaderActions || createReaderActions;
  const documentRef = context.documentRef || globalThis.document;
  const windowObj = context.windowObj || globalThis.window || globalThis;
  const actions = create({
    state: context.state,
    safe: context.safe,
    lifecycleManager: context.lifecycleManager,
    sessionController: context.sessionController,
    layoutController: context.layoutController,
    readerUi: {
      getAdapter: context.getAdapter,
      setAdapter: context.setAdapter,
      getHost: () => context.readerHost?.value,
      getLeftPane: () => context.leftPane?.value,
      getToolbar: context.getToolbar,
      setToolbar: context.setToolbar,
      getResizer: context.getResizer,
      setResizer: context.setResizer,
      createToolbar: () => new context.SelectionToolbar({
        container: documentRef.body,
        onAction: action => context.readerNotesController.handleToolbarAction(action),
      }),
      createResizer: () => new context.SplitResizer({
        leftSidebar: context.leftPane?.value,
        rightSidebar: context.rightPane?.value,
        leftResizer: context.leftHandle?.value,
        rightResizer: context.rightHandle?.value,
        contentHost: context.readerHost?.value,
        onCollapse: (panel, collapsed) => {
          context.state.collapsed[panel] = collapsed;
          void context.lifecycleManager.handleResize();
        },
      }),
    },
    bookTools: {
      isPdf: context.isPdfBook,
      resolveNote: (book, noteId) => context.liveNotes(book).find(note => note.id === noteId) || null,
      flattenToc: context.flattenToc,
      refreshHighlights: context.refreshHighlights,
      flushHighlights: (...args) => context.readerNotesController.flushHighlights?.(...args),
      resolveFontStack: (fontId) => {
        const font = context.customFontActions.allFontOptions.value.find(option => option.id === fontId);
        if (font?.cssUrl || font?.cssText) {
          context.customFontActions.injectFontToReader(font.id, font.cssText, font.cssUrl);
        }
        return font?.stack || 'serif';
      },
    },
    callbacks: {
      nextTick: context.nextTick,
      showToast: context.showToast,
      onBeforeOpen: () => context.dictController.clearFallbackNotices(),
      clearDeepLink: () => {
        if (windowObj?.location?.search) {
          windowObj.history?.replaceState?.(null, '', windowObj.location.pathname);
        }
      },
      onReaderClose: async () => {
        await context.nextTick();
        if (!context.isRestoringBackup()) context.bookshelfActions.refreshHeatmap();
      },
      onBeforeClose: () => {
        context.layoutController.closeTypographyPopover();
        context.aiChatController.abortAllStreams();
        context.readerNotesController.cancelWordLookup?.();
        context.state.mobileDrawer = '';
        context.state.readerComment.open = false;
      },
      onTocNavigated: () => {
        context.drawerController?.closeMobileDrawer?.();
      },
      exitFullscreen: () => context.fullscreenManager.isFullscreen()
        ? context.fullscreenManager.exitFullscreen()
        : false,
      flushAIPersistence: context.aiChatController.flushPersistence,
    },
    persistence: {
      scheduleSave: context.persistence.scheduleSave,
      scheduleSync: context.persistence.scheduleSync,
      saveBookNow: context.persistence.saveBookNow,
      persistLayout: context.persistence.persistLayout,
      isRestoringBackup: context.isRestoringBackup,
      buildLayoutConfig: context.buildLayoutConfig,
    },
    config: {
      themes: context.themes,
      engineTypes: context.engineTypes,
      dictDefinitionMode: context.dictDefinitionMode,
      now: context.now || Date.now,
      logger: context.logger || console,
    },
  });
  return { ...actions };
}

/** 阅读会话控制器装配。 */
export function createReaderSessionRuntime(context = {}) {
  const create = context.createReaderSessionController || createReaderSessionController;
  return create({
    state: context.state,
    isRestoringBackup: context.isRestoringBackup,
    scheduleSave: context.persistence.scheduleSave,
    recordReadingTime: minutes => context.db.recordReadingTime(minutes),
    consumeReadingSeconds: () => context.lifecycleManager.consumeReadingSeconds(),
    startReadingHeartbeat: () => context.lifecycleManager.startReadingHeartbeat(),
    resetReadingHeartbeat: () => context.lifecycleManager.resetReadingHeartbeat(),
    now: Date.now,
    logger: console,
  });
}

/** 弹窗控制器装配。 */
export function createModalRuntime(context = {}) {
  const create = context.createModalController || createModalController;
  return create({
    state: context.state,
    nextTick: context.nextTick,
    showToast: context.showToast,
    db: context.db,
    scheduleSync: context.persistence.scheduleSync,
    saveBookNow: context.persistence.saveBookNow,
    updateBookFields: context.persistence.updateBookFields,
    getBooks: () => context.shelf.books,
    getTypography: context.getTypography,
    getBookshelfActions: context.getBookshelfActions,
    closeReaderComment: context.closeReaderComment,
    refreshHeatmap: context.refreshHeatmap,
  });
}

/** 宿主挂载/卸载生命周期管线。 */
export function createLifecycleRuntime(context = {}) {
  const documentRef = context.documentRef || globalThis.document;
  const persistence = context.persistence;
  function mount() {
    context.bookshelfActions.applyShelfThemeClass();
    context.keyboardController.bind();
    documentRef?.addEventListener?.('click', context.modalController.onDocClick);
    persistence.bindLifecycle();
    context.nextTick(context.bookshelfActions.refreshHeatmap);
    persistence.handleDeepLink();
  }
  function unmount() {
    context.cleanupSettingsGuard?.();
    if (globalThis.__WEREAD_LOCATION_VALIDATION__ === context.locationValidationApi) {
      try { delete globalThis.__WEREAD_LOCATION_VALIDATION__; } catch { /* 仅调试入口 */ }
    }
    context.keyboardController.unbind();
    documentRef?.removeEventListener?.('click', context.modalController.onDocClick);
    persistence.unbindLifecycle();
    (persistence.flushReadingSessionAndSaves || persistence.flushSaves)?.();
    context.clearLocationValidationAdapter?.();
    context.drawerController.cleanup();
    context.aiChatController.cleanup();
    context.autoHideController.cleanup();
    context.getSyncOrchestrator()?.cleanup?.();
    context.dictController.cleanup();
    context.getReaderActions()?.cleanup?.();
    context.readerLayout.destroyReaderLayoutController();
    void context.getReaderActions()?.closeReader();
    context.fullscreenManager.cleanup();
  }
  return { mount, unmount };
}

/** 同步编排与冷备恢复装配。 */
export function createSyncBackupRuntime(context = {}) {
  const createSync = context.createSyncOrchestrator || createSyncOrchestrator;
  const createBackup = context.createBackupRestoreController || createBackupRestoreController;
  const syncOrchestrator = createSync({
    getGistConfig: () => ({ token: context.savedGist.token, gistId: context.savedGist.id }),
    getStorageConfig: () => readCloudSyncConfig(),
    getPassphrase: () => readSyncPassphrase(),
    getBooks: () => context.shelf.books,
    getDeviceId: () => context.deviceId,
    getUserSettings: context.persistence.currentUserSettings,
    saveBookNow: context.persistence.saveBookNow,
    onSyncStateChange: (syncState) => { context.state.syncState = syncState; },
    onHighlightsRefresh: () => {
      if (context.state.currentBook) context.refreshHighlights();
    },
    showToast: context.showToast,
    getAutoSyncInterval: () => Number(context.settingsState.sync.autoSyncInterval),
    isRestoringBackup: context.isRestoringBackup,
  });
  const syncNow = context.safe(async (silent = false) => {
    if (context.isRestoringBackup()) return;
    await syncOrchestrator.syncNow(silent);
  });
  const backupRestoreController = createBackup({
    state: context.state,
    db: context.db,
    shelf: context.shelf,
    bookshelfActions: context.bookshelfActions,
    showToast: context.showToast,
    getSettings: context.collectBackupSettings,
    getRestoringLock: context.isRestoringBackup,
    setRestoringLock: context.setRestoringLock,
    onEnterRestore: async () => {
      context.aiChatController.cleanup();
      syncOrchestrator.cleanup();
      context.dictController.cancelPending();
      context.lifecycleManager.resetReadingHeartbeat();
      context.persistence.cancelPendingSaves();
      if (context.state.view === 'reader' || context.getAdapter()) await context.getReaderActions()?.closeReader();
    },
    onResetControllers: () => context.aiChatController.reset(),
    syncBookStamps: books => context.persistence.syncBookStamps(books),
    refreshAfterRestore: async () => {
      await context.nextTick();
      await context.bookshelfActions.refreshHeatmap();
      (context.setTimeout || globalThis.setTimeout)(() => context.windowObj.location.reload(), 450);
    },
  });
  return { syncOrchestrator, backupRestoreController, syncNow };
}

/** 纯内存装配套件：验证五个工厂委托与同步/备份返回值。 */
export async function __testAppOrchestratorSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[app-orchestrator] ${message}`);
  };
  let bookshelfCtx = null;
  let readerCtx = null;
  let sessionCtx = null;
  let modalCtx = null;
  let syncCtx = null;
  let backupCtx = null;
  const state = { collapsed: {}, readerComment: {}, syncState: 'idle', view: 'shelf' };
  const shelf = { books: [], folders: [], removeFromFolder: () => true };
  const persistence = {
    scheduleSave: () => {}, scheduleSync: () => {}, saveBookNow: async () => {},
    updateBookFields: async () => ({}),
    persistPrefs: () => {}, persistLayout: () => {}, onShelfChange: () => {},
    cancelPendingSaves: () => {}, syncBookStamps: () => {}, currentUserSettings: () => ({}),
  };
  const bookshelfActions = createBookshelfRuntime({
    state, db: {}, shelf, metrics: { liveBooks: { value: [] } }, showToast: () => {},
    nextTick: () => Promise.resolve(), documentRef: {}, computed: fn => ({ get value() { return fn(); } }),
    persistence, getBookshelfActions: () => null, getReaderActions: () => null,
    createBookshelfActions: (ctx) => { bookshelfCtx = ctx; return { refreshHeatmap() {} }; },
  });
  assert(bookshelfActions && bookshelfCtx.getBooks() === shelf.books, '书架装配应委托既有工厂');
  const reader = createReaderRuntime({
    state, safe: fn => fn, lifecycleManager: { handleResize: () => {}, consumeReadingSeconds: () => {}, startReadingHeartbeat: () => {}, resetReadingHeartbeat: () => {} },
    sessionController: {}, layoutController: { closeTypographyPopover: () => {} }, SelectionToolbar: class {}, SplitResizer: class {},
    readerHost: { value: null }, leftPane: { value: null }, rightPane: { value: null }, leftHandle: { value: null }, rightHandle: { value: null },
    getToolbar: () => null, setToolbar: () => {}, getResizer: () => null, setResizer: () => {}, getAdapter: () => null, setAdapter: () => {},
    readerNotesController: { handleToolbarAction() {} }, isPdfBook: () => false, liveNotes: () => [], flattenToc: () => [],
    refreshHighlights: () => {}, customFontActions: { allFontOptions: { value: [] }, injectFontToReader() {} },
    dictController: { clearFallbackNotices() {} }, aiChatController: { abortAllStreams() {}, flushPersistence() {} },
    persistence, fullscreenManager: { isFullscreen: () => false, exitFullscreen: () => false },
    bookshelfActions: { refreshHeatmap() {} }, isRestoringBackup: () => false,
    themes: {}, engineTypes: {}, dictDefinitionMode: '', buildLayoutConfig: () => ({}), nextTick: () => Promise.resolve(), showToast: () => {},
    createReaderActions: (ctx) => {
      readerCtx = ctx;
      return {
        openBook() {},
        selectTypographyFont(value) {
          state.fontFamily = value;
          return true;
        },
      };
    },
  });
  assert(reader && readerCtx.readerUi.createToolbar, '阅读器装配应构造 toolbar 工厂');
  assert(typeof reader.selectTypographyFont === 'function', '阅读器装配应透传动作集合中的字体切换方法');
  reader.selectTypographyFont('test-font');
  assert(state.fontFamily === 'test-font', '动作集合中的字体切换方法应写入响应式状态');
  const session = createReaderSessionRuntime({
    state, db: { recordReadingTime() {} }, lifecycleManager: { consumeReadingSeconds() {}, startReadingHeartbeat() {}, resetReadingHeartbeat() {} },
    persistence, isRestoringBackup: () => false,
    createReaderSessionController: (ctx) => { sessionCtx = ctx; return { ok: true }; },
  });
  assert(session.ok && sessionCtx.scheduleSave === persistence.scheduleSave, '阅读会话装配应复用持久化门面');
  const modal = createModalRuntime({
    state, nextTick: () => Promise.resolve(), showToast: () => {}, db: {}, shelf, persistence,
    getTypography: () => null, getBookshelfActions: () => bookshelfActions, closeReaderComment: () => {}, refreshHeatmap: () => {},
    createModalController: (ctx) => { modalCtx = ctx; return { ok: true }; },
  });
  assert(modal.ok && modalCtx.getBooks() === shelf.books, '弹窗装配应委托既有工厂');
  assert(modalCtx.updateBookFields === persistence.updateBookFields, '弹窗装配应透传窄字段存储入口');
  const runtime = createSyncBackupRuntime({
    state, db: {}, shelf, bookshelfActions, persistence, safe: fn => fn, showToast: () => {},
    savedGist: {}, deviceId: 'dev', settingsState: { sync: { autoSyncInterval: 0 } },
    refreshHighlights: () => {}, collectBackupSettings: () => ({}), isRestoringBackup: () => false,
    setRestoringLock: () => {}, aiChatController: { cleanup() {}, reset() {} }, dictController: { cancelPending() {} },
    lifecycleManager: { resetReadingHeartbeat() {} }, getReaderActions: () => ({ closeReader() {} }), getAdapter: () => null,
    nextTick: () => Promise.resolve(), windowObj: { location: { reload() {} } },
    createSyncOrchestrator: (ctx) => { syncCtx = ctx; return { syncNow: async () => {}, cleanup() {} }; },
    createBackupRestoreController: (ctx) => { backupCtx = ctx; return { restoreAllBackup: async () => true }; },
  });
  assert(runtime.syncOrchestrator && runtime.backupRestoreController, '同步/备份装配应返回两个门面');
  assert(syncCtx && backupCtx && typeof backupCtx.getRestoringLock === 'function',
    '同步/备份依赖应被注入');
  await runtime.syncNow(true);
  const lifecycleCalls = [];
  const lifecycle = createLifecycleRuntime({
    persistence: {
      bindLifecycle: () => lifecycleCalls.push('bind'),
      unbindLifecycle: () => lifecycleCalls.push('unbind'),
      flushSaves: () => lifecycleCalls.push('flush'),
      handleDeepLink: () => lifecycleCalls.push('deep-link'),
    },
    bookshelfActions: { applyShelfThemeClass: () => lifecycleCalls.push('theme'), refreshHeatmap: () => {} },
    keyboardController: { bind: () => lifecycleCalls.push('keyboard-bind'), unbind: () => lifecycleCalls.push('keyboard-unbind') },
    modalController: { onDocClick: () => {} },
    documentRef: { addEventListener() {}, removeEventListener() {} },
    nextTick: () => Promise.resolve(),
    cleanupSettingsGuard: () => lifecycleCalls.push('guard'),
    clearLocationValidationAdapter: () => lifecycleCalls.push('location'),
    drawerController: { cleanup: () => lifecycleCalls.push('drawer') },
    aiChatController: { cleanup: () => lifecycleCalls.push('ai') },
    autoHideController: { cleanup: () => lifecycleCalls.push('auto-hide') },
    getSyncOrchestrator: () => ({ cleanup: () => lifecycleCalls.push('sync') }),
    dictController: { cleanup: () => lifecycleCalls.push('dict') },
    getReaderActions: () => ({ cleanup() {}, closeReader() { return Promise.resolve(); } }),
    readerLayout: { destroyReaderLayoutController: () => lifecycleCalls.push('layout') },
    fullscreenManager: { cleanup: () => lifecycleCalls.push('fullscreen') },
  });
  lifecycle.mount();
  lifecycle.unmount();
  assert(lifecycleCalls.includes('bind') && lifecycleCalls.includes('deep-link')
    && lifecycleCalls.includes('unbind') && lifecycleCalls.includes('flush'),
  '生命周期管线应成对绑定并冲刷持久化');
  return true;
}
