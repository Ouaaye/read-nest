/**
 * @module core/pdf-adapter
 * @description
 * PDF.js 固定版式渲染适配器，负责 PDF 文档的页面渲染、划词选区与高亮标注。
 *
 * 一、双层（三层）渲染模型
 * 每页由一个 `.pdf-page-wrapper` 容器承载，自底向上依次为：
 *   1. `canvas.pdf-canvas-layer`      —— PDF.js 矢量栅格化结果；
 *   2. `div.pdf-text-layer.textLayer` —— 透明文字层，节点与 Canvas 字形 1:1 重叠，仅用于划选；
 *   3. `div.pdf-annotation-layer`     —— 历史划线/高亮色块，pointer-events: none，不拦截划选。
 * 三层共享同一个 CSS 尺寸（viewport.width × viewport.height），因此绝对定位后天然对齐。
 *
 * 二、Retina 缩放补偿
 * 设 dpr = window.devicePixelRatio，viewport 为按 scale 生成的 CSS 像素视口：
 *   canvas.width  = floor(viewport.width  × dpr)    // 物理像素
 *   canvas.height = floor(viewport.height × dpr)
 *   canvas.style.width  = viewport.width  + 'px'    // 显示尺寸保持 CSS 像素
 *   render 时传入 transform = [dpr, 0, 0, dpr, 0, 0]
 * 这样高分屏下依然使用原生物理像素绘制，文字边缘锐利。
 *
 * 三、坐标归一化换算公式
 * 为保证笔记在任意缩放比例、任意设备上可无损还原，高亮坐标一律存储为相对页面的百分比：
 *   xPercent      = (rect.left   - page.left) / page.width   × 100
 *   yPercent      = (rect.top    - page.top)  / page.height  × 100
 *   widthPercent  = rect.width  / page.width  × 100
 *   heightPercent = rect.height / page.height × 100
 * 还原时反向乘以当前页面 CSS 尺寸即可（本模块直接用 % 作为 CSS left/top/width/height）。
 *
 * 四、渲染任务生命周期
 * 同一页面重复渲染（缩放、resize、连续翻页）前，必须先对进行中的 `renderTask.cancel()`，
 * 并吞掉 RenderingCancelledException，避免图层叠绘与未捕获异常。
 *
 * 事件：'relocate'（页码变化）、'select'（划词）、'load'（文档加载完成）、'rendered'（单页渲染完成）。
 */

import { MORANDI_COLORS, READER_THEMES } from '../config/themes.js';
import { bindReaderBodyEvents } from './foliate-adapter.js';

const PDF_HIGHLIGHT_TOKEN_BY_COLOR = new Map(
    Object.entries(MORANDI_COLORS).map(([name, token]) => [
        token.bg.toLowerCase(),
        name,
    ]),
);

/** 默认 PDF.js 版本与 CDN 候选列表（按优先级回退）。 */
export const PDFJS_VERSION = '4.4.168';
export const PDFJS_CDN_CANDIDATES = Object.freeze([
    `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${PDFJS_VERSION}`,
    `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build`,
    `https://unpkg.com/pdfjs-dist@${PDFJS_VERSION}/build`,
]);

/** 适配器支持的事件名。 */
export const PDF_ADAPTER_EVENTS = Object.freeze(['relocate', 'select', 'load', 'rendered', 'note-click', 'error']);

const DEFAULT_OPTIONS = Object.freeze({
    mode: 'scroll',          // 'scroll' 多页连续滚动 | 'single' 单页翻页
    scale: 'fit-width',
    themeId: 'ivory',
    loadTimeout: 15000,
    cdnCandidates: PDFJS_CDN_CANDIDATES,
    pageGap: 12,
    maxDpr: 3,
});

const SCALE_RANGE = [0.25, 5];
const TEXT_LAYER_STYLE_ID = 'pdf-adapter-textlayer-style';

