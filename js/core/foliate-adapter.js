/**
 * @module core/foliate-adapter
 * @description
 * Foliate-js 流式排版引擎适配器，负责 EPUB / MOBI / AZW3 / TXT / FB2 的渲染驱动。
 *
 * 流式排版三大痛点及本模块的应对：
 * 1. iframe 样式隔离：书籍章节渲染在独立 iframe 中，宿主 CSS 变量无法穿透。
 *    本模块把主题色、字体、行距等组装成 CSS 文本，通过 renderer.setStyles() 注入每个章节文档。
 * 2. CFI 跨设备解析兼容性：位置一律使用标准 EPUB CFI（epubcfi(...)）字符串存取，
 *    不保存像素偏移或页码，保证不同屏幕尺寸、字号下仍能回跳到同一文字坐标。
 * 3. 选区绝对坐标转换：Range 的 getBoundingClientRect() 是相对 iframe 视口的，
 *    需叠加 iframe 自身在宿主页面中的偏移，才能供悬浮工具条（Task 11）定位。
 *
 * 加载策略：Foliate-js 通过 CDN 动态 import()，无构建工具；失败时抛出带 code 的语义化错误。
 * 由于 Foliate 未发布 npm 稳定版，生产环境请通过 options.cdnBase 固定到具体 commit。
 *
 * 事件：'relocate'（进度变化）、'select'（划词）、'load'（章节文档加载完成）、
 *       'finish-book'（用户在末章主动确认读完）、'highlight-sync-warning'（划线绘制或图层降级）。
 */

import { READER_THEMES } from '../config/themes.js';
import {
    LOCATION_VALIDATION_MODES,
    normalizeLocationIndex,
    normalizeValidationMode,
} from './location-validation.js';

export { LOCATION_VALIDATION_MODES };

/** 默认 Foliate-js CDN 根路径，固定到已核验的完整 commit hash。 */
export const DEFAULT_FOLIATE_CDN = 'https://cdn.jsdelivr.net/gh/johnfactotum/foliate-js@78914aef4466eb960965702401634c2cb348e9b1';

/** 适配器支持的事件名。 */
export const ADAPTER_EVENTS = Object.freeze(['relocate', 'select', 'load', 'note-click', 'finish-book', 'highlight-sync-warning']);

/** 为图层生成独立的笔记键；原始 CFI 始终用于定位。 */
const highlightKey = note => JSON.stringify([note.id ?? null, note.cfi]);

/** 章节或 PDF 共用正文桥：通知宿主，延迟提交无选区的单击；返回解绑及取消待翻页函数。 */
export function bindReaderBodyEvents(surface, host, options = {}) {
    const doc = surface.ownerDocument ?? surface;
    const binding = new AbortController();
    const { signal } = binding;
    const interactive = 'a,button,input,textarea,select,[contenteditable],[role="link"],[role="button"],'
        + '[data-wr-chapter-nav],[data-annotation],[data-note-id],.pdf-highlight,.pdf-annotation-layer';
    let start = null;
    let timer;
    const cancel = () => {
        clearTimeout(timer);
        start = null;
    };
    const selectionEmpty = () => doc.getSelection?.()?.isCollapsed === true;
    const excluded = event => event.defaultPrevented || event.button !== 0 || event.detail > 1
        || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
        || event.target?.closest?.(interactive) || !selectionEmpty() || options.hitAnnotation?.(event);
    const onPointerDown = event => {
        if (signal.aborted) return;
        cancel();
        const notice = new CustomEvent('readnest-body-press', {
            cancelable: true,
            detail: { signal, pointerEvent: event },
        });
        host?.dispatchEvent?.(notice);
        if (signal.aborted || notice.defaultPrevented || !options.turn || event.pointerType !== 'mouse' || excluded(event)) return;
        start = { x: event.clientX, y: event.clientY };
    };
    const onMove = event => {
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 5) start = null;
    };
    const onClick = event => {
        onMove(event);
        if (!start || excluded(event)) return cancel();
        start = null;
        const rect = options.bounds(event)?.getBoundingClientRect();
        if (!(rect?.width > 0)) return;
        const offset = doc === host ? 0 : doc.defaultView?.frameElement?.getBoundingClientRect().left ?? 0;
        const ratio = (event.clientX + offset - rect.left) / rect.width;
        if (!(ratio >= 0 && ratio <= 1) || (ratio > 0.25 && ratio < 0.75)) return;
        timer = setTimeout(async () => {
            if (event.defaultPrevented || !selectionEmpty() || surface.isConnected === false) return;
            try {
                await options.turn(ratio <= 0.25 ? 'prev' : 'next');
            } catch (error) {
                console.warn('[reader] 正文点击翻页失败', error);
            }
        }, 500);
    };
    const listeners = { pointerdown: onPointerDown, mousemove: onMove, pointercancel: cancel, click: onClick, dblclick: cancel };
    for (const [type, handler] of Object.entries(listeners)) surface.addEventListener(type, handler, { capture: true, signal });
    return () => {
        cancel();
        binding.abort();
    };
}

const DEFAULT_THEME = Object.freeze({
    themeId: 'ivory',
    fontSize: 18,
    fontFamily: 'serif',
    lineHeight: 1.8,
    paragraphSpacing: 0.8,
});

const FONT_SIZE_RANGE = [12, 48];
const LINE_HEIGHT_RANGE = [1.0, 3.0];
const QUOTE_BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT',
    'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HEADER', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
    'TD', 'TH', 'TR', 'UL',
]);
const QUOTE_IGNORED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const NOTE_SCROLL_QUOTE_PREFIX_LENGTH = 24;

/**
 * 创建带错误码的语义化错误。
 * @param {string} code 错误码
 * @param {string} message 描述
 * @param {Error} [cause] 原始错误
 * @returns {Error}
 */
function createError(code, message, cause) {
    const error = new Error(message);
    error.name = 'FoliateAdapterError';
    error.code = code;
    if (cause) error.cause = cause;
    return error;
}

function clamp(value, [min, max], fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/** 去除 Range 返回的重复内联/容器矩形，再合并同一行相交的绘制区域。 */
export function normalizeHighlightRects(rects) {
    const boxes = Array.from(rects, r => ({
        x: r.left ?? r.x, y: r.top ?? r.y,
        width: r.width, height: r.height,
    })).filter(r => r.width > 0 && r.height > 0);
    const epsilon = 0.75;
    const unique = boxes.filter((r, index) => !boxes.slice(0, index).some(other =>
        Math.abs(r.x - other.x) < epsilon && Math.abs(r.y - other.y) < epsilon
        && Math.abs(r.width - other.width) < epsilon && Math.abs(r.height - other.height) < epsilon));
    const fragments = unique.filter(r => !unique.some(other => other !== r
        && other.x >= r.x - epsilon && other.y >= r.y - epsilon
        && other.x + other.width <= r.x + r.width + epsilon
        && other.y + other.height <= r.y + r.height + epsilon
        && (r.width > other.width + epsilon || r.height > other.height + epsilon)));
    const merged = [];
    for (const rect of fragments.sort((a, b) => a.y - b.y || a.x - b.x)) {
        const row = merged.find(r => {
            const overlap = Math.min(r.y + r.height, rect.y + rect.height) - Math.max(r.y, rect.y);
            return overlap >= Math.max(r.height, rect.height) * 0.65
                && rect.x <= r.x + r.width + epsilon && r.x <= rect.x + rect.width + epsilon;
        });
        if (row) {
            const right = Math.max(row.x + row.width, rect.x + rect.width);
            const bottom = Math.max(row.y + row.height, rect.y + rect.height);
            row.x = Math.min(row.x, rect.x);
            row.y = Math.min(row.y, rect.y);
            row.width = right - row.x;
            row.height = bottom - row.y;
        } else merged.push({ ...rect });
    }
    return merged;
}

/**
 * 将主题参数规范化并组装为注入章节 iframe 的 CSS 文本（纯函数，便于测试）。
 * 非法值回退到默认值；未知主题回退到 ivory。
 *
 * @param {{themeId?: string, fontSize?: number, fontFamily?: string, lineHeight?: number, paragraphSpacing?: number}} [config]
 * @returns {{config: Object, css: string}} 规范化后的配置与 CSS
 */
export function buildThemeStyles(config = {}) {
    const cfg = config && typeof config === 'object' ? config : {};
    const theme = READER_THEMES[cfg.themeId] || READER_THEMES[DEFAULT_THEME.themeId];
    const fontSize = clamp(cfg.fontSize, FONT_SIZE_RANGE, DEFAULT_THEME.fontSize);
    const lineHeight = clamp(cfg.lineHeight, LINE_HEIGHT_RANGE, DEFAULT_THEME.lineHeight);
    const paragraphSpacing = clamp(cfg.paragraphSpacing, [0, 3], DEFAULT_THEME.paragraphSpacing);
    // 过滤可能破坏 CSS 结构的字符，避免字体名注入
    const fontFamily =
        typeof cfg.fontFamily === 'string' && cfg.fontFamily.trim()
            ? cfg.fontFamily.replace(/[{};<>]/g, '').trim()
            : DEFAULT_THEME.fontFamily;

    // 深色主题（炭黑）光学补偿：抗锯齿平滑 + 正文字重微降半档；
    // b/strong 显式回写 700，防止 350 !important 经 bolder 关系把加粗正文拍平。
    const darkOpticsCss = theme.isDark
        ? `html { -webkit-font-smoothing: antialiased; -moz-osx-font-smoothing: grayscale; }
        body, p, li, blockquote, dd, div { font-weight: 350 !important; }
        b, strong { font-weight: 700 !important; }`
        : '';

    // 炭黑主题正文插图夜间柔化：仅作用于章节 iframe 内的 img，保留原始尺寸；
    // hover/active 还原原图，translateZ(0) 促使浏览器使用合成层平滑过渡。
    const charcoalImageCss = theme.id === 'charcoal'
        ? `img {
            filter: brightness(0.82) contrast(0.92);
            transition: filter 0.25s ease, opacity 0.25s ease;
            transform: translateZ(0);
            backface-visibility: hidden;
        }
        img:hover, img:active { filter: none; }
        @media (prefers-reduced-motion: reduce) {
            img { transition: none; }
        }`
        : '';

    // 章节 iframe 与宿主 CSS 变量隔离：在 :root 复写同名变量，
    // 句级对照组件只消费变量，四套纸感主题切换无需在组件内重复维护色值。
    const css = `
        :root {
            --reader-bg-body: ${theme.bodyBg};
            --reader-bg-page: ${theme.pageBg};
            --reader-bg-elevated: ${theme.elevated || theme.pageBg};
            --reader-text-title: ${theme.title};
            --reader-text-main: ${theme.text};
            --reader-text-sub: ${theme.sub};
            --reader-border-line: ${theme.border};
        }
        html {
            color-scheme: ${theme.isDark ? 'dark' : 'light'};
            background: var(--reader-bg-page) !important;
            color: var(--reader-text-main) !important;
            font-size: ${fontSize}px !important;
        }
        body, p, li, blockquote, dd, div, span {
            font-family: ${fontFamily} !important;
            line-height: ${lineHeight} !important;
            color: var(--reader-text-main) !important;
        }
        ${darkOpticsCss}
        p { margin-block: 0 ${paragraphSpacing}em !important; }
        h1, h2, h3, h4, h5, h6 { color: var(--reader-text-title) !important; }
        a { color: var(--reader-text-sub) !important; }
        ::selection {
            background: ${theme.isDark ? 'rgba(30, 90, 180, 0.24)' : 'rgba(120, 140, 200, 0.35)'};
            ${theme.isDark ? 'color: #ffffff;' : ''}
        }
        /* 段落级句级平行对照：默认按钮透明，悬停/聚焦淡入 */
        p.wr-sentence-host { position: relative; }
        .wr-para-translate-btn {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            margin-inline-start: .55em;
            padding: .04em .55em;
            appearance: none;
            -webkit-appearance: none;
            border: 1px solid var(--reader-border-line);
            border-radius: 999px;
            background: var(--reader-bg-elevated);
            box-shadow: none;
            color: var(--reader-text-sub);
            font-family: inherit !important;
            font-size: .7em;
            line-height: 1.45;
            letter-spacing: 0;
            vertical-align: middle;
            cursor: pointer;
            opacity: 0;
            transform: translateY(2px);
            transition: opacity .2s ease, transform .2s ease, color .2s ease,
                border-color .2s ease, background .2s ease;
            user-select: none !important;
            -webkit-user-select: none !important;
            -webkit-tap-highlight-color: transparent;
        }
        p.wr-sentence-host:hover .wr-para-translate-btn,
        p.wr-sentence-host:focus-within .wr-para-translate-btn,
        .wr-para-translate-btn[data-state="active"],
        .wr-para-translate-btn[data-state="loading"] {
            opacity: 1;
            transform: translateY(0);
        }
        .wr-para-translate-btn:hover,
        .wr-para-translate-btn:focus-visible {
            color: var(--reader-text-main);
            border-color: color-mix(in srgb, var(--reader-text-main) 24%, var(--reader-border-line));
        }
        .wr-para-translate-btn[data-state="active"] {
            color: var(--reader-text-main);
            border-color: color-mix(in srgb, var(--reader-text-main) 30%, var(--reader-border-line));
            background: color-mix(in srgb, var(--reader-text-main) 7%, var(--reader-bg-elevated));
        }
        .wr-para-translate-btn[data-state="loading"] {
            color: var(--reader-text-main);
            animation: wr-sentence-pulse 1.1s ease-in-out infinite;
        }
        .wr-para-translate-btn[data-state="error"] {
            opacity: 1;
            transform: translateY(0);
            color: var(--reader-text-sub);
            border-color: color-mix(in srgb, var(--reader-text-sub) 30%, var(--reader-border-line));
        }
        .wr-bilingual-unit {
            display: block !important;
            margin: 0 !important;
            margin-bottom: 6px !important;
            padding: 0;
        }
        .wr-bilingual-en {
            display: block !important;
            line-height: 1.55 !important;
            color: var(--reader-text-main) !important;
            white-space: pre-wrap;
            overflow-wrap: anywhere;
        }
        .wr-bilingual-zh {
            display: block !important;
            margin-top: 2px !important;
            padding-left: 8px !important;
            font-size: 0.88em !important;
            line-height: 1.45 !important;
            color: var(--reader-text-sub) !important;
            opacity: 0.88 !important;
        }
        .wr-bilingual-arrow {
            opacity: .5;
            margin-right: 4px;
            color: var(--reader-text-sub) !important;
        }
        @keyframes wr-sentence-pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: .45; }
        }
        @media (hover: none) {
            .wr-para-translate-btn { opacity: .72; transform: none; }
        }
        @media (prefers-reduced-motion: reduce) {
            .wr-para-translate-btn { transition: none; }
            .wr-para-translate-btn[data-state="loading"] { animation: none; }
        }
        ${charcoalImageCss}
    `;
    return { config: { themeId: theme.id, fontSize, fontFamily, lineHeight, paragraphSpacing }, css };
}

/** 从 Foliate 的元数据字段（字符串 / 语言映射 / 数组）提取可读文本。 */
function pickText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(pickText).filter(Boolean).join(', ');
    if (typeof value === 'object') {
        if (value.name) return pickText(value.name);
        const first = Object.values(value)[0];
        return pickText(first);
    }
    return String(value);
}

/** 递归规整目录树。 */
function normalizeToc(items) {
    if (!Array.isArray(items)) return [];
    return items.map((item) => ({
        label: pickText(item.label),
        href: item.href || '',
        subitems: normalizeToc(item.subitems),
    }));
}

/**
 * 从书籍目录读取节名。索引映射优先取显式章节号或书脊路径；无链接的数组可按索引读取。
 * @param {Object} book 书籍及其目录和可用的章节元数据。
 * @param {number} index 从零开始的章节索引。
 * @returns {string} 已知节名或空串，无副作用。
 */
export function resolveTocChapterTitle(book, index) {
    if (!Number.isSafeInteger(index) || index < 0 || !Array.isArray(book?.toc)) return '';
    const sectionHref = book.sections?.[index]?.id
        || (book.chapters?.length === book.sectionCount ? book.chapters?.[index]?.href : '');
    const find = (items, positional = false) => {
        for (const [position, item] of items.entries()) {
            const href = item?.href;
            const itemIndex = item?.chapterIndex ?? item?.index;
            if (itemIndex === index || href === String(index)
                || (sectionHref && typeof href === 'string' && href.split('#')[0] === sectionHref)
                || (positional && itemIndex == null && !href && position === index)) {
                const title = pickText(item?.label ?? item?.title).trim();
                if (title && title !== '定位未知') return title;
            }
            const children = item?.subitems ?? item?.children;
            const title = Array.isArray(children) ? find(children) : '';
            if (title) return title;
        }
        return '';
    };
    return find(book.toc, book.toc.every(item => !item?.href && !item?.subitems?.length && !item?.children?.length));
}

/**
 * 让出一帧，等待 foliate paginator 的延迟回调（setStyles 内的 requestAnimationFrame）
 * 在视图仍有效时跑完。页面隐藏等 rAF 不触发的情况下最多等 50ms，避免销毁悬挂。
 * @returns {Promise<void>}
 */
