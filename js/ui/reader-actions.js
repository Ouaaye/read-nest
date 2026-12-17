/**
 * @module ui/reader-actions
 * @description Reader interaction actions: session lifecycle, navigation,
 * typography/theme changes, relocation and explicit completion settlement.
 *
 * The module contains no DOM lookup and no application singleton access. Every
 * collaborator is injected by the composition root so the actions remain pure
 * ESM and independently testable in memory.
 */

import { deepToRaw } from './settings-controller.js';
import {
  buildTocPageIntervals,
  resolveFoliateTocIndex,
  resolveTocIndexByPage,
} from './toc-follow.js';

export const READER_FONT_SIZE_RANGE = Object.freeze({ min: 12, max: 48 });

const noop = () => {};
const DEFAULT_LAYOUT_CONFIG = count => ({
  flow: count === 2 ? 'paginated' : 'scrolled',
  maxColumnCount: count === 2 ? 2 : 1,
});

function clampFontSize(value) {
  const size = Number(value);
  if (!Number.isFinite(size)) return READER_FONT_SIZE_RANGE.min;
  return Math.min(
    READER_FONT_SIZE_RANGE.max,
    Math.max(READER_FONT_SIZE_RANGE.min, Math.round(size)),
  );
}

function normalizePercent(value) {
  const percent = Number(value);
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent * 10) / 10));
}

function normalizeColumnCount(mode) {
  if (mode === 2 || mode === '2' || mode === 'double' || mode === 'two' || mode === 'paginated') {
    return 2;
  }
  return 1;
}

/**
 * 兼容模板 change 事件与直接字符串入参，返回规范化后的字体 ID。
 * 非事件对象、非字符串或空白值一律返回空串，交由调用方熔断。
 * @param {unknown} input
 * @returns {string}
 */
function resolveTypographyFontId(input) {
  let value = input;
  if (value && typeof value === 'object') {
    value = value.target?.value;
  }
  if (typeof value !== 'string') return '';
  return value.trim();
}

function countNotes(book) {
  return Array.isArray(book?.notes)
    ? book.notes.filter(note => note && note.isDeleted !== true).length
    : 0;
}

/**
 * 开书目录数据：优先引擎目录；引擎目录为空（如 0-navPoint EPUB）时回退解析期
 * book.toc / chapters。chapters 在导入时已随记录投影，桌面金库路径与网页线同源。
 *
 * @param {Object} book 阅读条目。
 * @param {Array<Object>|null|undefined} engineToc 引擎返回的目录。
 * @param {Function} [flatten] 目录展平函数；缺省按数组原样返回。
 * @param {{allowFallback?: boolean}} [options] 是否允许非引擎目录兜底；网页线保持关闭。
 * @returns {Array<Object>} 可直接交给目录面板的展平目录。
 */
export function resolveOpenToc(book, engineToc, flatten = toc => (Array.isArray(toc) ? toc : []), { allowFallback = true } = {}) {
  const fromEngine = flatten(engineToc) || [];
  if (fromEngine.length || !allowFallback) return fromEngine;
  const fromBook = flatten(book?.toc) || [];
  if (fromBook.length) return fromBook;
  if (!Array.isArray(book?.chapters) || !book.chapters.length) return [];
  return flatten(book.chapters.map((chapter, index) => ({
    label: chapter?.title || `第 ${index + 1} 章`,
    href: chapter?.href || String(index),
  }))) || [];
}

/** 章节总数：优先使用渲染 section 数，再回退到解析期章节列表。 */
function toSafeIndex(value) {
  if (value === null || value === undefined || value === '') return null;
  const index = Number(value);
  return Number.isSafeInteger(index) && index >= 0 ? index : null;
}

function resolveCurrentChapter(book, adapter) {
  const directIndex = toSafeIndex(adapter?.getCurrentSectionIndex?.());
  if (directIndex !== null) return directIndex;
  const location = adapter?.getCurrentLocation?.();
  const locationIndex = toSafeIndex(location?.index);
  if (locationIndex !== null) return locationIndex;
  const pageNumber = Number(location?.pageNumber);
  if (Number.isSafeInteger(pageNumber) && pageNumber > 0) return pageNumber - 1;
  return toSafeIndex(book?.currentChapter) ?? 0;
}

function resolveChapterTotal(book, fallbackToc = []) {
  const candidates = [
    book?.sectionCount,
    book?.sections?.length,
    book?.spine?.length,
    book?.chapters?.length,
    fallbackToc?.length,
  ];
  for (const value of candidates) {
    const count = Number(value);
    if (Number.isSafeInteger(count) && count > 0) return count;
  }
  return 0;
}

/**
 * 桌面金库投影条目不带内存 file；桥存在时按记录键与版本 ID 取回原书字节。
 * 非桌面环境返回 null，由调用方沿用占位提示；读取失败照实抛出，不伪装成占位。
 *
 * @param {Object} book 书架条目。
 * @returns {Promise<Object|null>} 补齐 file 的条目。
 */
async function hydrateDesktopBook(book) {
  const vault = globalThis.readnestDesktop?.vault;
  if (!vault || typeof vault.readSource !== 'function') return null;
  const { hydrateVaultBook } = await import('/vault-bookshelf.mjs');
  return hydrateVaultBook(vault, book);
}

/**
 * 桌面态开书回灌金库笔记：只对带记录键/版本 ID 的投影条目生效。
 * 无桥（网页线）直接跳过；读取失败只留可观测告警并保持空笔记语义，绝不阻断开书。
 *
 * @param {Object} book 书架条目。
 * @returns {Promise<void>} 回灌完成或降级结束。
 */
async function hydrateDesktopNotes(book) {
  const vault = globalThis.readnestDesktop?.vault;
  if (!vault || typeof vault.readNotes !== 'function') return;
  if (typeof book?.recordId !== 'string' || !book.recordId
    || typeof book?.versionId !== 'string' || !book.versionId) return;
  try {
    const { readVaultNotes } = await import('/vault-bookshelf.mjs');
    const result = await readVaultNotes(vault, book);
    if (result.ok) {
      book.notes = result.notes;
      return;
    }
    if (!Array.isArray(book.notes)) book.notes = [];
    console.warn(`[reader-actions] 桌面笔记回灌失败，按空笔记开书：${book.recordId} ${result.message || result.code || ''}`);
  } catch (error) {
    if (!Array.isArray(book.notes)) book.notes = [];
    console.warn(`[reader-actions] 桌面笔记回灌异常，按空笔记开书：${book.recordId} ${error?.message || error}`);
  }
}

