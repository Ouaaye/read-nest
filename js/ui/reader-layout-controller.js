/**
 * @module ui/reader-layout-controller
 * @description Reader chrome helpers: typography popover lifecycle, active TOC
 * smooth-scroll following and header progress formatting. Typography mutations
 * and finish settlement live in `reader-actions.js`; TOC highlight is driven by
 * the Vue template from `state.activeTocIndex`; this controller owns scrolling.
 */

import { scrollActiveTocItem } from './reader-drawer-controller.js';
import { READER_LAYOUT_VERSION } from './settings-controller.js';

const OUTSIDE_CLOSE_DELAY = 120;
const TOC_SYNC_DELAY = 60;
const noop = () => {};

/** 从当前 relocate 快照判断悬浮完结入口；滚动单栏由章节底栏独立呈现。 */
export function isFinishLocation(location, pdf, columns) {
  if (!location) return false;
  if (pdf) return location.numPages > 0 && location.pageNumber === location.numPages
    && location.percent >= 99.5;
  return columns === 2 && location.atBookEnd === true;
}

/**
 * Create an isolated reader-layout presentation controller.
 *
 * @param {Object} [options]
 * @param {(value:boolean)=>{value:boolean}} [options.createRef] Vue ref factory.
 * @param {Document|null} [options.document] Injected document.
 * @param {Function} [options.setTimeout] Injected timer.
 * @param {Function} [options.clearTimeout] Injected timer canceller.
 * @param {boolean|(() => boolean)} [options.prefersReducedMotion] Host reduced-motion
 *   preference; when true the active-TOC scroll requests `auto` instead of `smooth`.
 * @returns {Object} Popover state and reader layout helpers.
 */
