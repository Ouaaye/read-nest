/**
 * @fileoverview 书架业务动作控制器
 * @module ui/bookshelf-actions
 *
 * 该模块只编排书架动作，不接管阅读器渲染、同步协议或 IndexedDB Schema。
 * 图书与文件夹仍由宿主状态和 BookshelfController 持有，本控制器负责批量
 * 选择、文件夹流转、级联删除与视图偏好持久化。
 */

import { noteCount, resolveBatchOperation } from './bookshelf-view.js';
import { deepToRaw } from './settings-controller.js';
import { findWishImportCandidates, normalizeBookTitleKey } from '../storage/fingerprint.js';
import { mirrorOriginalFileToVault } from '../services/vault-rehydrate.js';
import {
  BOARD_PAGE_SIZE,
  BOARD_POOLS,
  READING_BOARD_FALLBACK_POOL,
} from '../config/reading-board-data.js';
import { createReadingBoardService } from '../services/reading-board-service.js';
import { resolveCorsProxyConfig } from '../services/network-proxy.js';

/** 书架视图偏好键；与历史 shelf-prefs 并行写入，避免破坏既有偏好。 */
export const SHELF_VIEW_MODE_KEY = 'weread:shelf-view-mode';

const BOOK_DRAG_MIME = 'application/x-weread-book-id';

let folderSequence = 0;
const WISH_PREFIX = 'wish_';

const alive = (book) => Boolean(book && !book.isDeleted);

function uniqueIds(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean))];
}

function selectionOf(state) {
  if (!(state.selectedBookIds instanceof Set)) {
    state.selectedBookIds = new Set(
      Array.isArray(state.selectedBookIds) ? state.selectedBookIds : [],
    );
  }
  return state.selectedBookIds;
}

function setBatchMode(state, enabled) {
  state.isBatchMode = Boolean(enabled);
  if (Object.prototype.hasOwnProperty.call(state, 'selectMode')) {
    state.selectMode = state.isBatchMode;
  }
}

function folderSheetOf(state) {
  if (!state.folderSheet || typeof state.folderSheet !== 'object') {
    state.folderSheet = { open: false, name: '', bookIds: [] };
  }
  if (!Array.isArray(state.folderSheet.bookIds)) state.folderSheet.bookIds = [];
  return state.folderSheet;
}

function normalizeViewMode(mode) {
  return mode === 'bar' ? 'bar' : 'card';
}

function dragTargetKey(kind, id) {
  return `${kind}:${String(id ?? '')}`;
}

function transferBookId(event, fallback = '') {
  try {
    return event?.dataTransfer?.getData?.(BOOK_DRAG_MIME) || fallback || '';
  } catch {
    return fallback || '';
  }
}

function uniqueAutoFolderName(folders, targetTitle) {
  const base = `拖拽合集 · ${String(targetTitle || '未命名书籍').trim().slice(0, 24)}`;
  const names = new Set((Array.isArray(folders) ? folders : []).map((folder) => String(folder?.name || '')));
  if (!names.has(base)) return base;
  let index = 2;
  while (names.has(`${base} (${index})`)) index += 1;
  return `${base} (${index})`;
}

function readFolders(context, state) {
  if (typeof context.getFolders === 'function') {
    const folders = context.getFolders();
    if (Array.isArray(folders)) return folders;
  }
  if (!Array.isArray(state.folders)) state.folders = [];
  return state.folders;
}

function persistBook(context, book) {
  const snapshot = deepToRaw(book);
  if (typeof context.persistBook === 'function') {
    return context.persistBook(snapshot);
  }
  if (!context.db || typeof context.db.saveBook !== 'function') {
    return Promise.reject(new Error('缺少书籍保存驱动'));
  }
  return context.db.saveBook(snapshot);
}

function removeFolderReferences(context, state, ids, updatedAt) {
  const idSet = new Set(ids);
  for (const folder of readFolders(context, state)) {
    const before = Array.isArray(folder.bookIds) ? folder.bookIds.length : 0;
    folder.bookIds = (Array.isArray(folder.bookIds) ? folder.bookIds : [])
      .filter((id) => !idSet.has(id));
    if (folder.bookIds.length !== before) folder.updatedAt = updatedAt;
  }
}

function markBookFinishedInBatch(book, finishedAt) {
  const snapshot = {
    finishedAt,
    readMinutes: Number.isFinite(Number(book.readMinutes)) ? Math.max(0, Number(book.readMinutes)) : 0,
    notesCount: noteCount(book),
  };
  book.readCount = Math.max(0, Number(book.readCount) || 0) + 1;
  book.isFinished = true;
  book.readingStatus = 'finished';
  book.finishedAt = book.progressUpdatedAt = book.updatedAt = finishedAt;
  book.finishHistory = Array.isArray(book.finishHistory) ? book.finishHistory : [];
  book.finishHistory.push(snapshot);
}

/**
 * 创建书架动作控制器实例。
 *
 * @param {Object} context 依赖注入上下文
 * @param {Object} context.state Vue 响应式状态切片
 * @param {Function} context.getBooks 获取当前最新图书列表
 * @param {Function} context.setBooks 响应式更新图书列表
 * @param {Object} context.db 存储驱动门面
 * @param {Function} context.showToast 轻量提示回调
 * @param {Function} [context.confirm] 确认弹窗接口
 * @param {Function} [context.scheduleSync] 增量同步调度回调
 * @param {Function} [context.getFolders] 获取响应式文件夹引用
 * @param {Function} [context.getCandidateBooks] 获取当前视口候选图书
 * @param {Function} [context.persistBook] 宿主保存管线
 * @param {Function} [context.persistPreferences] 书架偏好持久化回调
 * @param {Function} [context.onBooksChanged] 图书变更后的响应式刷新回调
 * @param {Function} [context.onViewModeChange] 视图切换后的布局刷新回调
 * @param {Function} [context.beforeDeleteBooks] 删除前清理挂起任务
 * @param {Function} [context.onBooksDeleted] 数据库删除成功后通知索引镜像放行
 * @param {Object} [context.storage] localStorage 兼容门面
 * @param {Function} [context.openSettings] 桌面书架未绑定时打开既有设置弹窗
 * @returns {Object} 书架动作方法集合
 */