/**
 * Create reader actions with an explicit dependency boundary.
 *
 * @param {Object} options
 * @param {Object} options.state Reactive application state.
 * @param {Object} options.lifecycleManager Dual-engine lifecycle facade.
 * @param {Object} options.sessionController Reader session clock.
 * @param {Object} options.layoutController Reader layout/TOC helper controller.
 * @param {Object} [options.readerUi] DOM host/ref and widget adapters.
 * @param {Object} [options.bookTools] Book lookup, theme and highlight adapters.
 * @param {Object} [options.callbacks] Host lifecycle side effects.
 * @param {Object} [options.persistence] Save/sync/settings adapters.
 * @param {Object} [options.config] Themes, engine types, clock and logger.
 * @returns {Object} Reader actions exposed to the Vue template.
 */
/** 懒加载桌面阅读进度门面（`/vault-bookshelf.mjs`），网页态不触发该导入。 */
async function defaultLoadVaultProgressFacade() {
  const { saveVaultProgress, flushVaultProgress } = await import('/vault-bookshelf.mjs');
  return { saveVaultProgress, flushVaultProgress };
}

/** 懒加载桌面读完标记门面（`/vault-bookshelf.mjs`），网页态不触发该导入。 */
async function defaultLoadVaultFinishedFacade() {
  const { setVaultFinished } = await import('/vault-bookshelf.mjs');
  return { setVaultFinished };
}

