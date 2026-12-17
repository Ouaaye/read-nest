/**
 * @module core/reader-lifecycle-manager
 * @description Foliate/PDF 双引擎生命周期门面。
 *
 * 本模块只托管阅读引擎实例、事件桥接、定位跳转与阅读心跳；书籍状态和
 * UI 持久化仍由调用方处理，避免把 Vue 响应式对象带入内核生命周期。
 */

import { FoliateAdapter } from './foliate-adapter.js';
import { PdfAdapter } from './pdf-adapter.js';
import {
  ENGINE_TYPES,
  getEngineTypeByExtension,
} from './engine-router.js';
import { parseBookFile, sanitizeEpubBook, sha256BookBlob } from './file-importer.js';

const DEFAULT_PROGRESS_DEBOUNCE_MS = 80;
const DEFAULT_READ_TICK_MS = 1000;
const DEFAULT_READ_SETTLE_SECONDS = 30;
const DEFAULT_RESIZE_DEBOUNCE_MS = 120;

function createManagerError(code, message, cause) {
  const error = new Error(message);
  error.name = 'ReaderLifecycleError';
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

function safeCall(callback, ...args) {
  if (typeof callback !== 'function') return;
  try {
    const result = callback(...args);
    if (result && typeof result.catch === 'function') {
      result.catch((error) => console.error('[reader-lifecycle] callback failed', error));
    }
  } catch (error) {
    console.error('[reader-lifecycle] callback failed', error);
  }
}

function normalizePercent(location, engineType) {
  let percent = Number(location?.percent);

  if (!Number.isFinite(percent)) {
    const current = Number(location?.pageNumber ?? location?.index);
    const total = Number(location?.numPages ?? location?.sectionCount);
    percent = Number.isFinite(current) && Number.isFinite(total) && total > 0
      ? (current / total) * 100
      : 0;
  }

  // Both existing adapters expose 0-100 percentages. This guard also accepts
  // a 0-1 fraction from test doubles and future adapter revisions.
  if (engineType === ENGINE_TYPES.FOLIATE && percent > 0 && percent <= 1) {
    percent *= 100;
  }

  return Math.round(Math.max(0, Math.min(100, percent)) * 10) / 10;
}

function resolveEngineRoute(book) {
  if (book?.engineType === ENGINE_TYPES.PDF || book?.engineType === ENGINE_TYPES.FOLIATE) {
    return Object.freeze({
      engineType: book.engineType,
      format: String(book.format || book.engineType).toLowerCase(),
    });
  }

  const candidateNames = [
    book?.readerFileName,
    book?.fileName,
    book?.file?.name,
  ].filter((name) => typeof name === 'string');

  for (const name of candidateNames) {
    const route = getEngineTypeByExtension(name);
    if (route) return Object.freeze({ engineType: route.engineType, format: route.format });
  }

  const format = typeof book?.format === 'string' ? book.format.toLowerCase() : '';
  const extensionRoute = getEngineTypeByExtension(`book.${format}`);
  if (extensionRoute) {
    return Object.freeze({
      engineType: extensionRoute.engineType,
      format: extensionRoute.format,
    });
  }

  throw createManagerError(
    'UNSUPPORTED_ENGINE',
    '无法判定阅读引擎，请提供有效的书籍格式或文件名。',
  );
}

function assertMountHost(mountHost) {
  if (!mountHost || (mountHost.nodeType !== undefined && mountHost.nodeType !== 1)) {
    throw createManagerError('INVALID_MOUNT_HOST', '阅读引擎需要有效的 DOM 挂载节点。');
  }
}

/**
 * @param {Object} [options]
 * @param {() => string} [options.getThemeId]
 * @param {() => Object} [options.getThemeConfig]
 * @param {number} [options.destroyTimeoutMs=3000] 引擎销毁等待上限；非法值回退默认值
 * @param {(location: Object) => void} [options.onRelocate]
 * @param {(chapterIndex: number, chapterTitle: string) => void} [options.onChapterChange]
 * @param {(progressData: Object) => void} [options.onProgress]
 * @param {(selectionData: Object) => void} [options.onTextSelected]
 * @param {(highlightData: Object) => void} [options.onHighlightClick]
 * @param {(payload: {doc: Document, index: number}) => void} [options.onSectionLoad] 流式章节文档加载完成
 * @param {() => void} [options.onEngineDestroy] 引擎销毁前清理外围控制器
 * @param {() => void} [options.onFinishBook]
 * @param {(seconds: number) => void} [options.onReadingTick]
 * @param {(seconds: number) => void} [options.onReadingSettle]
 * @param {(event: KeyboardEvent) => boolean} [options.onReaderKeydown] 章节 iframe 键盘桥接
 * @param {(err: Error) => void} [options.onError]
 */
export function createReaderLifecycleManager(options = {}) {
  const createFoliate = options.createFoliateAdapter
    || ((container, extra = {}) => new FoliateAdapter(container, extra));
  const createPdf = options.createPdfAdapter
    || ((container, config) => new PdfAdapter(container, config));
  const setIntervalFn = options.setInterval || globalThis.setInterval.bind(globalThis);
  const clearIntervalFn = options.clearInterval || globalThis.clearInterval.bind(globalThis);
  const setTimeoutFn = options.setTimeout || globalThis.setTimeout.bind(globalThis);
  const clearTimeoutFn = options.clearTimeout || globalThis.clearTimeout.bind(globalThis);
  const readTickMs = Math.max(1, Number(options.readTickMs) || DEFAULT_READ_TICK_MS);
  const settleSeconds = Math.max(1, Number(options.settleSeconds) || DEFAULT_READ_SETTLE_SECONDS);
  const progressDebounceMs = Math.max(
    0,
    Number.isFinite(options.progressDebounceMs)
      ? options.progressDebounceMs
      : DEFAULT_PROGRESS_DEBOUNCE_MS,
  );
  const resizeDebounceMs = Math.max(
    0,
    Number.isFinite(options.resizeDebounceMs)
      ? options.resizeDebounceMs
      : DEFAULT_RESIZE_DEBOUNCE_MS,
  );
  const destroyTimeoutMs = Number.isFinite(options.destroyTimeoutMs)
    && options.destroyTimeoutMs >= 0
    ? options.destroyTimeoutMs
    : 3000;
  const getVisibilityState = typeof options.getVisibilityState === 'function'
    ? options.getVisibilityState
    : () => options.visibilityState
      || globalThis.document?.visibilityState
      || 'visible';

  let activeAdapter = null;
  let activeBook = null;
  let activeRoute = null;
  let boundHandlers = [];
  let heartbeatTimer = null;
  let heartbeatSeconds = 0;
  let progressTimer = null;
  let resizeTimer = null;
  let resizeResolve = null;
  let generation = 0;
  let loadRequestSequence = 0;
  let destroyPromise = null;
  let lastChapterKey = '';
  let pendingProgressLocation = null;

  function reportError(error) {
    safeCall(options.onError, error);
  }

  function getThemeConfig() {
    try {
      if (typeof options.getThemeConfig === 'function') return options.getThemeConfig();
    } catch (error) {
      reportError(error);
    }
    return { themeId: options.getThemeId?.() || 'ivory' };
  }

  function getPercent(location) {
    return normalizePercent(location, activeRoute?.engineType);
  }

  function notifyProgress(location) {
    const payload = {
      ...location,
      percent: getPercent(location),
      engineType: activeRoute?.engineType || '',
    };
    safeCall(options.onRelocate, payload);
    safeCall(options.onProgress, payload);
  }

  function scheduleProgress(location) {
    clearTimeoutFn(progressTimer);
    pendingProgressLocation = location;
    const scheduledGeneration = generation;
    progressTimer = setTimeoutFn(() => {
      progressTimer = null;
      if (scheduledGeneration !== generation || !activeAdapter) {
        pendingProgressLocation = null;
        return;
      }
      flushPendingProgress();
    }, progressDebounceMs);
  }

  function flushPendingProgress() {
    const location = pendingProgressLocation;
    pendingProgressLocation = null;
    if (progressTimer !== null) clearTimeoutFn(progressTimer);
    progressTimer = null;
    if (!activeAdapter || !location) return false;
    notifyProgress(location);
    return true;
  }

  function handleRelocate(location) {
    if (!activeAdapter || !location || typeof location !== 'object') return;

    const chapterIndex = activeRoute.engineType === ENGINE_TYPES.PDF
      ? Math.max(0, Number(location.pageNumber || 1) - 1)
      : Math.max(0, Number(location.index || 0));
    const chapterTitle = activeRoute.engineType === ENGINE_TYPES.PDF
      ? `第 ${Math.max(1, Number(location.pageNumber || 1))} 页`
      : String(location.title || '');
    const chapterKey = `${chapterIndex}:${chapterTitle}`;

    if (chapterKey !== lastChapterKey) {
      lastChapterKey = chapterKey;
      safeCall(options.onChapterChange, chapterIndex, chapterTitle);
    }

    scheduleProgress(location);
  }

  function bindAdapter(adapter) {
    const bind = (eventName, handler) => {
      adapter.on(eventName, handler);
      boundHandlers.push([eventName, handler]);
    };

    bind('relocate', handleRelocate);
    bind('select', (payload) => safeCall(options.onTextSelected, payload));
    bind('note-click', (payload) => safeCall(options.onHighlightClick, payload));
    if (activeRoute.engineType === ENGINE_TYPES.FOLIATE) {
      bind('load', (payload) => safeCall(options.onSectionLoad, payload));
      bind('finish-book', () => safeCall(options.onFinishBook));
    }
  }

  function unbindAdapter(adapter) {
    if (!adapter) {
      boundHandlers = [];
      return;
    }
    for (const [eventName, handler] of boundHandlers) {
      try {
        adapter.off?.(eventName, handler);
      } catch (error) {
        reportError(error);
      }
    }
    boundHandlers = [];
  }

  async function prepareSource(book, route) {
    let desktopEpubSource;
    if (book.format === 'epub' && book.recordId && book.versionId) {
      const readerCopy = book.readerCopy;
      desktopEpubSource = readerCopy && book.readerFile;
      if (!desktopEpubSource) {
        try {
          desktopEpubSource = await sanitizeEpubBook(book.file);
        } catch (error) {
          throw createManagerError('EPUB_SANITIZE_FAILED', '无法生成桌面 EPUB 的净化阅读副本。', error);
        }
      }
      if (readerCopy && await sha256BookBlob(desktopEpubSource) !== readerCopy.sha256) {
        throw createManagerError('EPUB_READER_COPY_MISMATCH', '桌面 EPUB 的净化阅读副本摘要不一致。');
      }
      book.readerFile = desktopEpubSource;
    }

    if (route.format === 'txt' && !book.readerFile) {
      const repaired = await parseBookFile(book.file, { fileName: book.fileName });
      book.chapters = repaired.chapters;
      // 仅当解析产出有效目录时才覆盖，防止空 toc 意外冲掉已有目录。
      if (Array.isArray(repaired.toc) && repaired.toc.length) book.toc = repaired.toc;
      if (repaired.readerFile) book.readerFile = repaired.readerFile;
      book.readerFileName = repaired.readerFileName || `${book.title || 'book'}.epub`;
    }

    // 多级降级保护：若 toc 缺失但 chapters 可用，从 chapters 派生一级备用目录。
    if ((!Array.isArray(book.toc) || !book.toc.length)
        && Array.isArray(book.chapters) && book.chapters.length) {
      book.toc = book.chapters.map((ch, i) => ({
        label: ch.title || `第 ${i + 1} 章`,
        href: ch.href || String(i),
      }));
    }

    return {
      source: desktopEpubSource || book.readerFile || book.file,
      metadata: {
        filename: book.readerFileName || book.fileName,
        title: book.title,
        lastCfi: book.lastCfi,
      },
    };
  }

  function applyTheme(themeConfig = getThemeConfig()) {
    if (!activeAdapter || typeof activeAdapter.applyTheme !== 'function') return false;
    try {
      activeAdapter.applyTheme(themeConfig);
      return true;
    } catch (error) {
      reportError(error);
      return false;
    }
  }

  async function goTo(target) {
    if (!activeAdapter) return false;
    if (target === null || target === undefined || target === '') return false;

    if (activeRoute.engineType === ENGINE_TYPES.PDF) {
      const pageNumber = typeof target === 'object'
        ? Number(target.pageNumber ?? target.page)
        : Number(target);
      if (!Number.isSafeInteger(pageNumber) || pageNumber < 1) return false;
      await activeAdapter.goToPage(pageNumber);
      return true;
    }

    await activeAdapter.goTo(
      typeof target === 'object'
        ? target.location ?? target.href ?? target.cfi
          ?? target.chapterIndex ?? target.chapter ?? target.index
        : target,
    );
    return true;
  }

  async function goToNote(note) {
    if (!activeAdapter || !note) return false;

    if (activeRoute.engineType === ENGINE_TYPES.PDF) {
      const pageNumber = Number.isSafeInteger(note.pageNumber) && note.pageNumber > 0
        ? note.pageNumber
        : Number.isSafeInteger(note.chapterIndex) && note.chapterIndex >= 0
          ? note.chapterIndex + 1
          : null;
      if (pageNumber === null) return false;
      await activeAdapter.goToPage(pageNumber);
      return true;
    }

    if (typeof activeAdapter.goToNote === 'function') {
      await activeAdapter.goToNote(note);
      return true;
    }
    if (note.cfi) {
      await activeAdapter.goTo(note.cfi);
      return true;
    }
    return false;
  }

  /** 恢复开书定位，有 PDF 存档页码回落时返回原页与落点供界面提示。 */
  async function restoreInitialLocation(initialLocation, route, meta) {
    if (initialLocation?.note) {
      await goToNote(initialLocation.note);
      return null;
    }

    const requestedChapter = initialLocation?.chapterIndex ?? initialLocation?.chapter;
    if (Number.isSafeInteger(requestedChapter)) {
      const chapterIndex = Math.max(0, requestedChapter);
      await (route.engineType === ENGINE_TYPES.PDF
        ? goTo({ page: chapterIndex + 1 })
        : goTo({ chapterIndex }));
      return null;
    }

    const savedPage = Number(activeBook?.lastPage);
    if (route.engineType === ENGINE_TYPES.PDF && Number.isSafeInteger(savedPage) && savedPage > 1) {
      const numPages = meta?.numPages;
      if (Number.isSafeInteger(numPages) && numPages > 0 && savedPage > numPages) {
        await goTo({ page: numPages });
        return { savedPage, restoredPage: numPages };
      }
      await goTo({ page: savedPage });
    }

    if (route.engineType === ENGINE_TYPES.FOLIATE && !activeAdapter.getCurrentLocation?.()) {
      await goTo({ chapterIndex: Math.max(0, Number(activeBook?.currentChapter) || 0) });
    }

    return null;
  }

  function detachActiveEngine() {
    flushPendingProgress();
    generation += 1;
    clearTimeoutFn(progressTimer);
    progressTimer = null;
    pendingProgressLocation = null;
    if (resizeTimer !== null) clearTimeoutFn(resizeTimer);
    resizeTimer = null;
    resizeResolve?.(false);
    resizeResolve = null;
    stopReadingHeartbeat({ settle: true });

    const closingAdapter = activeAdapter;
    activeAdapter = null;
    activeBook = null;
    activeRoute = null;
    lastChapterKey = '';
    unbindAdapter(closingAdapter);
    // 外围控制器（如段落双语按钮）随引擎会话一起失效，避免跨书残留。
    safeCall(options.onEngineDestroy);
    return closingAdapter;
  }

  async function destroyAdapter(adapter) {
    if (!adapter) return;
    let timeoutId = null;
    let timedOut = false;
    const timeout = new Promise((resolve) => {
      timeoutId = setTimeoutFn(() => {
        timedOut = true;
        resolve({ type: 'timeout' });
      }, destroyTimeoutMs);
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => adapter.destroy?.()).then(
          () => ({ type: 'settled' }),
          (error) => ({ type: 'rejected', error }),
        ),
        timeout,
      ]);
      if (result.type === 'timeout') {
        reportError(createManagerError(
          'ENGINE_DESTROY_TIMEOUT',
          `阅读引擎销毁超过 ${destroyTimeoutMs}ms，已停止等待。底层 Worker 是否终止无法确认。`,
        ));
      } else if (result.type === 'rejected') {
        reportError(result.error);
      }
    } catch (error) {
      reportError(error);
    } finally {
      if (!timedOut && timeoutId !== null) clearTimeoutFn(timeoutId);
    }
  }

  function destroyActiveEngine() {
    if (destroyPromise) return destroyPromise;
    const closingAdapter = detachActiveEngine();
    const current = destroyAdapter(closingAdapter).finally(() => {
      if (destroyPromise === current) destroyPromise = null;
    });
    destroyPromise = current;
    return current;
  }

  function destroyCurrentEngine() {
    loadRequestSequence += 1;
    return destroyActiveEngine();
  }

  function assertCurrentLoad(requestId) {
    if (requestId !== loadRequestSequence) {
      throw createManagerError('LOAD_CANCELLED', '阅读引擎加载已被新的会话取代。');
    }
  }

  async function loadBook(mountHost, book, initialLocation = null) {
    const requestId = ++loadRequestSequence;
    assertMountHost(mountHost);
    if (!book || (!book.file && !book.readerFile)) {
      throw createManagerError('INVALID_BOOK', '缺少可读取的书籍文件。');
    }

    const route = resolveEngineRoute(book);
    const themeConfig = getThemeConfig();
    let sourceInfo;
    let adapter = null;
    let installed = false;

    try {
      sourceInfo = await prepareSource(book, route);
      assertCurrentLoad(requestId);

      adapter = route.engineType === ENGINE_TYPES.PDF
        ? createPdf(mountHost, { themeId: themeConfig.themeId || options.getThemeId?.() || 'ivory' })
        : createFoliate(mountHost, { onReaderKeydown: options.onReaderKeydown });
      assertCurrentLoad(requestId);

      if (!adapter || typeof adapter.open !== 'function' || typeof adapter.on !== 'function') {
        throw createManagerError('INVALID_ADAPTER', '引擎工厂未返回有效的阅读适配器。');
      }

      await destroyActiveEngine();
      assertCurrentLoad(requestId);
      const loadGeneration = generation;
      activeAdapter = adapter;
      activeBook = book;
      activeRoute = route;
      installed = true;
      bindAdapter(adapter);

      if (route.engineType === ENGINE_TYPES.FOLIATE) applyTheme(themeConfig);
      const meta = await adapter.open(sourceInfo.source, sourceInfo.metadata);
      assertCurrentLoad(requestId);

      if (route.engineType === ENGINE_TYPES.FOLIATE
        && Number.isSafeInteger(meta?.sectionCount)
        && meta.sectionCount > 0
        && book.sectionCount !== meta.sectionCount) {
        if (book.sectionCount !== undefined && book.sectionCount !== null) {
          console.warn('[reader-lifecycle] 更新为阅读器真实 section 数', {
            bookId: book.id,
            previousSectionCount: book.sectionCount,
            sectionCount: meta.sectionCount,
          });
        }
        book.sectionCount = meta.sectionCount;
      }

      if (route.engineType === ENGINE_TYPES.FOLIATE) {
        adapter.setFinished?.(book.isFinished === true || book.readingStatus === 'finished');
      }
      applyTheme(getThemeConfig());
      const pageFallback = await restoreInitialLocation(initialLocation, route, meta);

      if (loadGeneration !== generation || activeAdapter !== adapter
        || requestId !== loadRequestSequence) {
        throw createManagerError('LOAD_CANCELLED', '阅读引擎加载已被新的会话取代。');
      }

      return { adapter, book, route: { ...route }, meta: meta || {}, ...(pageFallback && { pageFallback }) };
    } catch (error) {
      const cancelled = requestId !== loadRequestSequence
        || error?.code === 'LOAD_CANCELLED';
      if (installed && activeAdapter === adapter) {
        await destroyActiveEngine();
      } else if (!installed && adapter) {
        await destroyAdapter(adapter);
      }
      if (cancelled) {
        throw error?.code === 'LOAD_CANCELLED'
          ? error
          : createManagerError('LOAD_CANCELLED', '阅读引擎加载已被新的会话取代。');
      }
      reportError(error);
      throw error;
    }
  }

  function startReadingHeartbeat() {
    if (heartbeatTimer !== null) clearIntervalFn(heartbeatTimer);
    heartbeatSeconds = 0;
    safeCall(options.onReadingTick, 0);
    heartbeatTimer = setIntervalFn(() => {
      if (getVisibilityState() !== 'visible') return;
      heartbeatSeconds += 1;
      safeCall(options.onReadingTick, heartbeatSeconds);
      if (heartbeatSeconds >= settleSeconds) {
        const settled = heartbeatSeconds;
        heartbeatSeconds = 0;
        safeCall(options.onReadingSettle, settled);
        safeCall(options.onReadingTick, 0);
      }
    }, readTickMs);
  }

  function consumeReadingSeconds() {
    const seconds = heartbeatSeconds;
    heartbeatSeconds = 0;
    if (seconds > 0) safeCall(options.onReadingTick, 0);
    return seconds;
  }

  function stopReadingHeartbeat({ settle = true } = {}) {
    if (heartbeatTimer !== null) clearIntervalFn(heartbeatTimer);
    heartbeatTimer = null;
    const seconds = consumeReadingSeconds();
    if (settle && seconds > 0) safeCall(options.onReadingSettle, seconds);
    return seconds;
  }

  function resetReadingHeartbeat() {
    if (heartbeatTimer !== null) clearIntervalFn(heartbeatTimer);
    heartbeatTimer = null;
    heartbeatSeconds = 0;
    safeCall(options.onReadingTick, 0);
  }

  async function next() {
    if (!activeAdapter) return false;
    if (activeRoute.engineType === ENGINE_TYPES.PDF) await activeAdapter.nextPage?.();
    else await activeAdapter.next?.();
    return true;
  }

  async function prev() {
    if (!activeAdapter) return false;
    if (activeRoute.engineType === ENGINE_TYPES.PDF) await activeAdapter.prevPage?.();
    else await activeAdapter.prev?.();
    return true;
  }

  async function search(query) {
    if (!activeAdapter || typeof activeAdapter.search !== 'function') return [];
    return activeAdapter.search(query);
  }

  function handleResize() {
    const adapter = activeAdapter;
    if (!adapter) return Promise.resolve(false);
    if (resizeTimer !== null) clearTimeoutFn(resizeTimer);
    resizeResolve?.(false);

    return new Promise((resolve) => {
      resizeResolve = resolve;
      resizeTimer = setTimeoutFn(async () => {
        resizeTimer = null;
        resizeResolve = null;
        if (!activeAdapter || activeAdapter !== adapter) return resolve(false);
        try {
          const resize = adapter.handleResize || adapter.resize;
          if (typeof resize === 'function') await resize.call(adapter);
          else if (activeRoute?.engineType === ENGINE_TYPES.PDF
            && typeof adapter.setScale === 'function') await adapter.setScale('fit-width');
          else return resolve(false);
          return resolve(true);
        } catch (error) {
          reportError(error);
          return resolve(false);
        }
      }, resizeDebounceMs);
    });
  }

  async function setFinished(finished) {
    if (activeRoute?.engineType !== ENGINE_TYPES.FOLIATE) return false;
    activeAdapter?.setFinished?.(finished === true);
    return true;
  }

  return {
    loadBook,
    destroyCurrentEngine,
    getAdapter: () => activeAdapter,
    getActiveRoute: () => (activeRoute ? { ...activeRoute } : null),
    getActiveBook: () => activeBook,
    next,
    prev,
    goTo,
    goToNote,
    search,
    applyTheme,
    setFinished,
    handleResize,
    startReadingHeartbeat,
    stopReadingHeartbeat,
    resetReadingHeartbeat,
    consumeReadingSeconds,
  };
}