function nextFrame() {
    if (typeof globalThis.requestAnimationFrame !== 'function') return Promise.resolve();
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            resolve();
        };
        globalThis.requestAnimationFrame(done);
        setTimeout(done, 50);
    });
}

/**
 * Foliate-js 适配器：封装挂载、排版、导航、选区与高亮。
 */
export class FoliateAdapter {
    /**
     * @param {HTMLElement} container 阅读器挂载容器
     * @param {Object} [options]
     * @param {string} [options.cdnBase] Foliate-js CDN 根路径
     * @param {'paginated'|'scrolled'} [options.flow='paginated'] 排版流
     * @param {number} [options.maxColumnCount=1] 最大分栏数（2 为双栏）
     * @param {number} [options.margin=48] 页面边距（px）
     * @param {number} [options.gap=5] 栏间距（占比 %）
     * @param {Function} [options.importer] 自定义模块加载器（测试注入用）
     * @param {'lenient'|'strict'} [options.locationValidationMode='lenient'] 定位索引校验模式
     * @param {number} [options.sectionLoadTimeoutMs=3000] 单章直接加载或导航等待的超时
     * @param {number} [options.quoteScanTimeoutMs=20000] 全书 quote 扫描总预算
     * @param {(event: KeyboardEvent) => boolean} [options.onReaderKeydown] 章节 iframe 键盘桥接
     */
    constructor(container, options = {}) {
        if (!container || container.nodeType !== 1) {
            throw createError('INVALID_CONTAINER', 'FoliateAdapter 需要一个有效的 DOM 容器元素');
        }
        this.container = container;
        this.options = {
            cdnBase: DEFAULT_FOLIATE_CDN,
            flow: 'scrolled', // 默认使用流式滚动模式，支持鼠标滚轮
            maxColumnCount: 1,
            margin: 48,
            gap: 5,
            ...options,
        };
        /** @type {Record<string, Set<Function>>} */
        this._handlers = {
            relocate: new Set(),
            select: new Set(),
            load: new Set(),
            'note-click': new Set(),
            'finish-book': new Set(),
            'highlight-sync-warning': new Set(),
        };
        this._themeConfig = { ...DEFAULT_THEME };
        this._notes = [];
        this._paintedNotes = new Map();
        this._highlightQueue = Promise.resolve();
        this._turnQueue = Promise.resolve();
        this._cancelTurnProbe = null;
        this._layoutQueue = Promise.resolve();
        this._layoutGeneration = 0;
        this._view = null;
        this._foliate = null;
        this._book = null;
        this._destroyed = false;
        // 每次笔记导航递增；异步扫描/滚动只允许最新一次提交结果。
        this._noteNavigationGeneration = 0;
        this._sectionLoadTimeoutMs = Number.isFinite(options.sectionLoadTimeoutMs) && options.sectionLoadTimeoutMs > 0
            ? Math.max(1, Math.floor(options.sectionLoadTimeoutMs))
            : 3000;
        this._quoteScanTimeoutMs = Number.isFinite(options.quoteScanTimeoutMs) && options.quoteScanTimeoutMs > 0
            ? Math.max(1, Math.floor(options.quoteScanTimeoutMs))
            : 20000;
        this._docCleanups = new Map();
        this._navEntries = new Map();
        /** @type {WeakMap<Document, Object>} 按 Document 身份缓存 quote 块级规范化索引。 */
        this._quoteIndexCache = new WeakMap();
        /** @type {Set<MutationObserver>} 当前活跃的 quote 索引观察器。 */
        this._quoteObservers = new Set();
        this._onReaderKeydown = typeof options.onReaderKeydown === 'function'
            ? options.onReaderKeydown
            : null;
        this._isFinished = false;
        const configuredMode = normalizeValidationMode(options.locationValidationMode, null);
        this._locationValidationMode = configuredMode || 'lenient';
        this._locationValidationEntries = [];
        if (options.locationValidationMode !== undefined && configuredMode === null) {
            console.warn(
                `[foliate-adapter] 未知的定位校验模式 "${options.locationValidationMode}"，已回退到 lenient`,
            );
        }
    }

    /**
     * 切换定位校验模式。
     * strict 用于数据质量检查：不做索引转换或钳制，并把异常写入报告。
     * @param {'lenient'|'strict'} mode
     * @returns {'lenient'|'strict'} 当前模式
     */
    setLocationValidationMode(mode) {
        const normalized = normalizeValidationMode(mode, null);
        if (normalized === null) {
            throw createError(
                'INVALID_VALIDATION_MODE',
                `未知的定位校验模式：${String(mode)}；可选 ${LOCATION_VALIDATION_MODES.join(' / ')}`,
            );
        }
        this._locationValidationMode = normalized;
        return normalized;
    }

    /** @returns {'lenient'|'strict'} 当前定位校验模式。 */
    getLocationValidationMode() {
        return this._locationValidationMode;
    }

    /**
     * 导出当前会话的定位质量报告。entries 为快照，调用方修改不会影响适配器。
     * @returns {{mode: 'lenient'|'strict', generatedAt: string, summary: Object, entries: Array<Object>}}
     */
    getLocationValidationReport() {
        const entries = this._locationValidationEntries.map(entry => ({ ...entry }));
        return {
            mode: this._locationValidationMode,
            generatedAt: new Date().toISOString(),
            summary: {
                total: entries.length,
                warnings: entries.filter(entry => entry.level === 'warning').length,
                errors: entries.filter(entry => entry.level === 'error').length,
                corrections: entries.filter(entry =>
                    entry.correctedIndex !== null && entry.correctedIndex !== undefined
                    && entry.correctedIndex !== entry.originalIndex).length,
            },
            entries,
        };
    }

    /** 清空当前会话的定位质量报告；返回被清空的条目数。 */
    clearLocationValidationReport() {
        const count = this._locationValidationEntries.length;
        this._locationValidationEntries.length = 0;
        return count;
    }

    /**
     * 动态加载 Foliate-js 并挂载视图。可重复调用（幂等）。
     * @returns {Promise<void>}
     * @throws {Error} code=FOLIATE_LOAD_FAILED 当 CDN 不可达或模块损坏
     */
    async init() {
        this._assertAlive();
        if (this._view) return;
        if (!this._foliate) {
            const importer = this.options.importer || ((url) => import(/* @vite-ignore */ url));
            const base = this.options.cdnBase.replace(/\/$/, '');
            try {
                const [viewMod, overlayerMod] = await Promise.all([
                    importer(`${base}/view.js`),
                    importer(`${base}/overlayer.js`),
                ]);
                this._foliate = { makeBook: viewMod.makeBook, Overlayer: overlayerMod.Overlayer };
            } catch (error) {
                throw createError(
                    'FOLIATE_LOAD_FAILED',
                    `Foliate-js 加载失败，请检查网络或 cdnBase 配置：${error?.message || error}`,
                    error,
                );
            }
        }
        this.mount();
    }

    /**
     * 创建 <foliate-view> 并挂载到容器，绑定内部事件。
     */
    mount() {
        this._assertAlive();
        if (this._view) return;
        const view = document.createElement('foliate-view');

        // === 单一滚动主权原则：宿主容器与 view 统一锁死为铺满视口 ===
        // 维持绝对定位铺满，不做多余的 relative 覆盖
        this.container.style.overflow = 'hidden';
        this.container.style.width = '100%';
        this.container.style.height = '100%';

        // view 也设为 100% 铺满，不强行覆盖 height: auto
        view.style.cssText = 'display:block;width:100%;height:100%;';

        this.container.appendChild(view);
        this._view = view;

        view.addEventListener('relocate', (e) => this._emit('relocate', this._toLocation(e.detail)));
        view.addEventListener('load', (e) => this._onSectionLoad(e.detail));
        // 使用 Foliate 的原生注解命中事件，避免自行查找正文标签。
        view.addEventListener('show-annotation', async (event) => {
            const { value, range } = event.detail || {};
            const note = this._paintedNotes.get(value);
            const cfi = note?.cfi || (typeof value === 'string' && value.startsWith('epubcfi(') ? value : '');
            if (typeof cfi === 'string' && cfi) {
                let rect = null;
                try {
                    // 先解析 CFI 获取目标位置信息
                    let hitRange = range;
                    if (!hitRange) {
                        const target = await view.resolveCFI(cfi);
                        // 按 target.index 匹配对应的 content.doc
                        const contents = this._view?.renderer?.getContents?.() || [];
                        const doc = contents.find(c => c.index === target?.index)?.doc;
                        if (doc) hitRange = target.anchor?.(doc);
                    }
                    if (hitRange) {
                        const bounds = hitRange.getBoundingClientRect();
                        const doc = hitRange.startContainer?.ownerDocument;
                        const frame = doc?.defaultView?.frameElement?.getBoundingClientRect();
                        rect = {
                            left: bounds.left + (frame?.left || 0),
                            top: bounds.top + (frame?.top || 0),
                            width: bounds.width,
                            height: bounds.height,
                        };
                    }
                } catch {
                    // 解析失败时不传递 rect
                }
                this._emit('note-click', { cfi, rect, noteId: note?.id });
            }
        });
        // 高亮绘制：Foliate 在每个章节 overlayer 创建后回调 draw-annotation
        view.addEventListener('draw-annotation', (event) => {
            const { draw, annotation, range } = event.detail;

            const paint = (rects) => {
                const doc = this.container.ownerDocument;
                const ns = 'http://www.w3.org/2000/svg';
                const hasComment = Boolean(annotation.hasComment);
                const group = doc.createElementNS(ns, 'g');
                if (hasComment) group.setAttribute('class', 'wr-hl-has-note');
                const color = annotation.color || '#E3CB8F';
                const style = annotation.styleType || 'marker';

                const paintRects = normalizeHighlightRects(rects);
                for (const rect of paintRects) {
                    const x = rect.left ?? rect.x;
                    const y = rect.top ?? rect.y;
                    const width = rect.width;
                    const height = rect.height;
                    if (!(width > 0 && height > 0)) continue;

                    if (style === 'marker') {
                        const mark = doc.createElementNS(ns, 'rect');
                        mark.setAttribute('x', String(x));
                        mark.setAttribute('y', String(y));
                        mark.setAttribute('width', String(width));
                        mark.setAttribute('height', String(height));
                        mark.setAttribute('fill', color);
                        mark.setAttribute('fill-opacity', '0.30');
                        group.appendChild(mark);
                        continue;
                    }

                    const path = doc.createElementNS(ns, 'path');
                    const baseline = y + height - 1;
                    let d = `M ${x} ${baseline}`;

                    if (style === 'wavy') {
                        for (let offset = 0; offset < width; offset += 4) {
                            const length = Math.min(4, width - offset);
                            const bend = Math.floor(offset / 4) % 2 === 0 ? -2 : 2;
                            d += ` q ${length / 2} ${bend} ${length} 0`;
                        }
                    } else {
                        d += ` h ${width}`;
                    }

                    path.setAttribute('d', d);
                    path.setAttribute('fill', 'none');
                    path.setAttribute('stroke', color);
                    path.setAttribute('stroke-width', '2');
                    group.appendChild(path);
                }

                if (hasComment) {
                    const last = paintRects.at(-1);
                    if (last) {
                        // 想法侧标（R039 T1）：SVG overlayer 无 HTML 伪元素挂点，以同规格圆点等价实现；
                        // 0.42em 直径按正文 em（_themeConfig.fontSize）折算，尾字符右上 0.15em 抬升。
                        const fontSize = this._themeConfig?.fontSize > 0
                            ? this._themeConfig.fontSize
                            : DEFAULT_THEME.fontSize;
                        const diameter = fontSize * 0.42;
                        const radius = diameter / 2;
                        const dot = doc.createElementNS(ns, 'circle');
                        dot.setAttribute('class', 'wr-hl-note-dot');
                        dot.setAttribute('cx', String(last.x + last.width + radius));
                        dot.setAttribute('cy', String(Math.max(radius, last.y - fontSize * 0.15 + radius)));
                        dot.setAttribute('r', String(radius));
                        dot.setAttribute('fill', 'currentColor');
                        dot.setAttribute('opacity', '0.55');
                        dot.setAttribute('pointer-events', 'none');
                        dot.setAttribute('aria-hidden', 'true');
                        group.appendChild(dot);
                    }
                }
                return group;
            };
            if (annotation.paintHighlight) annotation.paintHighlight(range, paint);
            else draw(paint, {});
        });
        // Foliate View 在 attach 图层前发出 create-overlay；排入队列后再恢复本章。
        view.addEventListener('create-overlay', ({ detail }) => {
            this._queueHighlightSync(detail.index);
        });
    }

    /**
     * 打开电子书。
     * @param {File|Blob|ArrayBuffer} fileOrBlob
     * @param {{filename?: string, lastCfi?: string}} [metadata] filename 帮助 Foliate 判断格式
     * @returns {Promise<{title: string, author: string, toc: Array<Object>, sectionCount: number}>}
     */
    async open(fileOrBlob, metadata = {}) {
        this._assertAlive();
        if (
            !(fileOrBlob instanceof Blob) &&
            !(fileOrBlob instanceof ArrayBuffer)
        ) {
            throw createError('INVALID_BOOK', 'open() 仅接受 File、Blob 或 ArrayBuffer');
        }
        if ((fileOrBlob.size ?? fileOrBlob.byteLength) === 0) {
            throw createError('EMPTY_BOOK', '电子书文件为空');
        }
        await this.init();

        // Foliate 依靠 File.name 的后缀判断格式，Blob / ArrayBuffer 需包装
        let file = fileOrBlob;
        if (!(file instanceof File)) {
            file = new File([fileOrBlob], metadata.filename || 'book.epub', {
                type: fileOrBlob.type || '',
            });
        }
        try {
            this._book = await this._foliate.makeBook(file);
        } catch (error) {
            throw createError('BOOK_PARSE_FAILED', `电子书解析失败：${error?.message || error}`, error);
        }

        await this._view.open(this._book);
        this._configureRenderer();
        this.applyTheme(this._themeConfig);
        if (this._notes.length) this.renderHighlights(this._notes);
        if (metadata.lastCfi) await this.goTo(metadata.lastCfi).catch(() => { });

        const meta = this._book.metadata || {};
        return {
            title: pickText(meta.title),
            author: pickText(meta.author),
            toc: normalizeToc(this._book.toc),
            sectionCount: this._sectionCount(),
        };
    }