export function createReaderActions(options = {}) {
  const { state, lifecycleManager, sessionController, layoutController } = options;
  if (!state || typeof state !== 'object') throw new TypeError('缺少阅读器状态');
  if (!lifecycleManager) throw new TypeError('缺少阅读器生命周期管理器');
  if (!sessionController) throw new TypeError('缺少阅读会话控制器');

  const readerUi = options.readerUi || {};
  const bookTools = options.bookTools || {};
  const callbacks = options.callbacks || {};
  const persistence = options.persistence || {};
  const config = options.config || {};

  const getAdapter = typeof readerUi.getAdapter === 'function' ? readerUi.getAdapter : () => null;
  const setAdapter = typeof readerUi.setAdapter === 'function' ? readerUi.setAdapter : noop;
  const getReaderHost = typeof readerUi.getHost === 'function' ? readerUi.getHost : () => null;
  const getLeftPane = typeof readerUi.getLeftPane === 'function' ? readerUi.getLeftPane : () => null;
  const getToolbar = typeof readerUi.getToolbar === 'function' ? readerUi.getToolbar : () => null;
  const setToolbar = typeof readerUi.setToolbar === 'function' ? readerUi.setToolbar : noop;
  const getResizer = typeof readerUi.getResizer === 'function' ? readerUi.getResizer : () => null;
  const setResizer = typeof readerUi.setResizer === 'function' ? readerUi.setResizer : noop;
  const createToolbar = typeof readerUi.createToolbar === 'function'
    ? readerUi.createToolbar
    : () => null;
  const createResizer = typeof readerUi.createResizer === 'function'
    ? readerUi.createResizer
    : () => null;

  const isPdf = typeof bookTools.isPdf === 'function'
    ? bookTools.isPdf
    : book => book?.engineType === (config.engineTypes?.PDF || 'pdf');
  const resolveNote = typeof bookTools.resolveNote === 'function'
    ? bookTools.resolveNote
    : () => null;
  const flattenToc = typeof bookTools.flattenToc === 'function'
    ? bookTools.flattenToc
    : toc => Array.isArray(toc) ? toc : [];
  const refreshHighlights = typeof bookTools.refreshHighlights === 'function'
    ? bookTools.refreshHighlights
    : noop;
  const flushHighlights = typeof bookTools.flushHighlights === 'function'
    ? bookTools.flushHighlights
    : noop;
  const resolveFontStack = typeof bookTools.resolveFontStack === 'function'
    ? bookTools.resolveFontStack
    : () => 'serif';

  // PDF「页码-目录项」区间倒排索引：开书时按当前目录与总页数构建，关书即弃。
  // 与渲染引擎无耦合，只服务于 handleRelocate 的页码 → 目录条目索引换算。
  let pdfTocIntervals = [];

  /** 依据本次加载的目录与总页数重建目录跟随索引；非 PDF 引擎保持空表。 */
  function rebuildTocFollowIndex(book, meta) {
    pdfTocIntervals = book && isPdf(book)
      ? buildTocPageIntervals(state.toc, Number(meta?.numPages) || 0)
      : [];
    state.activeTocIndex = null;
  }

  const nextTick = typeof callbacks.nextTick === 'function' ? callbacks.nextTick : async () => {};
  const showToast = typeof callbacks.showToast === 'function' ? callbacks.showToast : noop;
  const clearDeepLink = typeof callbacks.clearDeepLink === 'function' ? callbacks.clearDeepLink : noop;
  const onReaderClose = typeof callbacks.onReaderClose === 'function' ? callbacks.onReaderClose : noop;
  const onBeforeOpen = typeof callbacks.onBeforeOpen === 'function' ? callbacks.onBeforeOpen : noop;
  const onBeforeClose = typeof callbacks.onBeforeClose === 'function' ? callbacks.onBeforeClose : noop;
  const exitFullscreen = typeof callbacks.exitFullscreen === 'function' ? callbacks.exitFullscreen : noop;
  const onTocNavigated = typeof callbacks.onTocNavigated === 'function' ? callbacks.onTocNavigated : noop;
  const flushAIPersistence = typeof callbacks.flushAIPersistence === 'function'
    ? callbacks.flushAIPersistence
    : noop;

  const scheduleSave = typeof persistence.scheduleSave === 'function'
    ? persistence.scheduleSave
    : noop;
  const scheduleSync = typeof persistence.scheduleSync === 'function'
    ? persistence.scheduleSync
    : noop;
  const saveBookNow = typeof persistence.saveBookNow === 'function'
    ? persistence.saveBookNow
    : async () => {};
  const persistLayout = typeof persistence.persistLayout === 'function'
    ? persistence.persistLayout
    : noop;
  const usesDesktopVault = typeof persistence.usesDesktopVault === 'function'
    ? () => Boolean(persistence.usesDesktopVault())
    : () => typeof globalThis.readnestDesktop?.vault?.status === 'function';
  const reportVaultCommit = typeof persistence.reportVaultCommit === 'function'
    ? persistence.reportVaultCommit
    : task => Promise.resolve().then(task);
  const loadVaultOpenFacade = typeof persistence.loadVaultOpenFacade === 'function'
    ? persistence.loadVaultOpenFacade
    : () => import('/vault-bookshelf.mjs');
  let reportVaultOpen = reportVaultCommit;
  const loadVaultProgressFacade = typeof persistence.loadVaultProgressFacade === 'function'
    ? persistence.loadVaultProgressFacade
    : defaultLoadVaultProgressFacade;
  let vaultProgressFacadePromise = null;
  function getVaultProgressFacade() {
    if (!vaultProgressFacadePromise) {
      vaultProgressFacadePromise = Promise.resolve().then(loadVaultProgressFacade);
    }
    return vaultProgressFacadePromise;
  }
  const loadVaultFinishedFacade = typeof persistence.loadVaultFinishedFacade === 'function'
    ? persistence.loadVaultFinishedFacade
    : defaultLoadVaultFinishedFacade;
  let vaultFinishedFacadePromise = null;
  function getVaultFinishedFacade() {
    if (!vaultFinishedFacadePromise) {
      vaultFinishedFacadePromise = Promise.resolve().then(loadVaultFinishedFacade);
    }
    return vaultFinishedFacadePromise;
  }
  /** 桌面态直交 Main `SAVE_PROGRESS`（节流归 Main 400ms coalescer，渲染层不叠定时器）。 */
  function submitDesktopProgress(book, location) {
    if (!usesDesktopVault()) return;
    if (typeof book?.recordId !== 'string' || !book.recordId
      || typeof book?.versionId !== 'string' || !book.versionId) return;
    const position = isPdf(book)
      ? {
        page: Number(book.lastPage),
        index: book.currentChapter,
        percent: book.progress,
        title: book.lastChapterTitle || undefined,
      }
      : {
        cfi: book.lastCfi,
        index: book.currentChapter,
        percent: book.progress,
        title: book.lastChapterTitle || location?.title || undefined,
      };
    Promise.resolve()
      .then(() => getVaultProgressFacade())
      .then(({ saveVaultProgress }) => reportVaultCommit(() => saveVaultProgress(globalThis.readnestDesktop?.vault, book, position)))
      .catch((error) => {
        logger.warn?.('[reader-actions] 桌面进度提交失败', book.recordId, error);
      });
  }
  /** 桌面态冲刷 Main 进度合并缓冲；失败按错误边界留告警且不伪装成功。 */
  async function flushDesktopProgress() {
    if (!usesDesktopVault()) return false;
    try {
      const { flushVaultProgress } = await getVaultProgressFacade();
      await reportVaultCommit(() => flushVaultProgress(globalThis.readnestDesktop?.vault));
      return true;
    } catch (error) {
      logger.warn?.('[reader-actions] 桌面进度冲刷失败', error);
      return false;
    }
  }
  /**
   * 桌面态把读完标记写入金库（置真/取消同一入口）。
   * 非桌面或缺记录身份时返回 false 且不加载门面；写入失败原样抛给调用方，
   * 由 `markBookAsFinished` / `markBookAsUnfinished` 的回滚分支保持内存与金库一致。
   */
  async function commitDesktopFinished(book, isFinished) {
    if (!usesDesktopVault()) return false;
    if (typeof book?.recordId !== 'string' || !book.recordId
      || typeof book?.versionId !== 'string' || !book.versionId) return false;
    const { setVaultFinished } = await getVaultFinishedFacade();
    await reportVaultCommit(() => setVaultFinished(globalThis.readnestDesktop?.vault, book, isFinished));
    return true;
  }
  const isRestoringBackup = typeof persistence.isRestoringBackup === 'function'
    ? persistence.isRestoringBackup
    : () => false;
  const buildLayoutConfig = typeof persistence.buildLayoutConfig === 'function'
    ? persistence.buildLayoutConfig
    : DEFAULT_LAYOUT_CONFIG;

  const themes = config.themes || null;
  const now = typeof config.now === 'function' ? config.now : () => 0;
  const logger = config.logger || { error: noop, warn: noop };
  const safeAsync = typeof options.safe === 'function' ? options.safe : fn => fn;

  let closingPromise = null;
  let openedContent = null;
  const readerContentFields = ['file', 'readerFile', 'readerFileName', 'chapters', 'toc', 'sectionCount', 'coverImage'];
  let finishing = false;

  function buildThemeConfig() {
    return {
      themeId: state.readerTheme,
      fontSize: state.fontSize,
      fontFamily: resolveFontStack(state.fontFamily),
      lineHeight: state.lineHeight,
      paragraphSpacing: 0.8,
    };
  }

  function applyReaderTheme() {
    const adapter = getAdapter();
    if (!adapter) return false;
    try {
      lifecycleManager.applyTheme(buildThemeConfig());
      adapter.setLayout?.(buildLayoutConfig(state.maxColumnCount));
      getToolbar()?.updateTheme?.(state.readerTheme);
      return true;
    } catch (error) {
      logger.error?.('[reader-actions] 应用主题失败', error);
      return false;
    }
  }

  function handleLayoutChange() {
    if (!isRestoringBackup()) persistLayout();
    applyReaderTheme();
  }

  function adjustFontSize(delta) {
    const current = clampFontSize(state.fontSize);
    const step = Number(delta);
    state.fontSize = clampFontSize(current + (Number.isFinite(step) ? step : 0));
    handleLayoutChange();
    return state.fontSize;
  }

  function setReaderTheme(themeId) {
    const id = String(themeId || '').trim();
    if (!id || (themes && !themes[id])) return false;
    state.readerTheme = id;
    handleLayoutChange();
    return true;
  }

  function toggleColumnLayout(mode) {
    const count = normalizeColumnCount(mode);
    state.maxColumnCount = count;
    handleLayoutChange();
    return count;
  }

  /**
   * 切换正文字体：校验入参后写入响应式状态，并立即触发排版重绘与配置持久化。
   * @param {Event|string|null|undefined} input
   * @returns {boolean} 入参合法并完成切换时为 true。
   */
  function selectTypographyFont(input) {
    const fontId = resolveTypographyFontId(input);
    if (!fontId) return false;
    state.fontFamily = fontId;
    handleLayoutChange();
    return true;
  }

  /** Mirror relocation into progress, active TOC and deferred persistence. */
  function handleRelocate(location) {
    const book = state.currentBook;
    if (!book || !location) return false;
    getToolbar()?.hideWordCard?.('relocate');
    // 目录跟随：把引擎原生索引空间（section 序号 / 物理页码）换算为展平目录条目索引。
    // 命中失败保持 null 以清除高亮，禁止用错误索引空间的序号制造假高亮。
    const tocIndex = isPdf(book)
      ? resolveTocIndexByPage(pdfTocIntervals, Number(location.pageNumber))
      : resolveFoliateTocIndex(state.toc, location);
    state.activeTocIndex = Number.isInteger(tocIndex) && tocIndex >= 0 ? tocIndex : null;
    layoutController?.syncActiveToc?.(state.activeTocIndex, getLeftPane());

    if (isPdf(book)) {
      if (location.pageNumber === book.lastPage && book.progressUpdatedAt) return false;
      book.lastPage = location.pageNumber;
      book.currentChapter = Math.max(0, Number(location.pageNumber) - 1);
      book.currentChapterTrusted = true;
      book.lastChapterTitle = `第 ${location.pageNumber} 页`;
    } else {
      if (!location.cfi || location.cfi === book.lastCfi) return false;
      book.lastCfi = location.cfi;
      book.currentChapter = Math.max(0, Number(location.index) || 0);
      book.currentChapterTrusted = true;
      if (location.title) book.lastChapterTitle = location.title;
    }

    const timestamp = Number(now());
    book.progress = normalizePercent(Number(location.percent) || 0);
    if (book.readingStatus !== 'finished') book.readingStatus = 'reading';
    book.lastReadAt = timestamp;
    book.progressUpdatedAt = timestamp;
    book.updatedAt = timestamp;
    // 桌面进度由金库确认，阅读展示缓存走轻量字段保存。
    submitDesktopProgress(book, location);
    scheduleSave(book);
    scheduleSync();
    return true;
  }

  async function jumpToChapter(chapterIndex) {
    const book = state.currentBook;
    const adapter = getAdapter();
    if (!book || !adapter) return false;
    const requested = Math.floor(Number(chapterIndex));
    if (!Number.isFinite(requested)) return false;
    const sectionCount = Math.max(0, Number(book.sectionCount) || 0);
    const index = sectionCount > 0
      ? Math.min(sectionCount - 1, Math.max(0, requested))
      : Math.max(0, requested);

    if (isPdf(book)) await lifecycleManager.goTo({ page: index + 1 });
    else await lifecycleManager.goTo({ chapterIndex: index });
    return true;
  }

  async function goToc(item) {
    const book = state.currentBook;
    if (!book || !getAdapter() || !item) return false;
    let moved = false;
    if (isPdf(book)) {
      if (!item.pageNumber) return false;
      await lifecycleManager.goTo({ page: Number(item.pageNumber) });
      moved = true;
    } else {
      if (!item.href) return false;
      await lifecycleManager.goTo({ href: item.href });
      moved = true;
    }
    if (moved) onTocNavigated();
    return moved;
  }

  async function nextChapter() {
    const book = state.currentBook;
    if (!book) return false;
    const current = resolveCurrentChapter(book, getAdapter());
    const total = resolveChapterTotal(book, state.toc);
    if (total > 0 && current >= total - 1) return false;
    return jumpToChapter(current + 1);
  }

  async function prevChapter() {
    const book = state.currentBook;
    if (!book) return false;
    const current = resolveCurrentChapter(book, getAdapter());
    if (current <= 0) return false;
    return jumpToChapter(current - 1);
  }

  async function handleProgressChange(percentage) {
    const book = state.currentBook;
    const adapter = getAdapter();
    if (!book || !adapter) return false;
    const percent = normalizePercent(percentage);

    if (isPdf(book)) {
      const location = adapter.getCurrentLocation?.();
      const numPages = Math.max(0, Number(location?.numPages) || 0);
      if (!numPages) return false;
      const page = Math.min(
        numPages,
        Math.max(1, Math.ceil((percent / 100) * numPages)),
      );
      await lifecycleManager.goTo({ page });
      return true;
    }

    const sectionCount = Math.max(0, Number(book.sectionCount) || Number(state.toc?.length) || 0);
    if (!sectionCount) return false;
    const chapterIndex = percent >= 100
      ? sectionCount - 1
      : Math.min(sectionCount - 1, Math.floor((percent / 100) * sectionCount));
    return jumpToChapter(chapterIndex);
  }

  async function closeReader() {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      flushHighlights();
      if (getAdapter()) await exitFullscreen();
      sessionController.stopReadingSession?.();
      await lifecycleManager.destroyCurrentEngine();
      getToolbar()?.destroy?.();
      getResizer()?.destroy?.();
      setToolbar(null);
      setResizer(null);
      setAdapter(null);
      onBeforeClose();
      flushAIPersistence();

      const book = state.currentBook;
      await flushDesktopProgress();
      if (book) {
        const contentChanged = openedContent?.book === book && (!openedContent.cacheSeeded
          || readerContentFields.some(key => openedContent.fields[key] !== book[key]));
        await Promise.resolve(!contentChanged ? scheduleSave(book, { flush: true }) : saveBookNow(book)).catch((error) => {
          logger.warn?.('[reader-actions] 关书保存失败', error);
          showToast(`保存失败：${error?.message || error}`, 4500);
        });
      }
      openedContent = null;
      state.currentBook = null;
      state.toc = [];
      pdfTocIntervals = [];
      state.activeTocIndex = null;
      state.readSessionFinished = false;
      state.view = 'shelf';
      state.loadingReader = false;
      clearDeepLink();
      scheduleSync();
      await nextTick();
      await onReaderClose();
      return true;
    })();
    try {
      return await closingPromise;
    } finally {
      closingPromise = null;
    }
  }

  async function openBook(book, jump = {}) {
    if (state.loadingReader) return false;
    state.loadingReader = true;
    try {
      let cacheSeeded = true;
      if (!book?.file) {
        const hydrated = await hydrateDesktopBook(book);
        if (!hydrated) {
          showToast('该书为同步占位，请导入同一文件以激活（指纹一致即可自动关联）');
          return false;
        }
        book = hydrated;
        try {
          await saveBookNow(book);
        } catch (error) {
          cacheSeeded = false;
          logger.warn?.('[reader-actions] 书源缓存写入失败', error);
          showToast(`保存失败：${error?.message || error}`, 4500);
        }
      }
      await hydrateDesktopNotes(book);
      onBeforeOpen(book);
      if (state.view === 'reader') await closeReader();
      setAdapter(null);

      state.currentBook = book;
      openedContent = {
        book: state.currentBook,
        fields: Object.fromEntries(readerContentFields.map(key => [key, state.currentBook[key]])),
        cacheSeeded,
      };
      state.readSessionSeconds = 0;
      state.readSessionFinished = false;
      state.view = 'reader';
      state.loadingReader = true;
      state.dict.result = null;
      state.dictViewMode = config.dictDefinitionMode || state.dictViewMode;
      await nextTick();

      try {
        const note = jump.noteId ? resolveNote(book, jump.noteId) : null;
        const result = await lifecycleManager.loadBook(getReaderHost(), book, {
          note,
          chapterIndex: Number.isInteger(jump.chapter) ? jump.chapter : undefined,
        });
        setAdapter(result.adapter, result.route);
        if (usesDesktopVault() && book.recordId) {
          try {
            await reportVaultOpen(async () => {
              const { confirmVaultOpen } = await loadVaultOpenFacade();
              return confirmVaultOpen(book);
            });
          } catch (error) {
            logger.warn?.('[reader-actions] 桌面确认打开失败', book.recordId, error);
          }
        }
        state.toc = resolveOpenToc(book, result.meta?.toc, flattenToc, {
          allowFallback: Boolean(globalThis.readnestDesktop),
        });      rebuildTocFollowIndex(book, result.meta);
        applyReaderTheme();
        refreshHighlights();

        const toolbar = createToolbar();
        setToolbar(toolbar);
        toolbar?.updateTheme?.(state.readerTheme);
        const resizer = createResizer(result.adapter);
        setResizer(resizer);
        resizer?.init?.();
        const sizes = resizer?.getSizes?.();
        if (sizes) {
          state.collapsed.left = Boolean(sizes.isLeftCollapsed);
          state.collapsed.right = Boolean(sizes.isRightCollapsed);
        }

        const alreadyFinished = book.isFinished === true || book.readingStatus === 'finished';
        book.isFinished = alreadyFinished;
        book.readingStatus = alreadyFinished ? 'finished' : 'reading';
        book.lastReadAt = Number(now());
        book.updatedAt = book.lastReadAt;
        scheduleSave(book);
        await lifecycleManager.setFinished(false);
        sessionController.startReadingSession();
        if (result.pageFallback) {
          const { savedPage, restoredPage } = result.pageFallback;
          showToast(`保存的第 ${savedPage} 页已超出当前 PDF 页数，已恢复到末页（第 ${restoredPage} 页）。`, 4500);
        }
        return true;
      } catch (error) {
        await closeReader().catch(() => {});
        throw error;
      }
    } finally {
      state.loadingReader = false;
    }
  }

  async function markBookAsFinished(book = state.currentBook) {
    if (!book) return false;
    if (finishing) return false;
    finishing = true;
    const previousSessionFinished = state.readSessionFinished;
    const hadFinishHistory = Object.prototype.hasOwnProperty.call(book, 'finishHistory');
    const previous = {
      readCount: book.readCount,
      isFinished: book.isFinished,
      readingStatus: book.readingStatus,
      progress: book.progress,
      finishedAt: book.finishedAt,
      progressUpdatedAt: book.progressUpdatedAt,
      updatedAt: book.updatedAt,
      finishHistory: book.finishHistory,
    };

    try {
      sessionController.flushReadingSessionTime();
      const finishedAt = Number(now());
      const snapshot = {
        finishedAt,
        readMinutes: Math.max(0, Number(book.readMinutes) || 0),
        notesCount: countNotes(book),
      };
      book.readCount = Math.max(0, Number(book.readCount) || 0) + 1;
      book.isFinished = true;
      book.readingStatus = 'finished';
      book.progress = 100;
      book.finishedAt = finishedAt;
      book.progressUpdatedAt = finishedAt;
      book.updatedAt = finishedAt;
      book.finishHistory = Array.isArray(book.finishHistory)
        ? [...book.finishHistory, snapshot]
        : [snapshot];

      const persisted = deepToRaw(book);
      await saveBookNow(persisted);
      // 桌面态读完以金库为唯一真源：门面失败直接进入下方回滚，内存不会被置成「假读完」。
      await commitDesktopFinished(book, true);
      await lifecycleManager.setFinished(true);
      state.readSessionFinished = true;
      showToast(`🏆 《${book.title || '这本书'}》阅读记录已结算`);
      scheduleSync();
      return true;
    } catch (error) {
      Object.assign(book, previous);
      if (hadFinishHistory) book.finishHistory = previous.finishHistory;
      else delete book.finishHistory;
      state.readSessionFinished = previousSessionFinished;
      throw error;
    } finally {
      finishing = false;
    }
  }

  /**
   * 取消读完：清空完成态并同步金库（`SET_FINISHED isFinished=false` → finishedAt=null）。
   * 不新增 UI 入口，供既有书架/阅读器状态入口复用；失败回滚内存字段，网页态只落整书保存。
   *
   * @param {Object} [book] 目标书籍，缺省当前阅读书。
   * @returns {Promise<boolean>} 是否完成取消。
   */
  async function markBookAsUnfinished(book = state.currentBook) {
    if (!book) return false;
    const previous = {
      isFinished: book.isFinished,
      readingStatus: book.readingStatus,
      finishedAt: book.finishedAt,
      updatedAt: book.updatedAt,
    };
    try {
      book.isFinished = false;
      // 只把已读完的记录降回在读；imported/unread 等原状态不得被取消动作抬成 reading。
      if (book.readingStatus === 'finished') book.readingStatus = 'reading';
      book.finishedAt = null;
      book.updatedAt = Number(now());
      await saveBookNow(deepToRaw(book));
      await commitDesktopFinished(book, false);
      await lifecycleManager.setFinished(false);
      state.readSessionFinished = false;
      scheduleSync();
      return true;
    } catch (error) {
      Object.assign(book, previous);
      throw error;
    }
  }

  async function finishCurrentBook() {
    if (state.readSessionFinished) return false;
    try {
      return await markBookAsFinished(state.currentBook);
    } catch (error) {
      logger.error?.('[reader-actions] 完读结算失败', error);
      showToast(`保存失败：${error?.message || error}`);
      return false;
    }
  }

  /** Flush the final partial heartbeat and stop the interval. */
  function cleanup() {
    sessionController.cleanup();
  }

  return {
    openBook: safeAsync(openBook),
    closeReader: safeAsync(closeReader),
    jumpToChapter,
    goToc,
    nextChapter,
    prevChapter,
    handleProgressChange,
    handleRelocate,
    adjustFontSize,
    setReaderTheme,
    toggleColumnLayout,
    selectTypographyFont,
    handleLayoutChange,
    applyReaderTheme,
    getThemeConfig: buildThemeConfig,
    markBookAsFinished,
    markBookAsUnfinished,
    /** @param {Function} reporter 确认打开的金库保存状态上报器。 */
    setVaultOpenCommitReporter(reporter) {
      reportVaultOpen = reporter;
    },
    finishCurrentBook,
    flushReadingSessionTime: sessionController.flushReadingSessionTime,
    cleanup,
  };
}