/** 文字层最小样式：透明文字、绝对定位，保证与 Canvas 重叠且可被选中。 */
const TEXT_LAYER_CSS = `
.pdf-text-layer{position:absolute;left:0;top:0;right:0;bottom:0;overflow:hidden;line-height:1;opacity:1;
  text-size-adjust:none;forced-color-adjust:none;transform-origin:0 0;z-index:2}
/* 样式沙箱：span 定位完全由 pdf.js 内联 left/top/transform 驱动，
   全局样式表（Tailwind preflight 的 border-box、正文字距与行高）一旦渗透
   会破坏字符测绘间距，导致划选起点漂移与连带选中。 */
.pdf-text-layer :is(span,br){color:transparent;position:absolute;white-space:pre;cursor:text;transform-origin:0% 0%;
  margin:0;padding:0;border:0;line-height:1;box-sizing:content-box;letter-spacing:normal;text-shadow:none}
.pdf-text-layer ::selection{background:rgba(59,130,246,.35)}
.pdf-annotation-layer{position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:1;overflow:visible}
/* 高亮划线可点击，悬停时显示手型和轻微明暗变化 */
.pdf-highlight{pointer-events:auto;cursor:pointer;transition:opacity 0.15s}
.pdf-highlight:hover{opacity:0.8}
/* 想法侧标（R039 T1）：带想法划线的色带尾字符右上脚注圆点；零占位、随正文 currentColor、无新色值 */
.pdf-highlight.hl-has-note::after {
  content: '';
  position: absolute;
  right: -0.42em;
  top: -0.15em;
  width: 0.42em;
  height: 0.42em;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.55;
  pointer-events: none;
}
/* 锁定 PDF TextLayer 选区：选区背景保留，选区文字强制保持完全透明 */
  .textLayer ::selection,
  .textLayer span::selection {
    background: var(--reader-selection-bg) !important;
    color: transparent !important;
    -webkit-text-fill-color: transparent !important;
    text-shadow: none !important;
  }

`;

/**
 * 创建带错误码的语义化错误。
 * @param {string} code 错误码
 * @param {string} message 描述
 * @param {Error} [cause] 原始错误
 * @returns {Error}
 */
function createError(code, message, cause) {
    const error = new Error(message);
    error.name = 'PdfAdapterError';
    error.code = code;
    if (cause) error.cause = cause;
    return error;
}

/**
 * 将 DOMRect 风格矩形归一化为相对页面的百分比坐标（0-100）。
 * @param {{left:number,top:number,width:number,height:number}} rect 选区矩形（视口坐标）
 * @param {{left:number,top:number,width:number,height:number}} page 页面矩形（视口坐标）
 * @returns {{xPercent:number,yPercent:number,widthPercent:number,heightPercent:number}}
 */
export function normalizeRect(rect, page) {
    if (!page || !page.width || !page.height) {
        return { xPercent: 0, yPercent: 0, widthPercent: 0, heightPercent: 0 };
    }
    return {
        xPercent: ((rect.left - page.left) / page.width) * 100,
        yPercent: ((rect.top - page.top) / page.height) * 100,
        widthPercent: (rect.width / page.width) * 100,
        heightPercent: (rect.height / page.height) * 100,
    };
}

/**
 * 按优先级从多个 ESM CDN 动态加载 PDF.js，并配置 workerSrc。
 * 优先复用 window.pdfjsLib。
 * @param {string[]} cdns CDN 根路径候选
 * @param {number} timeout 单个 CDN 的超时毫秒数
 * @returns {Promise<Object>} pdfjsLib 命名空间
 * @throws {Error} code=PDFJS_LOAD_FAILED
 */
export async function loadPdfJs(cdns = PDFJS_CDN_CANDIDATES, timeout = DEFAULT_OPTIONS.loadTimeout) {
    if (typeof window !== 'undefined' && window.pdfjsLib) {
        const lib = window.pdfjsLib;
        if (lib.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) {
            lib.GlobalWorkerOptions.workerSrc = `${cdns[0]}/pdf.worker.min.mjs`;
        }
        return lib;
    }
    let lastError;
    for (const base of cdns) {
        let timer;
        try {
            const lib = await Promise.race([
                import(/* @vite-ignore */ `${base}/pdf.min.mjs`),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(createError('PDFJS_TIMEOUT', `加载超时: ${base}`)), timeout);
                }),
            ]);
            lib.GlobalWorkerOptions.workerSrc = `${base}/pdf.worker.min.mjs`;
            if (typeof window !== 'undefined') window.pdfjsLib = lib;
            return lib;
        } catch (err) {
            lastError = err;
        } finally {
            clearTimeout(timer);
        }
    }
    throw createError('PDFJS_LOAD_FAILED', '所有 CDN 均无法加载 PDF.js，请检查网络', lastError);
}

/**
 * PDF 固定版式适配器。
 */
export class PdfAdapter {
    /**
     * @param {HTMLElement} container 阅读器挂载容器
     * @param {Object} [options] 配置，见 DEFAULT_OPTIONS
     * @param {'scroll'|'single'} [options.mode] 视图模式
     * @param {number|'auto'|'fit-width'} [options.scale] 初始缩放
     * @param {string} [options.themeId] 初始纸色主题 id
     */
    constructor(container, options = {}) {
        if (!container) throw createError('INVALID_CONTAINER', 'container 不能为空');
        this.container = container;
        this.options = { ...DEFAULT_OPTIONS, ...options };
        this.scale = this.options.scale;
        this.themeId = this.options.themeId;
        this.currentPage = 1;
        this.numPages = 0;
        this.pdfjsLib = null;
        this.pdfDoc = null;
        this.highlights = new Map(); // pageNumber -> note[]
        /** @type {Set<Object>} 同一点笔记多行片段中仅尾段挂想法侧标 */
        this._highlightTailNotes = new Set();
        this._listeners = new Map();
        this._pages = new Map();     // pageNumber -> { wrapper, canvas, textLayer, annotationLayer, renderTask, token, rendered }
        this._root = null;
        this._scrollGeometry = null;
        this._observer = null;
        this._resizeObserver = null;
        this._resizeTimer = null;
        this._mounted = false;
        this._destroyed = false;
        this._onMouseUp = (e) => this._handleSelection(e);
        this._onScroll = () => this._syncPageFromScroll();
    }