export function createBookshelfActions(context = {}) {
  const { state, db, showToast = () => {}, confirm = async () => true, scheduleSync = () => {} } = context;
  if (!state || typeof state !== 'object') throw new TypeError('缺少书架响应式状态');
  const desktopImportEnabled = Boolean(globalThis.readnestDesktop);
  let desktopImportInFlight = false;
  /** 桌面金库桥；移除与目录重扫只在桥暴露对应方法时启用，网页线保持原行为。 */
  const getDesktopVault = () => globalThis.readnestDesktop?.vault || null;
  const desktopRemoveEnabled = () => typeof getDesktopVault()?.removeBook === 'function';
  /** 桌面 Main 命令跟踪由 app.js 注入。 */
  let trackVaultCommit = task => task();

  const getBooks = typeof context.getBooks === 'function' ? context.getBooks : () => [];
  const setBooks = typeof context.setBooks === 'function' ? context.setBooks : () => {};
  const toast = (message) => {
    if (message) showToast(message);
  };
  const ask = async (message) => Boolean(await Promise.resolve(confirm(message)));
  const refreshBooks = () => {
    context.persistPreferences?.();
    context.onBooksChanged?.(getBooks());
    scheduleSync();
  };
  const computed = typeof context.computed === 'function'
    ? context.computed
    : (fn) => ({ get value() { return fn(); } });
  const nextTick = typeof context.nextTick === 'function'
    ? context.nextTick
    : (fn) => Promise.resolve().then(fn);
  /** 书架弹层的焦点宿主；Node/裸环境下为 null，所有焦点调用都必须先判空 */
  const focusDocument = context.document || (typeof document !== 'undefined' ? document : null);
  /** 打开文件夹弹层的持久触发器，关闭时一次性消费 */
  let folderSheetTrigger = null;
  /** 统一关闭回调：成功移入时由 modal-controller 传入，确保栈位与焦点登记一并注销 */
  let folderSheetCloseHook = null;
  const getLiveBooks = typeof context.getLiveBooks === 'function'
    ? context.getLiveBooks
    : () => getBooks().filter((book) => book && !book.isDeleted);
  const getMetrics = () => context.metrics || null;
  const getHeatmapHost = typeof context.getHeatmapHost === 'function'
    ? context.getHeatmapHost
    : () => null;
  const promptText = typeof context.prompt === 'function'
    ? context.prompt
    : (message, value) => globalThis.prompt?.(message, value);
  const persistPreferences = () => context.persistPreferences?.();
  const getShelf = () => context.shelf || null;
  const openSettings = () => context.openSettings?.();
  const setTimer = typeof context.setTimeout === 'function' ? context.setTimeout : globalThis.setTimeout;
  const readingBoardTimer = context.readingBoardTimer || {
    setTimeout: (...args) => setTimer(...args),
    clearTimeout: typeof context.clearTimeout === 'function'
      ? context.clearTimeout
      : (...args) => globalThis.clearTimeout(...args),
  };
  const readingBoard = context.readingBoardService || createReadingBoardService({
    fetch: context.fetch,
    storage: context.storage,
    timer: readingBoardTimer,
    now: typeof context.now === 'function' ? context.now : Date.now,
  });
  const shouldAutoWarmReadingBoards = context.autoWarmReadingBoards === true
    || (context.autoWarmReadingBoards !== false && typeof globalThis.window !== 'undefined');
  /** 想读占位书判定：优先 ID 前缀，其次显式 readingStatus。 */
  const isWishBook = (book) => Boolean(book)
    && !book.isDeleted
    && (String(book.id ?? '').startsWith(WISH_PREFIX) || book.readingStatus === 'wish');
  const wishTitles = computed(() => new Set(
    (Array.isArray(getLiveBooks()) ? getLiveBooks() : [])
      .filter(isWishBook)
      .map((book) => book.title),
  ));
  /** 书架内所有有效书名的归一化键，用于手动/榜单入口统一去重。 */
  const shelfTitleKeys = computed(() => new Set(
    (Array.isArray(getLiveBooks()) ? getLiveBooks() : [])
      .map((book) => normalizeBookTitleKey(book.title))
      .filter(Boolean),
  ));
  /** 想读书名的归一化键，供榜单按钮显示“已想读”。 */
  const wishTitleKeys = computed(() => new Set(
    (Array.isArray(getLiveBooks()) ? getLiveBooks() : [])
      .filter(isWishBook)
      .map((book) => normalizeBookTitleKey(book.title))
      .filter(Boolean),
  ));
  const isWishTitle = (title) => wishTitleKeys.value.has(normalizeBookTitleKey(title));
  const mountBook = computed(() => getBooks().find((book) => book.id === state.mountBookId && !book.isDeleted) || null);
  const tagPresets = ['❤️ 很喜欢/五星', '👌 读完一般', '💡 深度启发', '🔄 计划重读'];
  const tagOptions = computed(() => [...new Set([
    ...tagPresets,
    ...(getMetrics()?.tagGroups?.value || []),
  ])]);
  const displayDate = (value) => value ? new Date(value).toLocaleDateString('zh-CN') : '时间未记录';
  /** 将想读的两个原始时间值格式化为本地 YYYY/MM/DD HH:mm，非法主值回退备选值。 */
  const displayWishDateTime = (wishAddedAt, createdAt) => {
    const validDate = (value) => {
      if (value === undefined || value === null || value === '') return null;
      try {
        const date = new Date(value);
        return Number.isNaN(date.getTime()) ? null : date;
      } catch {
        return null;
      }
    };
    const date = validDate(wishAddedAt) || validDate(createdAt);
    if (!date) return '时间未记录';
    const pad = (value) => String(value).padStart(2, '0');
    return `${String(date.getFullYear()).padStart(4, '0')}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  const sortValue = computed(() => {
    const sort = getShelf()?.sort;
    if (!sort) return 'activity:desc';
    if (typeof sort === 'string') return `${sort}:${sort === 'title' ? 'asc' : 'desc'}`;
    return `${sort.by || 'activity'}:${sort.order || (sort.by === 'title' ? 'asc' : 'desc')}`;
  });

  const persistBookSafely = (book) => {
    const snapshot = deepToRaw(book);
    if (typeof context.saveBookNow === 'function') return context.saveBookNow(snapshot);
    return persistBook(context, snapshot);
  };

  /** 可注入时钟与随机源，便于纯内存回归稳定复现；缺省回退宿主实现。 */
  const readNow = () => {
    const value = Number(typeof context.now === 'function' ? context.now() : Date.now());
    return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : Date.now();
  };
  const readRandom = () => {
    const value = Number(typeof context.random === 'function' ? context.random() : Math.random());
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };

  /**
   * 原书二进制镜像派发：优先使用宿主注入的持久化协调器动作，
   * 缺省直连金库单例，保证零主干侵入即可完成导入即落盘。
   */
  const mirrorOriginalFile = typeof context.mirrorOriginalFile === 'function'
    ? context.mirrorOriginalFile
    : (bookId, file) => mirrorOriginalFileToVault(bookId, file);

  function clearBookDragState() {
    state.dragBookId = '';
    state.dragOverTargetId = '';
    state.dragOver = false;
  }

  /** 开始拖拽普通图书；批量选择态保持点击选择语义，不进入拖拽。 */
  function startBookDrag(book, event) {
    if (!book?.id || state.selectMode || state.isBatchMode || !alive(book)) {
      event?.preventDefault?.();
      return false;
    }
    state.dragBookId = book.id;
    state.dragOverTargetId = '';
    state.dragOver = false;
    if (event?.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData(BOOK_DRAG_MIME, book.id);
      event.dataTransfer.setData('text/plain', book.title || book.id);
    }
    return true;
  }

  function endBookDrag() {
    clearBookDragState();
  }

  function markDropTarget(kind, id, event) {
    const sourceId = transferBookId(event, state.dragBookId);
    const targetId = String(id ?? '');
    if (!sourceId || !targetId || sourceId === targetId) {
      if (state.dragOverTargetId) state.dragOverTargetId = '';
      return false;
    }
    event?.preventDefault?.();
    if (event?.dataTransfer) event.dataTransfer.dropEffect = 'move';
    state.dragOverTargetId = dragTargetKey(kind, targetId);
    return true;
  }

  function leaveDropTarget(kind, id) {
    if (state.dragOverTargetId === dragTargetKey(kind, id)) state.dragOverTargetId = '';
  }

  async function dropBookOnBook(targetBook, event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const sourceId = transferBookId(event, state.dragBookId);
    clearBookDragState();
    if (!sourceId || !targetBook?.id || sourceId === targetBook.id) return false;
    const books = getBooks();
    const source = books.find((book) => book.id === sourceId && alive(book));
    const target = books.find((book) => book.id === targetBook.id && alive(book));
    if (!source || !target) {
      toast('拖拽的图书已不存在');
      return false;
    }
    const name = uniqueAutoFolderName(readFolders(context, state), target.title);
    const moved = await createFolderAndMove(name, [source.id, target.id]);
    if (moved) toast(`已新建「${name}」并合并 2 本书`);
    return moved;
  }

  async function dropBookOnFolder(folder, event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const sourceId = transferBookId(event, state.dragBookId);
    clearBookDragState();
    if (!sourceId || !folder?.id) return false;
    return moveBooksToFolder([sourceId], folder.id);
  }

  let heatmap = null;

  /** 书架条目的稳定复合键。 */
  function entryKey(entry) {
    return entry?.type === 'folder' ? `f:${entry.folder.id}` : `b:${entry.book.id}`;
  }

  function setReadingPeriod(period) {
    state.readingPeriod = ['quarter', 'half', 'ytd', 'year'].includes(period) ? period : 'all';
    state.periodToday = Date.now();
    persistPreferences();
    nextTick(refreshHeatmap);
  }

  function openWish(book) {
    if (!book) return;
    if (book.isPlaceholder || !book.file) context.openMount?.(book.id);
    else context.openBook?.(book);
  }

  function editBookInfo(book) {
    if (!book) return;
    const title = promptText('书名', book.title);
    if (title === null) return;
    const author = promptText('作者', book.author || '');
    if (author === null) return;
    if (!String(title).trim()) return toast('书名不能为空');
    book.title = String(title).trim();
    book.author = String(author).trim();
    book.updatedAt = Date.now();
    persistBookSafely(book).catch((error) => toast(`保存失败：${error.message}`));
  }

  function exportBook(book) {
    if (!book || typeof context.exportBookNotesAsFile !== 'function') return;
    const result = context.exportBookNotesAsFile(
      { ...book, categoryTags: book.tags || [], readingProgress: book.progress || 0 },
      { aiModel: context.getAIModel?.() || '' },
    );
    toast(result.success ? `已导出 ${result.filename}` : '导出失败：浏览器拒绝了下载');
  }

  function exportSelected() {
    const selected = selectionOf(state);
    for (const book of getBooks()) {
      if (selected.has(book.id)) exportBook(book);
    }
  }

  /** 导出当前阅读书籍的笔记；模板沿用 exportNotes 名称。 */
  function exportNotes() {
    const book = state.currentBook;
    if (!book || typeof context.exportBookNotesAsFile !== 'function') return;
    try {
      const result = context.exportBookNotesAsFile(
        { ...book, categoryTags: book.tags || [], readingProgress: book.progress || 0 },
        { aiModel: context.getAIModel?.() || '' },
      );
      toast(result.success ? `已导出 ${result.filename}` : '导出失败：浏览器拒绝了下载');
    } catch (error) {
      toast(error?.message || String(error));
    }
  }

  /**
   * 统一榜单/手动入口：创建或拒绝一条想读占位书。
   *
   * 书名 trim 后必填；作者可选并同样 trim；同名判定使用独立归一化键，
   * 命中书架内任意有效书籍时只提示、不新增、不覆盖原记录。归一化后为空
   * （纯标点/符号）直接拒绝；只有持久化成功后才提示成功，失败会回滚本次内存新增。
   *
   * @param {{title?: string, author?: string}} item 榜单条目或手动表单输入。
   * @returns {Promise<{ok: boolean, reason?: string, book?: Object, error?: Error}>} 处理结果；永不抛出。
   */
  async function addToReadingWish(item) {
    const title = String(item?.title || '').trim();
    if (!title) {
      toast('书名不能为空');
      return { ok: false, reason: 'empty-title' };
    }
    const titleKey = normalizeBookTitleKey(title);
    if (!titleKey) {
      toast('书名不能只包含标点或符号');
      return { ok: false, reason: 'empty-title-key' };
    }
    if (shelfTitleKeys.value.has(titleKey)) {
      toast(`《${title}》已在书架或想读中`);
      return { ok: false, reason: 'duplicate' };
    }

    const now = readNow();
    const book = {
      id: `${WISH_PREFIX}${now.toString(36)}_${readRandom().toString(36).slice(2, 6)}`,
      title,
      author: String(item?.author ?? '').trim(),
      format: '',
      engineType: '',
      file: null,
      tags: [],
      notes: [],
      progress: 0,
      currentChapter: 0,
      progressUpdatedAt: 0,
      readMinutes: 0,
      wishAddedAt: now,
      readingStatus: 'wish',
      isPlaceholder: true,
      isDeleted: false,
      isPinned: false,
      createdAt: now,
      updatedAt: now,
    };
    getBooks().push(book);
    try {
      await persistBookSafely(book);
    } catch (error) {
      const list = getBooks();
      const index = Array.isArray(list) ? list.indexOf(book) : -1;
      if (index >= 0) list.splice(index, 1);
      toast(`保存失败：${error?.message || String(error)}`);
      return { ok: false, reason: 'save-failed', error };
    }
    toast(`已将《${title}》加入想读`);
    return { ok: true, book };
  }

  /** 展开手动想读表单，清空草稿并把焦点交给书名输入。 */
  function openWishForm() {
    state.wishFormOpen = true;
    state.wishDraftTitle = '';
    state.wishDraftAuthor = '';
    nextTick(() => {
      focusDocument?.getElementById?.('shelf-wish-title')?.focus?.();
    });
  }

  /** 取消手动想读：收起表单并清空草稿，不写入任何记录。 */
  function cancelWishForm() {
    state.wishFormOpen = false;
    state.wishDraftTitle = '';
    state.wishDraftAuthor = '';
  }

  /**
   * 提交手动想读：空标题拒绝，重复只提示；只有保存成功后才收起表单并清空草稿。
   *
   * @returns {Promise<boolean>} 是否真正新增并持久化了一条想读记录。
   */
  async function submitWishForm() {
    const title = String(state.wishDraftTitle ?? '').trim();
    const author = String(state.wishDraftAuthor ?? '').trim();
    if (!title) {
      toast('书名不能为空');
      return false;
    }

    const result = await addToReadingWish({ title, author });
    if (!result.ok) return false;

    state.wishFormOpen = false;
    state.wishDraftTitle = '';
    state.wishDraftAuthor = '';
    return true;
  }

  /** 当前通用 CORS 代理配置：DeepL 与风向标共用同一组规范化提取器。 */
  function boardRefreshOptions() {
    const proxy = resolveCorsProxyConfig(state.dictConfig);
    return { customProxy: proxy.customProxy, useProxy: proxy.enabled };
  }

  /** 榜单当前页条目；来源优先内存/L2，缺省回退 L3 静态池。 */
  function boardItems(key, poolOverride = null) {
    const sourcePool = Array.isArray(poolOverride)
      ? poolOverride
      : readingBoard.peek(key)?.items;
    const pool = Array.isArray(sourcePool) && sourcePool.length
      ? sourcePool
      : (READING_BOARD_FALLBACK_POOL[key] || []);
    if (!pool.length) return [];
    const page = Number(state.boards?.[key]?.page) || 0;
    const start = (page * BOARD_PAGE_SIZE) % pool.length;
    return Array.from(
      { length: Math.min(BOARD_PAGE_SIZE, pool.length) },
      (_, index) => pool[(start + index) % pool.length],
    );
  }

  /** 将级联结果同步到 Vue 状态；同版本继续翻页，新版本回到第一页。 */
  function applyBoardResult(key, result, mode = 'rotate') {
    const board = state.boards?.[key];
    if (!board || !result) return;
    const previousVersion = `${board.source || ''}:${board.sourceUpdatedAt || 0}`;
    const nextVersion = `${result.source || 'fallback'}:${result.updatedAt || 0}`;
    const changed = previousVersion !== nextVersion;
    const currentPage = Number(board.page) || 0;
    board.source = result.source || 'fallback';
    board.sourceUpdatedAt = Number(result.updatedAt) || 0;
    board.updatedAt = board.sourceUpdatedAt;
    board.error = String(result.error || '');
    board.page = mode === 'warm'
      ? (changed ? 0 : currentPage)
      : (changed ? 0 : currentPage + 1);
    board.items = boardItems(key, result.items);
  }

  async function rotateBoard(key) {
    const board = state.boards?.[key];
    if (!board || board.loading) return null;
    board.loading = true;
    try {
      const result = await readingBoard.refresh(key, boardRefreshOptions());
      applyBoardResult(key, result, 'rotate');
      return result;
    } catch (error) {
      console.warn('[bookshelf-actions] 风向标轮换失败，已保留现有条目并降级', error);
      return null;
    } finally {
      board.loading = false;
    }
  }

  /** 启动时并行温备四张榜单；成功写 L2，失败保留已有 L2/L3。 */
  async function refreshReadingBoards() {
    const results = await readingBoard.warmAll(boardRefreshOptions());
    for (const result of results) {
      const board = state.boards?.[result?.key];
      if (!board || board.loading) continue;
      applyBoardResult(result.key, result, 'warm');
    }
    return results;
  }

  function onCardClick(book) {
    context.onBeforeCardClick?.();
    if (state.isBatchMode) {
      toggleSelectBook(book?.id);
      return;
    }
    if (!book) return;
    if (desktopImportEnabled && book.recordId) return context.openDetail?.(book.id);
    if (book.isPlaceholder || !book.file) context.openMount?.(book.id);
    else context.openDetail?.(book.id);
  }

  /** 拾遗重温：跳过详情弹窗，直接进入既有阅读流。 */
  function openStaleBook(book) {
    if (!book) return undefined;
    if (book.isPlaceholder || !book.file) return onCardClick(book);
    return continueReading(book);
  }

  function continueReading(book) {
    context.closeDetail?.();
    return context.openBook?.(book);
  }

  /** 真书保存成功后把想读写成墓碑；失败时不改写内存中的想读。 */
  async function persistWishMergeTombstone(wish, book, mergedAt) {
    if (wish.isDeleted && wish.mergedIntoBookId === book.id) return true;
    const tombstone = {
      ...wish,
      isDeleted: true,
      mergedIntoBookId: book.id,
      mergedAt,
      updatedAt: mergedAt,
    };
    await persistBookSafely(tombstone);
    Object.assign(wish, {
      isDeleted: true,
      mergedIntoBookId: book.id,
      mergedAt,
      updatedAt: mergedAt,
    });
    removeFolderReferences(context, state, [wish.id], mergedAt);
    return true;
  }

  /** 合并真书与想读元数据；墓碑失败时保留可重试的真书映射。 */
  async function finalizeWishMerge(book, wish, { persistReal = true, toastSuccess = true } = {}) {
    const mergedAt = readNow();
    book.wishAddedAt = wish.wishAddedAt || wish.createdAt;
    book.isPinned = Boolean(book.isPinned || wish.isPinned);
    book.tags = [...new Set([...(book.tags || []), ...(wish.tags || [])])];
    book.wishMerge = { sourceWishId: wish.id, sourceWishTitle: wish.title, mergedAt };
    book.updatedAt = mergedAt;
    if (persistReal) await persistBookSafely(book);
    try {
      await persistWishMergeTombstone(wish, book, mergedAt);
    } catch (error) {
      const message = `《${book.title}》已导入，但想读状态保存失败：${error.message}`;
      toast(message);
      context.onWishMergeTombstoneFailed?.({
        sourceWishId: wish.id,
        sourceWishTitle: wish.title,
        book,
        mergedAt,
        error,
      });
      return book;
    }
    if (toastSuccess) toast(`已导入《${book.title}》，并与想读合并`);
    return book;
  }

  /** 每个 sourceWishId 复用同一重试 Promise，避免快速双击重复写墓碑。 */
  const wishMergeRetryInflight = new Map();

  /** 按真书映射幂等重试失败的想读墓碑写入。 */
  function retryWishMerge(sourceWishId) {
    const pending = wishMergeRetryInflight.get(sourceWishId);
    if (pending) return pending;
    const operation = (async () => {
      const real = getBooks().find((book) => book?.wishMerge?.sourceWishId === sourceWishId && !book.isDeleted);
      const wish = getBooks().find((book) => book?.id === sourceWishId);
      if (!real || !wish) return false;
      if (wish.isDeleted && wish.mergedIntoBookId === real.id) return true;
      try {
        await persistWishMergeTombstone(wish, real, real.wishMerge.mergedAt || readNow());
        return true;
      } catch (error) {
        toast(`想读状态重试失败：${error.message}`);
        context.onWishMergeTombstoneFailed?.({
          sourceWishId: wish.id,
          sourceWishTitle: wish.title,
          book: real,
          mergedAt: real.wishMerge.mergedAt || readNow(),
          error,
        });
        return false;
      }
    })().finally(() => {
      wishMergeRetryInflight.delete(sourceWishId);
    });
    wishMergeRetryInflight.set(sourceWishId, operation);
    return operation;
  }

  /** 导入单个文件：统一解析 → 指纹 → 去重/候选确认 → 落盘。 */
  async function importBookFile(file, options = {}) {
    if (!file || typeof context.parseBookFile !== 'function' || typeof context.generateBookFingerprint !== 'function') {
      return null;
    }
    const parsedData = await context.parseBookFile(file);
    const {
      title, author, format, engineType, mimeType, chapters, toc: flat,
    } = parsedData;
    const id = await context.generateBookFingerprint(title, chapters);
    const fields = {
      ...(parsedData.cover ? { coverImage: parsedData.cover } : {}),
      title,
      author,
      format,
      engineType,
      mimeType,
      fileName: file.name,
      fileSize: parsedData.totalSize,
      file,
      chapters,
      toc: flat,
      isPlaceholder: false,
      isDeleted: false,
    };
    if (parsedData.readerFile) {
      fields.readerFile = parsedData.readerFile;
      fields.readerFileName = parsedData.readerFileName;
    } else if (format === 'epub' && Number.isSafeInteger(parsedData.sectionCount) && parsedData.sectionCount > 0) {
      fields.sectionCount = parsedData.sectionCount;
    }
    const books = getBooks();
    const existing = books.find((book) => book.id === id || book.contentFingerprint === id)
      || books.find((book) => !book.isPlaceholder && book.fileName === file.name
        && book.fileSize === file.size && book.title === title && !book.chapters?.length);
    fields.contentFingerprint = id;
    if (existing && !existing.isDeleted && !existing.isPlaceholder) {
      Object.assign(existing, fields, { updatedAt: Date.now() });
      await persistBookSafely(existing);
      void mirrorOriginalFile(existing.id, file);
      toast(`《${title}》已在书架中`);
      return existing;
    }

    let mergeWish = null;
    if (options.detectWishCandidates !== false) {
      const candidates = findWishImportCandidates({ title, author }, books);
      if (candidates.length && typeof context.requestWishImportDecision === 'function') {
        const decision = await context.requestWishImportDecision({
          importedTitle: title,
          importedAuthor: author || '',
          fileName: file.name,
          candidates,
        });
        if (decision?.action === 'reject') {
          toast(`《${file.name}》未导入：另一个文件正在等待想读合并决策`);
          return { status: 'rejected', reason: decision.reason || 'wish-import-decision-pending' };
        }
        if (decision?.action === 'cancel' || !decision) return { status: 'cancelled' };
        if (decision.action === 'merge') {
          mergeWish = books.find((book) => book.id === decision.wishId && book.isPlaceholder && !book.isDeleted);
          if (!mergeWish) return { status: 'cancelled' };
        }
      }
    }

    let result = existing;
    if (existing) {
      Object.assign(existing, fields, { updatedAt: Date.now() });
      if (mergeWish) {
        await finalizeWishMerge(existing, mergeWish, { persistReal: true });
      } else {
        await persistBookSafely(existing);
      }
    } else {
      const createdAt = Date.now();
      const book = {
        id,
        ...fields,
        tags: [],
        notes: [],
        progress: 0,
        readingStatus: 'unread',
        currentChapter: 0,
        progressUpdatedAt: 0,
        readMinutes: 0,
        lastCfi: '',
        lastPage: 1,
        isPinned: false,
        createdAt,
        updatedAt: createdAt,
      };
      try {
        if (mergeWish) {
          await finalizeWishMerge(book, mergeWish, { persistReal: true });
        } else {
          await persistBookSafely(book);
          toast(`已导入《${title}》`);
        }
      } catch (error) {
        toast(`《${title}》导入失败：${error.message}`);
        throw error;
      }
      books.push(book);
      result = books.find((item) => item.id === id);
    }
    void mirrorOriginalFile(id, file);
    nextTick(refreshHeatmap);
    return result;
  }

  /** 批量逐文件导入；取消只跳过当前文件，后续文件继续。 */
  async function importFiles(fileList) {
    const results = [];
    for (const file of Array.from(fileList || [])) {
      try {
        const book = await importBookFile(file);
        results.push(book?.status === 'cancelled' || book?.status === 'rejected'
          ? book
          : { status: 'imported', book });
      } catch (error) {
        toast(`《${file.name}》导入失败：${error.message}`);
        results.push({ status: 'failed', error });
      }
    }
    return results;
  }

  function onPickFiles(event) {
    if (desktopImportEnabled) {
      event.target.value = '';
      toast('桌面版请用导入按钮选择文件');
      return;
    }
    return importFiles(event.target.files).finally(() => { event.target.value = ''; });
  }

  /** 书架导入按钮：网页委托文件选择器，桌面等待金库提交并回读。 */
  async function onImportClick(fileInput) {
    if (!desktopImportEnabled) return fileInput.click();
    if (desktopImportInFlight) return;
    desktopImportInFlight = true;
    try {
      const { importVaultBook } = await import('/vault-bookshelf.mjs');
      const result = await importVaultBook({
        vault: globalThis.readnestDesktop.vault, parseBookFile: context.parseBookFile, deepToRaw, confirm: ask,
        trackCommit: trackVaultCommit,
      });
      if (!result) return;
      setBooks(result.books);
      const message = result.result === 'already-exists' ? '已在金库中' : result.result === 'replaced' ? '已覆盖' : '已导入';
      toast(`《${result.book.title}》${message}`);
    } catch (error) {
      toast(`桌面导入未完成：${error.message}`);
    } finally {
      desktopImportInFlight = false;
    }
  }

  function onDrop(event) {
    state.dragOver = false;
    if (desktopImportEnabled) {
      if (event.dataTransfer?.files?.length) toast('桌面版请用导入按钮选择文件');
      return;
    }
    return importFiles(event.dataTransfer?.files);
  }

  /** 把文件挂载到当前占位书；想读占位与真书 id 不同时继承标签/置顶并墓碑化占位。 */
  async function mountBookFile(file) {
    if (!file) return;
    if (desktopImportEnabled) {
      toast('桌面版请用导入按钮选择文件');
      return;
    }
    const target = mountBook.value;
    const imported = await importBookFile(file, { detectWishCandidates: false });
    if (target && imported && imported.id !== target.id && context.isWish?.(target)) {
      await finalizeWishMerge(imported, target);
    } else if (target && imported && imported.id !== target.id) {
      toast('该文件与占位书的指纹不一致，已作为新书导入；笔记未自动关联');
    }
    context.closeMount?.();
    if (target && imported && (imported.id === target.id || context.isWish?.(target))) {
      await context.openBook?.(imported);
    }
  }

  function onMountPick(event) {
    return mountBookFile(event.target.files?.[0]).finally(() => { event.target.value = ''; });
  }

  function onMountDrop(event) {
    state.mountDrag = false;
    return mountBookFile(event.dataTransfer?.files?.[0]);
  }

  async function togglePin(book) {
    if (!book) return;
    book.isPinned = !book.isPinned;
    book.pinnedAt = Date.now();
    try {
      await persistBookSafely(book);
    } catch {
      // 静默失败与旧书架点击路径保持一致；下一轮同步仍可重试。
    }
  }

  function renameFolder(folder) {
    if (!folder) return;
    const name = promptText('重命名文件夹', folder.name);
    if (!name || !String(name).trim()) return;
    getShelf()?.renameFolder?.(folder.id, String(name).trim());
  }

  async function dissolveFolder(folder) {
    if (!folder) return false;
    const confirmed = await ask(`解散文件夹「${folder.name}」？图书不会被删除。`);
    if (!confirmed) return false;
    context.closeFolderView?.();
    getShelf()?.dissolveFolder?.(folder.id);
    return true;
  }

  function setSort(value) {
    const [by, order] = String(value || '').split(':');
    const shelf = getShelf();
    if (!shelf) return;
    shelf.sort = { by, order };
    persistPreferences();
  }

  function setShelfTheme(theme) {
    state.shelfTheme = theme;
    persistPreferences();
  }

  /** 把书架主题类同步到 body，并保留 body 上其他类名。 */
  function applyShelfThemeClass() {
    const documentRef = context.document || globalThis.document;
    const classList = documentRef?.body?.classList;
    if (!classList) return;
    [...classList].filter((name) => name.startsWith('theme-shelf-')).forEach((name) => classList.remove(name));
    if (state.shelfTheme) classList.add(state.shelfTheme);
  }

  function resetHeatmap() {
    heatmap?.destroy?.();
    heatmap = null;
  }

  /** 加载阅读日志并按需渲染大热力图；Bento 微网格直接消费 state.readingLogs。 */
  async function refreshHeatmap() {
    if (state.view !== 'shelf') return;
    try {
      const logs = await db.getReadingLogs();
      if (state.view !== 'shelf') return;
      state.readingLogs = Array.isArray(logs) ? logs : [];
      const host = getHeatmapHost();
      if (!host) return; // Bento 4×12 微网格无需 DOM 渲染器
      const Renderer = context.HeatmapRenderer;
      if (typeof Renderer !== 'function') return;
      if (!heatmap || heatmap.container !== host) {
        heatmap?.destroy?.();
        heatmap = new Renderer({
          container: host,
          theme: String(state.shelfTheme || '').replace(/^theme-/, ''),
          showDistribution: false,
        });
      }
      if (host !== getHeatmapHost() || !heatmap) return;
      const range = getMetrics()?.periodRange?.value || null;
      if (state.readingPeriod !== 'all' && !range) return;
      heatmap.weeks = state.readingPeriod === 'all' ? 12 : range.weeks;
      const compute = context.computeReadingHeatmap;
      if (typeof compute !== 'function') return;
      const result = compute(state.readingLogs, {
        weeksCount: heatmap.weeks,
        books: getBooks(),
        today: state.periodToday ? new Date(state.periodToday) : undefined,
        dateRange: state.readingPeriod === 'all' ? null : { startDate: range.startDate, endDate: range.endDate },
      });
      heatmap.renderGrid(result.grid, getBooks());
      if (state.readingPeriod !== 'all') host.querySelectorAll?.('.hm-cell').forEach((cell) => {
        if (cell.dataset.date < range.startDate) {
          cell.style.opacity = '0.15';
          cell.title = `${cell.dataset.date}（所选周期外）`;
        }
      });
    } catch (error) {
      console.error('[bookshelf-actions] 热力图渲染失败', error);
    }
  }

  if (!state.boards || typeof state.boards !== 'object') state.boards = {};
  for (const key of Object.keys(READING_BOARD_FALLBACK_POOL)) {
    const board = state.boards[key] && typeof state.boards[key] === 'object'
      ? state.boards[key]
      : (state.boards[key] = {});
    const peek = readingBoard.peek(key);
    board.page = Number.isFinite(Number(board.page)) ? Number(board.page) : 0;
    board.loading = board.loading === true;
    board.source = peek.source;
    board.sourceUpdatedAt = Number(peek.updatedAt) || 0;
    board.updatedAt = board.sourceUpdatedAt;
    board.error = '';
    board.items = boardItems(key, peek.items);
  }
  if (shouldAutoWarmReadingBoards) {
    void Promise.resolve()
      .then(refreshReadingBoards)
      .catch(error => console.warn('[bookshelf-actions] 风向标温备失败，已降级保留 L2/L3', error));
  }
  function candidateBooks(candidate) {
    const source = Array.isArray(candidate)
      ? candidate
      : typeof context.getCandidateBooks === 'function'
        ? context.getCandidateBooks()
        : getBooks();
    return (Array.isArray(source) ? source : []).filter(alive);
  }

  function enterBatchMode(initialBookId) {
    setBatchMode(state, true);
    const selected = selectionOf(state);
    selected.clear();
    const id = String(initialBookId ?? '').trim();
    if (id && getBooks().some((book) => book.id === id && alive(book))) selected.add(id);
    return true;
  }

  function exitBatchMode() {
    setBatchMode(state, false);
    selectionOf(state).clear();
    return false;
  }

  function toggleBatchMode() {
    return state.isBatchMode ? exitBatchMode() : enterBatchMode();
  }

  function toggleSelectBook(bookId) {
    const id = String(bookId ?? '').trim();
    if (!id || !getBooks().some((book) => book.id === id && alive(book))) return false;
    const selected = selectionOf(state);
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    return selected.has(id);
  }

  function clearSelection() {
    selectionOf(state).clear();
  }

  function selectAllBooks(candidate) {
    const selected = selectionOf(state);
    selected.clear();
    for (const book of candidateBooks(candidate)) selected.add(book.id);
    return selected.size;
  }

  function invertSelection(candidate) {
    const selected = selectionOf(state);
    const next = new Set();
    for (const book of candidateBooks(candidate)) {
      if (!selected.has(book.id)) next.add(book.id);
    }
    selected.clear();
    for (const id of next) selected.add(id);
    return selected.size;
  }

  async function batchMarkFinished() {
    const plan = resolveBatchOperation([...selectionOf(state)], 'markRead');
    if (!plan.ok) {
      toast('请先选择图书');
      return 0;
    }
    const idSet = new Set(plan.selectedIds);
    const finishedAt = Date.now();
    let count = 0;
    for (const book of getBooks()) {
      if (!idSet.has(book.id) || !alive(book)) continue;
      try {
        markBookFinishedInBatch(book, finishedAt);
        await persistBook(context, book);
        count += 1;
      } catch (error) {
        toast(`《${book.title || book.id}》标记失败：${error.message}`);
      }
    }
    clearSelection();
    refreshBooks();
    if (count) toast(`已将 ${count} 本书标记为读完`);
    return count;
  }

  /**
   * 打开批量移入文件夹弹层。
   *
   * D-08：记录打开它的持久触发器，并在渲染后把初始焦点放到名称输入；
   * 首选输入缺失时不阻断打开，交由调用方与容器兜底。
   *
   * @param {Array<string>|null} targetBookIds 目标书籍 ID；null 表示沿用当前批选
   * @param {Object|null} [trigger] 打开按钮；缺省时取当前焦点元素
   * @param {Function|null} [closeHook] 统一关闭入口；由 modal-controller 传入时成功移入也走该入口
   * @returns {boolean} 是否打开（无候选书籍时返回 false）
   */
  function openMoveFolderModal(targetBookIds, trigger = null, closeHook = null) {
    const requested = targetBookIds == null ? [...selectionOf(state)] : targetBookIds;
    const idSet = new Set(uniqueIds(requested));
    const ids = getBooks()
      .filter((book) => idSet.has(book.id) && alive(book))
      .map((book) => book.id);
    if (!ids.length) {
      folderSheetCloseHook = null;
      toast('请先选择图书');
      return false;
    }
    folderSheetCloseHook = typeof closeHook === 'function' ? closeHook : null;
    const sheet = folderSheetOf(state);
    sheet.bookIds = ids;
    sheet.name = '';
    sheet.open = true;
    folderSheetTrigger = trigger || focusDocument?.activeElement || null;
    nextTick(() => {
      try {
        const input = focusDocument?.getElementById?.('folder-sheet-name');
        if (input && typeof input.focus === 'function') input.focus({ preventScroll: true });
      } catch (error) {
        console.warn('[bookshelf] 文件夹弹层初始聚焦失败', error);
      }
    });
    return true;
  }

  /**
   * 关闭批量移入文件夹弹层：清空队列并把焦点交还打开触发器。
   *
   * 直接关闭、Esc 与成功移入都走这里，保证三条路径的关闭语义一致。
   *
   * @returns {void}
   */
  function closeMoveFolderModal() {
    folderSheetCloseHook = null;
    const sheet = folderSheetOf(state);
    const wasOpen = Boolean(sheet.open);
    sheet.open = false;
    sheet.name = '';
    sheet.bookIds = [];
    const target = folderSheetTrigger;
    folderSheetTrigger = null;
    if (!wasOpen || !target) return;
    nextTick(() => {
      try {
        if (typeof target.focus === 'function') target.focus({ preventScroll: true });
      } catch (error) {
        console.warn('[bookshelf] 文件夹弹层焦点恢复失败', error);
      }
    });
  }

  async function moveBooksToFolder(bookIds, targetFolderId) {
    const ids = uniqueIds(bookIds);
    const folders = readFolders(context, state);
    const folder = folders.find((item) => String(item.id) === String(targetFolderId));
    if (!folder) {
      toast('目标文件夹不存在');
      return false;
    }
    if (!ids.length) {
      toast('请先选择图书');
      return false;
    }

    const idSet = new Set(ids);
    const updatedAt = Date.now();
    const touched = [];
    for (const book of getBooks()) {
      if (!idSet.has(book.id) || !alive(book)) continue;
      book.folderId = folder.id;
      book.updatedAt = updatedAt;
      touched.push(book);
    }
    if (!touched.length) {
      toast('没有可流转的图书');
      return false;
    }

    await Promise.all(touched.map((book) => persistBook(context, book)));
    for (const item of folders) {
      const before = Array.isArray(item.bookIds) ? item.bookIds.length : 0;
      item.bookIds = (Array.isArray(item.bookIds) ? item.bookIds : [])
        .filter((id) => !idSet.has(id));
      if (item.bookIds.length !== before) item.updatedAt = updatedAt;
    }
    folder.bookIds = [...new Set([...(folder.bookIds || []), ...touched.map((book) => book.id)])];
    folder.updatedAt = updatedAt;

    const selected = selectionOf(state);
    for (const id of touched.map((book) => book.id)) selected.delete(id);
    const closeHook = folderSheetCloseHook;
    if (typeof closeHook === 'function') closeHook();
    else closeMoveFolderModal();
    refreshBooks();
    toast(`已移入「${folder.name}」`);
    return true;
  }

  async function confirmMoveToFolder(targetFolderId) {
    return moveBooksToFolder(folderSheetOf(state).bookIds, targetFolderId);
  }

  async function removeFromFolder(bookIds) {
    const ids = uniqueIds(bookIds);
    if (!ids.length) return 0;
    const idSet = new Set(ids);
    const updatedAt = Date.now();
    const touched = [];
    for (const book of getBooks()) {
      if (!idSet.has(book.id) || !alive(book)) continue;
      book.folderId = null;
      book.updatedAt = updatedAt;
      touched.push(book);
    }
    await Promise.all(touched.map((book) => persistBook(context, book)));
    removeFolderReferences(context, state, touched.map((book) => book.id), updatedAt);
    refreshBooks();
    if (touched.length) toast(`已将 ${touched.length} 本书移出文件夹`);
    return touched.length;
  }

  async function createFolderAndMove(folderName, bookIds) {
    const name = String(folderName ?? '').trim();
    if (!name) {
      toast('请输入文件夹名称');
      return false;
    }
    const ids = uniqueIds(bookIds?.length ? bookIds : folderSheetOf(state).bookIds);
    if (!ids.length) {
      toast('请先选择图书');
      return false;
    }
    const folders = readFolders(context, state);
    let folder = folders.find((item) => item.name === name);
    if (!folder) {
      folder = {
        id: `folder_${Date.now().toString(36)}_${++folderSequence}`,
        name,
        bookIds: [],
        updatedAt: Date.now(),
      };
      folders.push(folder);
    }
    return moveBooksToFolder(ids, folder.id);
  }

  async function executeDeleteBooks(bookIds, options = {}) {
    const ids = uniqueIds(bookIds);
    if (!ids.length) return 0;

    if (desktopRemoveEnabled()) {
      const vault = getDesktopVault();
      const bookById = new Map(getBooks().map((book) => [book.id, book]));
      const vaultTargets = [];
      const localIds = [];
      for (const id of ids) {
        const book = bookById.get(id);
        if (book?.recordId && book?.versionId) vaultTargets.push(book);
        else localIds.push(id);
      }
      const deletedIds = [];
      const failures = [];
      if (vaultTargets.length) {
        context.beforeDeleteBooks?.(vaultTargets.map((book) => book.id));
        const { removeVaultBook } = await import('/vault-bookshelf.mjs');
        // 逐本提交：金库命令按当前 revision 串行，避免批量并发撞 revision 冲突。
        for (const book of vaultTargets) {
          try {
            await trackVaultCommit(() => removeVaultBook(vault, { recordId: book.recordId, versionId: book.versionId }));
            deletedIds.push(book.id);
          } catch (error) {
            console.error('[bookshelf-actions] 桌面金库移除失败', book.recordId, error);
            failures.push({ book, error });
          }
        }
      }
      if (localIds.length) {
        context.beforeDeleteBooks?.(localIds);
        const settled = await Promise.allSettled(localIds.map((id) => (
          db && typeof db.deleteBook === 'function'
            ? db.deleteBook(id)
            : Promise.reject(new Error('缺少本地删除驱动'))
        )));
        localIds.forEach((id, index) => {
          const ok = settled[index].status === 'fulfilled' && settled[index].value !== false;
          if (ok) deletedIds.push(id);
          else failures.push({ book: bookById.get(id), error: settled[index].reason });
        });
      }
      if (!deletedIds.length) {
        toast(options.failureMessage || `移除失败：${failures[0]?.error?.message || '金库未确认删除'}`);
        return 0;
      }

      let shelf = null;
      if (vaultTargets.length) {
        try {
          shelf = await (await import('/vault-bookshelf.mjs')).loadVaultBooks(vault);
        } catch (error) {
          console.warn('[bookshelf-actions] 移除后书架刷新失败', error);
        }
      }
      const deletedSet = new Set(deletedIds);
      const selected = selectionOf(state);
      for (const id of deletedIds) selected.delete(id);
      removeFolderReferences(context, state, deletedIds, Date.now());
      const nextBooks = shelf?.books || getBooks().filter((book) => !deletedSet.has(book.id));
      setBooks(nextBooks);
      if (!nextBooks.some(alive)) exitBatchMode();
      try {
        context.onBooksDeleted?.(deletedIds);
      } catch (error) {
        console.warn('[bookshelf-actions] 删除后的索引放行通知失败', error);
      }
      refreshBooks();
      toast(failures.length
        ? `已处理 ${deletedIds.length} 本，${failures.length} 本失败：${failures[0]?.error?.message || '金库拒绝'}`
        : (options.successMessage || `已从书架移除 ${deletedIds.length} 本书，正文与笔记保留在归档中`));
      return deletedIds.length;
    }

    if (!db || typeof db.deleteBook !== 'function') {
      toast('缺少本地删除驱动');
      return 0;
    }

    context.beforeDeleteBooks?.(ids);
    const settled = await Promise.allSettled(ids.map((id) => db.deleteBook(id)));
    // 物理删除返回 false 表示记录不存在；只有 fulfilled 且未显式失败才算删除成功。
    const deletedIds = ids.filter((_, index) => settled[index].status === 'fulfilled'
      && settled[index].value !== false);
    const failedCount = ids.length - deletedIds.length;
    if (!deletedIds.length) {
      toast(options.failureMessage || '删除失败，本地正文未移除');
      return 0;
    }

    // 只有数据库删除成功后才通知索引镜像；取消或失败路径不会到达这里。
    try {
      context.onBooksDeleted?.(deletedIds);
    } catch (error) {
      console.warn('[bookshelf-actions] 删除后的索引放行通知失败', error);
    }

    const deletedSet = new Set(deletedIds);
    const selected = selectionOf(state);
    for (const id of deletedIds) selected.delete(id);
    const nextBooks = getBooks().filter((book) => !deletedSet.has(book.id));
    removeFolderReferences(context, state, deletedIds, Date.now());
    setBooks(nextBooks);
    if (!nextBooks.some(alive)) exitBatchMode();
    refreshBooks();
    toast(options.successMessage || (failedCount
      ? `已删除 ${deletedIds.length} 本书，${failedCount} 本删除失败`
      : `已删除 ${deletedIds.length} 本书`));
    return deletedIds.length;
  }

  async function confirmDeleteSingleBook(book) {
    if (!book?.id) return false;
    const confirmed = await ask(desktopRemoveEnabled() && book.recordId
      ? `从书架移除《${book.title || book.id}》？正文、笔记与进度会保留在金库归档中。`
      : `移除《${book.title || book.id}》？本机保存的正文与笔记将被删除。`);
    if (!confirmed) return false;
    return (await executeDeleteBooks([book.id])) > 0;
  }

  /** 旧记录（chapters 为空）才显示“重扫目录”；桌面桥必须提供窄写通道。 */
  function canRescanVaultBook(book) {
    return Boolean(book?.recordId && book?.versionId
      && typeof getDesktopVault()?.rescanChapters === 'function'
      && (!Array.isArray(book.chapters) || book.chapters.length === 0));
  }

  /**
   * 用金库自存源字节重新解析目录并补写 chapters；不接受路径参数，失败如实回显。
   * @param {Object} book 书架条目（含 recordId/versionId）。
   * @returns {Promise<boolean>} 是否成功写入。
   */
  async function rescanVaultBook(book) {
    if (!canRescanVaultBook(book)) return false;
    if (typeof context.parseBookFile !== 'function') {
      toast('解析器未注入，暂时无法重扫目录');
      return false;
    }
    const confirmed = await ask(`重新解析《${book.title || book.id}》的原书以补全目录？不会改动正文与笔记。`);
    if (!confirmed) return false;
    try {
      const { hydrateVaultBook, rescanVaultChapters, loadVaultBooks } = await import('/vault-bookshelf.mjs');
      const vault = getDesktopVault();
      const hydrated = await hydrateVaultBook(vault, { ...book });
      const parsed = await context.parseBookFile(hydrated.file);
      // 只把目录骨架送过 IPC；正文 content 留在渲染侧内存，不进金库清单。
      const chapters = (Array.isArray(parsed?.chapters) ? parsed.chapters : [])
        .map((chapter) => ({ title: chapter?.title, href: chapter?.href }));
      if (!chapters.length) {
        toast('该原书没有解析出章节目录，未写入金库');
        return false;
      }
      await trackVaultCommit(() => rescanVaultChapters(vault, {
        recordId: book.recordId,
        versionId: book.versionId,
        chapters,
      }));
      const shelf = await loadVaultBooks(vault);
      setBooks(shelf.books);
      refreshBooks();
      toast(`已补全目录：${chapters.length} 章`);
      return true;
    } catch (error) {
      console.error('[bookshelf-actions] 重扫目录失败', book.recordId, error);
      toast(`重扫目录失败：${error?.message || error}`);
      return false;
    }
  }

  /**
   * 从想读中移除单条占位书。
   *
   * 确认后复用 `executeDeleteBooks()` 的本地删除链路：只有数据库删除成功才更新
   * 列表、计数、选集与文件夹引用；取消不写入，失败保留条目并提示失败。
   *
   * @param {Object} book 目标想读记录。
   * @returns {Promise<boolean>} 是否真正删除成功。
   */
  async function removeWish(book) {
    if (!book?.id) return false;
    const title = book.title || book.id;
    const confirmed = await ask(`从想读中移除《${title}》？只移除这条想读记录，不影响其他书籍。`);
    if (!confirmed) return false;
    const removed = await executeDeleteBooks([book.id], {
      failureMessage: `移除失败：《${title}》仍保留在想读中`,
      successMessage: `已从想读移除《${title}》`,
    });
    return removed > 0;
  }

  async function batchDeleteBooks() {
    const plan = resolveBatchOperation([...selectionOf(state)], 'delete');
    if (!plan.ok) {
      toast('请先选择图书');
      return 0;
    }
    const confirmed = await ask(desktopRemoveEnabled()
      ? `从书架移除选中的 ${plan.selectedIds.length} 本书？正文、笔记与进度会保留在金库归档中。`
      : `删除选中的 ${plan.selectedIds.length} 本书？本地正文与笔记将被移除。`);
    if (!confirmed) return 0;
    return executeDeleteBooks(plan.selectedIds);
  }

  function setShelfViewMode(mode) {
    const next = normalizeViewMode(mode);
    state.viewMode = next;
    if (Object.prototype.hasOwnProperty.call(state, 'shelfView')) state.shelfView = next;
    const storage = context.storage
      || (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
    try {
      storage?.setItem?.(SHELF_VIEW_MODE_KEY, String(deepToRaw(next)));
    } catch {
      // 隐私模式下保持内存态可用。
    }
    context.persistPreferences?.();
    context.onViewModeChange?.(next);
    return next;
  }

  /**
   * 打开已绑定的外部书架；未绑定时引导用户前往设置页完成联动。
   * @returns {Promise<void>} 桥接结果由 toast 与状态位反馈，不向调用方抛出。
   */
  async function openShelfLauncher() {
    if (state.shelfLauncherBusy) return;
    state.shelfLauncherBusy = true;
    try {
      const launcher = globalThis.readnestDesktop?.launcher;
      if (typeof launcher?.status !== 'function' || typeof launcher.open !== 'function') {
        toast('桌面书架联动桥未就绪');
        openSettings();
        return;
      }
      const response = await launcher.status();
      const receipt = response?.ok === true ? response.value : response;
      if (receipt?.state !== 'bound') {
        toast('先到 设置 → 书架联动 绑定书架');
        openSettings();
        return;
      }
      const openResponse = await launcher.open();
      const openReceipt = openResponse?.ok === true ? openResponse.value : openResponse;
      if (openResponse?.ok === false || openReceipt?.opened !== true) {
        const code = openResponse?.code || openReceipt?.code || 'launcher-open-failed';
        const message = openResponse?.message || openReceipt?.message || '系统浏览器未能打开书架';
        toast(`${code}：${message}`);
        return;
      }
      toast('已打开书架');
    } catch (error) {
      toast(`${error?.code || 'launcher-open-failed'}：${error?.message || String(error)}`);
    } finally {
      state.shelfLauncherBusy = false;
    }
  }

  return {
    enterBatchMode,
    exitBatchMode,
    toggleBatchMode,
    toggleSelectBook,
    selectAllBooks,
    invertSelection,
    clearSelection,
    batchMarkFinished,
    openMoveFolderModal,
    closeMoveFolderModal,
    confirmMoveToFolder,
    removeFromFolder,
    createFolderAndMove,
    startBookDrag,
    endBookDrag,
    onBookDragOver: (book, event) => markDropTarget('book', book?.id, event),
    onBookDragLeave: (book) => leaveDropTarget('book', book?.id),
    onFolderDragOver: (folder, event) => markDropTarget('folder', folder?.id, event),
    onFolderDragLeave: (folder) => leaveDropTarget('folder', folder?.id),
    dropBookOnBook,
    dropBookOnFolder,
    confirmDeleteSingleBook,
    canRescanVaultBook,
    rescanVaultBook,
    removeWish,
    executeDeleteBooks,
    batchDeleteBooks,
    setShelfViewMode,
    openShelfLauncher,
    entryKey,
    mountBook,
    tagOptions,
    tagPresets,
    displayDate,
    displayWishDateTime,
    sortValue,
    setReadingPeriod,
    openWish,
    wishTitles,
    isWishTitle,
    openWishForm,
    cancelWishForm,
    submitWishForm,
    editBookInfo,
    exportBook,
    exportSelected,
    exportNotes,
    addToReadingWish,
    boardItems,
    rotateBoard,
    refreshReadingBoards,
    onCardClick,
    openStaleBook,
    continueReading,
    importBookFile,
    importFiles,
    retryWishMerge,
    onPickFiles,
    onImportClick,
    desktopImportEnabled,
    onDrop,
    mountBookFile,
    onMountPick,
    onMountDrop,
    togglePin,
    renameFolder,
    dissolveFolder,
    setSort,
    setShelfTheme,
    applyShelfThemeClass,
    refreshHeatmap,
    resetHeatmap,
    setVaultCommitReporter(reporter) {
      trackVaultCommit = reporter;
    },
  };
}

/**
 * 内置纯内存自测套件。
 * @returns {Promise<boolean>} 全部断言通过时返回 true，否则抛出 Error
 */
export async function __testBookshelfActionsSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[bookshelf-actions] ${message}`);
  };
  const book = (id, extra = {}) => ({
    id,
    title: id,
    tags: [],
    notes: [],
    isDeleted: false,
    readingStatus: 'reading',
    updatedAt: 1,
    ...extra,
  });
  const state = {
    isBatchMode: false,
    selectedBookIds: new Set(),
    viewMode: 'card',
    folderSheet: { open: false, name: '', bookIds: [] },
    boards: { weread: { page: 0, loading: false, items: [] } },
  };
  const books = [
    book('a'),
    book('b'),
    book('c'),
    book('tombstone', { isDeleted: true }),
  ];
  const folders = [{ id: 'f1', name: '已建文件夹', bookIds: [], updatedAt: 1 }];
  const saved = [];
  const deleted = [];
  const storage = new Map();
  const actions = createBookshelfActions({
    state,
    getBooks: () => books,
    setBooks: (next) => { books.splice(0, books.length, ...next); },
    getFolders: () => folders,
    db: {
      async saveBook(value) { saved.push(value); return value.id; },
      async deleteBook(id) { deleted.push(id); return true; },
    },
    storage: {
      setItem: (key, value) => storage.set(key, String(value)),
      getItem: (key) => storage.get(key) ?? null,
    },
    showToast: () => {},
    confirm: async () => true,
    setTimeout: (fn) => { fn(); return 0; },
    fetch: async () => { throw new Error('offline'); },
    autoWarmReadingBoards: false,
    scheduleSync: () => {},
  });

  actions.enterBatchMode('a');
  assert(state.isBatchMode === true, '批量模式应开启');
  assert(state.selectedBookIds.has('a') && state.selectedBookIds.size === 1, '初始图书应被选中');
  actions.toggleSelectBook('b');
  assert(state.selectedBookIds.has('b'), '单选反转应加入图书');
  actions.toggleSelectBook('b');
  assert(!state.selectedBookIds.has('b'), '单选反转应移除图书');
  actions.selectAllBooks();
  assert(state.selectedBookIds.size === 3 && !state.selectedBookIds.has('tombstone'), '全选应排除墓碑');
  actions.invertSelection();
  assert(state.selectedBookIds.size === 0, '全选后反选应为空');
  actions.toggleSelectBook('a');
  actions.toggleSelectBook('b');
  actions.invertSelection();
  assert(state.selectedBookIds.size === 1 && state.selectedBookIds.has('c'), '反选应只保留未选项');
  actions.clearSelection();
  assert(state.selectedBookIds.size === 0, '清空选择应生效');

  actions.toggleSelectBook('a');
  await actions.batchMarkFinished();
  const finished = books.find((item) => item.id === 'a');
  assert(finished.readCount === 1, '批量完结应自增 readCount');
  assert(finished.finishHistory?.length === 1, '批量完结应压入 finishHistory');
  assert(finished.readingStatus === 'finished', '批量完结应更新 readingStatus');
  assert(Number.isFinite(finished.updatedAt) && state.selectedBookIds.size === 0, '完结后应清空选择');

  actions.enterBatchMode('a');
  actions.toggleSelectBook('b');
  actions.openMoveFolderModal();
  assert(state.folderSheet.open && state.folderSheet.bookIds.length === 2, '文件夹弹窗应记录目标队列');
  await actions.confirmMoveToFolder('f1');
  assert(books.find((item) => item.id === 'a').folderId === 'f1', '移入文件夹应更新 folderId');
  assert(folders[0].bookIds.includes('a') && folders[0].bookIds.includes('b'), '文件夹引用应同步');
  await actions.removeFromFolder(['a']);
  assert(books.find((item) => item.id === 'a').folderId === null, '移出文件夹应清空 folderId');
  assert(!folders[0].bookIds.includes('a'), '移出文件夹应删除引用');
  await actions.createFolderAndMove('新文件夹', ['b']);
  assert(books.find((item) => item.id === 'b').folderId !== null, '新建文件夹后图书应归属新文件夹');
  assert(folders.some((item) => item.name === '新文件夹'), '新文件夹应写入文件夹列表');

  actions.exitBatchMode();
  const dragData = new Map();
  const dataTransfer = {
    effectAllowed: '',
    dropEffect: '',
    setData: (type, value) => dragData.set(type, String(value)),
    getData: (type) => dragData.get(type) || '',
  };
  const sourceBook = books.find((item) => item.id === 'b');
  const targetBook = books.find((item) => item.id === 'c');
  assert(actions.startBookDrag(sourceBook, { dataTransfer }), '普通图书应可进入拖拽态');
  const dragEvent = { dataTransfer, preventDefault() {}, stopPropagation() {} };
  assert(actions.onBookDragOver(targetBook, dragEvent), '拖到其他图书应进入吸附态');
  assert(state.dragOverTargetId === 'book:c', '吸附目标应记录书目标识');
  await actions.dropBookOnBook(targetBook, dragEvent);
  assert(
    books.find((item) => item.id === 'b').folderId === books.find((item) => item.id === 'c').folderId,
    '图书互投应生成同一归属文件夹',
  );
  assert(folders.some((folder) => folder.name.startsWith('拖拽合集 · c')), '图书互投应创建自动合集');
  assert(!state.dragBookId && !state.dragOverTargetId, '投放完成后应清空拖拽状态');
  const targetFolder = folders.find((folder) => folder.id === 'f1');
  const folderSource = books.find((item) => item.id === 'c');
  assert(actions.startBookDrag(folderSource, { dataTransfer }), '文件夹投放源图书应可拖拽');
  await actions.dropBookOnFolder(targetFolder, dragEvent);
  assert(folderSource.folderId === targetFolder.id && targetFolder.bookIds.includes('c'),
    '拖到已有文件夹应直接迁移归属');

  const originalVue = globalThis.Vue;
  try {
    const rawBook = book('proxy-book', { folderId: null, nested: { value: 1 } });
    const proxyHandler = {
      get(target, key) {
        if (key === '__raw') return target;
        const value = Reflect.get(target, key);
        return value && typeof value === 'object' ? new Proxy(value, proxyHandler) : value;
      },
    };
    globalThis.Vue = { toRaw: (value) => value?.__raw || value };
    books.push(new Proxy(rawBook, proxyHandler));
    await actions.createFolderAndMove('Proxy 文件夹', ['proxy-book']);
    const persistedProxy = saved.find((item) => item.id === 'proxy-book');
    assert(persistedProxy && Object.getPrototypeOf(persistedProxy) === Object.prototype,
      'Vue Proxy 应在落盘前被 deepToRaw 脱敏');
    assert(persistedProxy.nested.value === 1 && !persistedProxy.__raw, '脱敏应保留深层普通字段');
  } finally {
    if (originalVue === undefined) delete globalThis.Vue;
    else globalThis.Vue = originalVue;
  }

  const firstBoardPage = actions.boardItems('weread');
  const expectedBoardPageLength = Math.min(BOARD_PAGE_SIZE, BOARD_POOLS.weread.length);
  assert(firstBoardPage.length === expectedBoardPageLength,
    `风向标首页长度应动态对齐 BOARD_PAGE_SIZE（期望 ${expectedBoardPageLength}，实际 ${firstBoardPage.length}）`);
  state.boards.weread.page = 1;
  const secondBoardPage = actions.boardItems('weread');
  assert(secondBoardPage[0] !== firstBoardPage[0], '风向标换页应滚动到下一批条目');
  await actions.rotateBoard('weread');
  assert(state.boards.weread.page === 2 && state.boards.weread.loading === false,
    '风向标轮换完成后页码应递增且释放 loading');

  const wishCount = books.length;
  await actions.addToReadingWish({ title: '想读测试', author: '测试作者' });
  assert(books.length === wishCount + 1, '愿望单应新增占位书');
  const wishBook = books.find((item) => item.title === '想读测试');
  assert(wishBook?.isPlaceholder && wishBook.readingStatus === 'wish', '愿望单条目应为 wish 占位书');
  assert(Number.isFinite(wishBook.wishAddedAt), '愿望单时间戳必须是数字毫秒');
  await actions.togglePin(wishBook);
  assert(wishBook.isPinned === true && Number.isFinite(wishBook.pinnedAt), '置顶切换应写入布尔值与毫秒时间戳');
  const savedWish = saved.find((item) => item.id === wishBook.id);
  assert(savedWish && savedWish !== wishBook && Object.getPrototypeOf(savedWish) === Object.prototype,
    '置顶落盘前必须通过 deepToRaw 脱敏');

  actions.enterBatchMode('a');
  await actions.batchDeleteBooks();
  assert(deleted.includes('a'), '批量删除应调用 db.deleteBook');
  assert(!books.some((item) => item.id === 'a'), '删除后应从内存列表剔除');
  assert(!folders.some((folder) => folder.bookIds.includes('a')), '删除后应清理文件夹引用');
  assert(!state.selectedBookIds.has('a'), '删除后应收敛选择集合');

  assert(actions.setShelfViewMode('bar') === 'bar' && state.viewMode === 'bar', '视图切换应写入状态');
  assert(storage.get(SHELF_VIEW_MODE_KEY) === 'bar', '视图偏好应持久化到指定键');
  actions.setShelfViewMode('card');
  assert(state.viewMode === 'card', '视图模式应可切回卡片');
  actions.exitBatchMode();
  assert(state.isBatchMode === false && state.selectedBookIds.size === 0, '退出批量模式应清空选择');

  // FEAT-VAULT C1：导入解析入库成功后，后台派发原书二进制镜像（可注入 hook 优先）
  const mirroredOriginals = [];
  const importBooks = [];
  const importActions = createBookshelfActions({
    state: {
      selectMode: false, isBatchMode: false, selectedBookIds: new Set(),
      dragBookId: '', dragOverTargetId: '', dragOver: false, mountBookId: '', mountDrag: false,
      viewMode: 'card', boards: { weread: { page: 0, loading: false, items: [] } },
    },
    getBooks: () => importBooks,
    db: { async saveBook(value) { return value.id; } },
    storage: { setItem: () => {}, getItem: () => null },
    showToast: () => {},
    setTimeout: (fn) => { fn(); return 0; },
    fetch: async () => { throw new Error('offline'); },
    autoWarmReadingBoards: false,
    scheduleSync: () => {},
    saveBookNow: async () => {},
    parseBookFile: async () => ({
      title: '金库书', author: '作者', format: 'epub', engineType: 'foliate',
      mimeType: 'application/epub+zip', chapters: [{ title: '第一章', content: '正文' }],
      toc: [], totalSize: 10, cover: null,
    }),
    generateBookFingerprint: async () => 'bk_st_vault_01',
    mirrorOriginalFile: (bookId, file) => {
      mirroredOriginals.push({ bookId, name: file?.name });
      return Promise.resolve(true);
    },
  });
  await importActions.importFiles([{ name: '金库书.epub', size: 10 }]);
  assert(mirroredOriginals.length === 1, '导入成功后应后台派发一次原书镜像');
  assert(mirroredOriginals[0].bookId === 'bk_st_vault_01' && mirroredOriginals[0].name === '金库书.epub',
    '镜像派发应携带指纹 ID 与原书文件');
  assert(importBooks.length === 1 && importBooks[0].isPlaceholder === false,
    '导入图书应正常入库且非占位态');
  await importActions.importFiles([{ name: '金库书.epub', size: 10 }]);
  assert(mirroredOriginals.length === 2 && importBooks.length === 1,
    '重复导入命中同一指纹时应安全覆写并再次镜像，不新增图书');
  return true;
}