/** Pure in-memory coverage for action boundaries and persistence snapshots. */
export async function __testReaderActionsSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reader-actions] ${message}`);
  };
  const state = {
    view: 'shelf',
    loadingReader: false,
    currentBook: null,
    readerTheme: 'ivory',
    fontSize: 18,
    fontFamily: 'serif',
    lineHeight: 1.8,
    maxColumnCount: 1,
    readSessionSeconds: 0,
    readSessionFinished: false,
    toc: [],
    dict: { result: 'dirty' },
    dictViewMode: 'translation',
    collapsed: { left: false, right: false },
  };
  const calls = [];
  let adapter = null;
  let toolbar = null;
  let resizer = null;
  let persisted = null;
  let adapterSectionIndex = null;
  const fakeAdapter = {
    setLayout: layout => calls.push(['layout', layout]),
    getCurrentLocation: () => ({ numPages: 10 }),
    getCurrentSectionIndex: () => adapterSectionIndex,
  };
  const session = {
    started: 0,
    flushed: 0,
    cleaned: 0,
    startReadingSession() { this.started += 1; },
    flushReadingSessionTime() { this.flushed += 1; return 0.5; },
    stopReadingSession() { this.stopped = (this.stopped || 0) + 1; },
    cleanup() { this.cleaned += 1; },
  };
  const lifecycle = {
    goTo: async target => calls.push(['goTo', target]),
    loadBook: async () => ({
      adapter: fakeAdapter,
      route: { engineType: 'foliate' },
      meta: { toc: [{ label: 'One' }] },
    }),
    destroyCurrentEngine: async () => calls.push(['destroy']),
    applyTheme: theme => calls.push(['theme', theme]),
    setFinished: async value => calls.push(['finished', value]),
  };
  const actions = createReaderActions({
    state,
    lifecycleManager: lifecycle,
    sessionController: session,
    layoutController: { syncActiveToc: (...args) => calls.push(['toc', ...args]) },
    readerUi: {
      getAdapter: () => adapter,
      setAdapter: (next, route) => { adapter = next; if (route) calls.push(['route', route.engineType]); },
      getHost: () => ({ id: 'host' }),
      getLeftPane: () => ({ id: 'toc' }),
      getToolbar: () => toolbar,
      setToolbar: value => { toolbar = value; },
      getResizer: () => resizer,
      setResizer: value => { resizer = value; },
      createToolbar: () => ({ updateTheme: id => calls.push(['toolbar-theme', id]), destroy() {} }),
      createResizer: () => ({ init() {}, getSizes: () => ({ isLeftCollapsed: true, isRightCollapsed: false }), destroy() {} }),
    },
    bookTools: {
      isPdf: book => book?.engineType === 'pdf',
      resolveNote: (book, id) => book.notes.find(note => note.id === id),
      flattenToc: toc => toc,
      refreshHighlights: () => calls.push(['highlights']),
      resolveFontStack: () => 'Georgia, serif',
    },
    callbacks: {
      nextTick: async () => {},
      showToast: message => calls.push(['toast', message]),
      clearDeepLink: () => calls.push(['deeplink']),
      onReaderClose: () => calls.push(['closed']),
      onBeforeClose: () => calls.push(['before-close']),
      exitFullscreen: async () => calls.push(['fullscreen-exit']),
      flushAIPersistence: () => calls.push(['ai-flush']),
    },
    persistence: {
      scheduleSave: book => calls.push(['save-later', book.id]),
      scheduleSync: () => calls.push(['sync']),
      saveBookNow: book => { persisted = book; calls.push(['save-now', book.id]); },
      persistLayout: () => calls.push(['persist-layout']),
      isRestoringBackup: () => false,
      buildLayoutConfig: count => ({ flow: count === 2 ? 'paginated' : 'scrolled', maxColumnCount: count }),
    },
    config: {
      themes: { ivory: {}, charcoal: {} },
      engineTypes: { PDF: 'pdf' },
      now: () => 1_700_000_000_123,
      dictDefinitionMode: 'definition',
      logger: { error() {} },
    },
  });

  assert(actions.adjustFontSize(-99) === 12, 'font size should clamp to 12');
  assert(actions.adjustFontSize(99) === 48, 'font size should clamp to 48');
  assert(actions.setReaderTheme('charcoal') && state.readerTheme === 'charcoal', 'known theme should apply');
  assert(!actions.setReaderTheme('missing') && state.readerTheme === 'charcoal', 'unknown theme should be rejected');
  assert(actions.toggleColumnLayout('double') === 2 && state.maxColumnCount === 2, 'double column mode should apply');

  // 字体切换：字符串与原生 change 事件均应写入状态，并联动重绘 + 持久化。
  adapter = fakeAdapter;
  const beforeFontPersist = calls.filter(call => call[0] === 'persist-layout').length;
  assert(actions.selectTypographyFont('lxgw-wenkai') === true, '合法字体 ID 应触发切换');
  assert(state.fontFamily === 'lxgw-wenkai', '字体切换应写入响应式状态');
  assert(calls.filter(call => call[0] === 'persist-layout').length === beforeFontPersist + 1,
    '字体切换应持久化排版配置');
  assert(calls.some(call => call[0] === 'theme' && call[1]?.fontFamily === 'Georgia, serif'),
    '字体切换应通知阅读引擎重绘');
  assert(actions.selectTypographyFont({ target: { value: 'source-han-sans' } }) === true
    && state.fontFamily === 'source-han-sans', '原生 change 事件应可解析字体 ID');
  adapter = null;
  const invalidFontState = state.fontFamily;
  const beforeInvalidFontCalls = calls.length;
  for (const bad of [null, undefined, '', '   ', 42, {}, { target: { value: '' } }, { target: { value: null } }]) {
    assert(actions.selectTypographyFont(bad) === false, '非法字体入参应被熔断');
  }
  assert(state.fontFamily === invalidFontState && calls.length === beforeInvalidFontCalls,
    '非法字体入参不得改写状态或触发重绘');

  const book = new Proxy({
    id: 'book-1',
    title: 'Test Book',
    file: { name: 'book.epub' },
    engineType: 'foliate',
    sectionCount: 5,
    currentChapter: 0,
    readMinutes: 3,
    readCount: 1,
    notes: [{ id: 'n1' }, { id: 'n2', isDeleted: true }],
    finishHistory: [],
  }, {});
  state.currentBook = book;
  adapter = fakeAdapter;
  assert(actions.handleRelocate({ cfi: 'epubcfi(/6/2)', index: 2, title: 'Two', percent: 42.55 }), 'relocate should update progress');
  assert(book.progress === 42.6 && book.currentChapter === 2, 'relocate should retain normalized progress and chapter');
  assert(calls.some(call => call[0] === 'sync'), 'relocate should schedule cloud sync');
  assert(await actions.jumpToChapter(-4), 'negative chapter should clamp and still navigate');
  assert(calls.at(-1)[1].chapterIndex === 0, 'chapter lower boundary should clamp to zero');
  assert(await actions.jumpToChapter(99), 'upper chapter should clamp and navigate');
  assert(calls.at(-1)[1].chapterIndex === 4, 'chapter upper boundary should clamp to last section');
  assert(await actions.handleProgressChange(100), 'progress drag should navigate');
  assert(calls.at(-1)[1].chapterIndex === 4, '100 percent should select the last section');

  book.currentChapter = 4;
  const beforeTailNext = calls.length;
  assert(!(await actions.nextChapter()), '末章 nextChapter 必须返回 false');
  assert(calls.length === beforeTailNext, '末章 nextChapter 不得调用底层 goTo');
  assert(await actions.prevChapter(), '末章按上一章应平滑回退');
  assert(calls.at(-1)[1].chapterIndex === 3, '末章 prevChapter 应进入倒数第二章');
  book.currentChapter = 0;
  const beforeHeadPrev = calls.length;
  assert(!(await actions.prevChapter()), '首章 prevChapter 必须返回 false');
  assert(calls.length === beforeHeadPrev, '首章 prevChapter 不得调用底层 goTo');
  assert(await actions.nextChapter(), '首章 nextChapter 应正常前进');
  assert(calls.at(-1)[1].chapterIndex === 1, '首章 nextChapter 应进入第二章');

  book.currentChapter = 0;
  adapterSectionIndex = 4;
  const beforeRapidTail = calls.length;
  assert(!(await actions.nextChapter()), 'renderer 已到末章时，滞后 state 不得放行越界');
  assert(calls.length === beforeRapidTail, 'renderer 末章边界拦截不得调用底层 goTo');
  assert(await actions.prevChapter(), 'renderer 末章时 [ 应回退');
  assert(calls.at(-1)[1].chapterIndex === 3, 'renderer 末章回退目标应为倒数第二章');
  adapterSectionIndex = null;

  await actions.markBookAsFinished(book);
  assert(book.readCount === 2 && book.finishHistory.length === 1, 'finish should increment count and snapshot history');
  assert(book.finishHistory[0].finishedAt === 1_700_000_000_123, 'finish timestamp should be numeric milliseconds');
  assert(book.finishHistory[0].notesCount === 1, 'deleted notes should be excluded');
  assert(persisted && persisted !== book && persisted.title === 'Test Book', 'persistence should receive a deep raw snapshot');
  assert(state.readSessionFinished === true, 'session completion should be flagged explicitly');
  await actions.markBookAsFinished(book);
  assert(book.readCount === 3 && book.finishHistory.length === 2, 'explicit repeat completion should be recorded');
  assert(!(await actions.finishCurrentBook()), 'the UI completion entry should settle only once per session');
  assert(book.readCount === 3, 'duplicate finish events must not increment the count');

  state.view = 'shelf';
  book.isFinished = false;
  book.readingStatus = 'reading';
  book.currentChapter = 0;
  const opened = await actions.openBook(book, { chapter: 2 });
  assert(opened && state.view === 'reader', 'open should activate reader view');
  assert(book.lastReadAt === 1_700_000_000_123, 'open should stamp numeric lastReadAt');
  assert(adapter === fakeAdapter && session.started === 1, 'open should mount adapter and start heartbeat');
  assert(state.toc.length === 1 && state.collapsed.left === true, 'open should publish TOC and pane state');

  await actions.closeReader();
  assert(state.view === 'shelf' && state.currentBook === null, 'close should return to shelf');
  assert(session.stopped === 1, 'close should stop the session without disposing it');
  assert(calls.some(call => call[0] === 'destroy'), 'close should destroy the engine');
  assert(calls.some(call => call[0] === 'closed'), 'close should invoke the reader-close hook');
  actions.cleanup();
  assert(session.cleaned >= 1, 'cleanup should stop and flush the heartbeat');

  // ── 目录跟随：双引擎 relocate 载荷必须换算为展平目录条目索引写入状态机 ──
  const tocCalls = [];
  let tocAdapter = null;
  let tocNavigated = 0;
  const tocState = {
    view: 'shelf', loadingReader: false, currentBook: null, readerTheme: 'ivory',
    fontSize: 18, fontFamily: 'serif', lineHeight: 1.8, maxColumnCount: 1,
    readSessionSeconds: 0, readSessionFinished: false, toc: [], activeTocIndex: null,
    dict: { result: null }, dictViewMode: 'definition', collapsed: { left: false, right: false },
  };
  const pdfBook = {
    id: 'book-pdf', title: 'PDF Book', file: { name: 'book.pdf' }, engineType: 'pdf',
    readMinutes: 0, readCount: 0, notes: [], finishHistory: [],
  };
  const foliateBook = {
    id: 'book-epub', title: 'EPUB Book', file: { name: 'book.epub' }, engineType: 'foliate',
    sectionCount: 8, readMinutes: 0, readCount: 0, notes: [], finishHistory: [],
  };
  const tocActions = createReaderActions({
    state: tocState,
    lifecycleManager: {
      goTo: async target => tocCalls.push(['goTo', target]),
      loadBook: async (_host, target) => (target?.engineType === 'pdf'
        ? {
          adapter: { getCurrentLocation: () => ({ numPages: 10 }) },
          route: { engineType: 'pdf' },
          meta: { toc: [{ label: '封面', pageNumber: null }, { label: '第一章', pageNumber: 3 }, { label: '第二章', pageNumber: 6 }], numPages: 10 },
        }
        : {
          adapter: { getCurrentSectionIndex: () => 5 },
          route: { engineType: 'foliate' },
          meta: { toc: [{ label: '第一章', href: 'ch1.xhtml' }, { label: '第二章', href: 'ch2.xhtml' }] },
        }),
      destroyCurrentEngine: async () => tocCalls.push(['destroy']),
      applyTheme: () => {},
      setFinished: async () => {},
    },
    sessionController: {
      startReadingSession() {}, stopReadingSession() {},
      flushReadingSessionTime() { return 0; }, cleanup() {},
    },
    layoutController: { syncActiveToc: (...args) => tocCalls.push(['toc', ...args]) },
    readerUi: {
      getAdapter: () => tocAdapter,
      setAdapter: adapter => { tocAdapter = adapter; },
      getHost: () => null,
      getLeftPane: () => ({ id: 'pane' }),
      createToolbar: () => ({ updateTheme() {}, destroy() {} }),
      createResizer: () => ({ init() {}, getSizes: () => ({}), destroy() {} }),
    },
    bookTools: {
      isPdf: b => b?.engineType === 'pdf',
      flattenToc: toc => toc,
      refreshHighlights: () => {},
    },
    callbacks: {
      nextTick: async () => {}, showToast: () => {}, clearDeepLink: () => {},
      onReaderClose: () => {}, onBeforeOpen: () => {}, onBeforeClose: () => {},
      onTocNavigated: () => { tocNavigated += 1; },
      exitFullscreen: async () => {}, flushAIPersistence: () => {},
    },
    persistence: {
      scheduleSave: () => {}, scheduleSync: () => {}, saveBookNow: async () => {},
      isRestoringBackup: () => false,
    },
    config: { themes: { ivory: {} }, engineTypes: { PDF: 'pdf' }, now: () => 1_700_000_000_123 },
  });

  assert(await tocActions.openBook(pdfBook), 'PDF 开书应成功');
  assert(tocState.toc.length === 3 && tocState.activeTocIndex === null,
    'PDF 开书后目录就绪且不得预高亮');
  assert(tocActions.handleRelocate({ pageNumber: 4, numPages: 10, percent: 40 }) === true,
    'PDF 页码 relocate 应被接受');
  assert(tocState.activeTocIndex === 1 && tocCalls.at(-1)[1] === 1,
    '页码 4 应命中「第一章」区间（起点 3）并回写展平索引 1');
  assert(tocActions.handleRelocate({ pageNumber: 8, numPages: 10, percent: 80 }), '页码 8 应被接受');
  assert(tocState.activeTocIndex === 2, '页码 8 应命中「第二章」区间');
  assert(tocActions.handleRelocate({ pageNumber: 2, numPages: 10, percent: 20 }), '页码 2 应被接受');
  assert(tocState.activeTocIndex === null,
    '首个大纲起点之前的页码必须清除高亮，禁止沿用错误索引');
  assert(tocActions.handleRelocate({ pageNumber: 8, numPages: 10, percent: 80 }), '回滚页码应被接受');
  assert(tocState.activeTocIndex === 2, '页码回滚后应重新命中「第二章」');
  await tocActions.closeReader();
  assert(tocState.activeTocIndex === null && tocState.toc.length === 0,
    '关书必须清除高亮状态与目录');

  assert(await tocActions.openBook(foliateBook), 'EPUB 开书应成功');
  assert(await tocActions.goToc({ href: 'ch2.xhtml' }) && tocNavigated === 1,
    'TOC 跳转成功后必须触发移动抽屉关闭回调');
  assert(!(await tocActions.goToc({})) && tocNavigated === 1,
    'TOC 跳转失败不得误触发抽屉关闭回调');
  assert(tocActions.handleRelocate({
    cfi: 'epubcfi(/6/4)', index: 5, title: '第二章', tocHref: 'ch2.xhtml', percent: 50,
  }) === true, 'EPUB relocate 应被接受');
  assert(tocState.activeTocIndex === 1 && tocCalls.at(-1)[1] === 1,
    'section 索引 5 不得直写目录，必须经 tocHref+label 换算为展平索引 1');
  assert(tocActions.handleRelocate({
    cfi: 'epubcfi(/6/6)', index: 6, title: '未知章节', tocHref: 'missing.xhtml', percent: 60,
  }), '失配 relocate 应被接受');
  assert(tocState.activeTocIndex === null, 'href 与 label 双失配必须清除高亮');
  await tocActions.closeReader();
  tocActions.cleanup();

  return true;
}