    /**
     * 初始化：加载 PDF.js 并挂载视图 DOM。可重复调用（幂等）。
     * @returns {Promise<void>}
     */
    async init() {
        this._assertAlive();
        if (!this.pdfjsLib) {
            this.pdfjsLib = await loadPdfJs(this.options.cdnCandidates, this.options.loadTimeout);
        }
        this.mount();
    }

    /**
     * 挂载视图根节点与监听器。
     * @returns {void}
     */
    mount() {
        this._assertAlive();
        if (this._mounted) return;
        if (!document.getElementById(TEXT_LAYER_STYLE_ID)) {
            const style = document.createElement('style');
            style.id = TEXT_LAYER_STYLE_ID;
            style.textContent = TEXT_LAYER_CSS;
            document.head.appendChild(style);
        }
        const root = document.createElement('div');
        root.className = 'pdf-viewer-root';
        root.style.cssText = 'position:relative;width:100%;height:100%;overflow:auto;box-sizing:border-box;';
        this.container.appendChild(root);
        this._root = root;
        this._unbindBody = bindReaderBodyEvents(root, this.container.ownerDocument, {
            bounds: event => event.target?.closest?.('.pdf-page-wrapper'),
            turn: direction => direction === 'prev' ? this.prevPage() : this.nextPage(),
        });
        root.addEventListener('mouseup', this._onMouseUp);
        root.addEventListener('scroll', this._onScroll, { passive: true });
        if (typeof ResizeObserver !== 'undefined') {
            this._resizeObserver = new ResizeObserver((entries) => {
                this._scrollGeometry = null;
                if (!entries.some(entry => entry.target === this.container)) return;
                clearTimeout(this._resizeTimer);
                this._resizeTimer = setTimeout(() => {
                    if (this.pdfDoc && typeof this.scale !== 'number') this._rerenderAll();
                }, 150);
            });
            this._resizeObserver.observe(this.container);
            this._resizeObserver.observe(root);
        }
        this._mounted = true;
        this.applyTheme({ themeId: this.themeId });
    }

    /**
     * 打开 PDF 文档。
     * @param {File|Blob|ArrayBuffer} fileOrBlob 文件数据
     * @param {Object} [metadata] 外部元数据（如书架中的 title）
     * @returns {Promise<{title:string,numPages:number,toc:Array<Object>}>}
     * @throws {Error} code=INVALID_SOURCE | PDF_OPEN_FAILED
     */
    async open(fileOrBlob, metadata = {}) {
        this._assertAlive();
        if (!this.pdfjsLib || !this._mounted) await this.init();
        let buffer;
        if (fileOrBlob instanceof ArrayBuffer) buffer = fileOrBlob;
        else if (fileOrBlob && typeof fileOrBlob.arrayBuffer === 'function') buffer = await fileOrBlob.arrayBuffer();
        else throw createError('INVALID_SOURCE', 'open() 需要 File、Blob 或 ArrayBuffer');

        await this._closeDocument();
        try {
            this.pdfDoc = await this.pdfjsLib.getDocument({ data: new Uint8Array(buffer) }).promise;
        } catch (err) {
            throw createError('PDF_OPEN_FAILED', 'PDF 解析失败，文件可能已损坏或被加密', err);
        }
        this.numPages = this.pdfDoc.numPages;
        this.currentPage = 1;

        let info = {};
        try { info = (await this.pdfDoc.getMetadata()).info || {}; } catch { /* 元数据可缺省 */ }
        const title = metadata.title || info.Title || (fileOrBlob.name || '').replace(/\.pdf$/i, '') || '未命名文档';
        const toc = await this._buildToc();

        await this._buildPages();
        this._emit('load', { title, numPages: this.numPages, toc });
        return { title, numPages: this.numPages, toc };
    }

    /**
     * 跳转到指定页。
     * @param {number} pageNumber 1 起始的页码
     * @returns {Promise<void>}
     * @throws {Error} code=INVALID_PAGE
     */
    async goToPage(pageNumber) {
        this._assertAlive();
        if (!this.pdfDoc) throw createError('NO_DOCUMENT', '尚未打开文档');
        const n = Number(pageNumber);
        if (!Number.isInteger(n) || n < 1 || n > this.numPages) {
            throw createError('INVALID_PAGE', `页码越界: ${pageNumber}（1-${this.numPages}）`);
        }
        this.currentPage = n;
        if (this.options.mode === 'single') {
            await this._showSinglePage(n);
        } else {
            this._pages.get(n)?.wrapper.scrollIntoView({ block: 'start' });
            await this._renderPage(n);
        }
        this._emitRelocate();
    }

