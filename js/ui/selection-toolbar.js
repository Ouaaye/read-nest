/**
 * @module ui/selection-toolbar
 * @description 划词浮动工具栏：挂载、定位、二级色板、草稿保护与销毁生命周期。
 *
 * 适配两类选区输入源（调用方负责把选区换算为「宿主页面视口坐标」的 rect）：
 *   - 流式排版（Foliate / iframe Range）：rect 由 range.getBoundingClientRect() 加上 iframe 偏移得到；
 *   - PDF.js TextLayer：rect 由文本片段的矢量坐标经 viewport 变换得到，同时携带 pageNumber。
 *
 * 动作通过 onAction 回调上抛，类型如下：
 *   - { type: 'highlight', color, style, selection }
 *   - { type: 'comment', text, color, style, selection }          提交想法
 *   - { type: 'ai', selection }                                 主动送入 AI 伴读
 *   - { type: 'dictionary', selection }
 *   - { type: 'copy', selection, copied }
 *   - { type: 'draft-save', text, selection }                    草稿保护触发（外部点击被拦截）
 *   - { type: 'clear-selection', selection }                     工具条被外部点击关闭，宿主应清空选区
 *   - { type: 'word-card-dismiss', selection, reason }          双击微卡片因外部点击/滚动/Esc 关闭
 *
 * 持久化：「上次使用的颜色与样式」写入 localStorage（失败静默降级为内存）。
 */

import { STORAGE_KEYS } from '../config/constants.js';
import { MORANDI_COLORS } from '../config/themes.js';
import { icon } from './icons.js';

export { MORANDI_COLORS };

/** 偏好存储键：优先复用常量池，缺省时使用同命名空间的回退键 */
const PREFS_KEY = STORAGE_KEYS.HIGHLIGHT_PREFS || 'weread:reader:highlight-prefs';

/** 兼容工具条既有的“名称 → 单色”接口，渲染仍与 MORANDI_COLORS 共用单一数据源。 */
export const HIGHLIGHT_COLORS = Object.freeze(
  Object.fromEntries(
    Object.entries(MORANDI_COLORS).map(([name, token]) => [name, token.bg]),
  ),
);

/** 高亮样式：划线 / 马克笔 / 波浪线 */
export const HIGHLIGHT_STYLES = Object.freeze({
  underline: '划线',
  marker: '马克笔',
  wavy: '波浪线',
});

import {
  getSelectionAbsoluteOffsets,
  mergeTextHighlightRanges,
  readToolbarViewportPadding,
  computeToolbarPosition,
  TOOLBAR_VIEWPORT_PADDING,
  TOOLBAR_VIEWPORT_PADDING_TOKEN,
  GAP,
  WORD_CARD_GAP,
  WORD_CARD_FLIP_THRESHOLD,
  WORD_CARD_FALLBACK_WIDTH,
  EDGE_PADDING,
} from '../utils/selection-geometry.js';

export {
  getSelectionAbsoluteOffsets,
  mergeTextHighlightRanges,
  readToolbarViewportPadding,
  computeToolbarPosition,
  TOOLBAR_VIEWPORT_PADDING,
  TOOLBAR_VIEWPORT_PADDING_TOKEN,
};

/**
 * 划词浮动工具栏。
 */
export class SelectionToolbar {
  /**
   * @param {Object} [options]
   * @param {HTMLElement} [options.container] 挂载容器，默认 document.body
   * @param {(action: Object) => void} [options.onAction] 动作回调
   * @param {Document} [options.document] 注入文档对象（测试 / iframe 宿主用），默认全局 document
   * @param {() => {width:number, height:number}} [options.viewport] 视口尺寸提供者
   * @param {Storage} [options.storage] 偏好存储，默认 localStorage
   */
  constructor(options = {}) {
    this._doc = options.document || globalThis.document;
    this._container = options.container || this._doc.body;
    this._onAction = typeof options.onAction === 'function' ? options.onAction : () => { };
    this._getViewport = options.viewport || (() => {
      const view = this._doc.defaultView || globalThis;
      return { width: view.innerWidth || 1024, height: view.innerHeight || 768 };
    });
    this._storage = options.storage || SelectionToolbar._safeStorage();

    this._prefs = this._loadPrefs();
    this._selection = null;
    this._root = null;
    this._palette = null;
    this._commentBox = null;
    this._textarea = null;
    this._deleteBtn = null;
    this._quoteBox = null;
    this._destroyed = false;
    this._currentTheme = null; // 记录当前主题
    this._mode = 'toolbar';
    this._wordCard = null;
    this._wordCardCleanup = null;
    this._wordTitle = null;
    this._wordPhonetic = null;
    this._wordMeaning = null;

    this._onPointerDown = this._onPointerDown.bind(this);
    this._onResize = this._onResize.bind(this);
    this._onTextareaResize = this._onTextareaResize.bind(this);
  }

  /** @returns {Storage|null} 可用的 localStorage，否则 null */
  static _safeStorage() {
    try { return globalThis.localStorage || null; } catch { return null; }
  }

  /**
   * 显示工具条（已显示则先销毁旧节点并重新定位）。
   *
   * @param {{rect: DOMRect|Object, text: string, cfi?: string, pageNumber?: number, range?: Range}} selectionData
   * @returns {void}
   */
  show(selectionData) {
    if (this._destroyed || !selectionData || !selectionData.rect) return;
    this._unmount();
    this._mode = 'toolbar';
    this._selection = selectionData;
    this._build();
    this._container.appendChild(this._root);
    this._reposition();
    // capture 阶段监听：不受正文内 stopPropagation 影响
    this._doc.addEventListener('pointerdown', this._onPointerDown, true);
    this._doc.addEventListener('mousedown', this._onPointerDown, true);
    this._doc.addEventListener('mousedown', this._onPointerDown, true);
    // 监听窗口 resize，重新定位
    this._doc.defaultView?.addEventListener('resize', this._onResize);
    // 监听 textarea 尺寸变化（如果有）
    if (this._textarea && this._doc.defaultView?.ResizeObserver) {
      this._resizeObserver = new this._doc.defaultView.ResizeObserver(this._onTextareaResize);
      this._resizeObserver.observe(this._textarea, { box: 'border-box' });
    }

    // 监听实际选区所属文档，兼容 EPUB iframe 和 PDF 正文。
    const sourceDoc =
      selectionData.range?.startContainer?.ownerDocument || this._doc;

    const onSelectionChange = () => {
      if (!this._root || this.hasActiveDraft()) return;

      // 打开想法输入框时，正文选区可能自然消失，保留输入界面。
      if (this._root.contains(this._doc.activeElement)) return;

      const selection = sourceDoc.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        this.hide();
      }
    };

    // 点击工具栏按钮时保留正文选区，避免按钮执行前工具栏被关闭。
    const preserveSelection = (event) => {
      if (event.target.closest?.('button')) event.preventDefault();
    };

    this._root.addEventListener('pointerdown', preserveSelection);
    sourceDoc.addEventListener('selectionchange', onSelectionChange);

    if (sourceDoc !== this._doc) {
      sourceDoc.addEventListener('pointerdown', this._onPointerDown, true);
      sourceDoc.addEventListener('mousedown', this._onPointerDown, true);
    }

