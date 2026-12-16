/**
 * @module app
 * @description WeRead Web 主入口（Task 12 总装）：把存储、双引擎内核、划词工具条、
 * 三栏拖拽、AI 伴读、查词、云同步与 Deep Link 路由组装为一个原生 Vue 3（CDN 全局构建）应用。
 *
 * 运行前提（由 index.html 提供，本模块不修改 HTML）：
 *   - 在本模块之前加载 Vue 3 全局构建（含模板编译器）：`window.Vue`；
 *   - 加载 Tailwind CDN 与 css/themes.css；
 *   - 以 `<script type="module" src="./js/app.js">` 引入本文件；挂载点为 `#app`，缺失时自动创建。
 *
 * 数据流概览：
 * ```
 *  文件 → parseBookFile → generateBookFingerprint → db.saveBook
 *  书架：BookshelfController(reactive) ⇄ db / localStorage(folders、排序、主题)
 *  阅读：Foliate/Pdf 适配器 ─relocate→ 进度(防抖落盘+同步)   ─select→ SelectionToolbar
 *        SelectionToolbar ─highlight/comment→ notes(软删除墓碑) ─→ renderHighlights
 *                         ─dictionary→ lookupDictionary        ─→ 右栏
 *  同步：buildSyncPayload → syncAdapter.sync(Pull→Merge→Push) → mergeRemoteIntoBooks
 *  Deep Link：?book=<id>&ch=<章节>&note=<笔记id>（与 export-service 的 buildDeepLink 对应）
 * ```
 *
 * 约定与取舍：
 *   - EPUB/TXT 指纹基于解析后的章节正文；其他格式保留原有元数据指纹策略；
 *   - 同步白名单不含 PDF 矩形坐标，PDF 划线几何仅保存在本机，远端笔记仍可在列表中查看；
 *   - 设备标识键 `weread:device:id` 为本模块私有（未纳入 STORAGE_KEYS，以免改动无关文件）；
 *   - 笔记删除一律写入 `isDeleted` 墓碑，由同步引擎传播。
 */

import { STORAGE_KEYS, DEFAULT_CONFIG } from './config/constants.js';
import { READER_THEMES, FONT_FAMILY_OPTIONS } from './config/themes.js';
import { BOARDS } from './config/reading-board-data.js';
import db from './storage/db.js';
import fsAdapter from './storage/fs-adapter.js';
import { generateBookFingerprint } from './storage/fingerprint.js';
import { exportBookNotesAsFile } from './services/export-service.js';
import { createPersistenceCoordinator } from './services/persistence-coordinator.js';
import {
  createBookshelfRuntime,
  createLifecycleRuntime,
  createModalRuntime,
  createReaderRuntime,
  createReaderSessionRuntime,
  createSyncBackupRuntime,
} from './services/app-orchestrator.js';
import { lookupDictionary } from './services/dict-service.js';
import {
  streamChatCompletion,
  createChatMessage,
  buildAiContextMessages,
} from './services/ai-service.js';
import { REASONING_EFFORT_OPTIONS } from './services/ai-workspace.js';
import {
  DICT_VIEW_MODES,
  createDictController,
} from './ui/dict-controller.js';
import { ENGINE_TYPES } from './core/engine-router.js';
import { parseBookFile } from './core/file-importer.js';
import { createReaderLifecycleManager } from './core/reader-lifecycle-manager.js';
import { BookshelfController } from './ui/bookshelf-controller.js';
import { SHELF_VIEW_MODE_KEY } from './ui/bookshelf-actions.js'; import { icon } from './ui/icons.js';
import {
  APP_TEMPLATE,
  APP_STYLE,
} from './templates/index.js';
import {
  sortBookshelf,
  searchBookshelf,
  computeReadingHeatmap,
  groupBooksByFolder,
  createBookshelfMetrics,
} from './ui/bookshelf-view.js';
import { HeatmapRenderer } from './ui/heatmap-renderer.js';
import {
  SelectionToolbar,
  computeToolbarPosition,
} from './ui/selection-toolbar.js';
import { createReaderNotesController } from './reader/reader-notes-controller.js';
import { createBilingualController } from './reader/bilingual-controller.js';
import { SplitResizer } from './ui/split-resizer.js';
import {
  createAutoHideController,
  createFullscreenManager,
} from './ui/reader-interaction-controller.js';
import { createKeyboardController } from './ui/keyboard-controller.js';
import { createReaderLayoutController, isFinishLocation } from './ui/reader-layout-controller.js';
import {
  filterAndSortNotes,
  flattenTocTree as flattenToc,
  createDrawerStateController,
  isMobileReaderViewport,
} from './ui/reader-drawer-controller.js';
import {
  createAiChatController,
} from './ui/ai-chat-controller.js';
import {
  DEVICE_ID_KEY,
  DEFAULT_DICT_CONFIG,
  createSettingsState,
  readLocalSetting,
  readLocalRaw,
  writeLocalRaw,
  writeLocalJSON,
  persistSetting,
  deepToRaw,
  createSettingsUiState,
  createSettingsActions, resolveLauncherSettingsTemplate,
  createSettingsDialogGuard,
  createCustomFontController,
  createSkillSettingsActions,
  collectBackupSettings,
  hydrateSensitiveSettingsFromIndexedDb,
  mirrorSensitiveSettingsToIndexedDb,
} from './ui/settings-controller.js';