    /** @returns {Promise<void>} 下一页，已到末页时静默返回。 */
    async nextPage() {
        if (this.pdfDoc && this.currentPage < this.numPages) await this.goToPage(this.currentPage + 1);
    }

    /** @returns {Promise<void>} 上一页，已在首页时静默返回。 */
    async prevPage() {
        if (this.pdfDoc && this.currentPage > 1) await this.goToPage(this.currentPage - 1);
    }

    /**
     * 当前位置。
     * @returns {{pageNumber:number,numPages:number,percent:number}} percent 为 0-100
     */
    getCurrentLocation() {
        const percent = this.numPages ? (this.currentPage / this.numPages) * 100 : 0;
        return { pageNumber: this.currentPage, numPages: this.numPages, percent };
    }

    /**
     * 设置缩放。
     * @param {number|'auto'|'fit-width'} scale 比例或自适应模式
     * @returns {Promise<void>}
     * @throws {Error} code=INVALID_SCALE
     */
    async setScale(scale) {
        this._assertAlive();
        if (scale !== 'auto' && scale !== 'fit-width') {
            const n = Number(scale);
            if (!Number.isFinite(n) || n <= 0) throw createError('INVALID_SCALE', `无效缩放: ${scale}`);
            scale = Math.min(SCALE_RANGE[1], Math.max(SCALE_RANGE[0], n));
        }
        this.scale = scale;
        if (this.pdfDoc) await this._rerenderAll();
    }

    /**
     * 应用纸质主题色调。仅通过背景色与 CSS 滤镜微调，不改动 PDF 矢量内容。
     * @param {{themeId:string}} themeConfig 主题配置
     * @returns {void}
     */
    applyTheme(themeConfig = {}) {
        const theme = READER_THEMES[themeConfig.themeId] || READER_THEMES.ivory;
        this.themeId = theme.id;
        if (!this._root) return;
        this._root.style.background = theme.bodyBg;
        let filter = 'none';
        let blend = 'normal';
        if (theme.isDark) filter = 'invert(0.88) hue-rotate(180deg)';
        else if (theme.id === 'sepia') { filter = 'sepia(0.28) brightness(0.97)'; blend = 'multiply'; }
        else if (theme.id === 'sage') { filter = 'sepia(0.12) hue-rotate(40deg) brightness(0.97)'; blend = 'multiply'; }
        for (const p of this._pages.values()) {
            p.canvas.style.filter = filter;
            p.canvas.style.mixBlendMode = blend;
            p.wrapper.style.backgroundColor = theme.pageBg;
        }
        this._canvasFilter = { filter, blend, bg: theme.pageBg };
    }

    /**
     * 渲染高亮色块（全量替换）。
     * @param {Array<{pageNumber:number,xPercent:number,yPercent:number,widthPercent:number,heightPercent:number,color?:string}>} notes
     * @returns {void}
     */
    renderHighlights(notes = []) {
        this.highlights.clear();
        const tailByNoteId = new Map();
        for (const note of notes) {
            if (!note || !Number.isInteger(note.pageNumber)) continue;
            if (!this.highlights.has(note.pageNumber)) this.highlights.set(note.pageNumber, []);
            this.highlights.get(note.pageNumber).push(note);
            if (note.id != null && String(note.id) !== '') tailByNoteId.set(String(note.id), note);
        }
        this._highlightTailNotes = new Set(tailByNoteId.values());
        for (const n of this._pages.keys()) this._paintHighlights(n);
    }

    /**
     * 订阅事件。
     * @param {'relocate'|'select'|'load'|'rendered'|'note-click'|'error'} eventName
     * @param {Function} handler
     * @returns {void}
     */
    on(eventName, handler) {
        if (!PDF_ADAPTER_EVENTS.includes(eventName)) throw createError('INVALID_EVENT', `未知事件: ${eventName}`);
        if (typeof handler !== 'function') throw createError('INVALID_HANDLER', 'handler 必须是函数');
        if (!this._listeners.has(eventName)) this._listeners.set(eventName, new Set());
        this._listeners.get(eventName).add(handler);
    }

    /**
     * 取消订阅。
     * @param {string} eventName
     * @param {Function} handler
     * @returns {void}
     */
    off(eventName, handler) {
        this._listeners.get(eventName)?.delete(handler);
    }