    this._sourceCleanup = () => {
      sourceDoc.removeEventListener('selectionchange', onSelectionChange);
      if (sourceDoc !== this._doc) {
        sourceDoc.removeEventListener('pointerdown', this._onPointerDown, true);
        sourceDoc.removeEventListener('mousedown', this._onPointerDown, true);
      }
      this._root?.removeEventListener('pointerdown', preserveSelection);
      this._doc.defaultView?.removeEventListener('resize', this._onResize);
    };

  }

  /**
   * 显示双击查词微卡片。
   * 复用同一浮层容器、外部点击防护和选区生命周期；查询结果通过
   * updateWordCard() 原地更新，避免重复创建 DOM 与事件。
   *
   * @param {{rect:Object, text:string, range?:Range}} selectionData
   * @param {Object} [initialState]
   * @returns {boolean}
   */
  showWordCard(selectionData, initialState = {}) {
    if (this._destroyed || !selectionData?.rect) return false;
    this._unmount();
    this._mode = 'word-card';
    this._selection = selectionData;
    this._wordCard = {
      word: String(initialState.word || selectionData.text || '').trim(),
      loading: false,
      result: null,
      error: '',
      ...initialState,
    };
    this._buildWordCard();
    this._container.appendChild(this._root);
    this.updateWordCard(this._wordCard);

    this._doc.addEventListener('pointerdown', this._onPointerDown, true);
    this._doc.addEventListener('mousedown', this._onPointerDown, true);
    this._doc.defaultView?.addEventListener('resize', this._onResize);

    const sourceDoc = selectionData.range?.startContainer?.ownerDocument || this._doc;
    const onSelectionChange = () => {
      if (!this._root || this._mode !== 'word-card') return;
      if (this._root.contains?.(this._doc.activeElement)) return;
      const selection = sourceDoc.getSelection?.();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        this.hideWordCard('selection');
      }
    };
    const onScroll = (event) => {
      const target = event?.target;
      if (target?.nodeType && this._root?.contains?.(target)) return;
      this.hideWordCard('scroll');
    };
    const onKeyDown = (event) => {
      if (event?.key !== 'Escape') return;
      event.preventDefault?.();
      event.stopPropagation?.();
      this.hideWordCard('escape');
    };
    const preserveSelection = (event) => {
      if (event.target?.closest?.('button')) event.preventDefault?.();
    };
    const stopBubble = (event) => event.stopPropagation?.();

    this._root.addEventListener('pointerdown', preserveSelection);
    this._root.addEventListener('click', stopBubble);
    sourceDoc.addEventListener('selectionchange', onSelectionChange);
    this._doc.addEventListener('keydown', onKeyDown, true);
    this._doc.addEventListener('scroll', onScroll, true);
    this._doc.defaultView?.addEventListener('scroll', onScroll, { passive: true });

    const sourceView = sourceDoc.defaultView;
    if (sourceDoc !== this._doc) {
      sourceDoc.addEventListener('pointerdown', this._onPointerDown, true);
      sourceDoc.addEventListener('mousedown', this._onPointerDown, true);
      sourceDoc.addEventListener('keydown', onKeyDown, true);
      sourceDoc.addEventListener('scroll', onScroll, true);
      sourceView?.addEventListener('scroll', onScroll, { passive: true });
    }

    this._wordCardCleanup = () => {
      sourceDoc.removeEventListener('selectionchange', onSelectionChange);
      this._doc.removeEventListener('keydown', onKeyDown, true);
      this._doc.removeEventListener('scroll', onScroll, true);
      this._doc.defaultView?.removeEventListener('scroll', onScroll);
      if (sourceDoc !== this._doc) {
        sourceDoc.removeEventListener('pointerdown', this._onPointerDown, true);
        sourceDoc.removeEventListener('mousedown', this._onPointerDown, true);
        sourceDoc.removeEventListener('keydown', onKeyDown, true);
        sourceDoc.removeEventListener('scroll', onScroll, true);
        sourceView?.removeEventListener('scroll', onScroll);
      }
      this._root?.removeEventListener('pointerdown', preserveSelection);
      this._root?.removeEventListener('click', stopBubble);
    };

    this._reposition();
    return true;
  }

  /**
   * 更新微卡片内容与状态；只重绘释义行，不重建外层浮层。
   *
   * @param {Object} [next]
   * @returns {boolean}
   */
  updateWordCard(next = {}) {
    if (!this._root || this._mode !== 'word-card' || !this._wordCard) return false;
    this._wordCard = { ...this._wordCard, ...next };
    const data = this._wordCard;
    const result = data.result || {};
    const word = String(data.word || '').trim();
    if (this._wordTitle) this._wordTitle.textContent = word;
    if (this._wordPhonetic) {
      this._wordPhonetic.textContent = data.loading
        ? '查询中…'
        : String(result.phonetic || '').trim() || '—';
    }

    const meaning = this._wordMeaning;
    if (meaning) {
      if (typeof meaning.replaceChildren === 'function') meaning.replaceChildren();
      else if (meaning.children) meaning.children.length = 0;
      meaning.textContent = '';
      const appendRow = (pos, text, role = 'definition') => {
        const row = this._el('div', 'wr-word-card__row');
        row.setAttribute('data-word-role', role);
        if (pos) {
          const badge = this._el('span', 'wr-word-card__pos');
          badge.setAttribute('data-word-role', 'pos');
          badge.textContent = pos;
          row.appendChild(badge);
        }
        const copy = this._el('span', 'wr-word-card__meaning');
        copy.setAttribute('data-word-role', 'meaning');
        copy.textContent = text;
        row.appendChild(copy);
        meaning.appendChild(row);
      };

      if (data.loading) {
        appendRow('', '查询中…', 'status');
      } else if (data.error) {
        appendRow('', data.error, 'status');
      } else {
        const definitions = (Array.isArray(result.definitions) ? result.definitions : [])
          .slice(0, 2);
        if (definitions.length) {
          for (const definition of definitions) {
            const pos = String(definition?.pos || '').trim();
            const text = String(definition?.meaning || '').trim();
            if (text) appendRow(pos, text);
          }
        }
        const translatedText = String(result.translatedText || '').trim();
        if (!definitions.length && translatedText) appendRow('', translatedText);
        if (!meaning.children?.length) appendRow('', '暂无可用释义', 'status');
      }
    }

    this._reposition();
    return true;
  }

  /** @returns {boolean} 微卡片是否正在显示 */
  isWordCardShowing() {
    return this._mode === 'word-card' && Boolean(this._root);
  }

  /**
   * 关闭微卡片并通知宿主取消未决查询。
   *
   * @param {string} [reason='manual']
   * @returns {boolean}
   */
  hideWordCard(reason = 'manual') {
    if (this._mode !== 'word-card') return false;
    this.hide({ reason });
    return true;
  }

  /**
   * 直接展开想法输入框（用于编辑已有笔记的场景）。
   * 此时不依赖选区，工具条直接定位到指定位置。
   *
   * @param {{rect: DOMRect|Object, comment: string, color?: string, style?: string, noteId: string, quote?: string}} noteData
   * @returns {void}
   */
  showCommentEditor(noteData) {
    if (this._destroyed || !noteData || !noteData.rect) return;
    this._unmount();
    this._mode = 'toolbar';
    this._selection = { rect: noteData.rect, text: noteData.quote || '', noteId: noteData.noteId };
    this._build();
    this._container.appendChild(this._root);

    // 隐藏主工具栏，直接显示完整编辑卡片
    const bar = this._root.querySelector('.wr-selection-toolbar__bar');
    this._setDisplay(bar, 'none');
    this._setDisplay(this._palette, 'none');
    this._setDisplay(this._commentBox, 'flex');

    // 填充原文引用
    if (this._quoteBox && noteData.quote) {
      this._quoteBox.textContent = noteData.quote;
      this._quoteBox.style.display = 'block';
    }

    // 填充已有想法
    if (this._textarea && noteData.comment) {
      this._textarea.value = noteData.comment;
    }

    // 设置偏好颜色和样式
    if (noteData.color) this._prefs.color = noteData.color;
    if (noteData.style) this._prefs.style = noteData.style;

    // 更新颜色选择器的选中状态
    this._updateColorSelection(noteData.color);
    this._updateStyleSelection(noteData.style);

    // 编辑模式显示删除按钮
    if (this._deleteBtn) {
      this._deleteBtn.style.display = 'block';
    }

    // 应用编辑模式的样式
    this._root.style.backgroundColor = 'var(--reader-bg-elevated)';
    this._root.style.color = 'var(--reader-text-main)';
    this._root.style.border = '1px solid var(--reader-border-line)';
    this._root.style.borderRadius = '16px';
    this._root.style.boxShadow = '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)';

    // 监听窗口 resize
    this._doc.defaultView?.addEventListener('resize', this._onResize);

    // 监听 textarea 尺寸变化
    if (this._textarea && this._doc.defaultView?.ResizeObserver) {
      this._resizeObserver = new this._doc.defaultView.ResizeObserver(this._onTextareaResize);
      this._resizeObserver.observe(this._textarea, { box: 'border-box' });
    }

    // 先渲染完整卡片，再定位
    this._reposition();

    // 聚焦输入框
    if (typeof this._textarea.focus === 'function') {
      this._textarea.focus();
    }

    // 捕获阶段监听点击
    this._doc.addEventListener('pointerdown', this._onPointerDown, true);
    this._doc.addEventListener('mousedown', this._onPointerDown, true);

    this._sourceCleanup = () => {
      this._doc.removeEventListener('pointerdown', this._onPointerDown, true);
      this._doc.removeEventListener('mousedown', this._onPointerDown, true);
      this._doc.defaultView?.removeEventListener('resize', this._onResize);
      this._resizeObserver?.disconnect();
    };
  }

  /**
   * 隐藏并卸载浮层（无视草稿；草稿保护仅作用于外部点击路径）。
   *
   * @param {{notify?:boolean, reason?:string}} [options]
   * @returns {boolean} 是否关闭了微卡片
   */
  hide(options = {}) {
    const wasWordCard = this._mode === 'word-card';
    const selection = this._selection;
    this._unmount({ animate: wasWordCard });
    this._selection = null;
    this._mode = 'toolbar';
    if (wasWordCard && options.notify !== false) {
      this._onAction({
        type: 'word-card-dismiss',
        selection,
        reason: options.reason || 'manual',
      });
    }
    return wasWordCard;
  }

  /** @returns {boolean} 工具条是否正在显示 */
  isShowing() {
    return !!this._root;
  }

  /** @returns {boolean} 是否存在未提交的想法草稿（想法输入框内容非空） */
  hasActiveDraft() {
    return !!this._textarea && String(this._textarea.value || '').trim().length > 0;
  }

  /**
   * 更新工具栏主题变量
   * @param {string} theme 主题名称（ivory/sepia/sage/charcoal）
   */
  updateTheme(theme) {
    // 无论 root 是否存在，都先保存主题
    this._currentTheme = theme;

    // 应用变量到当前 root
    this._applyThemeVars(theme);
  }

  /**
   * 彻底销毁：卸载 DOM、移除全局监听，之后 show() 不再生效。
   *
   * @returns {void}
   */
  destroy() {
    this.hide({ notify: false });
    this._destroyed = true;
    this._onAction = () => { };
  }

  // ───────────────────────── 内部实现 ─────────────────────────

  /** 创建双击查词微卡片 DOM；颜色全部继承阅读器主题变量。 */
  _buildWordCard() {
    const root = this._el('div', 'wr-word-card');
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', '单词释义微卡片');
    root.setAttribute('data-testid', 'word-lookup-card');
    Object.assign(root.style, {
      position: 'fixed', zIndex: '10000', left: '0px', top: '0px',
      width: `min(${WORD_CARD_FALLBACK_WIDTH}px, calc(100vw - ${EDGE_PADDING * 2}px))`,
      display: 'flex', flexDirection: 'column', gap: '8px',
      padding: '10px 12px', boxSizing: 'border-box',
      background: 'var(--reader-bg-elevated)',
      color: 'var(--reader-text-main)',
      border: '1px solid var(--reader-border-line)',
      borderRadius: '14px',
      boxShadow: '0 14px 32px color-mix(in srgb, var(--reader-text-main) 18%, transparent)',
      font: '13px/1.55 inherit',
      transition: 'opacity 120ms ease, transform 120ms ease',
    });

    const header = this._el('div', 'wr-word-card__header');
    Object.assign(header.style, {
      display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: '0',
    });
    const title = this._el('strong', 'wr-word-card__word');
    title.setAttribute('data-word-role', 'word');
    Object.assign(title.style, {
      color: 'var(--reader-text-title)', fontSize: '16px', lineHeight: '1.25',
      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
    });
    const phonetic = this._el('span', 'wr-word-card__phonetic');
    phonetic.setAttribute('data-word-role', 'phonetic');
    Object.assign(phonetic.style, {
      color: 'var(--reader-text-sub)', fontSize: '12px', flexShrink: '0',
    });
    header.appendChild(title);
    header.appendChild(phonetic);

    const meaning = this._el('div', 'wr-word-card__meanings');
    Object.assign(meaning.style, {
      display: 'flex', flexDirection: 'column', gap: '5px', minHeight: '22px',
      color: 'var(--reader-text-main)',
    });

    root.appendChild(header);
    root.appendChild(meaning);
    this._root = root;
    this._wordTitle = title;
    this._wordPhonetic = phonetic;
    this._wordMeaning = meaning;
    this._applyThemeVars(this._currentTheme || 'ivory');
  }

  /** 创建工具条 DOM 树 */
  _build() {
    const root = this._el('div', 'wr-selection-toolbar');
    root.setAttribute('role', 'toolbar');
    Object.assign(root.style, {
      position: 'fixed', zIndex: '9999', left: '0px', top: '0px',
      display: 'flex', flexDirection: 'column', alignItems: 'stretch',
      background: 'var(--reader-toolbar-bg)', color: 'var(--reader-toolbar-fg)',
      borderRadius: '8px', boxShadow: '0 4px 16px rgba(0,0,0,.25)', font: '14px sans-serif',
    });

    const bar = this._el('div', 'wr-selection-toolbar__bar');
    Object.assign(bar.style, { display: 'flex', gap: '2px', padding: '4px' });
    bar.appendChild(this._button('高亮', 'highlight', () => this._emitHighlight(this._prefs)));
    bar.appendChild(this._button(`${icon('palette', { size: 14 })}`, 'palette', () => this._togglePalette(), '更多颜色与样式'));
    bar.appendChild(this._button('想法', 'comment', () => this._toggleComment()));
    bar.appendChild(this._button(`${icon('bot', { size: 14 })} 问 AI`, 'ai', () => {
      this._emit({ type: 'ai' });
      this.hide();
    }, '将选中文字送入 AI 伴读'));
    bar.appendChild(this._button('查词', 'dictionary', () => this._emit({ type: 'dictionary' })));
    bar.appendChild(this._button('复制', 'copy', () => this._copy()));

    this._palette = this._buildPalette();
    this._commentBox = this._buildCommentBox();

    root.appendChild(bar);
    root.appendChild(this._palette);
    root.appendChild(this._commentBox);
    this._root = root;

    // root 创建完成后，应用已保存的主题变量
    if (this._currentTheme) {
      this._applyThemeVars(this._currentTheme);
    }
  }

  /**
   * 应用主题变量到当前 root（内部方法，不保存主题）
   * @param {string} theme 主题名称
   */
  _applyThemeVars(theme) {
    if (!this._root) return;
    this._root.setAttribute('data-reader-theme', theme || 'ivory');
  }

  /** 二级面板：5 色 + 3 样式，默认折叠 */
  _buildPalette() {
    const panel = this._el('div', 'wr-selection-toolbar__palette');
    Object.assign(panel.style, { display: 'none', gap: '6px', padding: '6px 8px', flexWrap: 'wrap', alignItems: 'center' });

    for (const name of Object.keys(HIGHLIGHT_COLORS)) {
      const swatch = this._el('button', 'wr-swatch');
      swatch.setAttribute('type', 'button');
      swatch.setAttribute('data-color', name);
      swatch.setAttribute('aria-label', name);
      Object.assign(swatch.style, {
        width: '20px', height: '20px', borderRadius: '50%', border: '2px solid transparent',
        background: `var(--hl-${name}-swatch)`, cursor: 'pointer', padding: '0',
      });
      swatch.addEventListener('click', () => {
        this._emitHighlight({ color: name, style: this._prefs.style });
      });
      panel.appendChild(swatch);
    }

    for (const [key, label] of Object.entries(HIGHLIGHT_STYLES)) {
      const btn = this._button(label, 'style-' + key, () => {
        this._emitHighlight({ color: this._prefs.color, style: key });
      });
      panel.appendChild(btn);
    }
    return panel;
  }

  /** 想法输入面板：完整组合卡片（原文预览 + 颜色/样式选择 + textarea + 按钮） */
  _buildCommentBox() {
    const box = this._el('div', 'wr-selection-toolbar__comment');
    Object.assign(box.style, {
      display: 'none', flexDirection: 'column', gap: '10px', padding: '12px',
      width: 'min(420px, calc(100vw - 32px))', minWidth: '0',
      boxSizing: 'border-box', overflow: 'visible',
      backgroundColor: 'var(--reader-bg-elevated)',
      border: '1px solid var(--reader-border-line)',
      borderRadius: '16px',
      boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)',
      color: 'var(--reader-text-main)',
    });

    // 原文引用预览
    const quoteBox = this._el('div', 'wr-selection-toolbar__quote');
    Object.assign(quoteBox.style, {
      display: 'none', // 默认隐藏，有原文时显示
      padding: '8px 12px',
      backgroundColor: 'var(--reader-bg-page)',
      border: '1px solid var(--reader-border-line)',
      borderRadius: '8px',
      fontSize: '13px',
      color: 'var(--reader-text-sub)',
      fontStyle: 'italic',
      maxHeight: '80px',
      overflow: 'auto',
      lineHeight: '1.5',
    });
    this._quoteBox = quoteBox;

    // 颜色和样式选择行：锁定单行两端对齐，杜绝孤儿断行
    const styleRow = this._el('div', 'wr-selection-toolbar__style-row');
    Object.assign(styleRow.style, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      flexWrap: 'nowrap',
      gap: '8px',
      minWidth: '0',
    });

    // 左原子组：「颜色：」+ 5 色圆点，整体 shrink-0 永不压缩换行
    const colorGroup = this._el('div', 'wr-selection-toolbar__color-group');
    Object.assign(colorGroup.style, {
      display: 'flex', alignItems: 'center', gap: '5px',
      flex: '0 0 auto', flexShrink: '0',
    });

    // 颜色选择器
    const colorLabel = this._el('span', 'wr-selection-toolbar__label');
    colorLabel.textContent = '颜色：';
    Object.assign(colorLabel.style, {
      fontSize: '13px',
      color: 'var(--reader-text-sub)',
      whiteSpace: 'nowrap',
    });

    const colorPicker = this._el('div', 'wr-selection-toolbar__color-picker');
    Object.assign(colorPicker.style, {
      display: 'flex',
      flexWrap: 'nowrap',
      gap: '5px',
    });

    for (const name of Object.keys(HIGHLIGHT_COLORS)) {
      const swatch = this._el('button', 'wr-swatch');
      swatch.setAttribute('type', 'button');
      swatch.setAttribute('data-color', name);
      swatch.setAttribute('aria-label', name);
      Object.assign(swatch.style, {
        width: '22px', height: '22px', borderRadius: '50%', border: '2px solid transparent',
        background: `var(--hl-${name}-swatch)`, cursor: 'pointer', padding: '0', flexShrink: '0', transition: 'transform 0.15s, border-color 0.15s',
      });
      swatch.addEventListener('click', () => {
        this._prefs.color = name;
        this._updateColorSelection(name);
        // 编辑已有笔记：即时派发格式变更，不依赖“保存想法”，浮层保持驻留。
        this._emitFormatChange({ color: name });
      });
      swatch.addEventListener('mouseenter', () => {
        swatch.style.transform = 'scale(1.1)';
      });
      swatch.addEventListener('mouseleave', () => {
        swatch.style.transform = 'scale(1)';
      });
      colorPicker.appendChild(swatch);
    }

    // 右原子组：「样式：」+ 划线/马克笔/波浪线，整体 shrink-0 永不压缩换行
    const styleGroup = this._el('div', 'wr-selection-toolbar__style-group');
    Object.assign(styleGroup.style, {
      display: 'flex', alignItems: 'center', gap: '5px',
      flex: '0 0 auto', flexShrink: '0',
    });

    // 样式选择器
    const styleLabel = this._el('span', 'wr-selection-toolbar__label');
    styleLabel.textContent = '样式：';
    Object.assign(styleLabel.style, {
      fontSize: '13px',
      color: 'var(--reader-text-sub)',
      whiteSpace: 'nowrap',
    });

    const stylePicker = this._el('div', 'wr-selection-toolbar__style-picker');
    Object.assign(stylePicker.style, {
      display: 'flex',
      flexWrap: 'nowrap',
      gap: '5px',
    });

    for (const [key, label] of Object.entries(HIGHLIGHT_STYLES)) {
      const btn = this._button(label, 'style-' + key, () => {
        this._prefs.style = key;
        this._updateStyleSelection(key);
        this._emitFormatChange({ style: key });
      });
      Object.assign(btn.style, {
        fontSize: '12px',
        padding: '4px 8px',
        border: '1px solid var(--reader-border-line)',
        borderRadius: '6px',
        background: 'transparent',
        color: 'var(--reader-text-main)',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
        flexShrink: '0',
      });
      btn.addEventListener('mouseenter', () => {
        btn.style.backgroundColor = 'var(--reader-bg-page)';
      });
      btn.addEventListener('mouseleave', () => {
        btn.style.backgroundColor = 'transparent';
      });
      stylePicker.appendChild(btn);
    }

    colorGroup.appendChild(colorLabel);
    colorGroup.appendChild(colorPicker);
    styleGroup.appendChild(styleLabel);
    styleGroup.appendChild(stylePicker);
    styleRow.appendChild(colorGroup);
    styleRow.appendChild(styleGroup);

    // 想法 textarea
    const ta = this._el('textarea', 'wr-selection-toolbar__textarea');
    ta.setAttribute('placeholder', '写下你的想法...');
    ta.setAttribute('rows', '3');
    Object.assign(ta.style, {
      display: 'block', width: '100%', minHeight: '96px', height: 'auto', resize: 'vertical',
      boxSizing: 'border-box', flex: '0 0 auto',
      backgroundColor: 'var(--reader-bg-page)',
      color: 'var(--reader-text-main)',
      border: '1px solid var(--reader-border-line)',
      borderRadius: '12px', padding: '12px', fontSize: '14px', fontFamily: 'inherit',
      outline: 'none', transition: 'border-color 0.2s, box-shadow 0.2s',
    });
    const placeholderStyle = this._doc.createElement('style');
    placeholderStyle.textContent = '.wr-selection-toolbar__textarea::placeholder{color:var(--reader-text-sub) !important;opacity:1;}';
    const headOrDoc = this._doc.head || this._doc.documentElement;
    if (headOrDoc && typeof headOrDoc.appendChild === 'function') {
      headOrDoc.appendChild(placeholderStyle);
    }
    // focus 状态高亮
    ta.addEventListener('focus', () => {
      ta.style.borderColor = 'var(--reader-accent)';
      ta.style.boxShadow = '0 0 0 3px var(--reader-focus-ring)';
    });
    ta.addEventListener('blur', () => {
      ta.style.borderColor = 'var(--reader-border-line)';
      ta.style.boxShadow = 'none';
    });
    this._textarea = ta;

    // 底部按钮行
    const btnRow = this._el('div', 'wr-selection-toolbar__btn-row');
    Object.assign(btnRow.style, { display: 'flex', justifyContent: 'space-between', gap: '12px' });

    const deleteBtn = this._button('删除划线', 'delete-note', () => {
      this._emit({ type: 'delete-note' });
      ta.value = '';
      this.hide();
    });
    Object.assign(deleteBtn.style, {
      background: 'transparent',
      color: 'var(--reader-danger)',
      border: '1px solid var(--reader-danger)',
      borderRadius: '12px',
      padding: '8px 16px',
      fontSize: '13px',
      cursor: 'pointer',
      transition: 'background-color 0.2s',
      display: 'none', // 默认隐藏，编辑模式时显示
    });
    deleteBtn.addEventListener('mouseenter', () => {
      deleteBtn.style.backgroundColor = 'color-mix(in srgb, var(--reader-danger) 10%, transparent)';
    });
    deleteBtn.addEventListener('mouseleave', () => {
      deleteBtn.style.backgroundColor = 'transparent';
    });
    this._deleteBtn = deleteBtn;

    const cancel = this._button('取消', 'cancel-comment', () => {
      // 清空草稿并完全关闭
      ta.value = '';
      this.hide();
      // 清理临时选区
      try {
        const sel = this._doc.defaultView?.getSelection();
        if (sel) sel.removeAllRanges();
      } catch { /* 忽略 */ }
    });
    Object.assign(cancel.style, {
      background: 'transparent',
      color: 'var(--reader-text-sub)',
      border: '1px solid var(--reader-border-line)',
      borderRadius: '12px',
      padding: '8px 16px',
      fontSize: '13px',
      cursor: 'pointer',
      transition: 'background-color 0.2s',
    });
    cancel.addEventListener('mouseenter', () => {
      cancel.style.opacity = '0.8';
    });
    cancel.addEventListener('mouseleave', () => {
      cancel.style.opacity = '1';
    });

    const submit = this._button('保存想法', 'submit-comment', () => {
      const text = String(ta.value || '').trim();
      // 载荷补齐：noteId / color / styleType 全量提交，编辑态交由控制器原位合并。
      const noteId = this._selection?.noteId || null;
      // 契约字段：comment / styleType 与既有 text / style 双写，兼容新旧消费方。
      this._emit({
        type: 'comment', text, noteId, color: this._prefs.color,
        style: this._prefs.style, comment: text, styleType: this._prefs.style,
      });
      ta.value = '';
      this.hide();
    });
    Object.assign(submit.style, {
      background: 'var(--reader-accent)', color: 'var(--reader-on-accent)',
      border: 'none',
      borderRadius: '12px',
      padding: '8px 16px',
      fontSize: '13px',
      fontWeight: '500',
      cursor: 'pointer',
      transition: 'background-color 0.2s',
    });
    submit.addEventListener('mouseenter', () => {
      submit.style.backgroundColor = 'var(--reader-accent-hover)';
    });
    submit.addEventListener('mouseleave', () => {
      submit.style.backgroundColor = 'var(--reader-accent)';
    });

    btnRow.appendChild(deleteBtn);
    btnRow.appendChild(cancel);
    btnRow.appendChild(submit);

    box.appendChild(quoteBox);
    box.appendChild(styleRow);
    box.appendChild(ta);
    box.appendChild(btnRow);
    return box;
  }

  /** 构造带统一样式的按钮；label 含内联 SVG 图标串时按 HTML 渲染，其余保持纯文本。 */
  _button(label, name, onClick, title) {
    const b = this._el('button', 'wr-selection-toolbar__btn');
    b.setAttribute('type', 'button');
    b.setAttribute('data-action', name);
    if (title) {
      b.setAttribute('title', title);
      b.setAttribute('aria-label', title);
    }
    const content = String(label ?? '');
    if (content.trimStart().startsWith('<svg ')) b.innerHTML = content;
    else b.textContent = content;
    Object.assign(b.style, {
      background: 'transparent', color: 'inherit', border: '0', borderRadius: '6px',
      padding: '6px 10px', cursor: 'pointer',
    });
    b.addEventListener('click', onClick);
    return b;
  }

  /** 创建元素并设置 className */
  _el(tag, className) {
    const el = this._doc.createElement(tag);
    el.className = className;
    return el;
  }

  /** 展开 / 折叠色板，随后重新定位（尺寸已变化） */
  _togglePalette() {
    const opening = this._palette.style.display === 'none';
    const bar = this._root.querySelector('.wr-selection-toolbar__bar');

    let back = this._palette.querySelector('[data-action="palette-back"]');
    if (!back) {
      back = this._button(`${icon('chevronLeft', { size: 14 })} 返回`, 'palette-back', () => {
        this._togglePalette();
      });
      this._palette.prepend(back);
    }

    this._setDisplay(this._palette, opening ? 'flex' : 'none');
    this._setDisplay(this._commentBox, 'none');
    this._setDisplay(bar, opening ? 'none' : 'flex');
    this._reposition();
  }

  /** 展开 / 折叠想法输入框，展开时聚焦 */
  _toggleComment(isEdit = false) {
    const opening = this._commentBox.style.display === 'none';
    const bar = this._root.querySelector('.wr-selection-toolbar__bar');
    this._setDisplay(this._commentBox, opening ? 'flex' : 'none');
    this._setDisplay(this._palette, 'none');
    this._setDisplay(bar, opening ? 'none' : 'flex');
    this._reposition();
    if (opening && typeof this._textarea.focus === 'function') this._textarea.focus();

    // 编辑模式下显示删除按钮
    if (this._deleteBtn) {
      this._deleteBtn.style.display = isEdit ? 'block' : 'none';
    }

    // 切换想法模式时，调整工具条根容器样式
    if (opening) {
      this._root.style.backgroundColor = 'var(--reader-bg-elevated)';
      this._root.style.color = 'var(--reader-text-main)';
      this._root.style.border = '1px solid var(--reader-border-line)';
      this._root.style.borderRadius = '16px';
      this._root.style.boxShadow = '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)';
    } else {
      this._root.style.background = 'var(--reader-toolbar-bg)';
      this._root.style.color = 'var(--reader-toolbar-fg)';
      this._root.style.border = '0';
      this._root.style.borderRadius = '8px';
      this._root.style.boxShadow = '0 4px 16px rgba(0,0,0,.25)';
    }
  }

  _setDisplay(el, value) {
    el.style.display = value;
  }

  /** 更新颜色选择器的选中状态 */
  _updateColorSelection(selectedColor) {
    if (!this._commentBox) return;
    const swatches = this._commentBox.querySelectorAll('[data-color]');
    for (const swatch of swatches) {
      const color = swatch.getAttribute('data-color');
      if (color === selectedColor) {
        swatch.style.borderColor = 'var(--reader-accent)';
        swatch.style.boxShadow = '0 0 0 2px var(--reader-focus-ring)';
      } else {
        swatch.style.borderColor = 'transparent';
        swatch.style.boxShadow = 'none';
      }
    }
  }

  /** 更新样式选择器的选中状态 */
  _updateStyleSelection(selectedStyle) {
    if (!this._commentBox) return;
    const styleBtns = this._commentBox.querySelectorAll('[data-action^="style-"]');
    for (const btn of styleBtns) {
      const action = btn.getAttribute('data-action');
      const style = action.replace('style-', '');
      if (style === selectedStyle) {
        btn.style.backgroundColor = 'var(--reader-bg-page)';
        btn.style.borderColor = 'var(--reader-accent)';
      } else {
        btn.style.backgroundColor = 'transparent';
        btn.style.borderColor = 'var(--reader-border-line)';
      }
    }
  }

  /** 触发高亮并记忆颜色 / 样式 */
  _emitHighlight({ color, style }) {
    this._prefs = { color, style };
    this._savePrefs();
    this._emit({ type: 'highlight', color, style, selection: this._selection });
    this.hide();
  }

  /**
   * 编辑已有笔记时的格式即时派发：携带目标 noteId 与新颜色 / 线型。
   * 不隐藏浮层、不清空草稿，控制器据此走原位更新分支。
   */
  _emitFormatChange({ color, style } = {}) {
    const noteId = this._selection?.noteId;
    if (!noteId) return false;
    this._savePrefs();
    this._onAction({
      type: 'note-format',
      noteId,
      color: color || this._prefs.color,
      styleType: style || this._prefs.style,
      selection: this._selection,
    });
    return true;
  }

  /** 复制选中文本；优先异步剪贴板 API，失败时由宿主兜底（copied=false） */
  async _copy() {
    const selection = this._selection;
    let copied = false;
    try {
      const clip = globalThis.navigator && globalThis.navigator.clipboard;
      if (clip && selection) {
        await clip.writeText(selection.text);
        copied = true;
      }
    } catch { /* 无权限：交由宿主兜底 */ }
    if (selection) this._onAction({ type: 'copy', selection, copied });
    this.hide();
  }

  /** 统一派发动作，自动附带当前选区数据 */
  _emit(action) {
    if (!this._selection) return;
    this._onAction({ ...action, selection: this._selection });
  }

  /**
   * 依据当前尺寸与选区矩形重新定位。
   * C-04：默认留白从工具条 root 的 computed style 读取唯一 Token，
   * 读取失败时由 `computeToolbarPosition()` 回退只读常量。
   */
  _reposition() {
    if (!this._root || !this._selection) return;
    const wordCard = this._mode === 'word-card';
    const box = typeof this._root.getBoundingClientRect === 'function' ? this._root.getBoundingClientRect() : {};
    const size = {
      width: box.width || this._root.offsetWidth || (wordCard ? WORD_CARD_FALLBACK_WIDTH : 240),
      height: box.height || this._root.offsetHeight || (wordCard ? 124 : 40),
    };
    const tokenPadding = readToolbarViewportPadding(this._root);
    const pos = computeToolbarPosition(this._selection.rect, {}, {
      size,
      viewport: this._getViewport(),
      viewportPaddingToken: tokenPadding,
      ...(wordCard ? {
        gap: WORD_CARD_GAP,
        flipThreshold: WORD_CARD_FLIP_THRESHOLD,
        safeInsets: EDGE_PADDING,
      } : {}),
    });
    this._root.style.left = pos.left + 'px';
    this._root.style.top = pos.top + 'px';
    this._root.setAttribute('data-placement', pos.placement);

    // 如果高度受限，设置最大高度并允许滚动
    if (wordCard && pos.maxHeight !== null) {
      this._root.style.maxHeight = pos.maxHeight + 'px';
      this._root.style.overflowY = 'auto';
    } else if (wordCard) {
      this._root.style.maxHeight = '';
      this._root.style.overflowY = '';
    } else if (pos.maxHeight !== null && this._commentBox) {
      this._commentBox.style.maxHeight = pos.maxHeight + 'px';
      this._commentBox.style.overflowY = 'auto';
    } else if (this._commentBox) {
      this._commentBox.style.maxHeight = '';
      this._commentBox.style.overflowY = 'visible';
    }
  }

  /** 全局 pointerdown / mousedown：外部点击销毁，草稿存在时拦截 */
  _onPointerDown(event) {
    if (!this._root) return;
    const target = event.target;
    if (target && this._root.contains(target)) return;

    if (this.hasActiveDraft()) {
      // 草稿防丢：不销毁，只通知宿主保存草稿
      this._emit({ type: 'draft-save', text: this._textarea.value });
      return;
    }
    const selection = this._selection;
    if (this._mode === 'word-card') {
      this.hide({ reason: 'outside' });
      return;
    }
    this.hide();
    this._onAction({ type: 'clear-selection', selection });
  }

  /** 窗口 resize 时重新定位 */
  _onResize() {
    if (this._root) {
      this._reposition();
    }
  }

  /** textarea 尺寸变化时重新定位 */
  _onTextareaResize() {
    if (this._root) {
      this._reposition();
    }
  }

  /** 移除节点与全局监听 */
  _unmount(options = {}) {
    this._sourceCleanup?.();
    this._sourceCleanup = null;
    this._wordCardCleanup?.();
    this._wordCardCleanup = null;
    this._doc.removeEventListener('pointerdown', this._onPointerDown, true);
    this._doc.removeEventListener('mousedown', this._onPointerDown, true);
    this._doc.defaultView?.removeEventListener('resize', this._onResize);
    this._resizeObserver?.disconnect();
    const root = this._root;
    const animate = options.animate === true && root && typeof root.animate === 'function';
    if (root) {
      if (animate) {
        root.style.pointerEvents = 'none';
        try {
          const animation = root.animate([
            { opacity: 1, transform: 'translateY(0)' },
            { opacity: 0, transform: 'translateY(-4px)' },
          ], { duration: 120, easing: 'ease-out' });
          Promise.resolve(animation?.finished)
            .catch(() => {})
            .finally(() => root.remove?.());
        } catch {
          root.remove?.();
        }
      } else {
        root.remove?.();
      }
    }
    this._root = this._palette = this._commentBox = this._textarea = this._deleteBtn = this._quoteBox = null;
    this._resizeObserver = null;
    this._wordTitle = this._wordPhonetic = this._wordMeaning = null;
    this._wordCard = null;
  }

  /** 读取上次使用的颜色与样式，非法值回退默认 */
  _loadPrefs() {
    const fallback = { color: 'yellow', style: 'marker' };
    try {
      const raw = this._storage && this._storage.getItem(PREFS_KEY);
      const data = raw ? JSON.parse(raw) : null;
      if (data && data.color in HIGHLIGHT_COLORS && data.style in HIGHLIGHT_STYLES) return data;
    } catch { /* 损坏数据：忽略 */ }
    return fallback;
  }

  _savePrefs() {
    try {
      if (this._storage) this._storage.setItem(PREFS_KEY, JSON.stringify(this._prefs));
    } catch { /* 配额 / 隐私模式：降级为仅内存 */ }
  }
}