export function createReaderLayoutController(options = {}) {
  const doc = options.document || null;
  const createRef = typeof options.createRef === 'function'
    ? options.createRef
    : value => ({ value });
  const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : () => 0;
  const clearTimer = typeof options.clearTimeout === 'function' ? options.clearTimeout : noop;
  const reducedMotionPreference = options.prefersReducedMotion;
  const showTypographyPopover = createRef(false);
  const forwardedPointerDowns = new WeakSet();

  let cancelClose = noop;
  let tocScrollTimer = 0;
  let lastTocIndex = -1;
  let listenersBound = false;
  let outsidePointerDownHandler = null;
  let disposed = false;

  /**
   * 读取宿主减弱动效偏好。
   * 优先使用注入的布尔值/函数；否则读取注入 document 或全局 window 的媒体查询。
   * 媒体查询缺失或异常时按“未开启减弱动效”处理。
   *
   * @returns {boolean}
   */
  function hostPrefersReducedMotion() {
    try {
      if (typeof reducedMotionPreference === 'function') return Boolean(reducedMotionPreference());
      if (typeof reducedMotionPreference === 'boolean') return reducedMotionPreference;
      const view = doc?.defaultView || (typeof globalThis !== 'undefined' ? globalThis.window : null);
      return Boolean(view?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
    } catch {
      return false;
    }
  }

  function clearCloseTimer() {
    const cancel = cancelClose;
    cancelClose = noop;
    cancel();
  }

  function closeTypographyPopover() {
    clearCloseTimer();
    showTypographyPopover.value = false;
  }

  function scheduleCloseTypographyPopover(signal) {
    if (disposed || signal?.aborted) return;
    clearCloseTimer();
    const cancel = () => {
      clearTimer(timer);
      signal?.removeEventListener('abort', clearCloseTimer);
    };
    const timer = setTimer(() => {
      if (cancelClose === cancel) closeTypographyPopover();
    }, OUTSIDE_CLOSE_DELAY);
    cancelClose = cancel;
    signal?.addEventListener('abort', clearCloseTimer, { once: true });
  }

  function bindGlobalDismissListeners() {
    if (listenersBound || !doc?.addEventListener || disposed) return;
    listenersBound = true;
    outsidePointerDownHandler = event => {
      if (disposed || forwardedPointerDowns.delete(event)) return;
      if (showTypographyPopover.value
        && !event.target?.closest?.('[data-typography-trigger], [data-typography-popover]')) {
        const bodyPress = event.type === 'readnest-body-press' ? event.detail : null;
        if (event.type === 'readnest-body-press') {
          event.preventDefault();
          // PDF 正文的原生按下事件也会冒泡到宿主，保留可随正文解绑取消的关闭任务。
          if (bodyPress?.pointerEvent) forwardedPointerDowns.add(bodyPress.pointerEvent);
        }
        scheduleCloseTypographyPopover(bodyPress?.signal);
      }
    };
    // Escape 统一由 keyboard-controller 路由到 modal-controller，避免 document/window 双监听双关。
    doc.addEventListener('pointerdown', outsidePointerDownHandler);
    doc.addEventListener('readnest-body-press', outsidePointerDownHandler);
  }

  function toggleTypographyPopover() {
    if (disposed) return false;
    clearCloseTimer();
    showTypographyPopover.value = !showTypographyPopover.value;
    if (showTypographyPopover.value) bindGlobalDismissListeners();
    return showTypographyPopover.value;
  }

  /**
   * 目录跟随滚动：接收 handleRelocate 换算后的展平目录条目索引，
   * 在 60ms 去抖内把对应目录项滚动到视口内最近位置；普通偏好使用平滑滚动，
   * 宿主开启减弱动效时降级为即时滚动。
   * 高亮样式由模板依据 state.activeTocIndex 驱动，此处不再操作 class。
   * 左侧栏折叠、DOM 未挂载或索引为 null（无可高亮条目）时静默跳过。
   *
   * @param {number|null} activeTocIndex 展平目录条目索引。
   * @param {HTMLElement|null} leftPaneContainerEl 左侧栏容器。
   * @returns {boolean} 是否接受了本次同步。
   */
  function syncActiveToc(activeTocIndex, leftPaneContainerEl) {
    if (disposed || !leftPaneContainerEl || activeTocIndex == null) return false;
    const index = Number(activeTocIndex);
    if (!Number.isInteger(index) || index < 0) return false;
    clearTimer(tocScrollTimer);
    const indexChanged = index !== lastTocIndex;
    lastTocIndex = index;
    if (!indexChanged) return true;
    tocScrollTimer = setTimer(() => {
      try {
        scrollActiveTocItem(leftPaneContainerEl, index, {
          prefersReducedMotion: hostPrefersReducedMotion,
        });
      } catch {
        // 目录容器可能在定时器触发前被卸载，滚动失败不影响阅读主链路。
      }
    }, TOC_SYNC_DELAY);
    return true;
  }

  function getHeaderProgressInfo(book, rawProgressPercent, currentChapterTitle = '') {
    const readCount = Math.max(0, Number(book?.readCount) || 0);
    const percent = Number(rawProgressPercent);
    const displayPercent = Number.isFinite(percent)
      ? Math.min(100, Math.max(0, Math.round(percent * 10) / 10))
      : 0;
    return {
      isFinished: Boolean(readCount > 0 || book?.readingStatus === 'finished'),
      badgeText: readCount > 1 ? `✓ 已读 ${readCount} 遍` : '✓ 已读完',
      displayPercent,
      chapterTitle: String(currentChapterTitle || ''),
    };
  }

  function destroyReaderLayoutController() {
    if (disposed) return;
    disposed = true;
    clearCloseTimer();
    clearTimer(tocScrollTimer);
    tocScrollTimer = 0;
    if (doc?.removeEventListener) {
      if (outsidePointerDownHandler) doc.removeEventListener('pointerdown', outsidePointerDownHandler);
      if (outsidePointerDownHandler) doc.removeEventListener('readnest-body-press', outsidePointerDownHandler);
    }
    outsidePointerDownHandler = null;
    listenersBound = false;
    lastTocIndex = -1;
    showTypographyPopover.value = false;
  }

  return {
    showTypographyPopover,
    toggleTypographyPopover,
    closeTypographyPopover,
    syncActiveToc,
    getHeaderProgressInfo,
    destroyReaderLayoutController,
  };
}

// ── Cut 20 迁入：原 app.js 顶层分栏配置纯函数（字节级原样搬移） ──

/**
 * 将顶栏分栏状态映射为 Foliate 可执行的排版配置。
 * 双栏必须同时使用 paginated 流，scrolled 流会按内核约束强制单列。
 *
 * @param {number|string} value 顶栏分栏值
 * @returns {{flow: 'paginated'|'scrolled', maxColumnCount: 1|2}}
 */
export function readerLayoutConfigForColumns(value) {
  const maxColumnCount = Number(value) === 2 ? 2 : 1;
  return {
    flow: maxColumnCount === 2 ? 'paginated' : 'scrolled',
    maxColumnCount,
  };
}

/**
 * 将历史布局偏好归一化为当前版本可接受的分栏数。
 * 旧版滚动流中的 maxColumnCount=2 不生效，升级后不得无提示变成分页双栏。
 *
 * @param {{maxColumnCount?: unknown, layoutVersion?: unknown}} [layoutPrefs]
 * @returns {1|2}
 */
export function normalizeReaderColumnPreference(layoutPrefs = {}) {
  return Number(layoutPrefs?.layoutVersion) === READER_LAYOUT_VERSION
    && Number(layoutPrefs?.maxColumnCount) === 2
    ? 2
    : 1;
}