    /**
     * 销毁：取消渲染任务、释放文档与 DOM。可重复调用。
     * @returns {void}
     */
    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        clearTimeout(this._resizeTimer);
        this._resizeObserver?.disconnect();
        this._observer?.disconnect();
        this._cancelAllRenders();
        if (this._root) {
            this._unbindBody?.();
            this._root.removeEventListener('mouseup', this._onMouseUp);
            this._root.removeEventListener('scroll', this._onScroll);
            this._root.remove();
        }
        try { this.pdfDoc?.destroy(); } catch { /* 忽略 */ }
        this._pages.clear();
        this._scrollGeometry = null;
        this.highlights.clear();
        this._highlightTailNotes.clear();
        this._listeners.clear();
        this.pdfDoc = null;
        this._root = null;
        this._mounted = false;
    }

    // ───────────────────────── 内部实现 ─────────────────────────

    _assertAlive() {
        if (this._destroyed) throw createError('DESTROYED', '适配器已销毁');
    }

    _emit(name, payload) {
        for (const h of [...(this._listeners.get(name) || [])]) {
            try { h(payload); } catch (err) { console.error(`[PdfAdapter] ${name} handler error`, err); }
        }
    }

    _emitRelocate() {
        this._emit('relocate', this.getCurrentLocation());
    }

    async _closeDocument() {
        this._observer?.disconnect();
        this._cancelAllRenders();
        this._pages.clear();
        this._scrollGeometry = null;
        if (this._root) this._root.replaceChildren();
        if (this.pdfDoc) {
            try { await this.pdfDoc.destroy(); } catch { /* 忽略 */ }
            this.pdfDoc = null;
        }
    }

    _cancelAllRenders() {
        for (const p of this._pages.values()) this._cancelRender(p);
    }

    /** 取消进行中的渲染任务，并令其后续回调失效。 */
    _cancelRender(page) {
        page.token = (page.token || 0) + 1;
        if (page.renderTask) {
            try { page.renderTask.cancel(); } catch { /* 已完成 */ }
            page.renderTask = null;
        }
        if (page.textLayerTask) {
            try { page.textLayerTask.cancel?.(); } catch { /* 忽略 */ }
            page.textLayerTask = null;
        }
    }

    async _buildToc() {
        try {
            const outline = await this.pdfDoc.getOutline();
            if (!outline) return [];
            const walk = async (items) => {
                const out = [];
                for (const item of items) {
                    let pageNumber = null;
                    try {
                        let dest = item.dest;
                        if (typeof dest === 'string') dest = await this.pdfDoc.getDestination(dest);
                        if (Array.isArray(dest)) pageNumber = (await this.pdfDoc.getPageIndex(dest[0])) + 1;
                    } catch { /* 无法解析的目标 */ }
                    out.push({ label: item.title, pageNumber, children: await walk(item.items || []) });
                }
                return out;
            };
            return await walk(outline);
        } catch {
            return [];
        }
    }

    /** 根据缩放策略计算 CSS 缩放比例。 */
    _resolveScale(baseViewport) {
        if (typeof this.scale === 'number') return this.scale;
        const avail = Math.max(100, this._root.clientWidth - 24);
        const fitWidth = avail / baseViewport.width;
        if (this.scale === 'fit-width') return fitWidth;
        const fitHeight = Math.max(100, this._root.clientHeight - 24) / baseViewport.height;
        return Math.min(fitWidth, fitHeight); // 'auto'：整页可见
    }

    async _buildPages() {
        const root = this._root;
        root.replaceChildren();
        this._pages.clear();
        this._scrollGeometry = null;
        root.style.display = this.options.mode === 'single' ? 'flex' : 'block';
        root.style.justifyContent = 'center';
        const first = await this.pdfDoc.getPage(1);
        const base = first.getViewport({ scale: 1 });
        const css = this._resolveScale(base);
        const w = base.width * css;
        const h = base.height * css;

        const count = this.options.mode === 'single' ? 0 : this.numPages;
        for (let n = 1; n <= count; n++) this._createPageShell(n, w, h);
        this._scrollGeometry = null;

        if (this.options.mode === 'single') {
            await this._showSinglePage(1);
        } else if (typeof IntersectionObserver !== 'undefined') {
            this._observer = new IntersectionObserver((entries) => {
                for (const e of entries) {
                    if (e.isIntersecting) this._renderPage(Number(e.target.dataset.pageNumber));
                }
            }, { root, rootMargin: '600px 0px' });
            for (const p of this._pages.values()) this._observer.observe(p.wrapper);
        } else {
            await this._renderPage(1);
        }
    }

    _createPageShell(n, w, h) {
        const wrapper = document.createElement('div');
        wrapper.className = 'pdf-page-wrapper';
        wrapper.dataset.pageNumber = String(n);
        wrapper.style.cssText = `position:relative;margin:${this.options.pageGap}px auto;width:${w}px;height:${h}px;` +
            'box-shadow:0 2px 10px rgba(0,0,0,.12);overflow:hidden;';
        const canvas = document.createElement('canvas');
        canvas.className = 'pdf-canvas-layer';
        canvas.style.cssText = 'display:block;position:absolute;left:0;top:0;';
        const textLayer = document.createElement('div');
        textLayer.className = 'pdf-text-layer textLayer';
        const annotationLayer = document.createElement('div');
        annotationLayer.className = 'pdf-annotation-layer';
        wrapper.append(canvas, annotationLayer, textLayer);
        this._root.appendChild(wrapper);
        const page = { wrapper, canvas, textLayer, annotationLayer, renderTask: null, token: 0, rendered: false };
        this._pages.set(n, page);
        if (this._canvasFilter) {
            canvas.style.filter = this._canvasFilter.filter;
            canvas.style.mixBlendMode = this._canvasFilter.blend;
            wrapper.style.backgroundColor = this._canvasFilter.bg;
        }
        return page;
    }

    async _showSinglePage(n) {
        for (const p of this._pages.values()) this._cancelRender(p);
        this._pages.clear();
        this._root.replaceChildren();
        const pdfPage = await this.pdfDoc.getPage(n);
        const css = this._resolveScale(pdfPage.getViewport({ scale: 1 }));
        const vp = pdfPage.getViewport({ scale: css });
        this._createPageShell(n, vp.width, vp.height);
        await this._renderPage(n);
    }

    async _rerenderAll() {
        if (!this.pdfDoc) return;
        const keep = this.currentPage;
        if (this.options.mode === 'single') {
            await this._showSinglePage(keep);
            return;
        }
        this._observer?.disconnect();
        const scrollRatio = this._root.scrollHeight ? this._root.scrollTop / this._root.scrollHeight : 0;
        await this._buildPages();
        this._root.scrollTop = scrollRatio * this._root.scrollHeight;
    }

    /** 渲染单页：Canvas（含 Retina 补偿）+ TextLayer + 高亮。 */
    async _renderPage(n) {
        const page = this._pages.get(n);
        if (!page || !this.pdfDoc) return;
        this._cancelRender(page);
        const token = page.token;
        try {
            const pdfPage = await this.pdfDoc.getPage(n);
            if (token !== page.token) return;
            const css = this._resolveScale(pdfPage.getViewport({ scale: 1 }));
            const viewport = pdfPage.getViewport({ scale: css });
            const dpr = Math.min(this.options.maxDpr, window.devicePixelRatio || 1);

            const { canvas, wrapper } = page;
            const width = `${viewport.width}px`;
            const height = `${viewport.height}px`;
            if (wrapper.style.width !== width || wrapper.style.height !== height) {
                wrapper.style.width = width;
                wrapper.style.height = height;
                this._scrollGeometry = null;
            }
            canvas.width = Math.floor(viewport.width * dpr);
            canvas.height = Math.floor(viewport.height * dpr);
            canvas.style.width = `${viewport.width}px`;
            canvas.style.height = `${viewport.height}px`;

            const ctx = canvas.getContext('2d');
            page.renderTask = pdfPage.render({
                canvasContext: ctx,
                viewport,
                transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
            });
            await page.renderTask.promise;
            if (token !== page.token) return;
            page.renderTask = null;

            await this._renderTextLayer(page, pdfPage, viewport, token);
            if (token !== page.token) return;
            page.rendered = true;
            this._paintHighlights(n);
            this._emit('rendered', { pageNumber: n, scale: css });
        } catch (err) {
            if (err?.name === 'RenderingCancelledException' || token !== page.token) return;
            console.error(`[PdfAdapter] 第 ${n} 页渲染失败`, err);
            this._emit('error', { pageNumber: n, error: err });
        }
    }

    async _renderTextLayer(page, pdfPage, viewport, token) {
        const { textLayer } = page;
        textLayer.replaceChildren();
        // 空间矩阵锁定：容器尺寸与 --scale-factor 必须来自与本页 Canvas 渲染
        // 同一次 page.getViewport() 计算，禁止任何外层布局二次缩放。
        textLayer.style.setProperty('--scale-factor', String(viewport.scale));
        textLayer.style.width = `${viewport.width}px`;
        textLayer.style.height = `${viewport.height}px`;
        const lib = this.pdfjsLib;
        if (typeof lib.TextLayer === 'function') {
            // pdf.js v4 的 TextLayer 已内化选区增强排序；参数仅为旧版兼容占位。
            const tl = new lib.TextLayer({
                textContentSource: pdfPage.streamTextContent(),
                container: textLayer,
                viewport,
                enhanceTextSelection: true,
            });
            page.textLayerTask = tl;
            await tl.render();
        } else if (typeof lib.renderTextLayer === 'function') {
            // 旧版渲染管道：enhanceTextSelection 使 DOM 文本流与视觉坐标对齐。
            const task = lib.renderTextLayer({
                textContentSource: pdfPage.streamTextContent(),
                container: textLayer,
                viewport,
                enhanceTextSelection: true,
            });
            page.textLayerTask = task;
            await task.promise;
        }
        if (token === page.token) page.textLayerTask = null;
    }

    _paintHighlights(n) {
        const page = this._pages.get(n);
        if (!page) return;
        page.annotationLayer.replaceChildren();
        for (const note of this.highlights.get(n) || []) {
            const el = document.createElement('div');
            el.className = 'pdf-highlight';
            if (note.id) el.dataset.noteid = String(note.id);
            // 兼容上层直接传 comment 或预计算的 hasComment 标记；多行片段仅尾段挂想法侧标。
            const isTailRect = note.id == null || String(note.id) === '' || this._highlightTailNotes.has(note);
            if (isTailRect && (note.hasComment === true || String(note.comment ?? '').trim())) {
                el.classList.add('hl-has-note');
            }
            const rawHighlightColor = note.color || MORANDI_COLORS.yellow.bg;
            const highlightToken = PDF_HIGHLIGHT_TOKEN_BY_COLOR.get(
                String(rawHighlightColor).toLowerCase(),
            );
            const lineColor = highlightToken ? `var(--hl-${highlightToken}-line)` : rawHighlightColor;
            const maskColor = highlightToken ? `var(--hl-${highlightToken}-mask)` : rawHighlightColor;
            const styleType = note.styleType || 'marker';
            el.dataset.styleType = styleType;
            // 线型热替换：marker 铺底色，underline / wavy 只压底部线，避免整块色带盖住正文。
            const styleCss = styleType === 'marker'
                ? `background:${maskColor};mix-blend-mode:multiply;border-radius:3px;`
                : `background:transparent;border-bottom:2px ${styleType === 'wavy' ? 'dashed' : 'solid'} ${lineColor};` +
                    'box-sizing:border-box;';
            el.style.cssText = `position:absolute;left:${note.xPercent}%;top:${note.yPercent}%;` +
                `width:${note.widthPercent}%;height:${note.heightPercent}%;${styleCss}`;
            el.style.setProperty('--pdf-hl-color', lineColor);
            // 添加点击事件处理，传递位置信息
            el.addEventListener('click', (e) => {
                e.stopPropagation();
                const rect = el.getBoundingClientRect();
                this._emit('note-click', { noteId: note.id, rect });
            });
            page.annotationLayer.appendChild(el);
        }
    }

    /** 监听划词，输出归一化选区事件。 */
    _handleSelection(event) {
        const sel = window.getSelection();
        if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        const text = sel.toString().trim();
        if (!text) return;
        const anchor = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
        const wrapper = anchor?.closest?.('.pdf-page-wrapper');
        if (!wrapper || !this._root?.contains(wrapper)) return;

        const pageNumber = Number(wrapper.dataset.pageNumber);
        const pageRect = wrapper.getBoundingClientRect();
        const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
        const bounds = range.getBoundingClientRect();
        const rect = normalizeRect(bounds, pageRect);
        const rectsNormalized = rects.map((r) => normalizeRect(r, pageRect));
        this._emit('select', {
            text,
            pageNumber,
            rect: { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height },
            range,
            isDoubleClick: Number(event?.detail) === 2,
            rawData: { normalized: rect, rects: rectsNormalized, pageRect },
        });
    }

    /** 缓存相对首个 wrapper 的纵向区间，使滚动只改变共同原点。 */
    _measureScrollGeometry() {
        const pages = [];
        let origin;
        let ordered = true;
        for (const [pageNumber, { wrapper }] of this._pages) {
            const rect = wrapper.getBoundingClientRect();
            origin ??= rect.top;
            const top = rect.top - origin;
            const bottom = rect.bottom - origin;
            const previous = pages.at(-1);
            if (previous && (top < previous.top || bottom < previous.bottom)) ordered = false;
            pages.push({ pageNumber, wrapper, top, bottom });
        }
        const geometry = { pages, ordered };
        this._scrollGeometry = geometry;
        return geometry;
    }

    _syncPageFromScroll() {
        if (this.options.mode === 'single' || !this._root || !this._pages.size) return;
        const rootRect = this._root.getBoundingClientRect();
        const { pages, ordered } = this._scrollGeometry ?? this._measureScrollGeometry();
        const firstRect = pages[0].wrapper.getBoundingClientRect();
        // 候选边界放宽一像素吸收子像素取整，最终仍用实际 rect 比较相交高度。
        const viewTop = rootRect.top - firstRect.top - 1;
        const viewBottom = rootRect.bottom - firstRect.top + 1;
        let start = 0;
        let end = pages.length;
        while (ordered && start < end) {
            const middle = Math.floor((start + end) / 2);
            if (pages[middle].bottom <= viewTop) start = middle + 1;
            else end = middle;
        }
        let best = this.currentPage;
        let bestArea = 0;
        for (let index = start; index < pages.length; index++) {
            const { pageNumber, wrapper, top } = pages[index];
            if (ordered && top >= viewBottom) break;
            const rect = index === 0 ? firstRect : wrapper.getBoundingClientRect();
            const overlap = Math.min(rect.bottom, rootRect.bottom) - Math.max(rect.top, rootRect.top);
            if (overlap > bestArea) {
                bestArea = overlap;
                best = pageNumber;
            }
        }
        if (best !== this.currentPage) {
            this.currentPage = best;
            this._emitRelocate();
        }
    }
}