// ───────────────────────── 自测试套件（纯内存虚拟 DOM） ─────────────────────────

/** 判断虚拟元素是否命中本测试套件使用到的简单选择器。 */
function matchesFakeSelector(el, selector) {
  if (!el || !selector) return false;
  if (selector.startsWith('.')) {
    return String(el.className || '').split(/\s+/).includes(selector.slice(1));
  }
  const attrSelector = selector.match(/^\[([^\]]+)\]$/);
  if (!attrSelector) return false;
  const expression = attrSelector[1];
  const operation = expression.match(/^([^=^]+)(\^?=)["']?([^"']*)["']?$/);
  if (operation) {
    const [, name, operator, expected] = operation;
    const actual = el.getAttribute(name);
    return operator === '^=' ? typeof actual === 'string' && actual.startsWith(expected) : actual === expected;
  }
  return el.getAttribute(expression) !== undefined;
}

/** 从虚拟元素的后代节点中收集全部匹配项（不含元素自身，贴近 DOM 语义）。 */
function queryAll(root, selector) {
  const matches = [];
  const visit = (node) => {
    for (const child of node.children || []) {
      if (matchesFakeSelector(child, selector)) matches.push(child);
      visit(child);
    }
  };
  visit(root);
  return matches;
}

/** 极简虚拟元素：仅实现本模块用到的 DOM 接口 */
function makeFakeDoc() {
  const listeners = {};
  const makeEl = (tag) => {
    const attrs = {};
    const l = {};
    const el = {
      tag, children: [], parent: null, style: { setProperty(k, v) { this[k] = String(v); } }, className: '', textContent: '', value: '', focused: false,
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k]; },
      addEventListener(t, fn) { (l[t] = l[t] || []).push(fn); },
      removeEventListener() { },
      click() { (l.click || []).forEach((fn) => fn({ target: el })); },
      appendChild(c) { c.parent = el; el.children.push(c); return c; },
      prepend(c) { c.parent = el; el.children.unshift(c); return c; },
      remove() { if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el); el.parent = null; },
      contains(n) { return n === el || el.children.some((c) => c.contains(n)); },
      querySelector(selector) { return queryAll(el, selector)[0] || null; },
      querySelectorAll(selector) { return queryAll(el, selector); },
      focus() { el.focused = true; },
      getBoundingClientRect() { return { width: 200, height: 40 }; },
    };
    return el;
  };
  const body = makeEl('body');
  return {
    body,
    defaultView: {
      innerWidth: 800, innerHeight: 600,
      addEventListener() { }, removeEventListener() { },
    },
    createElement: makeEl,
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener(t, fn) { listeners[t] = (listeners[t] || []).filter((f) => f !== fn); },
    fire(t, target, extra = {}) { (listeners[t] || []).slice().forEach((fn) => fn({ target, ...extra })); },
    listenerCount: (t) => (listeners[t] || []).length,
  };
}