/** 控制台调试入口：隔离负向测试产生的预期诊断噪声，真实异常仍会向上抛出。 */
async function runConsoleTestSuite(context) {
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    const { runAllAppSuites } = await import('./testing/app-test-suite.js');
    return await runAllAppSuites(context);
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
}

// 原生 ESM 导出不会自动进入浏览器全局作用域，显式挂载开发控制台句柄。
if (typeof window !== 'undefined') {
  window.runAllAppSuites = runConsoleTestSuite;
  window.__testAppSuite = runConsoleTestSuite;
}

export * from './app-public-api.js';

// ───────────────────────────── 常量 ─────────────────────────────

/** 「想读」占位书的 ID 前缀（非指纹，因此不参与云同步） */

// 「阅读风向标」静态数据（BOARD_PAGE_SIZE / BOOK_SUBJECTS / boardPool /
// BOARD_POOLS / BOARDS）已剥离至 js/config/reading-board-data.js（Cut 19）。

// 定位校验调试桥已剥离至 js/core/location-validation-bridge.js（Cut 21）：
// 适配器生命周期改为显式注册/注销，以下 import 供装配使用，公共导出见 app-public-api。

import {
  LOCATION_VALIDATION_API,
  setLocationValidationAdapter,
  clearLocationValidationAdapter,
  getActiveLocationValidationAdapter,
  hasActiveLocationValidationAdapter,
  setLocationValidationMode,
  getLocationValidationMode,
  getLocationValidationReport,
  clearLocationValidationReport,
} from './core/location-validation-bridge.js';

// ───────────────────────────── 纯函数 ─────────────────────────────
// 顶层纯函数工具集已分流至 format-utils / bookshelf-view / reader-layout-controller /
// export-service (Cut 20)，公共导出统一由 app-public-api.js 维护。

import {
  escapeHtml,
  renderSnippet,
  formatMinutes,
  formatReadingDuration,
  formatNoteTimestamp,
  calendarDate,
  readingPeriodRange,
} from './core/format-utils.js';
import {
  bookAddedInfo,
  coverHue,
  coverStyle,
  medalClass,
  chapterLabel,
  bookshelfTagDistribution,
  isWish,
  liveNotes,
  noteCount,
} from './ui/bookshelf-view.js';
import {
  normalizeReaderColumnPreference,
  readerLayoutConfigForColumns,
} from './ui/reader-layout-controller.js';
import { parseDeepLink } from './services/export-service.js';

export const __testAppSuite = runConsoleTestSuite;

// ───────────────────────────── 应用装配 ─────────────────────────────

/**
 * 启动应用：加载数据 → 创建 Vue 应用 → 挂载 → 处理 Deep Link。
 *
 * @returns {Promise<Object>} Vue 应用实例
 * @throws {Error} 缺少 window.Vue 时抛出
 */