    /**
     * 跳转：CFI 字符串、百分比（"45%" 或 0-1 小数字符串以外的数字视为章节索引）。
     * @param {string|number} location
     *   - 'epubcfi(...)' → CFI 跳转
     *   - '45%' → 全书进度百分比
     *   - 数字 / 纯数字字符串 → 章节（页）索引，从 0 起
     *   - 其他字符串 → 视为目录 href
     * @returns {Promise<void>}
     */
    async goTo(location) {
        this._assertOpen();
        if (location === null || location === undefined || location === '') {
            throw createError('INVALID_LOCATION', 'goTo() 需要非空的目标位置');
        }
        if (typeof location === 'number') {
            const count = this._sectionCount();
            if (count > 0 && (!Number.isSafeInteger(location) || location < 0 || location >= count)) return false;
            const index = this._normalizeLocationIndex(location, 'goTo');
            if (index === null) throw createError('INVALID_LOCATION', `非法的章节索引：${location}`);
            const validIndex = this._validSectionIndex(index);
            if (validIndex === null) return false;
            return this._jumpToSection(validIndex, null);
        }
        const text = String(location).trim();
        if (/^epubcfi\(/.test(text)) return this._view.goTo(text);
        if (/^\d+(\.\d+)?%$/.test(text)) {
            const pct = Math.min(100, Math.max(0, parseFloat(text)));
            return this._view.goToFraction(pct / 100);
        }
        if (/^\d+$/.test(text)) {
            const requested = Number(text);
            const count = this._sectionCount();
            if (count > 0 && requested >= count) return false;
            const index = this._normalizeLocationIndex(requested, 'goTo');
            if (index === null) throw createError('INVALID_LOCATION', `非法的章节索引：${text}`);
            const validIndex = this._validSectionIndex(index);
            if (validIndex === null) return false;
            return this._jumpToSection(validIndex, null);
        }
        return this._view.goTo(text);
    }

    /**
     * 笔记跳转定位：优先 CFI，其次 chapterIndex，最后全书唯一 quote 匹配。
     * 每次调用都会开启新的导航代次；旧代次在任一 await 之后都必须停止，
     * 不能继续跳章、滚动或覆盖用户刚发起的新定位。
     *
     * chapterIndex 统一经过定位校验策略：lenient 只修正可安全推断的越界值，
     * strict 不做修正并把异常完整写入质量报告。
     * @param {{id?: string, bookId?: string, cfi?: string, chapterIndex?: number, chapterIndexTrusted?: boolean, quote?: string}} note 笔记对象
     * @returns {Promise<void>}
     */
    async goToNote(note) {
        this._assertOpen();
        if (!note || typeof note !== 'object') {
            throw createError('INVALID_LOCATION', 'goToNote() 需要有效的笔记对象');
        }
        const navigationToken = {
            generation: ++this._noteNavigationGeneration,
            view: this._view,
            book: this._book,
        };
        const rawCfi = typeof note.cfi === 'string' ? note.cfi.trim() : '';
        const cfi = /^epubcfi\(/.test(rawCfi) ? rawCfi : '';
        const context = {
            bookId: note.bookId ?? this._book?.id ?? null,
            noteId: note.id ?? null,
        };
        let targetIndex = null;
        let jumped = false;
        let clampedFallbackIndex = null;

        if (rawCfi && !cfi) {
            this._recordLocationValidation({
                level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                code: 'CFI_INVALID_FORMAT',
                message: '笔记 CFI 格式无效，将回退到 chapterIndex',
                source: 'note.cfi',
                originalCfi: rawCfi,
                sectionCount: this._sectionCount(),
            }, context);
        }

        if (cfi) {
            try {
                const target = await this._view.resolveCFI(cfi);
                if (!this._isNoteNavigationCurrent(navigationToken)) return;
                if (this._validSectionIndex(target?.index) !== null) {
                    targetIndex = target.index;
                    const anchor = typeof target.anchor === 'function' ? target.anchor : null;
                    jumped = await this._jumpToSection(targetIndex, anchor, navigationToken);
                } else {
                    this._recordLocationValidation({
                        level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                        code: 'CFI_TARGET_INVALID',
                        message: '笔记 CFI 解析出的目标章节无效，将回退到 chapterIndex',
                        source: 'note.cfi',
                        originalCfi: cfi,
                        originalIndex: target?.index,
                        sectionCount: this._sectionCount(),
                    }, context);
                }
            } catch (error) {
                if (!this._isNoteNavigationCurrent(navigationToken)) return;
                this._recordLocationValidation({
                    level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                    code: 'CFI_JUMP_FAILED',
                    message: `笔记 CFI 跳转失败，回退 chapterIndex：${error?.message || error}`,
                    source: 'note.cfi',
                    originalCfi: cfi,
                    sectionCount: this._sectionCount(),
                }, context);
            }
        }
        if (!this._isNoteNavigationCurrent(navigationToken)) return;

        if (!jumped && note.chapterIndexTrusted === false) {
            this._recordLocationValidation({
                level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                code: 'CHAPTER_INDEX_UNTRUSTED',
                message: '笔记章节索引已标记为不可信，跳过索引跳转，改用全文 quote 匹配',
                source: 'note.chapterIndexTrusted',
                originalIndex: note.chapterIndex,
                sectionCount: this._sectionCount(),
            }, context);
        }

        if (!jumped && note.chapterIndexTrusted !== false) {
            // 不允许使用 Number(chapterIndex)，避免 null / 空串被静默转换为第 0 章。
            const fallbackResult = this._normalizeLocationResult(
                note.chapterIndex,
                'note.chapterIndex',
                context,
            );
            const fallback = fallbackResult.index;
            if (fallbackResult.clamped) {
                // 越界索引只能提供末章近似值，不能先跳过去并把 quote 兜底短路。
                clampedFallbackIndex = fallback;
            } else if (fallback !== null || targetIndex !== null) {
                targetIndex = fallback ?? targetIndex;
                try {
                    jumped = await this._jumpToSection(targetIndex, null, navigationToken);
                } catch (error) {
                    if (!this._isNoteNavigationCurrent(navigationToken)) return;
                    this._recordLocationValidation({
                        level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                        code: 'CHAPTER_JUMP_FAILED',
                        message: `章节索引跳转失败，改用全文 quote 匹配：${error?.message || error}`,
                        source: 'note.chapterIndex',
                        originalIndex: targetIndex,
                        sectionCount: this._sectionCount(),
                    }, context);
                    jumped = false;
                }
            }
        }
        if (!this._isNoteNavigationCurrent(navigationToken)) return;

        if (!jumped) {
            const locatedIndex = await this._locateByQuote(note.quote, context, navigationToken);
            if (!this._isNoteNavigationCurrent(navigationToken)) return;
            if (locatedIndex !== null) {
                targetIndex = locatedIndex;
                jumped = true;
            }
        }
        if (!this._isNoteNavigationCurrent(navigationToken)) return;

        if (!jumped && clampedFallbackIndex !== null) {
            const fallbackIndex = clampedFallbackIndex;
            try {
                targetIndex = fallbackIndex;
                jumped = await this._jumpToSection(fallbackIndex, null, navigationToken);
                if (jumped) {
                    this._recordLocationValidation({
                        level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                        code: 'CHAPTER_INDEX_CLAMPED_FALLBACK',
                        message: 'quote 未能唯一定位，已退回钳制后的末章近似位置',
                        source: 'note.chapterIndex',
                        originalIndex: note.chapterIndex,
                        correctedIndex: fallbackIndex,
                        sectionCount: this._sectionCount(),
                    }, context);
                }
            } catch (error) {
                if (!this._isNoteNavigationCurrent(navigationToken)) return;
                this._recordLocationValidation({
                    level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                    code: 'CHAPTER_INDEX_FALLBACK_FAILED',
                    message: `钳制后的末章近似位置跳转失败：${error?.message || error}`,
                    source: 'note.chapterIndex',
                    originalIndex: note.chapterIndex,
                    correctedIndex: fallbackIndex,
                    sectionCount: this._sectionCount(),
                }, context);
                jumped = false;
            }
        }
        if (!this._isNoteNavigationCurrent(navigationToken)) return;
        if (!jumped) {
            throw createError(
                'LOCATION_NOT_FOUND',
                '笔记跳转失败：CFI、章节索引和全书唯一文本匹配均无法定位',
            );
        }

        if (['scrolled', 'scrolled-doc'].includes(this.options.flow)) {
            await this._scrollNoteIntoView(note, cfi, targetIndex, navigationToken);
        }
    }

    /**
     * 直接驱动 renderer 跳章并校验落地结果（绕过会吞错的 view.goTo）。
     * @param {number} index 已校验的章节索引
     * @param {Function|null} anchor CFI 锚点函数
     * @param {Object|null} [navigationToken] 笔记导航代次，用于阻止过期任务回写
     * @returns {Promise<boolean>} 是否确认到达目标章节；FXL 读不到 index，调用成功即视为成功
     */
    async _jumpToSection(index, anchor, navigationToken = null) {
        if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return false;
        const validIndex = this._validSectionIndex(index);
        if (validIndex === null) {
            throw createError('INVALID_LOCATION', `非法的章节索引：${index}`);
        }
        if (anchor !== null && anchor !== undefined && typeof anchor !== 'function') {
            throw createError('INVALID_LOCATION', '章节锚点必须是函数');
        }

        const target = anchor ? { index: validIndex, anchor } : { index: validIndex };
        const view = this._view;
        try {
            await view.renderer.goTo(target);
            if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return false;
        } catch (error) {
            if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return false;
            if (!this._isRendererLoadFailure(error)) throw error;
            await this._recoverFromLoadFailure(error, validIndex);
            return false;
        }
        if (view.isFixedLayout) return true;
        if (this._currentRendererIndex() === validIndex) return true;

        // #locked 残留时 renderer.goTo() 会静默 return：重建后重新应用目标（含 anchor）。
        console.warn('[foliate-adapter] 章节跳转未生效，renderer 疑似锁定，正在重建');
        await this._recoverRenderer(validIndex);
        if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return false;
        try {
            await this._view.renderer.goTo(target);
            if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return false;
        } catch (error) {
            if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return false;
            if (!this._isRendererLoadFailure(error)) throw error;
            return false;
        }
        return this._currentRendererIndex() === validIndex;
    }

    /** 下一页。仅在真实边界阻断；renderer 已被越界调用破坏时先受控重建。 @returns {Promise<void>} */
    async next(distance) {
        this._assertOpen();
        return this._enqueueTurn(() => this._turn(1, 'next', distance));
    }

    /** 上一页。仅在真实边界阻断；renderer 已被越界调用破坏时先受控重建。 @returns {Promise<void>} */
    async prev(distance) {
        this._assertOpen();
        return this._enqueueTurn(() => this._turn(-1, 'prev', distance));
    }

    /** 串行翻页：底层 #locked 期间重复调用会静默 no-op，串行化避免把并发误判成死锁。 */
    _enqueueTurn(task) {
        const run = this._turnQueue.then(task, task);
        this._turnQueue = run.catch(() => { });
        return run;
    }

    /** 一次完整翻页：先修复已损坏的导航状态，再执行带恢复的翻页。 */
    async _turn(direction, method, distance) {
        this._assertOpen();
        if (await this._repairRendererIfNeeded()) return;
        if (this._shouldBlockTurn(direction)) return;
        return this._turnPageSafely(method, distance);
    }

    /**
     * 获取当前阅读位置。
     * @returns {{index: number, title: string, percent: number, cfi: string}|null} 未打开书籍时返回 null
     */
    getCurrentLocation() {
        return this._lastLocation || null;
    }

    /** 当前章节真实索引；用于快速切章时绕开可能滞后的响应式进度快照。 */
    getCurrentSectionIndex() {
        return this._currentRendererIndex() ?? this._lastLocation?.index ?? null;
    }

    /**
     * 应用排版与主题。可在 open 前调用，参数会被缓存并在打开后生效。
     * @param {{themeId: string, fontSize: number, fontFamily: string, lineHeight: number, paragraphSpacing?: number}} themeConfig
     */
    applyTheme(themeConfig) {
        this._assertAlive();
        const { config, css } = buildThemeStyles(themeConfig);
        this._themeConfig = config;
        this._css = css;
        const theme = READER_THEMES[config.themeId];
        // 宿主容器背景同步，避免翻页间隙出现色差
        this.container.style.background = theme.pageBg;
        const renderer = this._view?.renderer;
        if (renderer?.setStyles) renderer.setStyles(css);
        // 更新章节导航栏主题
        this._updateChapterNavThemes();
    }

    /**
     * 设置排版流、分栏与边距（双栏/单栏切换）。
     * flow 必须与 maxColumnCount 同步更新：滚动流固定单列，分页流才可启用双列。
     * @param {{flow?: 'paginated'|'scrolled'|'scrolled-doc', maxColumnCount?: number, margin?: number, gap?: number}} layout
     */
    setLayout(layout = {}) {
        this._assertAlive();
        const previousFlow = this.options.flow === 'paginated' ? 'paginated' : 'scrolled';
        const requestedFlow = layout.flow ?? this.options.flow;
        const nextFlow = requestedFlow === 'paginated' ? 'paginated' : 'scrolled';
        const restoreCfi = previousFlow === nextFlow ? '' : this._lastLocation?.cfi;
        Object.assign(this.options, layout);
        this._configureRenderer();
        if (!restoreCfi) return this._layoutQueue;

        const generation = ++this._layoutGeneration;
        this._layoutQueue = this._layoutQueue
            .catch(() => { })
            .then(async () => {
                if (this._destroyed || generation !== this._layoutGeneration) return;
                try {
                    await this.goTo(restoreCfi);
                } catch (error) {
                    if (!this._destroyed && generation === this._layoutGeneration) {
                        console.warn('[foliate-adapter] 切换排版后恢复阅读位置失败:', error);
                    }
                }
            });
        return this._layoutQueue;
    }
    /**
     * 判断旧笔记与新选区是否实际重叠。
     * 只比较同章节位置，相邻但没有交集的划线不合并。
     */
    async overlapsSelection(cfi, selection) {
        if (!cfi || !selection?.cfi) return false;
        if (cfi === selection.cfi) return true;

        const range = selection.range;
        const doc = range?.startContainer?.ownerDocument;
        if (!range || !doc || !this._view) return false;

        const oldTarget = await this._view.resolveCFI(cfi);
        const newTarget = await this._view.resolveCFI(selection.cfi);
        if (oldTarget.index !== newTarget.index) return false;

        const oldRange = oldTarget.anchor(doc);
        if (!oldRange?.startContainer ||
          oldRange.startContainer.ownerDocument !== doc) {
            throw new Error('旧划线位置解析失败，请重新打开本章后再试');
        }

        const start = range.cloneRange();
        start.collapse(true);

        const end = range.cloneRange();
        end.collapse(false);

        const oldStart = oldRange.cloneRange();
        oldStart.collapse(true);

        const oldEnd = oldRange.cloneRange();
        oldEnd.collapse(false);

        return start.compareBoundaryPoints(0, oldEnd) < 0
          && oldStart.compareBoundaryPoints(0, end) < 0;
    }
    /**
     * 读取 Foliate 注解接口返回的章名。移除模式只访问原生 CFI 键，阅读器划线使用独立图层键。
     * @param {string} cfi 选区原生 CFI。
     * @returns {Promise<string>} 注解接口提供的章名，缺失时返回空串。
     */
    async getAnnotationChapterLabel(cfi) {
        const metadata = await this._view?.addAnnotation?.({ value: cfi }, true);
        return pickText(metadata?.label).trim();
    }

    /**
     * 缓存最新有效注解，按笔记 ID 与 CFI 差分并串行提交到底层；图层问题通过事件通知。
     * @param {Object[]} notes 待绘制注解。
     * @returns {Promise<void>} 本次图层同步完成信号。
     */
    renderHighlights(notes) {
        this._assertAlive();
        if (!Array.isArray(notes)) {
            throw createError('INVALID_NOTES', 'renderHighlights() 需要数组参数');
        }
        this._notes = [...new Map(notes
            .filter(n => n && typeof n.cfi === 'string' && n.cfi.startsWith('epubcfi('))
            .map(n => [highlightKey(n), {
                ...n,
                color: n.color || '#E3CB8F',
                styleType: n.styleType || 'marker',
                hasComment: !!n.hasComment,
            }])).values()];
        return this._queueHighlightSync();
    }

    /** 图层重建只使对应章节失效；未变化的其他注解不重绘。 */
    _queueHighlightSync(recreatedIndex) {
        const view = this._view;
        this._highlightQueue = this._highlightQueue.then(async () => {
            if (this._destroyed || !view || this._view !== view || !this._book) return;
            if (recreatedIndex != null) {
                for (const [cfi, old] of this._paintedNotes) {
                    if (old.index === recreatedIndex) this._paintedNotes.delete(cfi);
                }
            }
            const desired = new Map(this._notes.map(n => [highlightKey(n), n]));
            const issues = [];
            const getContent = index => view.renderer?.getContents?.().find(entry => entry.index === index);
            for (const [key, old] of this._paintedNotes) {
                if (desired.has(key)) continue;
                try {
                    getContent(old.index)?.overlayer?.remove(key);
                    this._paintedNotes.delete(key);
                } catch (error) {
                    issues.push({ reason: 'remove-failed', noteId: old.id, cfi: old.cfi, error });
                }
            }
            for (const [key, note] of desired) {
                if (this._destroyed || this._view !== view) return;
                const old = this._paintedNotes.get(key);
                if (old && !old.needsPaint && old.color === note.color
                    && old.styleType === note.styleType
                    && old.hasComment === note.hasComment) continue;
                const { cfi, id: noteId } = note;
                try {
                    const target = await view.resolveCFI(cfi);
                    if (this._destroyed || this._view !== view) return;
                    if (!Number.isSafeInteger(target?.index) || target.index < 0) throw new Error('划线 CFI 无法定位章节');
                    const content = getContent(target.index);
                    // 未加载项留在 _notes，create-overlay 会重放；已加载但无图层则报告降级。
                    if (!content?.overlayer) {
                        if (content) issues.push({ reason: 'overlay-pending', noteId, cfi });
                        continue;
                    }
                    let painted = false;
                    let failed = false;
                    let paintError;
                    await view.addAnnotation({ ...note, value: cfi, paintHighlight: (range, draw) => {
                        try {
                            // Foliate 仍按原生 CFI 解析 Range，图层以复合键替换同条旧样式。
                            const overlayer = getContent(target.index)?.overlayer;
                            if (overlayer) {
                                overlayer.add(key, range, draw, {});
                                painted = true;
                            }
                        } catch (error) {
                            // DOM 事件监听器的异常不会冒泡到 addAnnotation 的 Promise。
                            failed = true;
                            paintError = error;
                        }
                    } });
                    if (this._destroyed || this._view !== view) return;
                    if (failed) throw paintError;
                    if (painted) this._paintedNotes.set(key, { ...note, index: target.index });
                    else {
                        this._paintedNotes.delete(key);
                        issues.push({ reason: 'overlay-pending', noteId, cfi });
                    }
                } catch (error) {
                    if (old) old.needsPaint = true;
                    issues.push({ reason: 'paint-failed', noteId, cfi, error });
                }
            }
            if (issues.length) this._emit('highlight-sync-warning', issues);
        }).catch(error => {
            if (!this._destroyed && this._view === view) this._emit('highlight-sync-warning', [{ reason: 'sync-failed', error }]);
        });
        return this._highlightQueue;
    }

    /**
     * 注册事件监听。
     * @param {string} eventName ADAPTER_EVENTS 中的事件名。
     * @param {Function} handler
     */
    on(eventName, handler) {
        if (!ADAPTER_EVENTS.includes(eventName)) {
            throw createError('INVALID_EVENT', `未知事件：${eventName}`);
        }
        if (typeof handler !== 'function') {
            throw createError('INVALID_HANDLER', '事件处理器必须是函数');
        }
        this._handlers[eventName].add(handler);
    }

    /**
     * 注销事件监听。
     * @param {string} eventName
     * @param {Function} handler
     */
    off(eventName, handler) {
        this._handlers[eventName]?.delete(handler);
    }

    /**
     * 同步当前书籍的完成态。只刷新已注入的末章按钮，不重载章节或解析内核。
     * @param {boolean} finished
     * @returns {boolean} 当前完成态
     */
    setFinished(finished) {
        this._isFinished = finished === true;
        for (const entry of this._navEntries.values()) this._syncFinishButton(entry);
        return this._isFinished;
    }

    /** 把完成态原子地映射到末章按钮的文案、可点击性与语义属性。 */
    _syncFinishButton(entry) {
        const button = entry?.finishButton;
        if (!button) return;
        const visible = this._lastLocation?.atBookEnd && this._lastLocation.index === entry.index;
        button.style.visibility = visible ? 'visible' : 'hidden';
        const finished = this._isFinished;
        if (button.dataset.finishState === (finished ? 'finished' : 'ready')) return;
        button.textContent = finished ? '✓ 已读完' : '🏆 标记全书已读完';
        button.disabled = finished;
        button.dataset.finishState = finished ? 'finished' : 'ready';
        button.setAttribute('aria-label', finished ? '全书已读完' : '标记全书已读完');
        button.title = finished ? '本书已标记为读完' : '将本书标记为读完';
    }

    /**
     * 销毁视图并释放全部监听，之后实例不可再用。
     * 先让出一帧再拆视图：paginator 的 setStyles 会把背景读取排进 rAF，若同一帧内
     * destroy 把 `#view` 置空，延迟回调会访问 `null.document`（foliate 上游缺陷）。
     * @returns {Promise<void>} 拆解完成；重复调用幂等。
     */
    async destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this._cancelTurnProbe?.();
        this._noteNavigationGeneration++;
        this._layoutGeneration++;

        // quote 索引资源是纯内存状态，必须在让帧前同步释放：既有同步契约
        // （B-13）在 destroy() 调用返回后立即断言观察器已断开、缓存已替换。
        // 这不影响让帧规避 paginator 竞态——视图拆解仍留在 await 之后。
        // quote 索引观察器必须在销毁时全部断开，避免回调持有已销毁适配器。
        for (const observer of this._quoteObservers) {
            try {
                observer.disconnect();
            } catch (error) {
                console.warn('[foliate-adapter] 清理 quote 索引观察器失败:', error);
            }
        }
        this._quoteObservers.clear();
        this._quoteIndexCache = new WeakMap();

        // 等已排队的 paginator rAF 在视图有效时跑完，再执行不可逆拆解。
        await nextFrame();

        // 清理章节导航栏
        for (const doc of this._navEntries.keys()) {
            this._removeChapterNav(doc);
        }

        // 清理章节监听器
        for (const cleanup of this._docCleanups.values()) {
            try {
                cleanup();
            } catch (error) {
                console.warn('[foliate-adapter] 清理章节监听失败:', error);
            }
        }
        this._docCleanups.clear();

        this._paintedNotes.clear();
        try {
            this._view?.close?.();
        } catch {
            /* 忽略关闭期异常，确保销毁流程走完 */
        }
        this._view?.remove?.();
        for (const set of Object.values(this._handlers)) set.clear();
        this._view = this._book = this._foliate = this._lastLocation = null;
        this._isFinished = false;
    }

    // ---------------------------------------------------------------- 内部实现

    _assertAlive() {
        if (this._destroyed) throw createError('DESTROYED', '适配器已销毁');
    }

    _assertOpen() {
        this._assertAlive();
        if (!this._view || !this._book) throw createError('NOT_OPEN', '尚未打开任何电子书');
    }

    _emit(eventName, payload) {
        for (const handler of [...this._handlers[eventName]]) {
            try {
                handler(payload);
            } catch (error) {
                // 单个监听器异常不得影响其他监听器与阅读流程
                console.error(`[FoliateAdapter] "${eventName}" 监听器异常`, error);
            }
        }
    }

    _configureRenderer() {
        const r = this._view?.renderer;
        if (!r) return;
        const { flow, maxColumnCount, margin, gap } = this.options;
        const normalizedFlow = flow === 'paginated' ? 'paginated' : 'scrolled';
        const normalizedColumnCount = normalizedFlow === 'scrolled'
            ? 1
            : Math.max(1, Number.parseInt(maxColumnCount, 10) || 1);

        // 滚动流固定单列；分页流按请求启用 1/2 列。flow 与列数必须成对下发，
        // 否则 Foliate 会在 scrolled 模式下忽略 max-column-count，双栏按钮看似生效但无布局变化。
        r.setAttribute('flow', normalizedFlow);
        r.setAttribute('max-column-count', String(normalizedColumnCount));

        r.setAttribute('margin', `${margin}px`);
        r.setAttribute('gap', `${gap}%`);
    }

    _toLocation(detail = {}) {
        const renderer = this._view?.renderer;
        const index = detail.index ?? detail.section?.current ?? this._currentRendererIndex();
        const total = this._sectionCount() || detail.section?.total;
        const scrolled = ['scrolled', 'scrolled-doc'].includes(this.options.flow);
        const lastPage = scrolled
            ? renderer?.viewSize > 0 && renderer.end >= renderer.viewSize - 1
            : renderer?.pages > 2 && renderer.page === renderer.pages - 2;
        const loc = {
            index: index ?? detail.location?.current ?? 0,
            atBookEnd: total > 0 && index === total - 1 && lastPage,
            title: pickText(detail.tocItem?.label),
            // 目录跟随依赖：tocItem 与 book.toc 同源，href 可与展平目录精确对齐。
            tocHref: String(detail.tocItem?.href ?? ''),
            percent: total > 0
                ? Math.round(((index + (detail.fraction ?? 0)) / total) * 10000) / 100
                : Math.round((detail.fraction ?? 0) * 10000) / 100,
            cfi: detail.cfi || '',
        };
        this._lastLocation = loc;
        for (const entry of this._navEntries.values()) this._syncFinishButton(entry);
        return loc;
    }

    /** 书籍章节总数；无法确定时返回 0（调用方据此放行底层原生行为）。 */
    _sectionCount() {
        const primary = this._book?.sections;
        const sections = Array.isArray(primary) && primary.length > 0
            ? primary
            : this._view?.book?.sections;
        return Array.isArray(sections) ? sections.length : 0;
    }

    /** 记录一条定位校验事件；宽松模式修正为 warning，严格模式异常为 error。 */
    _recordLocationValidation(event, context = {}) {
        const entry = {
            timestamp: new Date().toISOString(),
            mode: this._locationValidationMode,
            ...context,
            ...event,
        };
        this._locationValidationEntries.push(entry);
        const logger = entry.level === 'error' ? console.error : console.warn;
        logger(`[foliate-adapter] ${entry.message}`, entry);
        return entry;
    }

    /**
     * 按当前策略规范化章节索引，并把所有修正/错误写入会话报告。
     * 返回值仍是严格可交给 renderer 的安全索引；无效时返回 null。
     */
    _normalizeLocationResult(index, source, context = {}) {
        const result = normalizeLocationIndex(index, this._sectionCount(), {
            mode: this._locationValidationMode,
            source,
            context,
        });
        for (const event of result.events) this._recordLocationValidation(event);
        return result;
    }

    /**
     * 兼容只需要安全索引的调用方；需要区分“合法索引”和“越界后钳制”时必须
     * 使用 _normalizeLocationResult()。
     */
    _normalizeLocationIndex(index, source, context = {}) {
        return this._normalizeLocationResult(index, source, context).index;
    }

    /** 当前 renderer 章节索引；FXL 不提供 index，健康状态未知时返回 null。 */
    _currentRendererIndex() {
        try {
            const contents = this._view?.renderer?.getContents?.() || [];
            const content = contents.find(item => Number.isSafeInteger(item?.index));
            return Number.isSafeInteger(content?.index) ? content.index : null;
        } catch {
            return null;
        }
    }

    /** 校验章节索引：必须是安全非负整数，且在已知 section 范围内。 */
    _validSectionIndex(index) {
        if (!Number.isSafeInteger(index) || index < 0) return null;
        const count = this._sectionCount();
        if (!count) return index;
        return index < count ? index : null;
    }

    /** 曾渲染过内容、但 renderer 当前索引已失效时，视为导航状态已被污染。 */
    async _repairRendererIfNeeded() {
        if (this._view?.isFixedLayout || !this._lastLocation) return false;
        if (Number.isSafeInteger(this._currentRendererIndex())) return false;
        const index = this._validSectionIndex(this._lastLocation.index);
        if (index === null) return false;
        console.warn('[foliate-adapter] renderer 索引已失效，正在重建导航状态');
        await this._recoverRenderer(index);
        return true;
    }

    /**
     * 调用底层翻页，并防御 paginator 的两种越界故障：
     * 1. `sections[undefined].load()` 抛 TypeError，且 #turnPage 不会复位私有 #locked；
     * 2. #locked 残留时 `goTo()` 直接 return，翻页静默 no-op（不抛错）。
     * 任一情况都会重建 renderer，使后续导航（含笔记跳转）恢复可用。
     */
    async _turnPageSafely(method, distance) {
        const view = this._view;
        const renderer = view.renderer;
        const isCurrent = () => !this._destroyed && this._view === view && view.renderer === renderer;
        const fallbackIndex = this._currentRendererIndex() ?? this._lastLocation?.index;
        const before = this._rendererPosition();
        // 双保险：enter _turnPageSafely 后再次确认未越过 section 首尾边界，
        // 防止异常状态下的 paginator 继续访问 sections[undefined] 并遗留 #locked。
        if (this._isAtTerminalBoundary(method === 'next' ? 1 : -1)) return;
        try {
            await view[method](distance);
        } catch (error) {
            if (!isCurrent()) return;
            if (!this._isRendererLoadFailure(error)) throw error;
            await this._recoverFromLoadFailure(error, fallbackIndex);
            return;
        }
        // 固定版式没有可比较的分页位置，且其越界调用本身是安全 no-op。
        if (!isCurrent() || view.isFixedLayout || !before) return;
        const hasMoved = () => this._positionChanged(before, this._rendererPosition());
        if (hasMoved()) return;
        const moved = await this._waitForTurnProgress(view, isCurrent, hasMoved);
        if (moved || !isCurrent()) return;
        const index = this._validSectionIndex(fallbackIndex);
        if (index === null) return;
        console.warn('[foliate-adapter] 翻页后位置未变化，renderer 疑似仍处于锁定状态，正在重建');
        await this._recoverRenderer(index);
    }

    /** 等候延迟的 relocate，无事件接口时逐帧查位移，超时后释放串行翻页队列。 */
    _waitForTurnProgress(view, isCurrent, hasMoved) {
        const canListen = typeof view.addEventListener === 'function'
            && typeof view.removeEventListener === 'function';
        return new Promise(resolve => {
            let frame;
            let timer;
            const finish = moved => {
                if (this._cancelTurnProbe !== cancel) return;
                this._cancelTurnProbe = null;
                clearTimeout(timer);
                if (frame !== undefined) globalThis.cancelAnimationFrame?.(frame);
                if (canListen) view.removeEventListener('relocate', check);
                resolve(moved);
            };
            const cancel = () => finish(false);
            const check = () => {
                if (!isCurrent()) cancel();
                else if (hasMoved()) finish(true);
            };
            const tick = () => {
                frame = undefined;
                check();
                if (this._cancelTurnProbe === cancel) frame = globalThis.requestAnimationFrame(tick);
            };
            this._cancelTurnProbe = cancel;
            if (canListen) view.addEventListener('relocate', check);
            else if (typeof globalThis.requestAnimationFrame === 'function') {
                frame = globalThis.requestAnimationFrame(tick);
            }
            timer = setTimeout(() => finish(isCurrent() && hasMoved()), 150);
        });
    }

    /** 越界异常后的受控恢复；无法确定恢复目标时抛出语义化错误。 */
    async _recoverFromLoadFailure(error, fallbackIndex) {
        const index = this._validSectionIndex(fallbackIndex);
        if (index === null) {
            throw createError('RENDERER_RECOVERY_FAILED', '翻页失败，且无法确定可恢复的章节位置', error);
        }
        console.warn('[foliate-adapter] 翻页触发章节越界，正在重建 renderer:', error);
        await this._recoverRenderer(index);
    }

    /**
     * 识别 paginator 在相邻章节为 undefined 时产生的 `reading 'load'` 异常。
     * 不能以「当前索引是否合法」作为排除条件：异常发生前索引通常仍是合法整数。
     */
    _isRendererLoadFailure(error) {
        if (this._view?.isFixedLayout) return false;
        const message = String(error?.message || error || '');
        return (error instanceof TypeError || error?.name === 'TypeError') && /\bload\b/i.test(message);
    }

    /** 记录 renderer 当前章节与页内位置；信息不可用时返回 null（跳过 no-op 检测）。 */
    _rendererPosition() {
        const renderer = this._view?.renderer;
        if (!renderer?.getContents) return null;
        try {
            const content = (renderer.getContents() || []).find(item => item?.doc);
            const index = Number.isSafeInteger(content?.index) ? content.index : null;
            const doc = content?.doc || null;
            if (renderer.scrolled) {
                const start = Number(renderer.start);
                const end = Number(renderer.end);
                if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
                return { index, doc, scrolled: true, start, end };
            }
            const page = Number(renderer.page);
            const pages = Number(renderer.pages);
            if (!Number.isFinite(page) || !Number.isFinite(pages)) return null;
            return { index, doc, scrolled: false, page, pages };
        } catch {
            return null;
        }
    }

    /** 章节/文档切换、页内滚动或总页数变化都算翻页成功。 */
    _positionChanged(before, after) {
        if (!before || !after) return false;
        if (before.index !== after.index || before.doc !== after.doc) return true;
        if (before.scrolled !== after.scrolled) return true;
        if (before.scrolled) {
            return Math.abs(before.start - after.start) > 1 || Math.abs(before.end - after.end) > 1;
        }
        return before.page !== after.page || before.pages !== after.pages;
    }

    /** 串行化 renderer 重建，防止键盘与侧栏跳转同时触发多次 open()。 */
    async _recoverRenderer(targetIndex) {
        if (this._rendererRecovery) return this._rendererRecovery;
        const task = this._rebuildRenderer(targetIndex).catch(error => {
            throw createError(
                'RENDERER_RECOVERY_FAILED',
                `阅读内核恢复失败：${error?.message || error}`,
                error,
            );
        });
        const recovery = task.finally(() => {
            if (this._rendererRecovery === recovery) this._rendererRecovery = null;
        });
        this._rendererRecovery = recovery;
        return recovery;
    }

    /** 销毁旧 renderer，重放排版/主题/高亮，并跳回恢复目标章节。 */
    async _rebuildRenderer(targetIndex) {
        this._assertOpen();
        const view = this._view;
        const book = this._book;
        const index = this._validSectionIndex(targetIndex);

        // 等待旧 renderer 上的高亮任务退出，避免它与新 renderer 交错执行。
        await this._highlightQueue.catch(() => { });
        try {
            view.close?.();
        } catch (error) {
            console.warn('[foliate-adapter] 关闭旧 renderer 失败，继续重建:', error);
        }
        if (this._destroyed || this._view !== view || this._book !== book) {
            throw createError('RENDERER_RECOVERY_FAILED', '重建期间阅读视图已关闭');
        }

        this._highlightQueue = Promise.resolve();
        this._paintedNotes.clear();
        for (const cleanup of this._docCleanups.values()) {
            try {
                cleanup();
            } catch { /* 旧文档已销毁，清理失败不影响重建 */ }
        }
        this._docCleanups.clear();
        this._navEntries.clear();

        await view.open(book);
        this._configureRenderer();
        this.applyTheme(this._themeConfig);
        if (index !== null) await view.renderer.goTo({ index });
        if (this._notes.length) await this.renderHighlights(this._notes);
    }

    /** 指定方向是否存在可读的相邻 linear section；索引未知时放行底层判定。 */
    _hasAdjacentSection(direction) {
        const sections = this._book?.sections || this._view?.book?.sections;
        const index = this._currentRendererIndex();
        if (!Array.isArray(sections) || !Number.isSafeInteger(index)) return true;
        for (let i = index + direction; i >= 0 && i < sections.length; i += direction) {
            if (sections[i]?.linear !== 'no') return true;
        }
        return false;
    }

    /** 当前是否处于真实 section 首尾边界。章节内部仍有页时返回 false。 */
    _isAtTerminalBoundary(direction) {
        const renderer = this._view?.renderer;
        if (!renderer || this._view?.isFixedLayout) return false;
        const index = this._currentRendererIndex();
        const count = this._sectionCount();
        if (!Number.isSafeInteger(index) || count <= 0) return false;
        const atTerminalSection = direction > 0 ? index >= count - 1 : index <= 0;
        if (!atTerminalSection) return false;

        if (renderer.scrolled) {
            if (direction > 0) return renderer.viewSize - renderer.end <= 2;
            return renderer.start <= 0;
        }
        return direction > 0 ? renderer.atEnd === true : renderer.atStart === true;
    }

    /** 只有“无相邻章节 + 当前位于真实边界”才阻断，避免末章/首章内部无法翻页。 */
    _shouldBlockTurn(direction) {
        if (this._isAtTerminalBoundary(direction)) return true;
        if (this._hasAdjacentSection(direction)) return false;
        if (!this._view?.renderer) return false;

        if (this._view.renderer.scrolled) {
            if (direction > 0) return this._view.renderer.viewSize - this._view.renderer.end <= 2;
            return this._view.renderer.start <= 0;
        }
        return direction > 0 ? this._view.renderer.atEnd === true : this._view.renderer.atStart === true;
    }

    /**
     * 流式模式：跳章后等待目标章节渲染，把笔记目标句滚动到视口中央。
     * CFI anchor 优先，缺失或失效时用 quote 文本匹配兜底。
     */
    async _scrollNoteIntoView(note, cfi, index, navigationToken = null) {
        let anchor = null;
        let anchorIndex = index;
        if (cfi) {
            try {
                const target = await this._view.resolveCFI(cfi);
                if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return;
                if (typeof target?.anchor === 'function') {
                    anchor = target.anchor;
                    const count = this._sectionCount();
                    if (Number.isSafeInteger(target.index) && target.index >= 0
                        && (!count || target.index < count)) anchorIndex = target.index;
                }
            } catch (error) {
                this._recordLocationValidation({
                    level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                    code: 'CFI_SCROLL_RESOLVE_FAILED',
                    message: `笔记 CFI 滚动定位失败，改用文本匹配：${error?.message || error}`,
                    source: 'note.cfi',
                    originalCfi: cfi,
                    sectionCount: this._sectionCount(),
                }, {
                    bookId: note.bookId ?? this._book?.id ?? null,
                    noteId: note.id ?? null,
                });
            }
        }
        const normalizedQuote = this._normalizeQuoteText(note.quote);
        const quotePrefix = normalizedQuote.slice(0, NOTE_SCROLL_QUOTE_PREFIX_LENGTH);
        // 最多等待 2s，覆盖跳章后章节文档的异步装载
        for (let tries = 0; tries < 20 && !this._destroyed && this._view; tries++) {
            if (navigationToken && !this._isNoteNavigationCurrent(navigationToken)) return;
            const contents = this._view.renderer?.getContents?.() || [];
            const docs = Number.isInteger(anchorIndex)
                ? contents.filter(c => c.index === anchorIndex).map(c => c.doc)
                : contents.map(c => c.doc);
            for (const doc of docs) {
                if (!doc?.body) continue;
                if (anchor) {
                    try {
                        if (this._scrollRangeToCenter(anchor(doc))) return;
                    } catch { /* anchor 失效：退化为文本匹配 */ }
                }
                if (this._scrollRangeToCenter(this._matchQuoteRange(doc, note.quote))) return;
                if (quotePrefix.length >= 2 && quotePrefix !== normalizedQuote
                    && this._scrollRangeToCenter(this._matchQuoteRange(doc, quotePrefix))) return;
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    }

    /** 把 Range 起点所在元素平滑滚动到视口中央（同源 iframe 的 scrollIntoView 会传播到宿主滚动容器）。 */
    _scrollRangeToCenter(range) {
        if (!range) return false;
        const node = range.startContainer;
        const element = node?.nodeType === 1 ? node : node?.parentElement;
        if (!element?.isConnected) return false;
        try {
            element.scrollIntoView({ block: 'center', behavior: 'smooth' });
            return true;
        } catch {
            return false;
        }
    }

    /** 规范化 quote 与正文比较文本：忽略空白及零宽字符。 */
    _normalizeQuoteText(value) {
        return String(value ?? '').replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
    }

    /** 返回节点最近的块级祖先；正文根节点也视作块边界。 */
    _quoteBlockFor(node, root) {
        let current = node?.parentNode || null;
        while (current && current !== root) {
            if (QUOTE_BLOCK_TAGS.has(String(current.tagName || '').toUpperCase())) return current;
            current = current.parentNode || null;
        }
        return root;
    }

    /** 文本节点是否位于脚本、样式或模板等不可见内容中。 */
    _isIgnoredQuoteNode(node, root) {
        let current = node?.parentNode || null;
        while (current && current !== root) {
            if (QUOTE_IGNORED_TAGS.has(String(current.tagName || '').toUpperCase())) return true;
            current = current.parentNode || null;
        }
        return false;
    }

    /** 把同一块内规范化后的字符区间映射回实际文本节点 Range。 */
    _quoteRangeFromNodes(doc, nodes, start, end) {
        const range = doc.createRange();
        let rawOffset = 0;
        let started = false;
        let ended = false;
        for (const node of nodes) {
            const nodeEnd = rawOffset + node.data.length;
            if (!started && nodeEnd > start) {
                range.setStart(node, Math.max(0, start - rawOffset));
                started = true;
            }
            if (started && nodeEnd >= end) {
                range.setEnd(node, Math.max(0, Math.min(node.data.length, end - rawOffset)));
                ended = true;
                break;
            }
            rawOffset = nodeEnd;
        }
        if (!started || !ended) return null;
        return range;
    }

    /**
     * 解析当前运行环境可用的 MutationObserver 构造器。
     * @returns {typeof MutationObserver|null} 不可用时返回 null
     */
    _quoteObserverCtor() {
        return typeof MutationObserver === 'function' ? MutationObserver : null;
    }

    /**
     * 按 Document 构建块级文本索引：每个文本节点只读取一次 data，规范化文本
     * 与原始下标映射在索引期内复用，块级边界禁止跨段落拼接。
     *
     * @param {Document} doc 章节文档
     * @param {Element} root 正文根节点
     * @returns {{blocks:Array<Object>, results:Map<string, Array<Range>>, observer:MutationObserver|null}}
     */
    _buildQuoteIndex(doc, root) {
        const groups = new Map();
        const walker = doc.createTreeWalker(root, 4);
        let node;
        while ((node = walker.nextNode())) {
            const text = node?.data;
            if (!text || this._isIgnoredQuoteNode(node, root)) continue;
            const block = this._quoteBlockFor(node, root);
            let group = groups.get(block);
            if (!group) {
                group = { nodes: [], raw: '' };
                groups.set(block, group);
            }
            group.nodes.push(node);
            group.raw += text;
        }

        const blocks = [];
        for (const group of groups.values()) {
            const map = [];
            let cleaned = '';
            for (let index = 0; index < group.raw.length; index++) {
                const char = group.raw[index];
                if (/[\s\u200B-\u200D\uFEFF]/.test(char)) continue;
                map.push(index);
                cleaned += char;
            }
            blocks.push({ nodes: group.nodes, cleaned, map });
        }
        return { blocks, results: new Map(), observer: null };
    }

    /**
     * 使指定 Document 的 quote 索引失效：断开观察器并丢弃索引与结果缓存。
     * @param {Document} doc 章节文档
     * @returns {void}
     */
    _invalidateQuoteIndex(doc) {
        const entry = this._quoteIndexCache.get(doc);
        if (entry?.observer) {
            try {
                entry.observer.disconnect();
            } catch (error) {
                console.warn('[foliate-adapter] 断开 quote 索引观察器失败:', error);
            }
            this._quoteObservers.delete(entry.observer);
        }
        this._quoteIndexCache.delete(doc);
    }

    /**
     * 在章节文档中查找 quote 的全部（最多 limit 个）匹配。
     * 匹配按最近块级元素分组，禁止把两个段落、列表项或标题的文本首尾拼接；
     * 同一块内的 inline 标签仍可连续匹配。相同 Document 的块级索引只构建一次，
     * 相同规范化 quote 与相同 limit 的查询复用结果；DOM 修改通过
     * MutationObserver.takeRecords() 与回调立即失效，无观察器时不跨调用缓存。
     *
     * @param {Document} doc 章节文档
     * @param {string} quote 笔记原文
     * @param {number} [limit=Infinity] 最多返回的 Range 数
     * @returns {Array<Range>} 匹配 Range，按正文顺序排列
     */
    _findQuoteMatches(doc, quote, limit = Infinity) {
        const needle = this._normalizeQuoteText(quote);
        if (needle.length < 2 || !Number.isFinite(limit) && limit !== Infinity || limit <= 0) return [];
        const root = doc?.body || doc?.documentElement;
        if (!root || typeof doc.createTreeWalker !== 'function' || typeof doc.createRange !== 'function') return [];

        const ObserverCtor = this._quoteObserverCtor();
        let entry = ObserverCtor ? this._quoteIndexCache.get(doc) : null;
        if (entry) {
            // 命中缓存前消费同步 DOM 修改记录；异步修改由观察器回调失效。
            const records = typeof entry.observer?.takeRecords === 'function'
                ? entry.observer.takeRecords()
                : [];
            if (records.length) {
                this._invalidateQuoteIndex(doc);
                entry = null;
            }
        }

        if (!entry) {
            entry = this._buildQuoteIndex(doc, root);
            if (ObserverCtor) {
                try {
                    const observer = new ObserverCtor(() => this._invalidateQuoteIndex(doc));
                    observer.observe(root, { childList: true, subtree: true, characterData: true });
                    entry.observer = observer;
                    this._quoteObservers.add(observer);
                    this._quoteIndexCache.set(doc, entry);
                } catch (error) {
                    // 观察器不可用时退化为本次查询自用索引，绝不跨调用缓存陈旧结果。
                    console.warn('[foliate-adapter] 无法观察 quote 索引变更，已跳过缓存:', error);
                }
            }
        }

        const cacheKey = `${limit}\u0000${needle}`;
        const cached = entry.results.get(cacheKey);
        if (cached) return cached.slice();

        const ranges = [];
        for (const block of entry.blocks) {
            const { nodes, cleaned, map } = block;
            let from = 0;
            while (from <= cleaned.length - needle.length) {
                const at = cleaned.indexOf(needle, from);
                if (at < 0) break;
                const start = map[at];
                const end = map[at + needle.length - 1] + 1;
                const range = this._quoteRangeFromNodes(doc, nodes, start, end);
                if (range) {
                    ranges.push(range);
                    if (ranges.length >= limit) break;
                }
                from = at + 1;
            }
            if (ranges.length >= limit) break;
        }
        entry.results.set(cacheKey, ranges);
        return ranges.slice();
    }

    /** 在章节文档中按规范化文本查找首个 quote Range；找不到返回 null。 */
    _matchQuoteRange(doc, quote) {
        return this._findQuoteMatches(doc, quote, 1)[0] || null;
    }

    /** 为一次异步操作设置硬超时，避免 Foliate 加载/导航永久悬挂。 */
    async _withTimeout(operation, timeoutMs, code, message) {
        let timer = null;
        try {
            return await Promise.race([
                Promise.resolve().then(operation),
                new Promise((resolve, reject) => {
                    timer = setTimeout(() => reject(createError(code, message)), Math.max(1, timeoutMs));
                }),
            ]);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    /** 判断一次笔记导航是否仍有权提交结果。 */
    _isNoteNavigationCurrent(navigationToken) {
        return Boolean(
            navigationToken
            && !this._destroyed
            && navigationToken.view === this._view
            && navigationToken.book === this._book
            && navigationToken.generation === this._noteNavigationGeneration,
        );
    }

    /** 读取 renderer/book 的 section 数组；空数组时继续尝试备用来源。 */
    _sectionEntries() {
        if (Array.isArray(this._book?.sections) && this._book.sections.length > 0) {
            return this._book.sections;
        }
        return Array.isArray(this._view?.book?.sections) ? this._view.book.sections : [];
    }

    /** 从 renderer 已挂载的 contents 中取指定章节文档。 */
    _loadedSectionDocument(index) {
        try {
            const contents = this._view?.renderer?.getContents?.() || [];
            return contents.find(item => item?.index === index)?.doc || null;
        } catch {
            return null;
        }
    }

    /** 短轮询等待目标章节进入 renderer；超时返回 null，不固定盲等每一章。 */
    async _waitForSectionDocument(index, navigationToken, timeoutMs = 1500) {
        const immediate = this._loadedSectionDocument(index);
        if (immediate?.body || timeoutMs <= 0) return immediate?.body ? immediate : null;
        const deadline = Date.now() + timeoutMs;
        while (this._isNoteNavigationCurrent(navigationToken) && Date.now() <= deadline) {
            const doc = this._loadedSectionDocument(index);
            if (doc?.body) return doc;
            await new Promise(resolve => setTimeout(resolve, 40));
        }
        return null;
    }

    /**
     * 优先调用 section.load() 直接取得文档；不可用时才逐章 navigation 后等待。
     * 直接 load 可避免长书全文扫描时每个 section 都触发一次可见重排。
     */
    async _loadSectionDocument(index, navigationToken, timeoutMs = this._sectionLoadTimeoutMs) {
        if (!this._isNoteNavigationCurrent(navigationToken)) return null;
        const existing = this._loadedSectionDocument(index);
        if (existing?.body) return existing;

        const deadline = Date.now() + Math.max(1, timeoutMs);
        const remaining = () => Math.max(0, deadline - Date.now());

        const section = this._sectionEntries()[index];
        if (typeof section?.load === 'function') {
            try {
                if (remaining() <= 0) return null;
                const result = await this._withTimeout(
                    () => section.load(),
                    remaining(),
                    'SECTION_LOAD_TIMEOUT',
                    `章节 ${index} 加载超时`,
                );
                if (!this._isNoteNavigationCurrent(navigationToken)) return null;
                const doc = result?.doc || result?.document || result;
                if (doc?.body) return doc;
            } catch (error) {
                if (!this._isNoteNavigationCurrent(navigationToken)) return null;
                console.warn('[foliate-adapter] 直接加载章节失败，将回退到逐章导航', {
                    index,
                    error: error?.message || error,
                });
                if (error?.code === 'SECTION_LOAD_TIMEOUT') return null;
            }
        }

        if (!this._isNoteNavigationCurrent(navigationToken)) return null;
        try {
            if (remaining() <= 0) return null;
            const jumped = await this._withTimeout(
                () => this._jumpToSection(index, null, navigationToken),
                remaining(),
                'SECTION_NAVIGATION_TIMEOUT',
                `章节 ${index} 导航超时`,
            );
            if (!jumped || !this._isNoteNavigationCurrent(navigationToken)) return null;
            return await this._waitForSectionDocument(index, navigationToken, remaining());
        } catch (error) {
            if (this._isNoteNavigationCurrent(navigationToken)) {
                console.warn('[foliate-adapter] quote 扫描跳章失败', {
                    index,
                    error: error?.message || error,
                });
            }
            return null;
        }
    }

    /** quote 扫描失败时尽量回到扫描前章节，避免把用户留在无关章节。 */
    async _restoreQuoteScanOrigin(originalIndex, navigationToken) {
        if (!this._isNoteNavigationCurrent(navigationToken)) return;
        if (!Number.isSafeInteger(originalIndex) || this._validSectionIndex(originalIndex) === null) return;
        if (this._currentRendererIndex() === originalIndex) return;
        try {
            await this._withTimeout(
                () => this._jumpToSection(originalIndex, null, navigationToken),
                Math.min(this._sectionLoadTimeoutMs, this._quoteScanTimeoutMs),
                'SECTION_NAVIGATION_TIMEOUT',
                `quote 扫描后恢复章节 ${originalIndex} 超时`,
            );
        } catch (error) {
            if (this._isNoteNavigationCurrent(navigationToken)) {
                console.warn('[foliate-adapter] quote 扫描后恢复原章节失败', {
                    index: originalIndex,
                    error: error?.message || error,
                });
            }
        }
    }

    /**
     * 在全书所有可读 section 中查找唯一 quote。多 section 同时命中即视为
     * 歧义并拒绝跳转；扫描失败时恢复原章节。成功时确保 renderer 落在唯一目标章节。
     */
    async _locateByQuote(quote, context, navigationToken) {
        const cleaned = String(quote ?? '').replace(/[\s\u200B-\u200D\uFEFF]+/g, '');
        if (cleaned.length < 2) {
            this._recordLocationValidation({
                level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                code: 'QUOTE_TOO_SHORT',
                message: '笔记 quote 为空或过短，无法执行全文文本定位',
                source: 'note.quote',
                quoteLength: cleaned.length,
                sectionCount: this._sectionCount(),
            }, context);
            return null;
        }

        const count = this._sectionCount();
        const sections = this._sectionEntries();
        if (!count || sections.length === 0 || sections.length < count) {
            this._recordLocationValidation({
                level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                code: 'QUOTE_SCAN_UNAVAILABLE',
                message: '书籍 section 列表为空或不完整，无法执行全文文本定位',
                source: 'note.quote',
                quoteLength: cleaned.length,
                sectionCount: count,
                availableSections: sections.length,
            }, context);
            return null;
        }

        const originalIndex = this._currentRendererIndex();
        const matches = [];
        let matchCount = 0;
        const deadline = Date.now() + this._quoteScanTimeoutMs;
        for (let index = 0; index < sections.length; index++) {
            if (!this._isNoteNavigationCurrent(navigationToken)) return null;
            if (sections[index]?.linear === 'no') continue;
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                await this._restoreQuoteScanOrigin(originalIndex, navigationToken);
                this._recordLocationValidation({
                    level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                    code: 'QUOTE_SCAN_TIMEOUT',
                    message: '全书 quote 扫描超时，无法确认匹配是否唯一',
                    source: 'note.quote',
                    sectionCount: count,
                    scannedSections: index,
                    timeoutMs: this._quoteScanTimeoutMs,
                }, context);
                return null;
            }
            const doc = await this._loadSectionDocument(index, navigationToken, remaining);
            if (!this._isNoteNavigationCurrent(navigationToken)) return null;
            if (!doc?.body) {
                await this._restoreQuoteScanOrigin(originalIndex, navigationToken);
                this._recordLocationValidation({
                    level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                    code: 'QUOTE_SCAN_INCOMPLETE',
                    message: `section ${index} 无法读取，不能把部分扫描结果当作唯一匹配`,
                    source: 'note.quote',
                    sectionCount: count,
                    failedSection: index,
                }, context);
                return null;
            }
            try {
                const sectionMatches = this._findQuoteMatches(doc, quote, 2);
                if (sectionMatches.length) {
                    matches.push(index);
                    matchCount += sectionMatches.length;
                }
            } catch (error) {
                await this._restoreQuoteScanOrigin(originalIndex, navigationToken);
                this._recordLocationValidation({
                    level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                    code: 'QUOTE_SCAN_INCOMPLETE',
                    message: `section ${index} quote 匹配异常：${error?.message || error}`,
                    source: 'note.quote',
                    sectionCount: count,
                    failedSection: index,
                }, context);
                return null;
            }
            // 两个命中已足以判定歧义，不必继续读完长书；同章重复同样计入。
            if (matchCount > 1) break;
        }

        if (!this._isNoteNavigationCurrent(navigationToken)) return null;
        if (matchCount > 1) {
            await this._restoreQuoteScanOrigin(originalIndex, navigationToken);
            this._recordLocationValidation({
                level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                code: 'QUOTE_AMBIGUOUS',
                message: `quote 命中 ${matchCount} 次，拒绝猜测位置；涉及 section：${matches.join(', ')}`,
                source: 'note.quote',
                matchingSections: [...matches],
                matchCount,
                sectionCount: count,
            }, context);
            return null;
        }
        if (matches.length === 0) {
            await this._restoreQuoteScanOrigin(originalIndex, navigationToken);
            this._recordLocationValidation({
                level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
                code: 'QUOTE_NOT_FOUND',
                message: '全书 section 中未找到笔记 quote',
                source: 'note.quote',
                sectionCount: count,
            }, context);
            return null;
        }

        const targetIndex = matches[0];
        if (this._currentRendererIndex() === targetIndex) return targetIndex;
        try {
            const jumped = await this._jumpToSection(targetIndex, null, navigationToken);
            if (!this._isNoteNavigationCurrent(navigationToken)) return null;
            if (jumped) return targetIndex;
        } catch (error) {
            if (!this._isNoteNavigationCurrent(navigationToken)) return null;
            console.warn('[foliate-adapter] quote 唯一命中后跳章失败', {
                index: targetIndex,
                error: error?.message || error,
            });
        }
        await this._restoreQuoteScanOrigin(originalIndex, navigationToken);
        this._recordLocationValidation({
            level: this._locationValidationMode === 'strict' ? 'error' : 'warning',
            code: 'QUOTE_JUMP_FAILED',
            message: `quote 唯一命中 section ${targetIndex}，但 renderer 无法跳转`,
            source: 'note.quote',
            matchingSections: [targetIndex],
            sectionCount: count,
        }, context);
        return null;
    }

    _removeChapterNav(doc) {
        const entry = this._navEntries.get(doc);
        if (!entry) return;

        // 先删除登记，使重复调用幂等。
        this._navEntries.delete(doc);

        for (const button of entry.buttons) {
            button.onclick = null;
        }

        // 分别清理，单个节点失败不阻断另一个。
        for (const node of [entry.nav, entry.style]) {
            try {
                node.remove();
            } catch (error) {
                console.warn('[foliate-adapter] 清理章节导航失败:', error);
            }
        }
    }

    _getChapterNavCss() {
        // 直接使用现有适配器主题配置，不读取尚未更新的宿主 DOM。
        const theme =
            READER_THEMES[this._themeConfig.themeId] ||
            READER_THEMES[DEFAULT_THEME.themeId];

        return `
        [data-wr-chapter-nav] {
            all: initial !important;
            display: flex !important;
            flex-wrap: wrap !important;
            justify-content: center !important;
            gap: 16px !important;
            margin: 48px 0 64px !important;
            padding: 16px !important;
            box-sizing: border-box !important;
        }

        [data-wr-chapter-nav] > button {
            all: unset !important;
            display: inline-flex !important;
            align-items: center !important;
            justify-content: center !important;
            box-sizing: border-box !important;
            padding: 8px 18px !important;
            border: 1px solid ${theme.sub} !important;
            border-radius: 9999px !important;
            background: ${theme.pageBg} !important;
            color: ${theme.text} !important;
            font: 13px/1.4 sans-serif !important;
            cursor: pointer !important;
        }

        [data-wr-chapter-nav] > button:focus-visible {
            outline: 2px solid ${theme.text} !important;
            outline-offset: 3px !important;
        }

        [data-wr-chapter-nav] > button[data-wr-action="finish"][data-finish-state="ready"] {
            border-color: ${theme.text} !important;
            background: ${theme.text} !important;
            color: ${theme.pageBg} !important;
            font-weight: 600 !important;
        }

        [data-wr-chapter-nav] > button[data-wr-action="finish"][data-finish-state="finished"],
        [data-wr-chapter-nav] > button:disabled {
            border-color: ${theme.sub} !important;
            background: ${theme.pageBg} !important;
            color: ${theme.sub} !important;
            cursor: default !important;
        }
    `;
    }

    _updateChapterNavThemes() {
        const css = this._getChapterNavCss();

        for (const { style } of this._navEntries.values()) {
            try {
                style.textContent = css;
            } catch (error) {
                console.warn('[foliate-adapter] 更新章节导航主题失败:', error);
            }
        }
    }

    _injectChapterNav(doc, index) {
        this._removeChapterNav(doc);

        if (this._destroyed || !this._view || !doc?.body) return;
        if (!['scrolled', 'scrolled-doc'].includes(this.options.flow)) return;

        const nav = doc.createElement('div');
        nav.setAttribute('data-wr-chapter-nav', '');

        const style = doc.createElement('style');
        style.textContent = this._getChapterNavCss();

        const navigate = (direction) => {
            if (this._destroyed || !this._view) return;

            // 调用放入 Promise 回调，同步抛错也统一转为 rejection。
            Promise.resolve()
                .then(() => {
                    if (this._destroyed || !this._view) return;
                    return direction === 'prev' ? this.prev() : this.next();
                })
                .catch((error) => {
                    console.warn('[foliate-adapter] 章节导航失败:', error);
                });
        };

        // 首章禁用「上一章」；末章把「下一章」替换为显式完结按钮。
        const total = this._sectionCount();
        const atStart = Number.isInteger(index) && index <= 0;
        const atEnd = Number.isInteger(index) && total > 0 && index >= total - 1;

        const makeButton = (label, action, disabled, onClick) => {
            const button = doc.createElement('button');
            button.type = 'button';
            button.textContent = label;
            button.disabled = !!disabled;
            button.dataset.wrAction = action;
            button.onclick = onClick;
            nav.appendChild(button);
            return button;
        };

        const prevButton = makeButton('‹ 上一章', 'prev', atStart, () => navigate('prev'));
        let finishButton = null;
        const nextButton = makeButton(
            atEnd ? '' : '下一章 ›',
            atEnd ? 'finish' : 'next',
            false,
            atEnd
                ? () => {
                    if (this._destroyed || this._isFinished || !this._lastLocation?.atBookEnd) return;
                    this._emit('finish-book');
                }
                : () => navigate('next'),
        );
        if (atEnd) finishButton = nextButton;

        // 在 DOM 挂载前登记，挂载中途失败也能清理。
        const entry = { nav, style, index, buttons: [prevButton, nextButton], finishButton };
        this._navEntries.set(doc, entry);
        this._syncFinishButton(entry);

        try {
            (doc.head || doc.body).appendChild(style);
            doc.body.appendChild(nav);
        } catch (error) {
            this._removeChapterNav(doc);
            console.warn('[foliate-adapter] 注入章节导航失败:', error);
        }
    }

    _forwardReaderKeydown(event) {
        if (typeof this._onReaderKeydown !== 'function') return false;
        try {
            return this._onReaderKeydown(event) === true;
        } catch (error) {
            console.error('[foliate-adapter] 章节键盘转发失败:', error);
            return false;
        }
    }

    _onSectionLoad({ doc, index }) {
        if (!doc) return;
        // 清理旧章节导航
        this._removeChapterNav(doc);

        // 清理旧章节监听
        const oldCleanup = this._docCleanups.get(doc);
        this._docCleanups.delete(doc);

        try {
            oldCleanup?.();
        } catch (error) {
            console.warn('[foliate-adapter] 清理旧章节监听失败:', error);
        }

        // 每个章节是独立 iframe 文档：重新注入样式并绑定选区监听
        if (this._css) this._view.renderer?.setStyles?.(this._css);

        const onSelectEnd = (event) => {
            const sel = doc.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
            const range = sel.getRangeAt(0);
            const text = sel.toString().trim();
            if (!text) return;
            const r = range.getBoundingClientRect();
            // iframe 内坐标 → 宿主页面绝对坐标
            const frame = doc.defaultView?.frameElement?.getBoundingClientRect();
            this._emit('select', {
                text,
                cfi: this._view.getCFI(index, range),
                rect: {
                    x: r.x + (frame?.x || 0),
                    y: r.y + (frame?.y || 0),
                    width: r.width,
                    height: r.height,
                },
                range,
                isDoubleClick: Number(event?.detail) === 2,
            });
        };

        // 保存原始 cursor 值（inline style）
        const savedCursors = new Map();
        const saveCursor = (element) => {
            if (!element || savedCursors.has(element)) return;
            const value = element.style.cursor;
            const priority = element.style.getPropertyPriority('cursor');
            savedCursors.set(element, { value, priority });
        };
        const restoreCursor = (element) => {
            if (!element) return;
            const saved = savedCursors.get(element);
            if (!saved) return; // 没有保存记录时直接返回，不 removeProperty
            if (saved.value && saved.value !== '') {
                if (saved.priority === 'important') {
                    element.style.setProperty('cursor', saved.value, 'important');
                } else {
                    element.style.cursor = saved.value;
                }
            } else {
                element.style.removeProperty('cursor');
            }
        };

        const onPointerMove = (event) => {
            const content = this._view?.renderer?.getContents?.().find(item => item.doc === doc);
            const results = content?.overlayer?.hitTest(event) || [];
            const [value] = results;
            if (value && !event.buttons) {
                // 每次设置 pointer 前分别保存原始 cursor
                saveCursor(doc.documentElement);
                saveCursor(doc.body);
                const overlayerContainer = content?.overlayer?.parentNode;
                if (overlayerContainer) saveCursor(overlayerContainer);
                // 设置 cursor，使用 important 提高优先级避免被覆盖
                doc.documentElement.style.setProperty('cursor', 'pointer', 'important');
                doc.body?.style.setProperty('cursor', 'pointer', 'important');
                if (overlayerContainer) {
                    overlayerContainer.style.setProperty('cursor', 'pointer', 'important');
                }
            } else {
                // 未命中或拖选时恢复所有保存的 cursor 并清空 Map
                for (const [element] of savedCursors) {
                    restoreCursor(element);
                }
                savedCursors.clear();
            }
        };
        const onPointerLeave = () => {
            // 移出时恢复所有保存的 cursor
            for (const [element] of savedCursors) {
                restoreCursor(element);
            }
            savedCursors.clear();
        };

        // === 键盘与滚轮事件统一处理 ===
        // 过滤输入控件：INPUT、TEXTAREA、SELECT 或 contenteditable
        const isInputTarget = (target) => {
            if (!target) return false;
            const tag = target.tagName;
            if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return true;
            if (target.isContentEditable) return true;
            return false;
        };

        // === 键盘事件：左右键切章，流式模式下上下键自然滚动 ===
        const onKeydown = (event) => {
            if (!event || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
            // 过滤输入控件
            if (isInputTarget(event.target)) return;
            // 章节文档处于独立 iframe，未消费按键不会冒泡到宿主 window；
            // 先交给全局键盘控制器，确保 [/] 等宿主快捷键仍可命中。
            if (this._forwardReaderKeydown(event)) return;

            const key = event.key;
            let isNext = false;

            // 明确按键分工
            if (key === 'ArrowLeft') {
                isNext = false; // 上一章/上一页
            } else if (key === 'ArrowRight') {
                isNext = true; // 下一章/下一页
            } else if (key === 'ArrowUp' || key === 'ArrowDown') {
                // 流式模式下完全放行上下键，保留浏览器自然滚动
                if (this.options.flow === 'scrolled' || this.options.flow === 'scrolled-doc') {
                    return;
                }
                // 分页模式下上下键作为翻页
                isNext = (key === 'ArrowDown');
            } else if (key === 'PageDown' || key === ' ') {
                isNext = true;
            } else if (key === 'PageUp') {
                isNext = false;
            } else {
                return; // 非导航键，不处理
            }

            // 命中导航键后阻止默认行为
            event.preventDefault();

            // 适配器存活状态检查
            if (!this._view || this._destroyed) return;

            // 健壮的翻页调用：使用可选链与异常捕获
            try {
                const p = isNext ? this.next?.() : this.prev?.();
                if (p && typeof p.catch === 'function') p.catch(() => {});
            } catch (err) {
                console.warn('翻页调用被拦截:', err);
            }
        };

        // mouseup / touchend 而非 selectionchange：避免拖选过程中高频派发
        const unbindBody = bindReaderBodyEvents(doc, this.container.ownerDocument, {
            bounds: () => this.container,
            hitAnnotation: event => {
                const content = this._view?.renderer?.getContents?.().find(item => item.doc === doc);
                return Boolean(content?.overlayer?.hitTest(event)?.[0]);
            },
            turn: direction => {
                if (!this._destroyed && this._view) return direction === 'prev' ? this.prev() : this.next();
            },
        });
        doc.addEventListener('mouseup', onSelectEnd);
        doc.addEventListener('touchend', onSelectEnd);
        doc.addEventListener('pointermove', onPointerMove);
        doc.addEventListener('pointerleave', onPointerLeave);
        doc.addEventListener('keydown', onKeydown);

        this._docCleanups.set(doc, () => {
            unbindBody();
            doc.removeEventListener('mouseup', onSelectEnd);
            doc.removeEventListener('touchend', onSelectEnd);
            doc.removeEventListener('pointermove', onPointerMove);
            doc.removeEventListener('pointerleave', onPointerLeave);
            doc.removeEventListener('keydown', onKeydown);
            // 销毁时恢复原始 cursor
            onPointerLeave();
        });

        // 注入章节导航栏
        try {
            this._injectChapterNav(doc, index);
        } catch (error) {
            console.warn('[foliate-adapter] 创建章节导航失败:', error);
        }

        this._emit('load', { doc, index });
    }
}

/**
 * 纯内存自测套件，无需网络与真实书籍。
 * @returns {Promise<boolean>} 全部通过返回 true，否则抛出错误
 */
export async function __testFoliateAdapterSuite() {
    const assert = (cond, msg) => {
        if (!cond) throw createError('TEST_FAILED', `Foliate Adapter 自测失败：${msg}`);
    };
    const rejects = async (fn, code, msg) => {
        try {
            await fn();
        } catch (e) {
            assert(e.code === code, `${msg}，错误码应为 ${code}，实际 ${e.code}`);
            return;
        }
        assert(false, `${msg}，预期抛出错误`);
    };
    const throwsCode = (fn, code, msg) => {
        try {
            fn();
        } catch (e) {
            assert(e.code === code, `${msg}，错误码应为 ${code}，实际 ${e.code}`);
            return;
        }
        assert(false, `${msg}，预期抛出错误`);
    };

    const stubContainer = { nodeType: 1, style: {}, appendChild() { } };

    // 1. 实例化与非法容器
    throwsCode(() => new FoliateAdapter(null), 'INVALID_CONTAINER', '空容器');
    throwsCode(() => new FoliateAdapter({}), 'INVALID_CONTAINER', '非元素容器');
    const adapter = new FoliateAdapter(stubContainer);
    assert(adapter instanceof FoliateAdapter, '实例化');
    assert(adapter.getLocationValidationMode() === 'lenient', '定位校验默认应为 lenient');

    // 1.0.0 章节 iframe 键盘桥接：宿主优先消费的按键不得再次触发适配器翻页
    const bridgeListeners = new Map();
    const forwardedKeys = [];
    let bridgePrev = 0;
    let bridgePrevented = 0;
    const bridgeAdapter = new FoliateAdapter(stubContainer, {
        flow: 'paginated',
        onReaderKeydown: (event) => {
            forwardedKeys.push(event.key);
            if (event.key !== '[') return false;
            event.preventDefault();
            return true;
        },
    });
    bridgeAdapter._view = { renderer: {} };
    bridgeAdapter.prev = () => { bridgePrev += 1; };
    const bridgeDoc = {
        body: {},
        addEventListener(type, handler) { bridgeListeners.set(type, handler); },
        removeEventListener(type) { bridgeListeners.delete(type); },
    };
    bridgeAdapter._onSectionLoad({ doc: bridgeDoc, index: 0 });
    const bracketEvent = {
        key: '[',
        target: { tagName: 'BODY' },
        preventDefault() { bridgePrevented += 1; },
    };
    bridgeListeners.get('keydown')(bracketEvent);
    assert(forwardedKeys.includes('[') && bridgePrevented === 1,
        '章节 iframe 的 [ 键应转发给宿主控制器');
    bridgeListeners.get('keydown')({
        key: 'ArrowLeft',
        target: { tagName: 'BODY' },
        preventDefault() { bridgePrevented += 1; },
    });
    assert(bridgePrev === 1, '宿主未消费的阅读键应回落到适配器原生翻页');
    bridgeAdapter._docCleanups.get(bridgeDoc)?.();
    assert(!bridgeListeners.has('keydown'), '章节键盘桥接监听必须成对注销');

    // 1.0 单双栏布局：flow 与列数必须成对下发，滚动流强制单列
    const layoutAttrs = new Map();
    const layoutAdapter = new FoliateAdapter(stubContainer);
    layoutAdapter._view = {
        renderer: {
            setAttribute(name, value) { layoutAttrs.set(name, value); },
        },
    };
    layoutAdapter.setLayout({ flow: 'paginated', maxColumnCount: 2, margin: 48, gap: 5 });
    assert(layoutAttrs.get('flow') === 'paginated', '双栏应切换到 paginated 流');
    assert(layoutAttrs.get('max-column-count') === '2', '双栏应下发两列配置');
    layoutAdapter.setLayout({ flow: 'scrolled', maxColumnCount: 2, margin: 48, gap: 5 });
    assert(layoutAttrs.get('flow') === 'scrolled', '单栏应恢复滚动流');
    assert(layoutAttrs.get('max-column-count') === '1', '滚动流应强制单列');
    layoutAdapter.destroy();

    // 1.0.1 滚动流保留章节导航，分页流不得向正文文档注入额外块级导航
    const makeNavTestDoc = (onCreate) => {
        const head = { childNodes: [], appendChild(node) { this.childNodes.push(node); } };
        const body = { childNodes: [], appendChild(node) { this.childNodes.push(node); } };
        return {
            head,
            body,
            createElement(tagName) {
                onCreate?.(tagName);
                return {
                    tagName,
                    childNodes: [],
                    dataset: {},
                    appendChild(node) { this.childNodes.push(node); },
                    setAttribute() { },
                    remove() { },
                };
            },
        };
    };
    const scrolledNavAdapter = new FoliateAdapter(stubContainer, { flow: 'scrolled' });
    scrolledNavAdapter._view = { renderer: {} };
    const scrolledDoc = makeNavTestDoc();
    scrolledNavAdapter._injectChapterNav(scrolledDoc, 0);
    assert(scrolledDoc.body.childNodes.some(node => node.tagName === 'div'),
        '滚动流应注入章节导航');
    scrolledNavAdapter.destroy();

    const paginatedNavAdapter = new FoliateAdapter(stubContainer, { flow: 'paginated' });
    paginatedNavAdapter._view = { renderer: {} };
    let paginatedCreateElementCalls = 0;
    const paginatedDoc = makeNavTestDoc(() => { paginatedCreateElementCalls++; });
    paginatedNavAdapter._injectChapterNav(paginatedDoc, 0);
    assert(paginatedCreateElementCalls === 0 && paginatedDoc.body.childNodes.length === 0,
        '分页流不应注入章节导航');
    paginatedNavAdapter.destroy();

    // 1.0.2 flow 切换后恢复 CFI；同 flow、无 CFI 不重复导航
    let restoredTarget = null;
    const restoreLayoutAdapter = new FoliateAdapter(stubContainer, { flow: 'scrolled' });
    restoreLayoutAdapter._view = {
        renderer: {
            setAttribute() { },
        },
    };
    restoreLayoutAdapter.goTo = async (target) => { restoredTarget = target; };
    restoreLayoutAdapter._lastLocation = { cfi: 'epubcfi(/6/8!/4/2)' };
    await restoreLayoutAdapter.setLayout({ flow: 'paginated', maxColumnCount: 2 });
    assert(restoredTarget === 'epubcfi(/6/8!/4/2)', 'flow 切换应使用旧 CFI 恢复位置');
    restoredTarget = null;
    await restoreLayoutAdapter.setLayout({ flow: 'paginated', maxColumnCount: 1 });
    assert(restoredTarget === null, '同 flow 调整列数不应重复导航');
    restoreLayoutAdapter._lastLocation = { cfi: '' };
    await restoreLayoutAdapter.setLayout({ flow: 'scrolled', maxColumnCount: 2 });
    assert(restoredTarget === null, '没有 CFI 时不应调用 goTo');
    restoreLayoutAdapter.destroy();

    // 1.0.3 恢复失败不破坏队列；快速切换仅允许最新任务执行
    let failedRestoreCalls = 0;
    const restoreFailureAdapter = new FoliateAdapter(stubContainer, { flow: 'scrolled' });
    restoreFailureAdapter._view = {
        renderer: {
            setAttribute() { },
        },
    };
    restoreFailureAdapter.goTo = async () => {
        failedRestoreCalls++;
        throw new Error('restore failed');
    };
    restoreFailureAdapter._lastLocation = { cfi: 'epubcfi(/6/10)' };
    const suppressRestoreWarning = console.warn;
    console.warn = () => { };
    try {
        await restoreFailureAdapter.setLayout({ flow: 'paginated', maxColumnCount: 2 });
    } finally {
        console.warn = suppressRestoreWarning;
    }
    assert(failedRestoreCalls === 1, '恢复失败应被 setLayout 队列吸收');
    restoreFailureAdapter.destroy();

    let latestRestoreCalls = 0;
    const rapidLayoutAdapter = new FoliateAdapter(stubContainer, { flow: 'scrolled' });
    rapidLayoutAdapter._view = {
        renderer: {
            setAttribute() { },
        },
    };
    rapidLayoutAdapter.goTo = async () => { latestRestoreCalls++; };
    rapidLayoutAdapter._lastLocation = { cfi: 'epubcfi(/6/12)' };
    const firstLayout = rapidLayoutAdapter.setLayout({ flow: 'paginated', maxColumnCount: 2 });
    const latestLayout = rapidLayoutAdapter.setLayout({ flow: 'scrolled', maxColumnCount: 1 });
    await Promise.all([firstLayout, latestLayout]);
    assert(latestRestoreCalls === 1, '快速切换 flow 时只应执行最新一次位置恢复');
    rapidLayoutAdapter.destroy();

    // 1.1 定位校验策略 / 报告 / 严格模式
    const originalWarn = console.warn;
    const originalError = console.error;
    console.warn = () => { };
    console.error = () => { };
    try {
        adapter._book = { sections: [{}, {}] };
        assert(adapter._validSectionIndex(0) === 0, '_validSectionIndex 应接受首章');
        assert(adapter._validSectionIndex(1) === 1, '_validSectionIndex 应接受末章');
        assert(adapter._validSectionIndex(2) === null, '_validSectionIndex 应拒绝越界索引');
        assert(adapter._validSectionIndex('1') === null, '_validSectionIndex 应拒绝数字字符串');
        assert(adapter._validSectionIndex(-1) === null, '_validSectionIndex 应拒绝负数');
        await rejects(
            () => adapter._jumpToSection(2, null),
            'INVALID_LOCATION',
            '越界章节应在进入 renderer 前被拒绝',
        );
        await rejects(
            () => adapter._jumpToSection(0, {}),
            'INVALID_LOCATION',
            '非函数锚点应被拒绝',
        );

        const corrected = adapter._normalizeLocationIndex(9, 'test', { noteId: 'note-1' });
        assert(corrected === 1, 'lenient 应将越界索引修正到末章');
        const lenientReport = adapter.getLocationValidationReport();
        assert(lenientReport.summary.corrections === 1, '修正应写入定位报告');
        assert(lenientReport.entries[0]?.code === 'CHAPTER_INDEX_CLAMPED', '修正原因应可见');
        assert(lenientReport.entries[0]?.noteId === 'note-1', '报告应保留笔记上下文');
        assert(adapter._normalizeLocationIndex('0', 'test') === 0, 'lenient 可转换明确数字字符串');
        assert(adapter._normalizeLocationIndex('', 'test') === null, '空串不得误判为第 0 章');
        assert(adapter.getLocationValidationReport().summary.errors >= 1, '无效值应记录 error');
        assert(adapter.clearLocationValidationReport() > 0, '应可清空定位报告');
        assert(adapter.getLocationValidationReport().summary.total === 0, '清空后报告应为空');

        adapter.setLocationValidationMode('strict');
        assert(adapter.getLocationValidationMode() === 'strict', '应可切换到 strict');
        assert(adapter._normalizeLocationIndex(9, 'test') === null, 'strict 不得钳制越界索引');
        assert(adapter._normalizeLocationIndex('1', 'test') === null, 'strict 不得转换数字字符串');
        const strictReport = adapter.getLocationValidationReport();
        assert(strictReport.summary.errors === 2, 'strict 应收集全部错误');
        assert(strictReport.entries.some(entry => entry.code === 'CHAPTER_INDEX_OUT_OF_RANGE'), '应记录越界错误');
        throwsCode(
            () => adapter.setLocationValidationMode('bogus'),
            'INVALID_VALIDATION_MODE',
            '非法定位校验模式',
        );
        adapter.setLocationValidationMode('lenient');
        adapter._book = null;
    } finally {
        console.warn = originalWarn;
        console.error = originalError;
    }

    // 1.2 真实 section 数、open 返回值和 quote 扫描边界
    console.warn = () => { };
    console.error = () => { };
    try {
        adapter._book = { sections: [] };
        adapter._view = { book: { sections: [{}, {}, {}] } };
        assert(adapter._sectionCount() === 3, '_book.sections 为空时应回退到 _view.book.sections');
        adapter._book = { sections: [{}] };
        assert(adapter._sectionCount() === 1, '非空 _book.sections 应优先');

        let boundaryViewGoTo = 0;
        let boundaryRendererGoTo = 0;
        let boundaryTurnNext = 0;
        adapter._book = { sections: [{}, {}, {}] };
        adapter._view = {
            isFixedLayout: false,
            renderer: {
                scrolled: false,
                atEnd: true,
                atStart: false,
                goTo() { boundaryRendererGoTo += 1; },
                getContents() { return [{ index: 2 }]; },
            },
            goTo() { boundaryViewGoTo += 1; },
            next() { boundaryTurnNext += 1; },
        };
        assert(await adapter.goTo(3) === false, '越界章节索引不得穿透到 view.goTo');
        assert(await adapter.goTo('3') === false, '越界章节字符串不得穿透到 view.goTo');
        assert(boundaryViewGoTo === 0 && boundaryRendererGoTo === 0,
            '越界章节应在适配器层被拦截');
        assert(await adapter.goTo(2) === true && boundaryRendererGoTo === 1,
            '合法末章索引仍应通过受控 _jumpToSection 跳转');
        assert(adapter._shouldBlockTurn(1), '末章真实边界应阻断 next');
        await adapter._turnPageSafely('next', 1);
        assert(boundaryTurnNext === 0, '末章边界不得调用底层 sections[nextIndex]');
        assert(adapter._shouldBlockTurn(-1) === false, '末章内部仍应允许向前翻页');
        adapter._book = null;
        adapter._view = null;

        const openAdapter = new FoliateAdapter(stubContainer, { flow: 'paginated' });
        const parsedBook = { metadata: { title: '测试书', author: '作者' }, toc: [], sections: [] };
        openAdapter._foliate = { makeBook: async () => parsedBook, Overlayer: class { } };
        openAdapter._view = {
            book: { sections: [{}, {}, {}] },
            renderer: {
                setAttribute() { },
                setStyles() { },
                getContents() { return []; },
            },
            async open() { },
        };
        const opened = await openAdapter.open(new Blob(['book']));
        assert(opened.sectionCount === 3, 'open() 应返回真实 sectionCount，而不是空 chapters 数组长度');
        openAdapter.destroy();

        const makeFakeTextDoc = (paragraphs) => {
            const body = { nodeType: 1, tagName: 'BODY', parentNode: null, childNodes: [] };
            const makeText = (data, parentNode) => ({ nodeType: 3, data, parentNode });
            const makeElement = (tagName, parentNode) => ({
                nodeType: 1, tagName, parentNode, childNodes: [],
            });
            const appendPart = (parent, part) => {
                if (typeof part === 'string') {
                    parent.childNodes.push(makeText(part, parent));
                    return;
                }
                const element = makeElement(part.tag, parent);
                element.childNodes.push(makeText(part.text, element));
                parent.childNodes.push(element);
            };
            for (const paragraph of paragraphs) {
                const p = makeElement('P', body);
                for (const part of Array.isArray(paragraph) ? paragraph : [paragraph]) {
                    appendPart(p, part);
                }
                body.childNodes.push(p);
            }
            return {
                body,
                createTreeWalker(root) {
                    const nodes = [];
                    const visit = (node) => {
                        if (node.nodeType === 3) {
                            nodes.push(node);
                            return;
                        }
                        for (const child of node.childNodes || []) visit(child);
                    };
                    visit(root);
                    let index = 0;
                    return { nextNode: () => nodes[index++] || null };
                },
                createRange() {
                    let startContainer = null;
                    let startOffset = 0;
                    let endContainer = null;
                    let endOffset = 0;
                    return {
                        setStart(node, offset) {
                            startContainer = node;
                            startOffset = offset;
                        },
                        setEnd(node, offset) {
                            endContainer = node;
                            endOffset = offset;
                        },
                        get startContainer() { return startContainer; },
                        get startOffset() { return startOffset; },
                        get endContainer() { return endContainer; },
                        get endOffset() { return endOffset; },
                    };
                },
            };
        };
        const fakeQuoteDoc = makeFakeTextDoc([
            '前置跨块',
            '后续不应拼接',
            [{ tag: 'SPAN', text: '同一' }, { tag: 'EM', text: '段落' }],
            '重复原文和重复原文',
        ]);
        assert(adapter._findQuoteMatches(fakeQuoteDoc, '前置跨块后续不应拼接').length === 0,
            'quote 不得跨越两个块级段落拼接命中');
        assert(adapter._findQuoteMatches(fakeQuoteDoc, '同一段落').length === 1,
            '同一块内 inline 标签应能连续匹配');
        assert(adapter._findQuoteMatches(fakeQuoteDoc, '重复原文').length === 2,
            '同章重复 quote 必须返回全部命中以检测歧义');
        assert(adapter._matchQuoteRange(fakeQuoteDoc, '同一段落')?.startContainer?.data === '同一',
            '首匹配 Range 必须映射回真实文本节点');

        const createScanAdapter = ({ matches = [], missing = false, delay = 0, duplicateInSection = false } = {}) => {
            const sections = [0, 1, 2].map(index => ({
                linear: 'yes',
                async load() {
                    if (delay) await delay();
                    return { body: {}, textContent: `section-${index}` };
                },
            }));
            let currentIndex = 0;
            let rendererCalls = 0;
            const scan = new FoliateAdapter(stubContainer, { flow: 'paginated' });
            scan._book = { sections };
            scan._view = {
                book: { sections },
                isFixedLayout: false,
                renderer: {
                    async goTo(target) {
                        currentIndex = target.index;
                        rendererCalls++;
                    },
                    getContents() {
                        return [{ index: currentIndex, doc: { body: {}, textContent: `section-${currentIndex}` } }];
                    },
                },
            };
            scan._findQuoteMatches = (doc) => {
                if (missing) return [];
                const index = Number(String(doc.textContent).split('-').pop());
                if (!matches.includes(index)) return [];
                return duplicateInSection ? [{}, {}] : [{}];
            };
            return {
                scan,
                getCurrent: () => currentIndex,
                getRendererCalls: () => rendererCalls,
            };
        };

        const unique = createScanAdapter({ matches: [1] });
        await unique.scan.goToNote({ id: 'unique-note', chapterIndex: null, quote: '唯一原文' });
        assert(unique.getCurrent() === 1, 'quote 唯一命中时应跳转到唯一 section');
        unique.scan.destroy();

        const untrustedIndex = createScanAdapter({ matches: [2] });
        await untrustedIndex.scan.goToNote({
            id: 'untrusted-index-note',
            chapterIndex: 0,
            chapterIndexTrusted: false,
            quote: '不在第零章的原文',
        });
        assert(untrustedIndex.getCurrent() === 2,
            'chapterIndexTrusted=false 时必须跳过索引 0，并通过唯一 quote 定位');
        assert(
            untrustedIndex.scan.getLocationValidationReport().entries.some(entry =>
                entry.code === 'CHAPTER_INDEX_UNTRUSTED'),
            '跳过不可信索引时应写入 CHAPTER_INDEX_UNTRUSTED 诊断',
        );
        untrustedIndex.scan.destroy();

        const clampedIndex = createScanAdapter({ matches: [1] });
        await clampedIndex.scan.goToNote({
            id: 'clamped-index-note',
            chapterIndex: 9,
            chapterIndexTrusted: true,
            quote: '不在末章的原文',
        });
        assert(clampedIndex.getCurrent() === 1,
            '越界索引被钳制后仍应先按唯一 quote 定位，不得直接停在末章');
        assert(clampedIndex.scan.getLocationValidationReport().entries.some(entry =>
            entry.code === 'CHAPTER_INDEX_CLAMPED'),
        '钳制结果仍应保留 CHAPTER_INDEX_CLAMPED 诊断');
        clampedIndex.scan.destroy();

        const clampedFallback = createScanAdapter({ missing: true });
        await clampedFallback.scan.goToNote({
            id: 'clamped-fallback-note',
            chapterIndex: 9,
            chapterIndexTrusted: true,
            quote: '全书不存在',
        });
        assert(clampedFallback.getCurrent() === 2,
            'quote 无法确认时可将钳制后的末章作为明确的最后兜底');
        assert(clampedFallback.scan.getLocationValidationReport().entries.some(entry =>
            entry.code === 'CHAPTER_INDEX_CLAMPED_FALLBACK'),
        '使用钳制末章兜底时应写入明确诊断');
        clampedFallback.scan.destroy();

        const ambiguous = createScanAdapter({ matches: [0, 1] });
        await rejects(
            () => ambiguous.scan.goToNote({ id: 'ambiguous-note', chapterIndex: null, quote: '重复原文' }),
            'LOCATION_NOT_FOUND',
            'quote 多 section 命中时应拒绝猜测',
        );
        assert(ambiguous.getCurrent() === 0, '歧义扫描后应恢复原 section');
        assert(
            ambiguous.scan.getLocationValidationReport().entries.some(entry => entry.code === 'QUOTE_AMBIGUOUS'),
            '歧义应写入 QUOTE_AMBIGUOUS 诊断',
        );
        ambiguous.scan.destroy();

        const sameSectionAmbiguous = createScanAdapter({ matches: [0], duplicateInSection: true });
        await rejects(
            () => sameSectionAmbiguous.scan.goToNote({ id: 'same-section', chapterIndex: null, quote: '同章重复' }),
            'LOCATION_NOT_FOUND',
            '同一 section 内重复 quote 也应拒绝猜测',
        );
        assert(
            sameSectionAmbiguous.scan.getLocationValidationReport().entries.some(entry =>
                entry.code === 'QUOTE_AMBIGUOUS' && entry.matchCount === 2),
            '同章重复应写入带 matchCount 的 QUOTE_AMBIGUOUS 诊断',
        );
        sameSectionAmbiguous.scan.destroy();

        const incomplete = createScanAdapter({ matches: [1] });
        const completeLoader = incomplete.scan._loadSectionDocument.bind(incomplete.scan);
        incomplete.scan._loadSectionDocument = async (index, navigationToken, timeoutMs) =>
            index === 0 ? null : completeLoader(index, navigationToken, timeoutMs);
        await rejects(
            () => incomplete.scan.goToNote({ id: 'incomplete', chapterIndex: null, quote: '后续章节唯一' }),
            'LOCATION_NOT_FOUND',
            '任一 section 无法读取时不得把其余章节的唯一命中当作全书唯一',
        );
        assert(incomplete.getCurrent() === 0, '扫描不完整后应恢复原 section');
        assert(incomplete.scan.getLocationValidationReport().entries.some(entry =>
            entry.code === 'QUOTE_SCAN_INCOMPLETE'), '扫描不完整应写入明确诊断');
        incomplete.scan.destroy();

        const sectionTimeout = new FoliateAdapter(stubContainer, { sectionLoadTimeoutMs: 20 });
        const hangingSections = [{ load: () => new Promise(() => { }) }];
        sectionTimeout._book = { sections: hangingSections };
        sectionTimeout._view = {
            book: { sections: hangingSections },
            renderer: { getContents: () => [], goTo: () => new Promise(() => { }) },
        };
        const sectionTimeoutToken = {
            generation: ++sectionTimeout._noteNavigationGeneration,
            view: sectionTimeout._view,
            book: sectionTimeout._book,
        };
        const loadStarted = Date.now();
        const timedOutDocument = await sectionTimeout._loadSectionDocument(0, sectionTimeoutToken, 20);
        assert(timedOutDocument === null && Date.now() - loadStarted < 500,
            '单章 section.load() 永久悬挂时应被硬超时终止');
        sectionTimeout.destroy();

        const totalTimeout = createScanAdapter({ matches: [1] });
        totalTimeout.scan._quoteScanTimeoutMs = 10;
        totalTimeout.scan._loadSectionDocument = async (index) => {
            if (index === 0) await totalTimeout.scan._view.renderer.goTo({ index: 1 });
            await new Promise(resolve => setTimeout(resolve, 15));
            return { body: {}, textContent: 'section-unknown' };
        };
        await rejects(
            () => totalTimeout.scan.goToNote({ id: 'scan-timeout', chapterIndex: null, quote: '超时原文' }),
            'LOCATION_NOT_FOUND',
            '全书 quote 扫描超出总预算时应失败而不是继续猜测',
        );
        assert(totalTimeout.getCurrent() === 0, '全书扫描超时后应恢复扫描前 section');
        assert(totalTimeout.scan.getLocationValidationReport().entries.some(entry =>
            entry.code === 'QUOTE_SCAN_TIMEOUT'), '总扫描预算耗尽应写入 QUOTE_SCAN_TIMEOUT');
        totalTimeout.scan.destroy();

        let releaseSlowLoad;
        let signalSlowStarted;
        const slowStarted = new Promise(resolve => { signalSlowStarted = resolve; });
        let firstSectionLoad = true;
        const concurrent = createScanAdapter({ matches: [1], delay: () => new Promise(resolve => {
            if (firstSectionLoad) {
                firstSectionLoad = false;
                signalSlowStarted();
                releaseSlowLoad = resolve;
            } else resolve();
        }) });
        const staleNavigation = concurrent.scan.goToNote({
            id: 'stale-note', chapterIndex: null, quote: '慢速原文',
        });
        await slowStarted;
        await concurrent.scan.goToNote({ id: 'new-note', chapterIndex: 2 });
        releaseSlowLoad();
        await staleNavigation;
        assert(concurrent.getCurrent() === 2, '旧 quote 扫描任务不得覆盖较新的定位结果');
        concurrent.scan.destroy();

        let releaseDestroyedLoad;
        let signalDestroyedStarted;
        const destroyedStarted = new Promise(resolve => { signalDestroyedStarted = resolve; });
        const destroyedScan = createScanAdapter({ matches: [1], delay: () => new Promise(resolve => {
            signalDestroyedStarted();
            releaseDestroyedLoad = resolve;
        }) });
        const destroyedNavigation = destroyedScan.scan.goToNote({
            id: 'destroyed-note', chapterIndex: null, quote: '销毁原文',
        });
        await destroyedStarted;
        destroyedScan.scan.destroy();
        releaseDestroyedLoad();
        await destroyedNavigation;
        assert(destroyedScan.getRendererCalls() === 0, 'destroy() 后不得继续执行 quote 扫描跳转');

        const restore = createScanAdapter({ missing: true });
        const restoreAdapter = restore.scan;
        restoreAdapter._loadSectionDocument = async (index, navigationToken) => {
            if (!restoreAdapter._isNoteNavigationCurrent(navigationToken)) return null;
            await restoreAdapter._view.renderer.goTo({ index });
            return { body: {}, textContent: `section-${index}` };
        };
        await rejects(
            () => restoreAdapter.goToNote({ id: 'missing-note', chapterIndex: null, quote: '不存在' }),
            'LOCATION_NOT_FOUND',
            'quote 未命中时应返回定位失败',
        );
        assert(restore.getCurrent() === 0, 'quote 扫描失败后应恢复扫描前 section');
        assert(
            restoreAdapter.getLocationValidationReport().entries.some(entry => entry.code === 'QUOTE_NOT_FOUND'),
            '未命中应写入 QUOTE_NOT_FOUND 诊断',
        );
        restoreAdapter.destroy();

        const hangingRestore = createScanAdapter({ missing: true });
        const hangingRestoreAdapter = hangingRestore.scan;
        const originalHangingGoTo = hangingRestoreAdapter._view.renderer.goTo.bind(
            hangingRestoreAdapter._view.renderer,
        );
        let leftOriginalSection = false;
        hangingRestoreAdapter._sectionLoadTimeoutMs = 20;
        hangingRestoreAdapter._view.renderer.goTo = async (target) => {
            if (leftOriginalSection && target.index === 0) return new Promise(() => { });
            await originalHangingGoTo(target);
            if (target.index !== 0) leftOriginalSection = true;
        };
        const restoreStartedAt = Date.now();
        await rejects(
            () => hangingRestoreAdapter.goToNote({
                id: 'hanging-restore', chapterIndex: null, quote: '不存在且恢复悬挂',
            }),
            'LOCATION_NOT_FOUND',
            'quote 未命中且恢复导航悬挂时仍应结束定位流程',
        );
        assert(Date.now() - restoreStartedAt < 500,
            'quote 扫描后的恢复导航永久悬挂时应被硬超时终止');
        hangingRestoreAdapter.destroy();
    } finally {
        console.warn = originalWarn;
        console.error = originalError;
    }

    // 2. 事件注册 / 注销 / 防护
    let calls = 0;
    const h = () => calls++;
    adapter.on('relocate', h);
    adapter._emit('relocate', {});
    assert(calls === 1, '监听器应被触发');
    adapter.off('relocate', h);
    adapter._emit('relocate', {});
    assert(calls === 1, '注销后不应再触发');
    let finishCalls = 0;
    const onFinishBook = () => { finishCalls++; };
    adapter.on('finish-book', onFinishBook);
    assert(adapter.setFinished(true) === true && adapter._isFinished === true,
        'setFinished(true) 应同步完成态');
    adapter._emit('finish-book', {});
    assert(finishCalls === 1, '末章完结事件应被触发');
    assert(adapter.setFinished(false) === false && adapter._isFinished === false,
        'setFinished(false) 应恢复未完成态');
    adapter.off('finish-book', onFinishBook);
    adapter.on('select', () => {
        throw new Error('boom');
    });
    const origError = console.error;
    console.error = () => { };
    adapter._emit('select', {});
    console.error = origError;
    throwsCode(() => adapter.on('bogus', h), 'INVALID_EVENT', '未知事件');
    throwsCode(() => adapter.on('load', null), 'INVALID_HANDLER', '非函数处理器');

    // 3. 主题参数组装
    const { config, css } = buildThemeStyles({ themeId: 'charcoal', fontSize: 22, fontFamily: 'Noto Serif; }', lineHeight: 2 });
    assert(config.themeId === 'charcoal' && config.fontSize === 22, '主题与字号');
    assert(css.includes(READER_THEMES.charcoal.pageBg) && css.includes('dark'), '深色主题 CSS');
    assert(
        css.includes('--reader-text-sub:') && css.includes('--reader-border-line:')
        && css.includes('--reader-bg-elevated:'),
        '章节 iframe 必须复写阅读器 CSS 变量供句级对照组件消费',
    );
    assert(
        css.includes('.wr-para-translate-btn') && css.includes('.wr-bilingual-unit')
        && css.includes('.wr-bilingual-en') && css.includes('.wr-bilingual-zh')
        && css.includes('.wr-bilingual-arrow') && css.includes('display: block !important;')
        && css.includes('margin-bottom: 6px !important;')
        && css.includes('line-height: 1.55 !important;')
        && css.includes('margin-top: 2px !important;')
        && css.includes('padding-left: 8px !important;')
        && css.includes('font-size: 0.88em !important;')
        && css.includes('line-height: 1.45 !important;')
        && css.includes('opacity: 0.88 !important;')
        && css.includes('color: var(--reader-text-sub)') && css.includes('opacity: 0;'),
        '句级对照按钮、英文原句、译文行高与紧凑间距必须注入章节 iframe',
    );
    assert(
        css.includes('filter: brightness(0.82) contrast(0.92)')
        && css.includes('img:hover, img:active { filter: none; }')
        && css.includes('transition: filter 0.25s ease, opacity 0.25s ease'),
        '炭黑 iframe 插图必须注入柔化滤镜与悬停还原',
    );
    const brightThemeCss = ['ivory', 'sepia', 'sage']
        .map(themeId => buildThemeStyles({ themeId }).css)
        .join('\n');
    assert(
        ['ivory', 'sepia', 'sage', 'charcoal'].every((themeId) => {
            const themeCss = buildThemeStyles({ themeId }).css;
            return themeCss.includes(`--reader-bg-elevated: ${READER_THEMES[themeId].elevated}`)

        }),
        '四套主题都必须为 iframe 提供 elevated 背景变量',
    );
    assert(!brightThemeCss.includes('brightness(0.82)'),
        '浅色、羊皮纸与护眼绿主题不得注入夜间图片滤镜');
    assert(!/Noto Serif;/.test(css), '字体名应被净化');
    const fallback = buildThemeStyles({ themeId: 'nope', fontSize: 9999, lineHeight: NaN });
    assert(fallback.config.themeId === 'ivory', '未知主题回退');
    assert(fallback.config.fontSize === FONT_SIZE_RANGE[1], '字号上限钳制');
    assert(fallback.config.lineHeight === DEFAULT_THEME.lineHeight, 'NaN 行距回退');
    assert(buildThemeStyles(null).config.themeId === 'ivory', 'null 配置回退');
    adapter.applyTheme({ themeId: 'sepia', fontSize: 20, fontFamily: 'serif', lineHeight: 1.6 });
    assert(adapter._themeConfig.themeId === 'sepia', 'applyTheme 缓存配置');

    // 4. 空边界与防护
    await rejects(() => adapter.open(new ArrayBuffer(0)), 'EMPTY_BOOK', '空文件');
    await rejects(() => adapter.open('not a file'), 'INVALID_BOOK', '非法输入');
    await rejects(() => adapter.goTo('epubcfi(/6/2)'), 'NOT_OPEN', '未打开时 goTo');
    await rejects(() => adapter.next(), 'NOT_OPEN', '未打开时 next');
    assert(adapter.getCurrentLocation() === null, '未打开时位置为 null');
    throwsCode(() => adapter.renderHighlights('x'), 'INVALID_NOTES', '非数组笔记');
    adapter.renderHighlights([{ cfi: 'bad' }, { cfi: 'epubcfi(/6/4)' }, null]);
    assert(adapter._notes.length === 1, '非法笔记应被过滤');

    // 4b. 坐标未变但颜色 / 线型变更：按相同的图层键替换，未变更则跳过。
    const syncLog = [];
    const fakeOverlayer = {
        add: key => syncLog.push('paint:' + key),
        remove: key => syncLog.push('del:' + key),
    };
    const fakeView = {
        renderer: { getContents: () => [{ index: 0, overlayer: fakeOverlayer }] },
        resolveCFI: async () => ({ index: 0 }),
        addAnnotation: async annotation => {
            syncLog.push('add:' + annotation.value + ':' + annotation.color + ':' + annotation.styleType);
            annotation.paintHighlight();
        },
    };
    adapter._paintedNotes.clear();
    adapter._view = fakeView;
    adapter._book = { id: 'stub-book' };
    await adapter.renderHighlights([{ cfi: 'epubcfi(/6/4)', color: '#3B82F6', styleType: 'underline' }]);
    const paintLog = 'paint:' + highlightKey({ cfi: 'epubcfi(/6/4)' });
    assert(syncLog.length === 2 && syncLog[0] === 'add:epubcfi(/6/4):#3B82F6:underline' && syncLog[1] === paintLog,
        '首次绘制直接挂载');
    syncLog.length = 0;
    await adapter.renderHighlights([{ cfi: 'epubcfi(/6/4)', color: '#EC4899', styleType: 'marker' }]);
    assert(syncLog[0] === 'add:epubcfi(/6/4):#EC4899:marker' && syncLog[1] === paintLog,
        '颜色/线型变更必须沿用图层键更新样式');
    syncLog.length = 0;
    await adapter.renderHighlights([{ cfi: 'epubcfi(/6/4)', color: '#EC4899', styleType: 'marker' }]);
    assert(syncLog.length === 0, '样式未变的注解不得重复重绘');
    adapter._view = null;
    adapter._book = null;
    adapter._paintedNotes.clear();

    // 5. CDN 加载失败的语义化错误
    const failing = new FoliateAdapter(stubContainer, {
        importer: async () => {
            throw new Error('network down');
        },
    });
    await rejects(() => failing.init(), 'FOLIATE_LOAD_FAILED', 'CDN 失败');

    // 6. 销毁
    adapter.destroy();
    adapter.destroy();
    await rejects(() => adapter.init(), 'DESTROYED', '销毁后 init');
    return true;
}