/**
 * Pure in-memory lifecycle suite. No DOM, network, storage, or real book parsing.
 * @returns {Promise<boolean>}
 */
export async function __testReaderLifecycleSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reader-lifecycle] ${message}`);
  };
  const host = { nodeType: 1 };
  const created = [];

  const createFakeAdapter = (engineType) => {
    const adapter = {
      engineType,
      initialized: false,
      mounted: false,
      opened: false,
      destroyed: false,
      resizeCount: 0,
      handlers: new Map(),
      on(name, handler) { this.handlers.set(name, handler); },
      off(name, handler) {
        if (this.handlers.get(name) === handler) this.handlers.delete(name);
      },
      async init() {
        this.initialized = true;
      },
      mount() {
        this.mounted = true;
      },
      async open() {
        await this.init();
        this.mount();
        this.opened = true;
        return engineType === ENGINE_TYPES.PDF
          ? { numPages: 8, toc: [] }
          : { sectionCount: 4, toc: [] };
      },
      getCurrentLocation() {
        return engineType === ENGINE_TYPES.FOLIATE
          ? { index: 0, cfi: 'epubcfi(/6/2)', percent: 5 }
          : { pageNumber: 1, numPages: 8, percent: 12.5 };
      },
      async goTo() {},
      async goToPage() {},
      async next() {},
      async prev() {},
      async nextPage() {},
      async prevPage() {},
      applyTheme() {},
      setFinished() {},
      setScale() {},
      handleResize() { this.resizeCount += 1; },
      destroy() {
        this.destroyed = true;
        this.mounted = false;
      },
    };
    created.push(adapter);
    return adapter;
  };

  const progressEvents = [];
  let foliateFactoryOptions = null;
  const bridgeKeydown = () => true;
  const sectionLoads = [];
  let engineDestroyCount = 0;
  const manager = createReaderLifecycleManager({
    progressDebounceMs: 0,
    resizeDebounceMs: 0,
    onReaderKeydown: bridgeKeydown,
    onSectionLoad: (payload) => sectionLoads.push(payload),
    onEngineDestroy: () => { engineDestroyCount += 1; },
    createFoliateAdapter: (container, extra = {}) => {
      foliateFactoryOptions = extra;
      return createFakeAdapter(ENGINE_TYPES.FOLIATE);
    },
    createPdfAdapter: () => createFakeAdapter(ENGINE_TYPES.PDF),
    onProgress: (location) => progressEvents.push(location),
  });

  const pdfLoaded = await manager.loadBook(host, {
    id: 'pdf',
    engineType: ENGINE_TYPES.PDF,
    fileName: 'book.pdf',
    file: { name: 'book.pdf' },
  });
  assert(pdfLoaded.route.engineType === ENGINE_TYPES.PDF, 'PDF route should select PdfAdapter');
  assert(pdfLoaded.adapter.initialized && pdfLoaded.adapter.mounted && pdfLoaded.adapter.opened,
    'PdfAdapter should complete init, mount, and open');

  const foliateLoaded = await manager.loadBook(host, {
    id: 'epub',
    fileName: 'book.epub',
    file: { name: 'book.epub' },
  });
  assert(foliateLoaded.route.engineType === ENGINE_TYPES.FOLIATE,
    'EPUB extension should select FoliateAdapter');
  assert(created[0].destroyed && !created[0].mounted,
    'switching books should fully destroy and unmount the previous adapter');
  assert(foliateLoaded.adapter.initialized && foliateLoaded.adapter.mounted
    && foliateLoaded.adapter.opened && !foliateLoaded.adapter.destroyed,
  'FoliateAdapter should be initialized, mounted, and open');
  assert(foliateFactoryOptions?.onReaderKeydown === bridgeKeydown,
    'FoliateAdapter should receive the host keydown bridge');
  const sectionDoc = { body: {} };
  foliateLoaded.adapter.handlers.get('load')?.({ doc: sectionDoc, index: 3 });
  assert(sectionLoads.length === 1 && sectionLoads[0].doc === sectionDoc
    && sectionLoads[0].index === 3, 'Foliate section load should forward to host controller');
  assert(await manager.handleResize(), 'resize should delegate to the active adapter');
  assert(foliateLoaded.adapter.resizeCount === 1, 'active adapter should receive resize once');
  foliateLoaded.adapter.handlers.get('relocate')?.({
    index: 2,
    cfi: 'epubcfi(/6/6)',
    percent: 42.5,
    title: 'Chapter 3',
  });
  await manager.destroyCurrentEngine();
  assert(foliateLoaded.adapter.destroyed && !foliateLoaded.adapter.mounted,
    'destroyCurrentEngine should close and unmount the active adapter');
  assert(progressEvents.length === 1 && progressEvents[0].percent === 42.5,
    'destroy should flush the pending debounced relocate');
  assert(manager.getAdapter() === null, 'destroy should release the active adapter reference');
  assert(engineDestroyCount === 3, 'initial mount, book switch, and close should each notify cleanup');

  let intervalCallback = null;
  let intervalClears = 0;
  const settled = [];
  const heartbeatManager = createReaderLifecycleManager({
    readTickMs: 10,
    settleSeconds: 3,
    getVisibilityState: () => 'visible',
    setInterval: (callback) => { intervalCallback = callback; return 7; },
    clearInterval: () => { intervalClears += 1; },
    setTimeout: () => 1,
    clearTimeout: () => {},
    onReadingSettle: (seconds) => settled.push(seconds),
    createFoliateAdapter: () => createFakeAdapter(ENGINE_TYPES.FOLIATE),
  });
  await heartbeatManager.loadBook(host, {
    id: 'heartbeat',
    engineType: ENGINE_TYPES.FOLIATE,
    file: { name: 'heartbeat.epub' },
  });
  heartbeatManager.startReadingHeartbeat();
  intervalCallback();
  intervalCallback();
  assert(heartbeatManager.consumeReadingSeconds() === 2, 'heartbeat should advance atomically');
  intervalCallback();
  intervalCallback();
  intervalCallback();
  assert(settled.length === 1 && settled[0] === 3, 'heartbeat should settle at its threshold');
  intervalCallback();
  await heartbeatManager.destroyCurrentEngine();
  assert(intervalClears === 1, 'destroy should clear the heartbeat interval');
  assert(settled.at(-1) === 1, 'destroy should settle the final partial heartbeat');

  return true;
}