/**
 * 纯内存自测套件（无需真实 PDF 与网络）。
 * @returns {Promise<boolean>} 全部通过返回 true
 */
export async function __testPdfAdapterSuite() {
    let passed = 0;
    let failed = 0;
    const check = (name, cond) => {
        if (cond) passed++;
        else { failed++; console.error(`❌ [pdf-adapter] ${name}`); }
    };
    const throwsCode = async (fn, code) => {
        try { await fn(); return false; } catch (e) { return e.code === code; }
    };

    // 1. 构造与默认参数
    const host = document.createElement('div');
    const adapter = new PdfAdapter(host);
    check('默认 mode', adapter.options.mode === 'scroll');
    check('默认 scale', adapter.scale === 'fit-width');
    check('默认页码', adapter.currentPage === 1 && adapter.numPages === 0);
    check('覆盖参数', new PdfAdapter(host, { mode: 'single' }).options.mode === 'single');
    check('空容器拦截', await throwsCode(() => new PdfAdapter(null), 'INVALID_CONTAINER'));

    // 2. 事件订阅与解绑
    let hits = 0;
    const handler = () => { hits++; };
    adapter.on('relocate', handler);
    adapter._emit('relocate', {});
    check('订阅生效', hits === 1);
    adapter.off('relocate', handler);
    adapter._emit('relocate', {});
    check('解绑生效', hits === 1);
    check('非法事件名拦截', await throwsCode(() => adapter.on('bogus', handler), 'INVALID_EVENT'));
    check('非法 handler 拦截', await throwsCode(() => adapter.on('load', 42), 'INVALID_HANDLER'));

    // 3. 无效页码 / 状态边界
    check('未打开文档拦截', await throwsCode(() => adapter.goToPage(1), 'NO_DOCUMENT'));
    adapter.pdfDoc = {}; adapter.numPages = 5;
    check('页码 0 拦截', await throwsCode(() => adapter.goToPage(0), 'INVALID_PAGE'));
    check('页码越界拦截', await throwsCode(() => adapter.goToPage(6), 'INVALID_PAGE'));
    check('小数页码拦截', await throwsCode(() => adapter.goToPage(1.5), 'INVALID_PAGE'));
    check('NaN 页码拦截', await throwsCode(() => adapter.goToPage('abc'), 'INVALID_PAGE'));
    check('非法缩放拦截', await throwsCode(() => adapter.setScale(-1), 'INVALID_SCALE'));
    adapter.currentPage = 2;
    const loc = adapter.getCurrentLocation();
    check('进度百分比', loc.pageNumber === 2 && loc.numPages === 5 && loc.percent === 40);
    adapter.pdfDoc = null; adapter.numPages = 0;

    // 4. 坐标归一化
    const n = normalizeRect({ left: 150, top: 300, width: 100, height: 20 }, { left: 100, top: 100, width: 500, height: 1000 });
    check('xPercent', Math.abs(n.xPercent - 10) < 1e-9);
    check('yPercent', Math.abs(n.yPercent - 20) < 1e-9);
    check('widthPercent', Math.abs(n.widthPercent - 20) < 1e-9);
    check('heightPercent', Math.abs(n.heightPercent - 2) < 1e-9);
    check('零尺寸页面安全', normalizeRect({ left: 1, top: 1, width: 1, height: 1 }, { left: 0, top: 0, width: 0, height: 0 }).xPercent === 0);

    // 5. 销毁生命周期
    adapter.mount();
    check('挂载根节点', host.querySelector('.pdf-viewer-root') !== null);
    adapter.renderHighlights([{ pageNumber: 1, xPercent: 1, yPercent: 1, widthPercent: 1, heightPercent: 1 }]);
    check('高亮入库', adapter.highlights.get(1).length === 1);
    adapter.destroy();
    check('销毁移除 DOM', host.querySelector('.pdf-viewer-root') === null);
    adapter.destroy();
    check('重复销毁安全', true);
    check('销毁后调用拦截', await throwsCode(() => adapter.init(), 'DESTROYED'));

    console.log(`[pdf-adapter] 自测: ${passed} 通过, ${failed} 失败`);
    return failed === 0;
}