export async function bootstrap() {
  const Vue = globalThis.Vue;
  if (!Vue) throw new Error('未检测到 window.Vue，请先通过 CDN 引入 Vue 3 全局构建。');
  const { createApp, reactive, ref, computed, watch, nextTick, onMounted, onBeforeUnmount } = Vue;

  if (!document.getElementById('wr-app-style')) {
    const style = document.createElement('style');
    style.id = 'wr-app-style';
    style.textContent = APP_STYLE;
    document.head.appendChild(style);
  }
  await db.open();
  try {
    hydrateSensitiveSettingsFromIndexedDb(await db.getAllSettings());
  } catch (error) {
    console.warn('[settings] IndexedDB 配置快照回填跳过', error);
  }
  const desktopShelf = globalThis.readnestDesktop?.vault ? await import('/vault-bookshelf.mjs') : null;
  const firstShelf = desktopShelf?.readVaultShelfForStartup();
  const storedBooks = desktopShelf ? [] : await db.getAllBooks();
  const vaultShelfMessage = ref(desktopShelf?.getVaultShelfMessage() ?? '');
  const settingsState = createSettingsState();
  mirrorSensitiveSettingsToIndexedDb(db).catch((error) => {
    console.warn('[settings] 初始配置快照写入跳过', error);
  });
  const prefs = readLocalSetting(STORAGE_KEYS.SHELF_PREFS, {});
  let deviceId = readLocalRaw(DEVICE_ID_KEY);
  if (!deviceId) {
    deviceId = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    writeLocalRaw(DEVICE_ID_KEY, deviceId);
  }
  const initialAIProfile = settingsState.ai.profiles.find(profile => profile.id === settingsState.ai.defaultModelId) || settingsState.ai.profiles[0] || null;
  const savedGist = {
    token: settingsState.sync.gistToken,
    id: settingsState.sync.gistId,
  };
  const readingPeriod = prefs.readingPeriod || 'all';

  // ── 非响应式单例 ──
  let adapter = null;
  let bilingualController = null;
  let readerActions = null;
  let readerSessionController = null;
  let keyboardController = null;
  const finishLocation = ref(null);
  const lifecycleManager = createReaderLifecycleManager({
    getThemeId: () => state.readerTheme,
    getThemeConfig: () => readerActions?.getThemeConfig() || { themeId: state.readerTheme },
    onRelocate: loc => {
      finishLocation.value = loc;
      readerActions?.handleRelocate(loc);
    },
    onTextSelected: data => readerNotesController.handleTextSelection(data),
    onHighlightClick: payload => readerNotesController.handleHighlightClick(payload),
    onSectionLoad: payload => bilingualController?.handleSectionLoad(payload),
    onEngineDestroy: () => {
      finishLocation.value = null;
      bilingualController?.reset();
    },
    onFinishBook: () => readerActions?.finishCurrentBook(),
    onReadingTick: seconds => readerSessionController?.handleTick(seconds),
    onReadingSettle: seconds => readerSessionController?.settleReadingSession(seconds),
    onReaderKeydown: event => keyboardController?.handleGlobalKeydown(event) ?? false,
    onError: error => console.error('[reader-lifecycle]', error),
  });
  let toolbar = null;
  let resizer = null;
  let syncOrchestrator = null;
  let restoringBackup = false;

  // ── 响应式状态 ──
  const state = reactive({
    view: 'shelf',
    shelfTheme: prefs.shelfTheme || DEFAULT_CONFIG.SHELF_THEME,
    viewMode: readLocalRaw(SHELF_VIEW_MODE_KEY, prefs.shelfView) === 'bar' ? 'bar' : 'card',
    enableArchiveFolder: prefs.enableArchiveFolder !== false,
    // currentFilter: 'all', archiveOpen: false, wishSort: 'desc', tagPanelExpanded: false, wishExpanded: false,
    currentFilter: 'all', archiveOpen: false, wishSort: 'desc', tagPanelExpanded: false, showAllTagsDrawer: false, selectedTagFilter: null, wishFormOpen: false, wishDraftTitle: '', wishDraftAuthor: '', wishExpanded: false, wishImportMerge: null,
    readingPeriod: ['quarter', 'half', 'ytd', 'year'].includes(readingPeriod) ? readingPeriod : 'all',
    readingLogs: [], periodToday: Date.now(),
    sidebarExpanded: { finished: false, topNoted: false, wish: false },
    menu: null,
    detailBookId: null, noteEditorBookId: null, tagEditorBookId: null, tagDraft: '',
    mountBookId: null,
    mountDrag: false,
    boards: {
      weread: { page: 0, loading: false },
      douban: { page: 0, loading: false },
      zhanlu: { page: 0, loading: false },
      world: { page: 0, loading: false },
    },
    readerTheme: settingsState.reader.readerTheme,
    fontFamily: settingsState.reader.fontFamily,
    lineHeight: settingsState.reader.lineHeight,
    fontSize: settingsState.reader.fontSize,
    maxColumnCount: settingsState.reader.maxColumnCount, // 1=单栏, 2=双栏
    currentBook: null,
    readSessionSeconds: 0,
    readSessionFinished: false,
    readerComment: { open: false, bookId: null, noteId: null, draft: '' },
    toc: [],
    activeTocIndex: null,
    leftTab: 'toc',
    rightTab: 'ai',
    dictSettingsOpen: false,
    mobileViewport: isMobileReaderViewport(globalThis.window?.innerWidth || 1024),
    mobileDrawer: '',
    collapsed: { left: false, right: false },
    selectedBookIds: new Set(),
    isBatchMode: false,
    selectMode: false,
    showSearchModal: false,
    openFolderId: null,
    folderSheet: { open: false, name: '', bookIds: [] },
    dragOver: false,
    dragBookId: '',
    dragOverTargetId: '',
    loadingReader: false,
    toast: '',
    syncState: 'idle',
    aiProfiles: settingsState.ai.profiles,
    defaultModelId: settingsState.ai.defaultModelId,
    aiSkills: settingsState.ai.customAiSkills,
    chatSessions: [],
    activeSessionId: '',
    aiInputMentionOpen: false,
    aiInputMentionIndex: 0,
    aiInputMentionQuery: '',
    aiInputCaretPosition: 0,
    skillManagerOpen: false,
    skillDraft: { id: '', name: '', prompt: '' },
    dictConfig: settingsState.dict.weread_dict_config,
    translateTargetLangs: settingsState.dict.translateTargetLangs,
    dictViewMode: DICT_VIEW_MODES.DEFINITION,
    dict: {
      query: '',
      direction: '',
      loading: false,
      result: null,
    },
    settings: createSettingsUiState(settingsState, initialAIProfile),
  });

  function syncPaneStateFromResizer() {
    const sizes = resizer?.getSizes();
    if (!sizes) return;
    state.collapsed.left = sizes.isLeftCollapsed;
    state.collapsed.right = sizes.isRightCollapsed;
  }

  const setPaneCollapsedState = (side, collapsed) => {
    resizer?.togglePanel(side, collapsed); syncPaneStateFromResizer();
  };

  const drawerController = createDrawerStateController({
    isEditingDraft: () => Boolean(toolbar?.hasActiveDraft?.() || state.readerComment.open),
    isPaneCollapsed: side => Boolean(state.collapsed[side]),
    setPaneCollapsed: setPaneCollapsedState,
    setTab: (side, tab) => {
      if (side === 'left') state.leftTab = tab;
      else if (side === 'right') state.rightTab = tab;
    },
    getViewportWidth: () => Number(globalThis.window?.innerWidth || 1024),
    getMobileDrawer: () => state.mobileDrawer || '',
    setMobileDrawer: side => {
      state.mobileDrawer = side === 'left' || side === 'right' ? side : '';
    },
    setMobileViewport: mobile => {
      state.mobileViewport = mobile === true;
    },
    onCloseDrawer: side => {
      if (state.mobileViewport) state.mobileDrawer = '';
      else setPaneCollapsedState(side, true);
    },
  });
  drawerController.bindViewport(globalThis.window);

  function syncMobileDrawerLock() {
    const locked = Boolean(state.mobileViewport && state.mobileDrawer);
    document.documentElement?.classList.toggle('wr-mobile-drawer-lock', locked);
    document.body?.classList.toggle('wr-mobile-drawer-lock', locked);
  }
  watch(() => `${state.mobileViewport}:${state.mobileDrawer}`, syncMobileDrawerLock, { flush: 'post' });
  syncMobileDrawerLock();

  const aiMessagesHost = ref(null);
  const aiInputHost = ref(null);

  const aiChatController = createAiChatController({
    state,
    aiService: { streamChatCompletion, createChatMessage, buildAiContextMessages },
    showToast,
    nextTick,
    deepToRaw,
    storage: {
      lsGet: (key, fallback = null) => readLocalSetting(key, fallback),
      lsSet: (key, value) => writeLocalJSON(key, value),
      lsSetRaw: (key, value) => writeLocalRaw(key, value),
    },
    computed,
    watch,
    aiInputHost,
    aiMessagesHost,
    isRestoringBackup: () => restoringBackup,
    openAiPane: () => drawerController.openPane('right', 'ai'),
  });
  /**
   * 查词与 AI 伴读的调度、选区流转和见解沉淀统一由控制器承接。
   * 宿主只注入可测试的依赖与单点动作，不在此保留业务实现。
   */
  const dictController = createDictController({
    state,
    dictService: { lookup: lookupDictionary },
    aiChat: aiChatController,
    db,
    vaultAdapter: fsAdapter,
    showToast,
    scheduleSync: () => persistenceCoordinator.scheduleSync(),
    saveBookNow: (book) => persistenceCoordinator.saveBookNow(book),
    persistSetting,
    deepToRaw,
    computed,
    watch,
    getActiveAIProfile: () => aiChatController.currentAIProfile.value,
    getDefaultAIProfile: () => aiChatController.defaultAIProfile.value,
    openDictPane: () => drawerController.openPane('right', 'dict'),
    openAiPane: () => drawerController.openPane('right', 'ai'),
    createNote: (selection, options) => readerNotesController.upsertHighlightOrNote({ selection, ...options }),
    isPdfBook: book => isPdfBook(book),
    isRestoringBackup: () => restoringBackup,
  });
  bilingualController = createBilingualController({
    translate: (text, options) => dictController.translateParagraph(text, options),
    onError: error => console.warn('[bilingual] 句级对照失败', error),
  });

  const shelf = reactive(new BookshelfController({
    books: storedBooks,
    folders: Array.isArray(prefs.folders) ? prefs.folders : [],
    sort: prefs.sort,
    onChange: () => persistenceCoordinator.onShelfChange(),
  }));
  state.selectedBookIds = shelf.selectedBookIds;
  if (desktopShelf) {
    state.getShelfProjection = () => shelf.books;
    watch(state.getShelfProjection, () => { vaultShelfMessage.value = ''; });
  }
  const readerShell = ref(null);
  const readerHost = ref(null);
  const leftPane = ref(null);
  const rightPane = ref(null);
  const leftHandle = ref(null);
  const rightHandle = ref(null);
  const heatmapHost = ref(null);
  const fileInput = ref(null);
  const backupFileInput = ref(null);
  const settingsModal = ref(null);
  let settingsDialogGuard = null;

  function pointerIsInside(element) {
    try {
      return Boolean(element?.matches?.(':hover'));
    } catch {
      return false;
    }
  }

  function isAutoHideSuspended() {
    if (state.view !== 'reader'
      || state.settings.open
      || state.readerComment.open
      || state.dictSettingsOpen
      || state.aiInputMentionOpen) return true;
    if (!state.collapsed.left || readerLayout.showTypographyPopover.value) return true;
    const active = document.activeElement;
    return pointerIsInside(rightPane.value)
      || Boolean(active && rightPane.value?.contains(active));
  }

  const autoHideController = createAutoHideController({
    delay: 2400,
    isSuspended: isAutoHideSuspended,
  });
  const fullscreenManager = createFullscreenManager({
    onChange: active => {
      readerShell.value?.setAttribute('data-reader-fullscreen', active ? 'true' : 'false');
    },
  });

  const persistenceCoordinator = createPersistenceCoordinator({
    state,
    db,
    fsAdapter,
    showToast,
    deepToRaw, nextTick, shelf, ref, watch,
    getBooks: () => shelf.books,
    getDefaultAIProfile: () => aiChatController.defaultAIProfile.value,
    getReaderShell: () => readerShell.value,
    fullscreenManager,
    isRestoringBackup: () => restoringBackup,
    flushReadingSessionTime: () => readerSessionController?.flushReadingSessionTime(),
    flushAIPersistence: () => aiChatController.flushPersistence(),
    flushHighlights: () => readerNotesController?.flushHighlights?.(),
    syncOrchestrator: { scheduleSync: () => { if (state.syncState !== 'syncing' && state.syncState !== 'error') state.syncState = 'dirty'; syncOrchestrator?.scheduleSync?.(); } },
    readerActions: {
      openBook: (...args) => readerActions?.openBook?.(...args),
      closeReader: () => readerActions?.closeReader?.(),
    },
    bookshelfActions: { refreshHeatmap: () => bookshelfActions?.refreshHeatmap?.() },
    document,
    windowObj: globalThis.window || globalThis,
  });
  const isDesktopRuntime = Boolean(globalThis.readnestDesktop?.vault);

  // ───────────── 通用工具 ─────────────

  let toastTimer = 0;
  /** 显示轻提示 @param {string} msg @param {number} [ms=2800] */
  function showToast(msg, ms = 2800) {
    state.toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { state.toast = ''; }, ms);
  }

  /** 包装异步处理器：异常统一转为提示，避免未捕获的 Promise 拒绝 */
  const safe = (fn) => async (...args) => {
    try { return await fn(...args); } catch (error) {
      console.error('[app]', error);
      showToast(error?.message || String(error), 4500);
    }
  };

  const customFontActions = createCustomFontController({
    reactive,
    computed,
    readerHost,
    state,
    safe,
    showToast,
    getAdapter: () => adapter,
    getLayout: readerLayoutConfigForColumns,
  });
  const skillSettingsActions = createSkillSettingsActions({ state, showToast });

  const settingsActions = createSettingsActions({
    state,
    safe,
    showToast,
    db,
    vaultAdapter: fsAdapter,
    getDefaultProfile: () => aiChatController.defaultAIProfile.value,
    setBooks: (books) => { shelf.books = books; },
    getBooks: () => shelf.books,
    getReadingLogs: () => db.getReadingLogs(),
    onGistSaved: (token, gistId) => {
      savedGist.token = token;
      savedGist.id = gistId;
      state.syncState = 'idle';
    },
    onAIConfigChanged: aiChatController.schedulePersistence,
    openDictPane: () => drawerController.openPane('right', 'dict'),
    closeSettings: () => modalController.closeSettings(),
    getBackupStatus: () => persistenceCoordinator.backupStatus.value,
  });

  watch(() => state.settings.open, async open => {
    settingsDialogGuard?.cleanup();
    settingsDialogGuard = null;
    if (!open) return;
    settingsActions.refreshWorkspaceStatus().catch(error => {
      console.warn('[settings] 本地工作区状态刷新失败', error);
    });
    await nextTick();
    settingsDialogGuard = createSettingsDialogGuard(settingsModal, () => {
      modalController.closeSettings();
    });
  });

  const isPdfBook = (book) => book?.engineType === ENGINE_TYPES.PDF;
  const showPaginatedFinish = computed(() => state.view === 'reader' && !!state.currentBook
    && isFinishLocation(finishLocation.value, isPdfBook(state.currentBook), state.maxColumnCount));
  const headerProgress = computed(() => readerLayout.getHeaderProgressInfo(
    state.currentBook, state.currentBook?.progress || 0, chapterLabel(state.currentBook),
  ));
  const readerLayout = createReaderLayoutController({
    createRef: ref,
    document,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });

  const readerNotesController = createReaderNotesController({
    state, reactive, ref, nextTick, showToast,
    saveBookNow: persistenceCoordinator.saveBookNow,
    scheduleSync: persistenceCoordinator.scheduleSync,
    currentChapterObj: computed(() => {
      const book = state.currentBook;
      return book?.chapters?.[Number(book?.currentChapter ?? 0)] || null;
    }),
    currentBlocks: computed(() => {
      const book = state.currentBook;
      return book?.chapters?.[Number(book?.currentChapter ?? 0)]?.blocks || [];
    }),
    getAdapter: () => adapter,
    getToolbar: () => toolbar,
    isPdfBook,
    openNotesPane: () => drawerController.openPane('left', 'notes'),
    sendSelectionToAi: (text, selection) => dictController.sendSelectionToAiWorkbench(text, selection),
    runLookup: (text, selection) => dictController.runLookup(text, selection),
    lookupWordPreview: (text, selection) => dictController.lookupWordPreview(text, selection),
    cancelWordPreview: () => dictController.cancelWordPreview(),
    jumpToNote: note => lifecycleManager.goToNote(note),
  });
  const {
    refreshHighlights, jumpToNote, deleteNote, editNoteComment,
    closeReaderComment, trapReaderCommentFocus, saveReaderComment,
  } = readerNotesController;
  const sortedNotes = computed(() =>
    filterAndSortNotes(state.currentBook?.notes, { sortMode: 'time' }));

  // 书架派生指标先于动作控制器初始化，供热力图与动作控制器共享。
  const bookshelfMetrics = createBookshelfMetrics(state, { computed, ref, shelf });
  const bookshelfActions = createBookshelfRuntime({
    state, db, shelf, metrics: bookshelfMetrics, showToast, nextTick, documentRef: document, computed,
    persistence: persistenceCoordinator, windowObj: globalThis.window,
    getCandidateBooks: () => entries.value.flatMap(entry => entry.type === 'book' ? [entry.book] : entry.books),
    getModal: () => modalController, getReaderActions: () => readerActions,
    aiChatController, heatmapHost, HeatmapRenderer, computeReadingHeatmap,
    exportBookNotesAsFile, parseBookFile, generateBookFingerprint, isWish,
    onViewModeChange: mode => { if (mode === 'card') nextTick(bookshelfActions.refreshHeatmap); },
  });
  bookshelfActions.setVaultCommitReporter?.(persistenceCoordinator.reportVaultCommit);

  // 弹窗、抽屉与浮层状态机统一由 js/ui/modal-controller.js 承接（Cut 26）。
  const modalController = createModalRuntime({
    state, nextTick, showToast, db, shelf, persistence: persistenceCoordinator,
    getTypography: () => readerLayout, getBookshelfActions: () => bookshelfActions,
    closeReaderComment: () => readerNotesController.closeReaderComment(),
    refreshHeatmap: bookshelfActions.refreshHeatmap,
  });

  // 显式委托编排（Cut 26 自愈 Task 1）：排版浮层开合先互斥收起其他浮层，再透传布局控制器；
  // 杜绝依赖 ...spread 展开链末尾对 readerLayout 同名方法的隐式遮蔽。
  const handleToggleTypography = () => {
    modalController.closeOtherPopovers('typography');
    return Boolean(readerLayout.toggleTypographyPopover());
  };

  // 视图算法由 bookshelf-view 提供；控制器只保留交互状态与持久化职责。
  const entries = computed(() => {
    const matches = book => state.currentFilter === 'all' || (state.currentFilter === 'noted' ? noteCount(book) > 0 : !book.isPlaceholder && book.readingStatus === state.currentFilter);
    const query = String(shelf.query || '').trim();
    const currentTag = state.selectedTagFilter || shelf.currentTag || '';
    const hits = query || currentTag
      ? searchBookshelf(shelf.books, query, { currentTag })
      : null;
    const hitMap = hits ? new Map(hits.map(book => [book.id, book])) : null;
    const scoped = shelf.books.filter(book =>
      (!hitMap || hitMap.has(book.id))
      && matches(book)
      && !(bookshelfMetrics.showArchiveFolderCard.value && book.readingStatus === 'finished' && !book.isPlaceholder));
    return sortBookshelf(scoped, {
      folders: query ? [] : shelf.folders,
      flattenFolders: Boolean(query),
      sort: shelf.sort,
    }).map(entry => {
      const decorated = query && entry.type === 'book'
        ? { ...entry, match: hitMap.get(entry.book.id) }
        : entry;
      return entry.type === 'book'
        ? { ...decorated, addedSince: bookAddedInfo(entry.book) }
        : decorated;
    });
  });
  const stats = computed(() => shelf.stats);
  const allTags = computed(() => [...new Set(shelf.books.filter((b) => !b.isDeleted).flatMap((b) => b.tags || []))]);
  const openFolder = computed(() => {
    const folder = shelf.folders.find((f) => f.id === state.openFolderId);
    if (!folder) return null;
    const grouped = groupBooksByFolder(shelf.books, [folder]);
    return { folder, books: grouped.folders.get(String(folder.id)) || [] };
  });
  // 「···」菜单与排版浮层的互斥开合由 modalController 承接（toggleMenu / menuAction）。
  // 标签编辑弹窗、笔记编辑器与「···」菜单点击空白收起均由 modalController 承接。

  // 阅读器业务动作统一由 js/ui/reader-actions.js 承接。
  // 划线、想法与笔记域由 js/reader/reader-notes-controller.js 承接。

  // AI 伴读与查词调度由 js/ui/dict-controller.js 承接。

  // 本地 JSON 与 R2 冷备共用同一恢复事务控制器。
  const syncBackupRuntime = createSyncBackupRuntime({
    state, db, shelf, bookshelfActions, persistence: persistenceCoordinator, safe, showToast,
    settingsState, savedGist, deviceId, refreshHighlights, collectBackupSettings,
    isRestoringBackup: () => restoringBackup, setRestoringLock: value => { restoringBackup = value; },
    aiChatController, dictController, lifecycleManager, getReaderActions: () => readerActions,
    getAdapter: () => adapter, nextTick, windowObj: globalThis.window,
  });
  syncOrchestrator = syncBackupRuntime.syncOrchestrator;
  const { backupRestoreController, syncNow } = syncBackupRuntime;

  // ───────────── Git 状态胶囊：已同步 / 同步中 / 未连接 / 失败 / 待同步五态 ─────────────
  const syncStatus = computed(() => {
    const token = String(state.settings?.gistToken || '').trim();
    const gistId = String(state.settings?.gistId || '').trim();
    const configured = Boolean(token && gistId);
    if (state.syncState === 'syncing') return { tone: 'syncing', label: 'Git 同步中', title: '正在与 GitHub Gist 同步' };
    if (!configured) return { tone: 'error', label: 'Git 未连接', title: '尚未配置 Gist Token / Gist ID，点击前往设置' };
    if (state.syncState === 'error') return { tone: 'error', label: 'Git 同步失败', title: '同步失败，点击检查云同步配置' };
    if (state.syncState === 'ok') return { tone: 'ready', label: 'Git 已同步', title: '最近一次同步已完成，点击再次同步' };
    return { tone: 'ready', label: state.syncState === 'dirty' ? '本地已存，未同步' : 'Git 待同步', title: state.syncState === 'dirty' ? '本地有未同步的变更，点击立即同步' : '已配置 Gist，点击立即同步' };
  });

  function handleSyncStatusClick() {
    const tone = syncStatus.value.tone;
    if (tone === 'syncing') return;
    if (tone === 'error') {
      modalController.openSettings();
      nextTick(() => {
        const doc = globalThis.document;
        const card = doc?.querySelector?.('[data-testid="gist-settings-card"]');
        card?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
        doc?.querySelector?.('[data-settings-gist-input]')?.focus?.({ preventScroll: true });
      });
      return;
    }
    syncNow(false).catch((error) => showToast(error?.message || String(error), 4500));
  }

  // ───────────── 全局事件与 Deep Link ─────────────

  keyboardController = createKeyboardController({
    state,
    shelf: bookshelfActions,
    reader: {
      wake: () => autoHideController.wake(), prevPage: () => lifecycleManager.prev(), nextPage: () => lifecycleManager.next(),
      prevChapter: () => readerActions?.prevChapter(), nextChapter: () => readerActions?.nextChapter(), toggleFullscreen: persistenceCoordinator.toggleReaderFullscreen,
      isFullscreen: () => fullscreenManager.isFullscreen(), exitFullscreen: () => fullscreenManager.exitFullscreen(), closeReader: () => readerActions?.closeReader(),
      closeDrawer: () => drawerController.closeMobileDrawer(),
    },
    modals: {
      closeTopmost: modalController.closeTopmostModal,
      closeReaderComment,
      openSearch: persistenceCoordinator.openOmniSearch,
    },
    windowObj: globalThis.window,
  });

  const lifecycleRuntime = createLifecycleRuntime({
    bookshelfActions, keyboardController, modalController, documentRef: document,
    persistence: persistenceCoordinator, nextTick, cleanupSettingsGuard: () => {
      settingsDialogGuard?.cleanup(); settingsDialogGuard = null;
    },
    locationValidationApi: LOCATION_VALIDATION_API, clearLocationValidationAdapter,
    drawerController, aiChatController, autoHideController, getSyncOrchestrator: () => syncOrchestrator,
    dictController, getReaderActions: () => readerActions, readerLayout, fullscreenManager,
  });

  // ───────────── 监听 ─────────────

  watch(() => state.enableArchiveFolder, () => { modalController.closeArchiveDrawer(); persistenceCoordinator.persistPrefs(); });
  watch(() => state.shelfTheme, () => {
    bookshelfActions.applyShelfThemeClass();
    bookshelfActions.resetHeatmap();
    nextTick(bookshelfActions.refreshHeatmap);
  });
  watch(() => [state.readerTheme, state.fontSize, state.fontFamily, state.lineHeight, state.maxColumnCount], () => readerActions?.handleLayoutChange());

  const app = createApp({
    template: resolveLauncherSettingsTemplate(desktopShelf?.withVaultShelfStatus(APP_TEMPLATE) ?? APP_TEMPLATE),
    setup() {
      readerSessionController = createReaderSessionRuntime({
        state, db, lifecycleManager, persistence: persistenceCoordinator,
        isRestoringBackup: () => restoringBackup,
      });
      readerActions = createReaderRuntime({
        state, safe, lifecycleManager, sessionController: readerSessionController, layoutController: readerLayout,
        SelectionToolbar, SplitResizer, documentRef: document, readerNotesController,
        readerHost, leftPane, rightPane, leftHandle, rightHandle,
        getToolbar: () => toolbar, setToolbar: next => { toolbar = next; },
        getResizer: () => resizer, setResizer: next => { resizer = next; },
        getAdapter: () => adapter,
        setAdapter: (next, route) => {
          adapter = next;
          if (next && route?.engineType === ENGINE_TYPES.FOLIATE) setLocationValidationAdapter(next);
          else clearLocationValidationAdapter();
        },
        setLocationValidationAdapter, clearLocationValidationAdapter, engineTypes: ENGINE_TYPES,
        isPdfBook, liveNotes, flattenToc, refreshHighlights, customFontActions,
        dictController, aiChatController, persistence: persistenceCoordinator, fullscreenManager, bookshelfActions,
        isRestoringBackup: () => restoringBackup, themes: READER_THEMES, dictDefinitionMode: DICT_VIEW_MODES.DEFINITION,
        buildLayoutConfig: readerLayoutConfigForColumns, nextTick, showToast, windowObj: globalThis.window,
      });
      if (globalThis.readnestDesktop?.vault) {
        readerActions.setVaultOpenCommitReporter(persistenceCoordinator.reportVaultCommit);
        import('/bridge-open-host.mjs').then(({ installBridgeOpenHost }) => installBridgeOpenHost({ vault: globalThis.readnestDesktop.vault, parseBookFile, deepToRaw, openBook: book => readerActions.openBook(book), confirm: message => Promise.resolve(globalThis.confirm(message)), setShelf: books => { shelf.books = books; }, showToast })).catch(error => console.error('[bridge-open] 渲染侧宿主安装失败', error)).then(() => import('/bridge-wish-host.mjs')).then(({ installBridgeWishHost }) => installBridgeWishHost({ vault: globalThis.readnestDesktop.vault, parseBookFile, deepToRaw })).catch(error => console.error('[bridge-wish] 渲染侧宿主安装失败', error));
      }
      watch(readerShell, element => autoHideController.bind(element), { flush: 'post' });
      watch(
        () => [
          state.view,
          state.settings.open,
          state.readerComment.open,
          state.collapsed.left,
          state.dictSettingsOpen,
          state.aiInputMentionOpen,
          readerLayout.showTypographyPopover.value,
        ],
        () => autoHideController.syncSuspension(),
        { flush: 'post' },
      );
      onMounted(() => {
        lifecycleRuntime.mount();
        void desktopShelf?.recoverVaultShelf(firstShelf, vaultShelfMessage, shelf);
      });
      onBeforeUnmount(() => {
        lifecycleRuntime.unmount();
        document.documentElement?.classList.remove('wr-mobile-drawer-lock');
        document.body?.classList.remove('wr-mobile-drawer-lock');
      });
      return {
        state, ...persistenceCoordinator, ...dictController, ...aiChatController, ...readerNotesController, headerProgress, ...readerLayout, ...readerActions, ...bookshelfActions, ...bookshelfMetrics, shelf, entries, stats, allTags, openFolder, sortedNotes,
        BOARDS, vaultShelfMessage,
        formatMinutes, formatReadingDuration, formatNoteTimestamp, coverStyle, medalClass, chapterLabel, noteCount, isWish, icon,
        readerShell, readerHost, leftPane, rightPane, leftHandle, rightHandle, heatmapHost, fileInput, backupFileInput, settingsModal, aiMessagesHost, aiInputHost,
        READER_THEMES, FONT_FAMILY_OPTIONS, REASONING_EFFORT_OPTIONS,
        renderSnippet,
        togglePanel: drawerController.togglePane,
        switchTab: drawerController.switchTab,
        closeMobileDrawer: drawerController.closeMobileDrawer,
        showPaginatedFinish,
        ...settingsActions,
        ...customFontActions,
        ...skillSettingsActions,
        syncNow, ...backupRestoreController, syncStatus, handleSyncStatusClick, isDesktopRuntime,
        ...modalController,
        // 排版浮层开合显式委托（禁用隐式同名覆盖，模板绑定键名不变）
        toggleTypographyPopover: handleToggleTypography,
      };
    },
  });

  let mountEl = document.getElementById('app');
  if (!mountEl) {
    mountEl = document.createElement('div');
    mountEl.id = 'app';
    document.body.appendChild(mountEl);
  }
  app.mount(mountEl);
  try {
    globalThis.__WEREAD_LOCATION_VALIDATION__ = LOCATION_VALIDATION_API;
  } catch { /* 仅调试入口，全局命名冲突不影响启动 */ }
  return app;
}

if (typeof document !== 'undefined' && !globalThis.__WEREAD_SKIP_BOOT__) {
  bootstrap().catch((error) => {
    console.error('[app] 启动失败', error);
    const pre = document.createElement('pre');
    pre.style.cssText = 'padding:16px;color:#b91c1c;white-space:pre-wrap';
    pre.textContent = `应用启动失败：${error?.message || error}`;
    document.body.appendChild(pre);
  });
}