/** 深度查找 data-action / data-color 匹配的节点 */
function findNode(root, attr, value) {
  if (root.getAttribute && root.getAttribute(attr) === value) return root;
  for (const c of root.children) {
    const hit = findNode(c, attr, value);
    if (hit) return hit;
  }
  return null;
}

/**
 * 自测试：定位算法、动作派发、颜色记忆、外部点击销毁、草稿保护、销毁清理。
 *
 * @returns {Promise<boolean>} 全部断言通过返回 true
 */
export async function __testSelectionToolbarSuite() {
  const results = [];
  const check = (name, ok) => { results.push(ok); if (!ok) console.error('[selection-toolbar] FAIL:', name); };
  const viewport = { width: 800, height: 600 };
  const size = { width: 200, height: 40 };

  // 1. 定位：上方居中 / 顶部翻转 / 左右夹紧 / 越界安全兜底
  let p = computeToolbarPosition(
    { left: 300, top: 200, width: 100, height: 20 },
    {},
    { size, viewport },
  );
  check('top placement', p.placement === 'top' && p.top === 200 - 40 - GAP && p.left === 250);
  p = computeToolbarPosition(
    { left: 300, top: 20, width: 100, height: 20 },
    {},
    { size, viewport },
  );
  check('flip bottom', p.placement === 'bottom' && p.top === 20 + 20 + GAP);
  p = computeToolbarPosition(
    { left: 0, top: 200, width: 10, height: 20 },
    {},
    { size, viewport },
  );
  check('clamp left', p.left === TOOLBAR_VIEWPORT_PADDING);
  p = computeToolbarPosition(
    { left: 790, top: 200, width: 10, height: 20 },
    {},
    { size, viewport },
  );
  check('clamp right', p.left === 800 - 200 - TOOLBAR_VIEWPORT_PADDING);
  p = computeToolbarPosition(
    { left: 300, top: 100, width: 100, height: 20 },
    {},
    { size, viewport, gap: WORD_CARD_GAP, flipThreshold: WORD_CARD_FLIP_THRESHOLD, safeInsets: EDGE_PADDING },
  );
  check('word card flips below within 128px headroom', p.placement === 'bottom' && p.top === 128);
  p = computeToolbarPosition(
    { left: 10, top: 10, width: 60, height: 20 },
    { left: 200, top: 50 },
    { size, viewport, gap: WORD_CARD_GAP, flipThreshold: WORD_CARD_FLIP_THRESHOLD, safeInsets: EDGE_PADDING },
  );
  check('word card adds iframe host offset', p.left === 140 && p.placement === 'bottom');
  p = computeToolbarPosition(
    { left: -500, top: -500, width: 100, height: 20 },
    { left: -1000, top: -1000 },
    { size, viewport },
  );
  check(
    'safe viewport fallback',
    p.left >= TOOLBAR_VIEWPORT_PADDING
      && p.left + size.width <= viewport.width - TOOLBAR_VIEWPORT_PADDING
      && p.top >= TOOLBAR_VIEWPORT_PADDING
      && p.top + size.height <= viewport.height - TOOLBAR_VIEWPORT_PADDING,
  );

  // C-04：默认夹紧边界恒等于导出 Token(8)，显式 viewportPadding 可整体外扩到 16
  check('default viewport padding token is 8', TOOLBAR_VIEWPORT_PADDING === 8);
  p = computeToolbarPosition({ left: 0, top: 200, width: 10, height: 20 }, {}, { size, viewport });
  check('token clamps left edge at 8', p.left === TOOLBAR_VIEWPORT_PADDING);
  p = computeToolbarPosition({ left: 790, top: 200, width: 10, height: 20 }, {}, { size, viewport, viewportPadding: 16 });
  check('viewportPadding 16 clamps right edge', p.left === 800 - 200 - 16);
  p = computeToolbarPosition({ left: 0, top: 200, width: 10, height: 20 }, {}, { size, viewport, viewportPadding: 16 });
  check('viewportPadding 16 clamps left edge', p.left === 16);
  p = computeToolbarPosition({ left: -500, top: -500, width: 10, height: 20 }, { left: -1000, top: -1000 }, { size, viewport, viewportPadding: 16 });
  check(
    'viewportPadding 16 keeps越界兜底',
    p.left >= 16 && p.left + size.width <= viewport.width - 16
      && p.top >= 16 && p.top + size.height <= viewport.height - 16,
  );

  // 2. 区间连通分量合并：A∩B、B∩new 时 A/B/new 一次吞并，相邻边界不误合并。
  const newRangeNote = {
    id: 'new-range', chapterIndex: 2, startOffset: 27, endOffset: 40,
    quote: '新划线', comment: '新想法', coordinateSpace: 'chapter-text-v1',
  };
  const rangeResult = mergeTextHighlightRanges([
    {
      id: 'range-a', chapterIndex: 2, startOffset: 10, endOffset: 20,
      quote: '旧划线 A', comment: '旧想法 A', coordinateSpace: 'chapter-text-v1',
    },
    {
      id: 'range-b', chapterIndex: 2, startOffset: 18, endOffset: 28,
      quote: '旧划线 B', comment: '旧想法 B', coordinateSpace: 'chapter-text-v1',
    },
    {
      id: 'range-adjacent', chapterIndex: 2, startOffset: 40, endOffset: 50,
      quote: '相邻划线', comment: '不应吞并', coordinateSpace: 'chapter-text-v1',
    },
    {
      id: 'range-other-chapter', chapterIndex: 3, startOffset: 10, endOffset: 20,
      quote: '异章划线', comment: '不应吞并', coordinateSpace: 'chapter-text-v1',
    },
  ], newRangeNote);
  check(
    'merge union and comments',
    rangeResult.mergedNote.startOffset === 10
      && rangeResult.mergedNote.endOffset === 40
      && rangeResult.mergedNote.comment.includes('旧想法 A')
      && rangeResult.mergedNote.comment.includes('旧想法 B')
      && Number.isSafeInteger(rangeResult.mergedNote.updatedAt),
  );
  check(
    'merge tombstones only connected ranges',
    rangeResult.absorbedNotes.length === 2
      && rangeResult.mergedNotes.find((note) => note.id === 'range-adjacent')?.isDeleted !== true
      && rangeResult.mergedNotes.find((note) => note.id === 'range-other-chapter')?.isDeleted !== true,
  );

  // 3. 生命周期与动作
  const doc = makeFakeDoc();
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const actions = [];
  const tb = new SelectionToolbar({ document: doc, storage, viewport: () => viewport, onAction: (a) => actions.push(a) });
  const sel = { rect: { left: 300, top: 200, width: 100, height: 20 }, text: 'hello', cfi: 'epubcfi(/6/2)' };

  check('initially hidden', !tb.isShowing());
  tb.show(sel);
  check('shown', tb.isShowing() && doc.body.children.length === 1);
  check('listener bound', doc.listenerCount('pointerdown') === 1);

  // 一级高亮秒划（缺省 yellow / marker）
  findNode(doc.body, 'data-action', 'highlight').click();
  check('quick highlight', actions[0].type === 'highlight' && actions[0].color === 'yellow' && actions[0].style === 'marker' && actions[0].selection === sel);
  check('hidden after highlight', !tb.isShowing() && doc.listenerCount('pointerdown') === 0);

  // 二级色板选色并记忆
  tb.show(sel);
  findNode(doc.body, 'data-action', 'palette').click();
  findNode(doc.body, 'data-color', 'purple').click();
  check('palette pick', actions[1].color === 'purple' && actions[1].selection === sel);
  const tb2 = new SelectionToolbar({ document: doc, storage, viewport: () => viewport, onAction: (a) => actions.push(a) });
  tb2.show(sel);
  findNode(doc.body, 'data-action', 'highlight').click();
  check('prefs remembered', actions[2].color === 'purple');

  // 主动送入 AI：仅在点击按钮时派发，且动作携带完整选区
  tb.show(sel);
  findNode(doc.body, 'data-action', 'ai').click();
  const aiAction = actions[actions.length - 1];
  check('ai action emitted', aiAction.type === 'ai' && aiAction.selection.text === 'hello');
  check('hidden after ai', !tb.isShowing());

  // 3. 外部点击销毁 + 清空选区通知
  tb.show(sel);
  doc.fire('pointerdown', doc.body);
  check('outside click hides', !tb.isShowing() && actions[actions.length - 1].type === 'clear-selection');

  // 4. 内部点击不销毁
  tb.show(sel);
  doc.fire('pointerdown', findNode(doc.body, 'data-action', 'copy'));
  check('inside click keeps', tb.isShowing());

  // 5. 草稿保护
  findNode(doc.body, 'data-action', 'comment').click();
  check('no draft yet', !tb.hasActiveDraft());
  tb._textarea.value = '我的想法';
  check('has draft', tb.hasActiveDraft());
  doc.fire('mousedown', doc.body);
  check('draft blocks destroy', tb.isShowing() && actions[actions.length - 1].type === 'draft-save');
  findNode(doc.body, 'data-action', 'submit-comment').click();
  const last = actions[actions.length - 1];
  check('comment submitted', last.type === 'comment' && last.text === '我的想法' && !tb.isShowing());

  // 5b. 编辑已有笔记：颜色/线型即时派发 note-format，浮层驻留且草稿不丢
  tb.showCommentEditor({
    rect: { left: 320, top: 220, width: 120, height: 20 },
    comment: '旧想法', quote: '原文', color: 'blue', style: 'underline', noteId: 'note-edit-1',
  });
  check('comment editor shown', tb.isShowing());
  tb._commentBox.querySelector('[data-color="pink"]').click();
  const formatAction = actions[actions.length - 1];
  check('format action emitted',
    formatAction.type === 'note-format' && formatAction.noteId === 'note-edit-1'
      && formatAction.color === 'pink' && formatAction.styleType === 'underline');
  check('format keeps toolbar', tb.isShowing() && tb._textarea.value === '旧想法');
  tb._commentBox.querySelector('[data-action="style-marker"]').click();
  const styleAction = actions[actions.length - 1];
  check('style action emitted',
    styleAction.type === 'note-format' && styleAction.noteId === 'note-edit-1'
      && styleAction.styleType === 'marker' && styleAction.color === 'pink');
  tb._commentBox.querySelector('[data-action="submit-comment"]').click();
  const editSubmit = actions[actions.length - 1];
  check('edit submit carries noteId',
    editSubmit.type === 'comment' && editSubmit.noteId === 'note-edit-1'
      && editSubmit.color === 'pink' && editSubmit.style === 'marker');
  check('edit submit closes toolbar', !tb.isShowing());

  // 6. 双击微卡片：轻量内容、存词动作、滚动/Esc/外部点击关闭
  const cardSelection = {
    rect: { left: 300, top: 100, width: 100, height: 20 },
    text: 'hello',
    range: null,
  };
  tb.showWordCard(cardSelection, { loading: true, word: 'hello' });
  check(
    'word card shown and flips below',
    tb.isWordCardShowing()
      && doc.body.children[0].getAttribute('data-placement') === 'bottom'
      && doc.listenerCount('scroll') === 1
      && doc.listenerCount('keydown') === 1,
  );
  tb.updateWordCard({
    loading: false,
    result: {
      phonetic: '/həˈloʊ/',
      definitions: [
        { pos: 'int.', meaning: '你好' },
        { pos: 'n.', meaning: '问候' },
        { pos: 'v.', meaning: '不应展示的第三条' },
      ],
    },
  });
  const wordTitle = findNode(doc.body, 'data-word-role', 'word');
  const phonetic = findNode(doc.body, 'data-word-role', 'phonetic');
  const definitions = queryAll(doc.body, '[data-word-role="definition"]');
  check(
    'word card shows phonetic and first two meanings',
    wordTitle?.textContent === 'hello'
      && phonetic?.textContent === '/həˈloʊ/'
      && definitions.length === 2
      && findNode(definitions[0], 'data-word-role', 'meaning')?.textContent === '你好',
  );
  doc.fire('scroll', doc.body);
  check(
    'scroll closes word card and removes listeners',
    !tb.isWordCardShowing()
      && actions[actions.length - 1].type === 'word-card-dismiss'
      && actions[actions.length - 1].reason === 'scroll'
      && doc.listenerCount('scroll') === 0
      && doc.listenerCount('keydown') === 0,
  );
  tb.showWordCard(cardSelection, { loading: false, word: 'hello' });
  doc.fire('keydown', doc.body, { key: 'Escape' });
  check(
    'escape closes word card',
    !tb.isWordCardShowing()
      && actions[actions.length - 1].type === 'word-card-dismiss'
      && actions[actions.length - 1].reason === 'escape',
  );
  tb.showWordCard(cardSelection, { loading: false, word: 'hello' });
  doc.fire('pointerdown', doc.body);
  check(
    'outside click closes word card',
    !tb.isWordCardShowing()
      && actions[actions.length - 1].type === 'word-card-dismiss'
      && actions[actions.length - 1].reason === 'outside',
  );

  const iframeDoc = makeFakeDoc();
  const iframeToolbar = new SelectionToolbar({
    document: doc,
    storage,
    viewport: () => viewport,
    onAction: action => actions.push(action),
  });
  iframeToolbar.showWordCard({
    rect: { left: 300, top: 200, width: 80, height: 20 },
    text: 'hello',
    range: { startContainer: { ownerDocument: iframeDoc } },
  }, { loading: false, word: 'hello' });
  check(
    'iframe word card binds paired listeners',
    iframeDoc.listenerCount('selectionchange') === 1
      && iframeDoc.listenerCount('pointerdown') === 1
      && iframeDoc.listenerCount('mousedown') === 1
      && iframeDoc.listenerCount('keydown') === 1
      && iframeDoc.listenerCount('scroll') === 1,
  );
  iframeDoc.fire('keydown', iframeDoc.body, { key: 'Escape' });
  check(
    'iframe escape removes every bound listener',
    !iframeToolbar.isWordCardShowing()
      && iframeDoc.listenerCount('selectionchange') === 0
      && iframeDoc.listenerCount('pointerdown') === 0
      && iframeDoc.listenerCount('mousedown') === 0
      && iframeDoc.listenerCount('keydown') === 0
      && iframeDoc.listenerCount('scroll') === 0,
  );
  iframeToolbar.destroy();

  // 7. 销毁
  tb.show(sel);
  tb.destroy();
  tb.show(sel);
  check('destroy', !tb.isShowing() && doc.listenerCount('pointerdown') === 0);
  tb2.destroy();

  return results.every(Boolean);
}
