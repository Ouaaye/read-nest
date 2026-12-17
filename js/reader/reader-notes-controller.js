/**
 * @module reader/reader-notes-controller
 * @description 阅读器划线、想法与笔记域控制器。选区工具条 DOM 仍由
 * `ui/selection-toolbar.js` 管理；本模块承接菜单状态、PDF/EPUB 区间合并、
 * 想法编辑、段落高亮切片、笔记删除与落盘。
 */
import { getSelectionAbsoluteOffsets, mergeTextHighlightRanges, HIGHLIGHT_STYLES, MORANDI_COLORS } from '../ui/selection-toolbar.js';
import { liveNotes } from '../ui/bookshelf-view.js';
import { resolveTocChapterTitle } from '../core/foliate-adapter.js';

const DEFAULT_COLOR = 'yellow';
const DEFAULT_STYLE = 'marker';
const CFI_RESOLVE_TIMEOUT_MS = 3000;
const QUOTE_COLLAPSE_THRESHOLD = 100;
const COLORS = ['yellow', 'blue', 'pink', 'green', 'purple'];
const STYLES = Object.freeze(Object.keys(HIGHLIGHT_STYLES));
const DELETE_NOTE_CONFIRM_MESSAGE = '删除这条笔记？删除后无法恢复。';
const readValue = value => value && typeof value === 'object' && 'value' in value ? value.value : value;
const escapeHtml = value => String(value ?? '').replace(/&/gu, '&amp;').replace(/</gu, '&lt;')
  .replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;');
const validRange = note => Number.isSafeInteger(note?.startOffset) && Number.isSafeInteger(note?.endOffset)
  && note.startOffset >= 0 && note.endOffset > note.startOffset;
const noteIdOf = value => String(typeof value === 'object' ? value?.id ?? '' : value ?? '');
const thoughtText = note => {
  const comment = String(note?.comment ?? '').trim();
  if (comment) return comment;
  const insight = note?.aiInsight;
  return typeof insight === 'string' ? insight.trim()
    : String(insight?.content ?? insight?.text ?? insight?.answer ?? '').trim();
};
const rectsOverlap = (a = [], b = []) => a.some(r => b.some(s =>
  r.xPercent < s.xPercent + s.widthPercent && s.xPercent < r.xPercent + r.widthPercent
  && r.yPercent < s.yPercent + s.heightPercent && s.yPercent < r.yPercent + r.heightPercent));

/**
 * 双击查词白名单：仅允许纯英文词、连字符复合词与内部缩写单引号。
 * 长度限制按原始选区文本计算，非法值静默返回空串。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeLookupWord(value) {
  const text = String(value ?? '').trim();
  if (text.length < 2 || text.length > 45) return '';
  return /^[A-Za-z]+(?:[-'’][A-Za-z]+)*$/u.test(text) ? text : '';
}

/**
 * 创建阅读器划线控制器，协调选区、图层刷新与笔记持久化。
 * @param {Object} context 阅读状态、渲染器与持久化等宿主接口。
 * @returns {Object} 笔记与划线操作接口；持久化由注入的门面执行。
 */
export function createReaderNotesController(context = {}) {
  const { state, saveBookNow = async () => {}, showToast = () => {}, nextTick = fn => Promise.resolve().then(fn) } = context;
  const reactive = context.reactive || (value => value);
  const ref = context.ref || (value => ({ value }));
  const getAdapter = context.getAdapter || (() => null);
  const getToolbar = context.getToolbar || (() => null);
  const isPdfBook = context.isPdfBook || (book => book?.engineType === 'pdf');
  const scheduleSync = context.scheduleSync || (() => {});
  const openNotesPane = context.openNotesPane || (() => {});
  const sendSelectionToAi = context.sendSelectionToAi || (() => {});
  const runLookup = context.runLookup || (() => {});
  const lookupWordPreview = context.lookupWordPreview || (async () => null);
  const cancelWordPreview = context.cancelWordPreview || (() => {});
  const goToNote = context.jumpToNote || (async () => false);
  const cfiResolveTimeoutMs = Number.isFinite(context.cfiResolveTimeoutMs)
    ? Math.max(1, context.cfiResolveTimeoutMs)
    : CFI_RESOLVE_TIMEOUT_MS;
  const setTimer = typeof context.setTimeout === 'function'
    ? context.setTimeout : globalThis.setTimeout.bind(globalThis);
  const clearTimer = typeof context.clearTimeout === 'function'
    ? context.clearTimeout : globalThis.clearTimeout.bind(globalThis);
  const queueTask = typeof context.queueMicrotask === 'function'
    ? context.queueMicrotask
    : typeof globalThis.queueMicrotask === 'function'
      ? globalThis.queueMicrotask.bind(globalThis)
      : fn => Promise.resolve().then(fn);
  let activeSelection = null;
  let highlightOpSeq = 0;
  let highlightRefreshQueued = false;
  const observedHighlightAdapters = new WeakSet();
  let wordCardSeq = 0;
  let activeWordCard = null;
  // 桌面线笔记写门面：测试可注入 vaultNotes；生产从 /vault-bookshelf.mjs 懒加载。
  // 判定与段1 回灌一致——桌面桥存在才走金库，网页线保持整书 saveBookNow。
  const vaultNotes = context.vaultNotes
    && typeof context.vaultNotes.save === 'function'
    && typeof context.vaultNotes.remove === 'function'
    ? context.vaultNotes
    : null;
  const usesDesktopVault = typeof context.usesDesktopVault === 'function'
    ? context.usesDesktopVault
    : () => Boolean(vaultNotes) || typeof globalThis.readnestDesktop?.vault?.status === 'function';
  let vaultWriterPromise = null;

  /** 懒加载笔记写门面；加载失败不缓存失败态，下次重试。 */
  function loadVaultNoteWriter() {
    if (vaultNotes) return Promise.resolve(vaultNotes);
    if (!vaultWriterPromise) {
      vaultWriterPromise = import('/vault-bookshelf.mjs').then(module => ({
        save: (book, note) => module.saveVaultNote(globalThis.readnestDesktop, book, note),
        remove: (book, noteId) => module.removeVaultNote(globalThis.readnestDesktop, book, noteId),
      })).catch(error => {
        vaultWriterPromise = null;
        throw error;
      });
    }
    return vaultWriterPromise;
  }

  const selectionMenu = reactive({
    show: false, x: 0, y: 0, pIdx: 0, startOffset: 0, endOffset: 0, text: '',
    color: DEFAULT_COLOR, styleType: DEFAULT_STYLE, isWritingNote: false, noteDraft: '', editingNoteId: null, cfi: '',
  });
  const inlineEditingNoteId = ref(null);
  const inlineEditingDraft = ref('');
  const expandedQuoteNoteIds = ref(new Set());
  const noteTextarea = ref(null);
  const bookNow = () => state?.currentBook || null;
  const notesOf = (book = bookNow()) => liveNotes(book);
  const getNote = (id, book = bookNow()) => notesOf(book).find(note => note.id === noteIdOf(id)) || null;

  /** 左侧抽屉引文超过 100 字符时提供展开/收起，避免长摘录撑爆侧栏。 */
  function isLongNoteQuote(note) { return String(note?.quote ?? '').length > QUOTE_COLLAPSE_THRESHOLD; }
  function isNoteQuoteExpanded(noteOrId) {
    const id = noteIdOf(noteOrId);
    return Boolean(id) && Boolean(expandedQuoteNoteIds.value?.has?.(id));
  }
  function toggleNoteQuoteExpanded(noteOrId) {
    const id = noteIdOf(noteOrId);
    if (!id) return false;
    const next = new Set(expandedQuoteNoteIds.value || []);
    if (next.has(id)) next.delete(id); else next.add(id);
    expandedQuoteNoteIds.value = next;
    return next.has(id);
  }

  /** 为 CFI 解析挂载 3 秒熔断竞态，超时后忽略迟到结果并释放交互链路。 */
  function resolveCfiWithTimeout(view, cfi, label = '选区') {
    const operation = Promise.resolve().then(() => view.resolveCFI(cfi));
    return new Promise((resolve, reject) => {
      let settled = false;
      const timeoutSeconds = cfiResolveTimeoutMs / 1000;
      const timeoutText = Number.isInteger(timeoutSeconds) ? timeoutSeconds + ' 秒' : cfiResolveTimeoutMs + 'ms';
      const timer = setTimer(() => {
        if (settled) return;
        settled = true;
        const error = new Error('CFI ' + label + '解析超时（' + timeoutText + '），已熔断本次划线');
        error.code = 'CFI_RESOLVE_TIMEOUT';
        console.warn('[reader-notes] CFI 解析超时熔断', { cfi, label, timeoutMs: cfiResolveTimeoutMs });
        reject(error);
      }, cfiResolveTimeoutMs);
      operation.then((value) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        resolve(value);
      }, (error) => {
        if (settled) return;
        settled = true;
        clearTimer(timer);
        reject(error);
      });
    });
  }

  function hasThought(note) { return thoughtText(note).length > 0; }
  function getThoughtText(note) { return thoughtText(note); }
  function formatTimestamp(ts) {
    const date = ts instanceof Date ? ts : new Date(typeof ts === 'number' || /^\d+$/u.test(String(ts ?? '')) ? Number(ts) : ts);
    if (!date || !Number.isFinite(date.getTime())) return '';
    const pad = value => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function renderHighlightsNow() {
    const book = bookNow();
    const adapter = getAdapter();
    if (!adapter || !book) return false;
    const color = name => MORANDI_COLORS[name]?.bg || MORANDI_COLORS[DEFAULT_COLOR].bg;
    try {
      if (isPdfBook(book)) {
        adapter.renderHighlights?.(notesOf(book).flatMap(note => (note.rects || []).map(rect => ({
          ...rect, id: note.id, pageNumber: note.pageNumber, color: color(note.color),
          styleType: note.styleType || DEFAULT_STYLE, comment: note.comment, hasComment: hasThought(note),
        }))));
      } else {
        if (typeof adapter.getAnnotationChapterLabel === 'function' && typeof adapter.on === 'function'
          && !observedHighlightAdapters.has(adapter)) {
          adapter.on('highlight-sync-warning', (issues) => {
            if (getAdapter() !== adapter) return;
            const failed = issues.filter(issue => issue.reason !== 'overlay-pending');
            if (failed.length) showToast('部分划线绘制失败，请重新打开本章后查看');
            else showToast('划线图层尚未就绪，将在章节图层建立后重试');
          });
          observedHighlightAdapters.add(adapter);
        }
        const notes = notesOf(book);
        const anchored = notes.filter(note => typeof note.cfi === 'string' && note.cfi.startsWith('epubcfi('));
        if (anchored.length < notes.length) showToast('部分笔记缺少可绘制的 EPUB 定位，仍可在笔记列表查看');
        adapter.renderHighlights?.(anchored.map(note => ({
          id: note.id, cfi: note.cfi, color: color(note.color),
          styleType: note.styleType || DEFAULT_STYLE, hasComment: hasThought(note),
        })));
      }
      return true;
    } catch (error) {
      console.error('[reader-notes] 绘制高亮失败', error);
      showToast('划线绘制失败，请重新打开本章后查看');
      return false;
    }
  }

  /**
   * 生命周期兜底：仅当存在待决刷新时清空队列并同步渲染一次。
   * 幂等语义保证重复调用不再二次重绘，已排队的微任务随后空转。
   *
   * @returns {boolean} 本次是否真正消费了待决任务。
   */
  function flushHighlights() {
    if (!highlightRefreshQueued) return false;
    highlightRefreshQueued = false;
    renderHighlightsNow();
    return true;
  }

  /**
   * 请求重绘高亮：同一宏任务内的多次调用合并为一个微任务。
   *
   * @param {{immediate?: boolean}|boolean} [options] 传 true 或 { immediate: true } 时同步渲染。
   * @returns {boolean} 是否接受本次请求；合并期返回 false。
   */
  function refreshHighlights(options = {}) {
    if (options === true || options?.immediate === true) {
      highlightRefreshQueued = false;
      renderHighlightsNow();
      return true;
    }
    if (highlightRefreshQueued) return false;
    highlightRefreshQueued = true;
    queueTask(() => {
      if (!highlightRefreshQueued) return;
      highlightRefreshQueued = false;
      renderHighlightsNow();
    });
    return true;
  }

  /**
   * 笔记逐条落盘：桌面态走 notes 门面（先写新笔记再墓碑被吸收条目），
   * 网页态沿用整书 saveBookNow。桌面逐条确认，用于部分失败时恢复未提交条目。
   *
   * @param {Object} book 当前书籍。
   * @param {Array<{type: 'save'|'remove', note?: Object, noteId?: string, committed?: boolean}>} writes 逐条写计划。
   * @returns {Promise<boolean>} 本次写计划是否完整提交。
   */
  async function persistNoteWrites(book, writes = []) {
    try {
      if (usesDesktopVault()) {
        const writer = await loadVaultNoteWriter();
        for (const write of writes) {
          if (write.type === 'remove' && !write.noteId) throw new Error('要删除的笔记缺少金库笔记 ID');
          const receipt = write.type === 'remove'
            ? await writer.remove(book, write.noteId)
            : await writer.save(book, write.note);
          if (receipt === false || receipt?.ok === false) throw new Error('金库未确认笔记写入');
          write.committed = true;
        }
      } else if (await saveBookNow(book) === false) {
        throw new Error('笔记写入未完成');
      }
    } catch (error) {
      showToast(`保存失败：${error?.message || error}`);
      return false;
    }
    scheduleSync();
    return true;
  }

  function showSelection(selection) {
    activeSelection = selection || null;
    const rect = selection?.rect || {};
    let offsets = null;
    try { offsets = selection?.range ? getSelectionAbsoluteOffsets(selection.range) : null; } catch { /* noop */ }
    Object.assign(selectionMenu, {
      show: Boolean(selection), editingNoteId: null,
      x: Number(rect.x ?? rect.left ?? 0), y: Number(rect.y ?? rect.top ?? 0),
      pIdx: Number.isSafeInteger(selection?.pIdx) ? selection.pIdx : 0,
      startOffset: Number.isSafeInteger(selection?.startOffset) ? selection.startOffset : offsets?.startOffset ?? 0,
      endOffset: Number.isSafeInteger(selection?.endOffset) ? selection.endOffset : offsets?.endOffset ?? 0,
      cfi: typeof selection?.cfi === 'string' ? selection.cfi.trim() : '',
      text: String(selection?.text ?? offsets?.text ?? ''),
    });
  }

  function globalSelection() {
    const selection = globalThis.getSelection?.();
    if (!selection || selection.isCollapsed) return null;
    const range = selection.getRangeAt?.(0);
    return range ? { text: selection.toString().trim(), range, rect: range.getBoundingClientRect?.() || {} } : null;
  }

  function resetWordCardState({ cancel = true } = {}) {
    wordCardSeq += 1;
    activeWordCard = null;
    if (cancel) cancelWordPreview();
  }

  /** 宿主关闭阅读视图时主动取消未决微卡片查询并卸载浮层。 */
  function cancelWordLookup() {
    resetWordCardState();
    getToolbar()?.hideWordCard?.('reader-close');
  }

  /** 双击查词：立即呈现轻量加载态，查询完成后只更新当前卡片。 */
  async function showWordLookup(selection, word) {
    const toolbar = getToolbar();
    if (!toolbar?.showWordCard || !word) return null;
    cancelWordPreview();
    const seq = wordCardSeq + 1;
    wordCardSeq = seq;
    activeSelection = selection;
    activeWordCard = {
      seq,
      word,
      selection,
      result: null,
      error: '',
    };
    Object.assign(selectionMenu, { show: false });
    toolbar.showWordCard({ ...selection, text: word }, { word, loading: true });
    try {
      const payload = await lookupWordPreview(word, selection);
      if (seq !== wordCardSeq || activeWordCard?.seq !== seq) return null;
      if (!payload || payload.error) {
        const error = payload?.error || '查词暂不可用';
        activeWordCard.error = error;
        toolbar.updateWordCard({ word, loading: false, error });
        return null;
      }
      activeWordCard.result = payload.result || null;
      toolbar.updateWordCard({
        word,
        loading: false,
        error: '',
        result: activeWordCard.result,
      });
      return activeWordCard.result;
    } catch (error) {
      if (seq !== wordCardSeq || activeWordCard?.seq !== seq) return null;
      const message = error?.message || '查词暂时失败';
      activeWordCard.error = message;
      toolbar.updateWordCard({ word, loading: false, error: message });
      return null;
    }
  }

  function handleTextSelection(selection = globalSelection()) {
    const text = String(selection?.text ?? '').trim();
    if (!text) return null;
    highlightOpSeq += 1;
    if (selection?.isDoubleClick) {
      const word = normalizeLookupWord(text);
      if (!word) {
        resetWordCardState();
        Object.assign(selectionMenu, { show: false });
        getToolbar()?.hide?.();
        return null;
      }
      void showWordLookup(selection, word);
      return selection;
    }
    resetWordCardState();
    showSelection(selection);
    getToolbar()?.show?.(selection);
    return selection;
  }

  function handleContextMenuSelection(selection) { return handleTextSelection(selection || globalSelection()); }

  async function copySelectedText() {
    const text = String(activeSelection?.text || globalThis.getSelection?.()?.toString() || '');
    if (!text.trim()) return false;
    try { await globalThis.navigator?.clipboard?.writeText?.(text); showToast('已复制'); return true; }
    catch { showToast('复制失败，请手动复制'); return false; }
  }

  /** 创建新划线，或将重叠旧划线合并为单条有效笔记。 */
  async function upsertHighlightOrNote(params = {}) {
    const book = params.book || bookNow();
    const selection = params.selection || {};
    const engine = params.adapter || getAdapter();
    const comment = String(params.comment ?? '');
    const toolbarCfi = selection === activeSelection ? selectionMenu.cfi : '';
    const lockingCfi = String(params.cfi || selection.cfi || toolbarCfi || '').trim();
    if (!book || !String(selection.text || '').trim()) return null;
    const operationSeq = ++highlightOpSeq;
    const now = Date.now();
    const pdf = Boolean(params.pdf ?? isPdfBook(book));
    const location = engine?.getCurrentLocation?.() || {};
    const note = {
      id: `n_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      chapterIndex: pdf ? Math.max(0, Number(selection.pageNumber || 1) - 1) : Math.max(0, Number(location.index || 0)),
      chapterTitle: pdf ? `第 ${selection.pageNumber || 1} 页` : String(location.title || ''),
      pIdx: Number.isSafeInteger(selection.pIdx) ? selection.pIdx : 0,
      startOffset: Number.isSafeInteger(selection.startOffset) ? selection.startOffset : 0,
      endOffset: Number.isSafeInteger(selection.endOffset) ? selection.endOffset : String(selection.text).length,
      quote: String(selection.text).trim(), styleType: params.style || DEFAULT_STYLE,
      color: params.color || DEFAULT_COLOR, comment, createdAt: now, updatedAt: now,
    };
    if (lockingCfi) note.cfi = lockingCfi;
    try {
      let notesBefore = book.notes || [];
      // 本次操作中被吸收/墓碑化的旧条目；桌面态需要把它们逐条写成金库墓碑。
      const removedNotes = [];
      if (pdf) {
        note.pageNumber = selection.pageNumber;
        note.rects = selection.rawData?.rects?.length ? selection.rawData.rects : [selection.rawData?.normalized].filter(Boolean);
        const replaced = notesOf(book).filter(old => old.pageNumber === note.pageNumber && rectsOverlap(old.rects || [], note.rects));
        note.comment = [...new Set([comment, ...replaced.map(old => old.comment)].map(v => String(v || '').trim()).filter(Boolean))].join('\n\n');
        const replacedIds = new Set(replaced.map(old => old.id));
        removedNotes.push(...replaced);
        book.notes = notesBefore.map(old => replacedIds.has(old?.id)
          ? { ...old, isDeleted: true, updatedAt: now } : old);
        book.notes.push(note);
      } else if (lockingCfi) {
        const view = engine?._view;
        if (!view || typeof view.resolveCFI !== 'function' || !selection.range) {
          throw new Error('选区缺少 EPUB 定位信息');
        }
        const target = await resolveCfiWithTimeout(view, lockingCfi, '选区');
        const offsets = getSelectionAbsoluteOffsets(selection.range.cloneRange());
        if (!offsets || offsets.endOffset <= offsets.startOffset) throw new Error('无法计算章节字符坐标');
        const doc = offsets.root.ownerDocument;
        // 桌面书架投影不带 notes：先补空数组再快照，避免把「缺字段」误判成并发改动。
        book.notes ||= [];
        const snapshot = book.notes.slice();
        const versionOf = old => Number(old.updatedAt) || 0;
        const snapshotVersions = new Map(snapshot.filter(Boolean).map(old => [old.id, versionOf(old)]));
        let annotationLabel = '';
        try {
          annotationLabel = (await engine.getAnnotationChapterLabel?.(lockingCfi)) || '';
        } catch {
          console.warn('[reader-notes] 注解章名读取失败，使用目录或章号回退');
        }
        const chapterTitle = annotationLabel === '定位未知' ? '' : annotationLabel;
        Object.assign(note, {
          chapterIndex: target.index,
          chapterTitle: chapterTitle || resolveTocChapterTitle(book, target.index)
            || resolveTocChapterTitle(view.book, target.index),
          cfi: lockingCfi, startOffset: offsets.startOffset,
          endOffset: offsets.endOffset, quote: offsets.text, paragraphText: offsets.paragraphText,
          coordinateSpace: offsets.coordinateSpace,
        });
        const normalized = await normalizeOldHighlightsForMerge(snapshot, {
          target, offsets, doc,
          resolveCfi: (cfi, label) => resolveCfiWithTimeout(view, cfi, label),
        });
        if (state?.currentBook !== book || getAdapter() !== engine) {
          showToast('已切换书籍，本次划线未保存，请重新划线');
          return null;
        }
        // 冲突只认「本次会被吸收/墓碑化的旧条目」在窗口期被他人改动；
        // 数组身份与无关条目的变化不再拦截，新划线按 note id 重放到 await 后的实时数组。
        const normalizedById = new Map(normalized.filter(Boolean).map(old => [old.id, old]));
        const live = Array.isArray(book.notes) ? book.notes : [];
        const replayBase = live.map((old) => {
          if (!old || snapshotVersions.get(old.id) !== versionOf(old)) return old;
          return normalizedById.get(old.id) || old;
        });
        const result = mergeTextHighlightRanges(replayBase, note);
        const changedInWindow = result.absorbedNotes.some((old) => {
          return snapshotVersions.has(old.id) && snapshotVersions.get(old.id) !== versionOf(old);
        });
        if (changedInWindow) throw new Error('笔记已更新，请重新执行划线');
        const merged = result.mergedNote;
        if (result.absorbedNotes.length) {
          const unionRange = doc.createRange();
          const walker = doc.createTreeWalker(offsets.root, 4);
          let total = 0; let textNode; let startSet = false; let endSet = false;
          while ((textNode = walker.nextNode())) {
            const next = total + textNode.data.length;
            if (!startSet && merged.startOffset < next) { unionRange.setStart(textNode, merged.startOffset - total); startSet = true; }
            if (startSet && merged.endOffset <= next) { unionRange.setEnd(textNode, merged.endOffset - total); endSet = true; break; }
            total = next;
          }
          if (!startSet || !endSet) throw new Error('合并范围无法映射回正文');
          const mergedCfi = view.getCFI(target.index, unionRange);
          if (typeof mergedCfi !== 'string' || !mergedCfi.trim()) throw new Error('无法生成合并划线的 EPUB 定位');
          merged.cfi = mergedCfi;
        }
        notesBefore = live;
        book.notes = result.mergedNotes;
        removedNotes.push(...result.absorbedNotes);
      } else if (validRange(note)) {
        const paragraphText = String(selection.paragraphText ?? '');
        note.chapterIndex = Math.max(0, Number(selection.chapterIndex ?? location.index ?? 0));
        note.quote = paragraphText ? paragraphText.slice(note.startOffset, note.endOffset) : note.quote;
        note.paragraphText = paragraphText;
        note.coordinateSpace = selection.coordinateSpace || 'chapter-text-v1';
        const result = mergeTextHighlightRanges(book.notes || [], note);
        book.notes = result.mergedNotes;
        removedNotes.push(...result.absorbedNotes);
      } else throw new Error('选区缺少可持久化的定位信息');

      book.updatedAt = now;
      const saved = notesOf(book).find(item => item.id === note.id) || book.notes.find(item => item.id === note.id) || note;
      saved.createdAt = Number.isFinite(Number(saved.createdAt)) ? Number(saved.createdAt) : now;
      saved.updatedAt = now;
      if (lockingCfi && !String(saved.cfi || '').trim()) saved.cfi = lockingCfi;
      refreshHighlights();
      // 先写合并后的新笔记，再把被吸收旧条目写成墓碑；中途失败时宁留旧墓碑也不丢新划线。
      const save = { type: 'save', note: saved };
      const writes = [save];
      const removals = new Map();
      for (const removed of removedNotes) {
        if (typeof removed?.vaultNoteId === 'string' && removed.vaultNoteId) {
          const remove = { type: 'remove', noteId: removed.vaultNoteId };
          writes.push(remove);
          removals.set(removed.id, remove);
        }
      }
      const optimisticNotes = book.notes;
      if (!await persistNoteWrites(book, writes)) {
        const optimisticById = new Map(optimisticNotes.filter(Boolean).map(item => [item.id, item]));
        const removedIds = new Set(removedNotes.map(item => item.id));
        const restore = new Map(notesBefore.filter(item => removedIds.has(item?.id) && !removals.get(item.id)?.committed)
          .map(item => [item.id, item]));
        book.notes = book.notes.map(item => {
          if (!item || optimisticById.get(item.id) !== item) return item;
          if (item.id === saved.id && !save.committed) return null;
          return restore.get(item.id) || item;
        }).filter(item => item !== null);
        refreshHighlights();
        return null;
      }
      return saved;
    } catch (error) {
      if (error?.code === 'CFI_RESOLVE_TIMEOUT') console.warn('[reader-notes] 划线已安全熔断', error);
      else console.error('[reader-notes] 划线合并失败', error);
      if (operationSeq === highlightOpSeq) {
        Object.assign(selectionMenu, { show: false, isWritingNote: false });
        getToolbar()?.hide?.();
        activeSelection = null;
        showToast(error?.message || '划线保存失败，请重新选择文字');
      }
      return null;
    }
  }

  /** 归一化原位更新字段：仅接受合法颜色 / 线型，comment 缺省不参与改写。 */
  function normalizeNotePatch(patch = {}) {
    const next = {};
    if (COLORS.includes(patch.color)) next.color = patch.color;
    const styleType = patch.styleType ?? patch.style;
    if (STYLES.includes(styleType)) next.styleType = styleType;
    if (patch.comment !== undefined) next.comment = String(patch.comment ?? '');
    return next;
  }

  /** 更新活跃笔记，写入失败时恢复本次替换的条目。 */
  async function saveNotePatch(noteOrId, patch = {}) {
    const book = bookNow(); const id = noteIdOf(noteOrId);
    const fields = normalizeNotePatch(patch);
    if (!book || !id || !Object.keys(fields).length) return null;
    const index = (book.notes || []).findIndex(note => note.id === id && !note.isDeleted);
    if (index < 0) return null;
    const previous = book.notes[index];
    const now = Date.now();
    book.notes[index] = { ...previous, ...fields, updatedAt: now };
    const updated = book.notes[index];
    book.updatedAt = now;
    refreshHighlights({ immediate: true });
    if (!await persistNoteWrites(book, [{ type: 'save', note: updated }])) {
      const currentIndex = book.notes.indexOf(updated);
      if (currentIndex !== -1) book.notes[currentIndex] = previous;
      refreshHighlights({ immediate: true });
      return null;
    }
    return updated;
  }

  function saveNoteComment(noteId, text) { return saveNotePatch(noteId, { comment: String(text ?? '') }); }

  /** 已有划线改色 / 改线型：不新建笔记，也不受选区非空守卫拦截。 */
  function updateNoteFormat(noteOrId, patch = {}) {
    return saveNotePatch(noteIdOf(noteOrId), { color: patch.color, styleType: patch.styleType ?? patch.style });
  }

  async function deleteNote(noteOrId) {
    const book = bookNow(); const id = noteIdOf(noteOrId);
    if (!book || !id) return false;
    const index = (book.notes || []).findIndex(note => note.id === id && !note.isDeleted);
    if (index < 0) return false;
    const previous = book.notes[index];
    const now = Date.now();
    book.notes[index] = { ...previous, isDeleted: true, updatedAt: now };
    const tombstone = book.notes[index];
    book.updatedAt = now;
    refreshHighlights();
    if (!await persistNoteWrites(book, [{ type: 'remove', noteId: previous.vaultNoteId }])) {
      const currentIndex = book.notes.indexOf(tombstone);
      if (currentIndex !== -1) book.notes[currentIndex] = previous;
      refreshHighlights();
      return false;
    }
    getToolbar()?.hide?.();
    return true;
  }

  /**
   * 笔记删除确认门：优先使用宿主注入的 confirm，其次回退原生 confirm；
   * 缺失、取消、非严格 true 或抛错一律 fail closed，不进入删除执行函数。
   * @returns {Promise<boolean>} 仅在用户明确确认时返回 true。
   */
  async function confirmNoteDeletion() {
    const confirmFn = typeof context.confirm === 'function'
      ? context.confirm
      : typeof globalThis.confirm === 'function' ? globalThis.confirm.bind(globalThis) : null;
    if (!confirmFn) return false;
    try {
      return (await confirmFn(DELETE_NOTE_CONFIRM_MESSAGE)) === true;
    } catch {
      return false;
    }
  }

  /**
   * 笔记面板删除入口：先过确认门，确认后才转交既有 deleteNote 执行；
   * 删除执行函数本体与金库写入路径保持零改动。
   * @param {Object|string} noteOrId 待删除笔记对象或 id。
   * @returns {Promise<boolean>} 确认并完成删除返回 true，取消或失败返回 false。
   */
  async function requestDeleteNote(noteOrId) {
    if (!(await confirmNoteDeletion())) return false;
    return deleteNote(noteOrId);
  }

  async function applyHighlight(styleType = DEFAULT_STYLE, options = {}) {
    // 已有笔记：选区分支让位于显式 noteId 原位更新，避免折叠选区被“文本为空”拦下。
    // 仅认工具栏回传的 selection.noteId，杜绝旧编辑态残留误改上一条笔记。
    const selection = options.selection || activeSelection;
    const noteId = selection?.noteId || null;
    if (noteId) {
      const updated = await updateNoteFormat(noteId, {
        color: options.color || selectionMenu.color,
        styleType: typeof styleType === 'string' ? styleType : options.style,
      });
      if (updated) Object.assign(selectionMenu, { color: updated.color, styleType: updated.styleType });
      return updated;
    }
    const result = await upsertHighlightOrNote({
      selection, cfi: options.cfi || selection?.cfi || selectionMenu.cfi,
      color: options.color || selectionMenu.color || DEFAULT_COLOR,
      style: typeof styleType === 'string' ? styleType : options.style || DEFAULT_STYLE, comment: options.comment || '',
    });
    if (result) { selectionMenu.show = false; getToolbar()?.hide?.(); }
    return result;
  }

  function openFloatingNoteEditor(note, rect, draft = note?.comment) {
    const toolbar = getToolbar();
    if (!toolbar || !note) return false;
    const fallback = typeof window !== 'undefined'
      ? { left: (window.innerWidth - 420) / 2, top: (window.innerHeight - 200) / 2, width: 420, height: 200 }
      : { left: 200, top: 120, width: 420, height: 200 };
    const position = rect && (rect.width || rect.height) ? rect : fallback;
    Object.assign(selectionMenu, {
      show: true, isWritingNote: true, editingNoteId: note.id, noteDraft: String(draft || ''),
      color: note.color || DEFAULT_COLOR, styleType: note.styleType || DEFAULT_STYLE, cfi: String(note.cfi || ''),
    });
    toolbar.showCommentEditor?.({ rect: position, comment: draft || '', quote: note.quote || '',
      color: note.color || DEFAULT_COLOR, style: note.styleType || DEFAULT_STYLE, noteId: note.id });
    return true;
  }

  async function confirmSaveFloatingNote(text = selectionMenu.noteDraft) {
    const notice = String(text ?? '').trim();
    const updated = selectionMenu.editingNoteId
      ? await saveNotePatch(selectionMenu.editingNoteId, {
        comment: notice, color: selectionMenu.color || DEFAULT_COLOR, styleType: selectionMenu.styleType || DEFAULT_STYLE,
      })
      : await upsertHighlightOrNote({ selection: activeSelection, cfi: activeSelection?.cfi || selectionMenu.cfi, color: selectionMenu.color || DEFAULT_COLOR,
        style: selectionMenu.styleType || DEFAULT_STYLE, comment: notice });
    if (!updated) return null;
    Object.assign(selectionMenu, { show: false, isWritingNote: false, editingNoteId: null, noteDraft: '' });
    getToolbar()?.hide?.();
    return updated;
  }

  async function removeCurrentEditingHighlight() {
    const id = selectionMenu.editingNoteId;
    if (!id) return false;
    const result = await deleteNote(id);
    if (result) Object.assign(selectionMenu, { show: false, isWritingNote: false, editingNoteId: null, noteDraft: '' });
    return result;
  }

  function handleHighlightClick(eventOrPayload, pIdx) {
    const payload = eventOrPayload?.detail && typeof eventOrPayload.detail === 'object' ? eventOrPayload.detail : eventOrPayload;
    const note = getNote(payload?.noteId || (payload?.cfi ? notesOf().find(n => n.cfi === payload.cfi)?.id : null)
      || (Number.isSafeInteger(pIdx) ? payload?.[pIdx]?.id : null));
    return note ? openFloatingNoteEditor(note, payload?.rect) : false;
  }

  function startInlineNoteEdit(note) {
    if (!note?.id) return false;
    inlineEditingNoteId.value = note.id; inlineEditingDraft.value = getThoughtText(note);
    nextTick(() => noteTextarea.value?.focus?.()); return true;
  }

  async function saveInlineNoteEdit(note) {
    const id = note?.id || inlineEditingNoteId.value;
    if (!id) return null;
    const updated = await saveNoteComment(id, inlineEditingDraft.value);
    if (updated) { inlineEditingNoteId.value = null; inlineEditingDraft.value = ''; }
    return updated;
  }

  function renderParagraphWithHighlights(paraText, pIdx) {
    const text = String(paraText ?? ''); if (!text) return '';
    const chapter = readValue(context.currentChapterObj);
    const chapterIndex = Number(chapter?.index ?? chapter?.chapterIndex ?? state?.currentBook?.currentChapter ?? 0);
    const notes = notesOf().filter(n => Number(n.pIdx ?? 0) === Number(pIdx) && validRange(n)
      && (!Number.isFinite(chapterIndex) || n.chapterIndex == null || Number(n.chapterIndex) === chapterIndex))
      .sort((a, b) => a.startOffset - b.startOffset);
    let html = ''; let cursor = 0;
    for (const note of notes) {
      const start = Math.max(cursor, Math.min(text.length, note.startOffset));
      const end = Math.max(start, Math.min(text.length, note.endOffset));
      if (end <= cursor) continue;
      const tone = COLORS.includes(note.color) ? note.color : DEFAULT_COLOR;
      const title = escapeHtml(getThoughtText(note) || note.quote || '');
      html += escapeHtml(text.slice(cursor, start));
      html += `<span class="wr-hl-${tone}" data-note-id="${escapeHtml(note.id)}" title="${title}">${escapeHtml(text.slice(start, end))}</span>`;
      cursor = end;
    }
    return html + escapeHtml(text.slice(cursor));
  }

  async function jumpToNote(note) {
    const book = bookNow(); const engine = getAdapter();
    if (!engine || !book || !note) return false;
    getToolbar()?.hide?.();
    let jumped = false;
    try {
      jumped = Boolean(await goToNote(note));
    } catch (error) {
      console.warn('[reader-notes] 笔记跳转委托失败，尝试引擎兜底', error);
    }
    // L1/L2 引擎兜底：委托层未命中时先取 CFI，再退章节索引；PDF 页码分支仍由生命周期层负责。
    if (!jumped && !isPdfBook(book) && typeof engine.goTo === 'function') {
      const cfi = typeof note.cfi === 'string' && /^epubcfi\(/u.test(note.cfi.trim()) ? note.cfi.trim() : '';
      try {
        if (cfi) jumped = await engine.goTo(cfi) !== false;
        else if (Number.isSafeInteger(note.chapterIndex) && note.chapterIndex >= 0) {
          jumped = await engine.goTo(note.chapterIndex) !== false;
        }
      } catch (error) {
        console.warn('[reader-notes] 笔记引擎兜底跳转失败', error);
      }
    }
    if (!jumped) { showToast(isPdfBook(book) ? '该 PDF 笔记缺少有效页码定位' : '该笔记缺少定位信息（来自其他设备？）'); return false; }
    if (getAdapter() !== engine || bookNow() !== book) return false;
    refreshHighlights(); return true;
  }

  function editNoteComment(note) {
    const book = bookNow();
    if (!book || !note || note.isDeleted) return;
    getToolbar()?.hide?.();
    state.readerComment = { open: true, bookId: book.id, noteId: note.id, draft: String(note.comment || '') };
    nextTick(() => {
      // Node/裸环境无 DOM 宿主：延迟回调安全早退，避免 ReferenceError 杀死测试总线进程
      if (typeof document === 'undefined') return;
      document.getElementById('reader-comment-input')?.focus();
    });
  }

  function closeReaderComment() {
    if (!state.readerComment) return;
    state.readerComment.open = false;
    nextTick(() => {
      // Node/裸环境无 DOM 宿主：延迟回调安全早退，避免 ReferenceError 杀死测试总线进程
      if (typeof document === 'undefined') return;
      document.getElementById(`reader-note-${state.readerComment.noteId}`)?.querySelector('button')?.focus({ preventScroll: true });
    });
  }

  function trapReaderCommentFocus(event) {
    const nodes = Array.from(event.currentTarget?.querySelectorAll('button, textarea') || []);
    const first = nodes[0]; const last = nodes[nodes.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
  }

  /**
   * D-14：保存批注想法。
   *
   * 形参契约与封板模板保持实参一致：
   *   - 按钮点击：`saveReaderComment()`
   *   - Ctrl/Cmd+Enter：`saveReaderComment($event)`（事件落在首参）
   *   - 程序化调用：`saveReaderComment(noteId, event)`
   * 两种形态都要能识别事件对象并阻断冒泡；业务真源仍是 state.readerComment。
   *
   * @param {string|Event|null} [noteId] 笔记 ID 或模板透传的事件对象。
   * @param {Event|null} [event] 键盘/指针事件。
   * @returns {Promise<void>}
   */
  async function saveReaderComment(noteId = null, event = null) {
    const domEvent = (event && typeof event === 'object')
      ? event
      : (noteId && typeof noteId === 'object' && typeof noteId.stopPropagation === 'function' ? noteId : null);
    if (domEvent && typeof domEvent.stopPropagation === 'function') {
      domEvent.stopPropagation();
    }
    const editor = state.readerComment; const book = bookNow();
    if (!book || book.id !== editor.bookId) return closeReaderComment();
    if (!getNote(editor.noteId, book)) return closeReaderComment();
    const updated = await saveNoteComment(editor.noteId, String(editor.draft || '').trim());
    if (updated && state.readerComment === editor) closeReaderComment();
  }

  async function handleToolbarAction(action) {
    switch (action?.type) {
      case 'highlight': {
        const selection = action.selection || activeSelection;
        await applyHighlight(action.style || DEFAULT_STYLE, {
          selection, cfi: selection?.cfi || selectionMenu.cfi, color: action.color,
        });
        break;
      }
      case 'note-format':
        await updateNoteFormat(action.noteId || action.selection?.noteId, { color: action.color, styleType: action.styleType });
        break;
      case 'comment': {
        const selection = action.selection || activeSelection;
        const noteId = action.noteId || selection?.noteId;
        if (noteId) {
          const book = bookNow();
          const draft = action.comment ?? action.text;
          // 双读兼容：comment/styleType 为新契约字段，text/style 保留旧调用方。
          const updated = await saveNotePatch(noteId, {
            comment: draft,
            color: action.color,
            styleType: action.styleType ?? action.style,
          });
          if (updated) showToast('想法已更新');
          else if (bookNow() === book) openFloatingNoteEditor(getNote(noteId, book), selection?.rect, draft);
        }
        else {
          const note = await upsertHighlightOrNote({
            selection, cfi: selection?.cfi || selectionMenu.cfi, color: action.color,
            style: action.style, comment: action.comment ?? action.text,
          });
          if (note) openNotesPane();
        }
        break;
      }
      case 'delete-note': if (action.selection?.noteId && await deleteNote(action.selection.noteId)) showToast('划线已删除'); break;
      case 'ai': sendSelectionToAi(action.selection?.text, action.selection); break;
      case 'dictionary': if (action.selection?.text) runLookup(action.selection.text, action.selection); break;
      case 'copy': showToast(action.copied ? '已复制' : '复制失败，请手动复制'); break;
      case 'word-card-dismiss': resetWordCardState(); selectionMenu.show = false; break;
      case 'draft-save': showToast('想法草稿已保留，请先提交或清空后再操作'); break;
      case 'clear-selection':
        resetWordCardState();
        selectionMenu.show = false;
        try { globalThis.getSelection()?.removeAllRanges(); } catch { /* noop */ }
        break;
      default: break;
    }
  }

  return {
    selectionMenu, inlineEditingNoteId, inlineEditingDraft, noteTextarea, handleTextSelection,
    handleContextMenuSelection, copySelectedText, applyHighlight, updateNoteFormat, openFloatingNoteEditor,
    confirmSaveFloatingNote, removeCurrentEditingHighlight, handleHighlightClick, startInlineNoteEdit,
    saveInlineNoteEdit, hasThought, getThoughtText, formatTimestamp, upsertHighlightOrNote, requestDeleteNote, deleteNote,
    isLongNoteQuote, isNoteQuoteExpanded, toggleNoteQuoteExpanded,
    renderParagraphWithHighlights, refreshHighlights, flushHighlights, jumpToNote, editNoteComment, closeReaderComment,
    saveNotePatch,
    trapReaderCommentFocus, saveReaderComment, handleToolbarAction,
    cancelWordLookup,
  };
}

/**
 * C-11：旧划线合并前的逐条坐标重写与安全熔断。
 * 单条 CFI 解析 / 坐标换算失败由局部 try/catch 严格隔离：输出告警并保留
 * 原始记录后继续处理下一条，绝不因一条坏死 CFI 或空选区击穿整本书籍
 * 全部笔记的加载与合并流程。
 *
 * @param {Array<object>} snapshot 合并前的书籍笔记快照。
 * @param {object} context 解析上下文。
 * @param {{index:number}} context.target 新划线所在章节定位。
 * @param {{root:object, coordinateSpace?:string}} context.offsets 新划线章节字符坐标。
 * @param {(cfi:string, label?:string)=>Promise<{index:number, anchor:(doc:object)=>object}>} context.resolveCfi 带熔断的 CFI 解析器。
 * @param {(range:object)=>object|null} [context.computeOffsets] 选区坐标换算器，缺省 getSelectionAbsoluteOffsets。
 * @param {object} [context.doc] anchor 换算所需文档对象，缺省取 offsets.root.ownerDocument。
 * @returns {Promise<Array<object>>} 与快照等长的归一化数组。
 */
export async function normalizeOldHighlightsForMerge(snapshot, context = {}) {
  const {
    target,
    offsets,
    resolveCfi,
    computeOffsets = getSelectionAbsoluteOffsets,
    doc = offsets?.root?.ownerDocument,
  } = context;
  const normalized = [];
  for (const old of Array.isArray(snapshot) ? snapshot : []) {
    if (!old || old.isDeleted || !old.cfi) { normalized.push(old); continue; }
    try {
      const oldTarget = await resolveCfi(old.cfi, '旧划线');
      if (!oldTarget || oldTarget.index !== target.index) { normalized.push(old); continue; }
      const oldOffsets = computeOffsets(oldTarget.anchor(doc));
      if (!oldOffsets || oldOffsets.root !== offsets.root) throw new Error('旧划线定位失败，请重新打开本章后再试');
      normalized.push({ ...old, chapterIndex: target.index, pIdx: 0, startOffset: oldOffsets.startOffset,
        endOffset: oldOffsets.endOffset, quote: oldOffsets.text, coordinateSpace: offsets.coordinateSpace });
    } catch (error) {
      console.warn('[notes] 跳过坏死划线定位', old.id, error);
      normalized.push(old);
    }
  }
  return normalized;
}

/** 纯内存自测：区间合并、想法提取与墓碑删除。 */
export async function __testReaderNotesControllerSuite() {
  const saves = [];
  const book = { id: 'bk_notes_test', updatedAt: 0, notes: [], currentChapter: 0 };
  const controller = createReaderNotesController({
    state: { currentBook: book, readerComment: { open: false } },
    saveBookNow: async snapshot => { saves.push(snapshot); }, isPdfBook: () => false, getAdapter: () => null,
  });
  const paragraphText = '0123456789ABCDEFGHIJKLMNOPQRST';
  const first = await controller.upsertHighlightOrNote({
    selection: { text: 'ABCDEFGHIJ', chapterIndex: 0, pIdx: 0, startOffset: 10, endOffset: 20, paragraphText },
    color: 'yellow', style: 'marker', comment: '甲',
  });
  const second = await controller.upsertHighlightOrNote({
    selection: { text: 'FGHIJKLMNO', chapterIndex: 0, pIdx: 0, startOffset: 15, endOffset: 25, paragraphText },
    color: 'blue', style: 'underline', comment: '乙',
  });
  const checks = [
    Boolean(first && Number.isSafeInteger(first.createdAt) && Number.isSafeInteger(first.updatedAt)),
    Boolean(second && second.startOffset === 10 && second.endOffset === 25),
    String(second?.comment || '').includes('甲') && String(second?.comment || '').includes('乙'),
    liveNotes(book).length === 1 && saves.length === 2,
    controller.getThoughtText({ comment: '想法甲' }) === '想法甲',
    controller.getThoughtText({ aiInsight: { content: 'AI 想法' } }) === 'AI 想法',
    controller.hasThought({ comment: 'x' }) && controller.hasThought({ aiInsight: 'y' }) && !controller.hasThought({}),
  ];
  checks.push(
    normalizeLookupWord('hello') === 'hello',
    normalizeLookupWord("don't") === "don't",
    normalizeLookupWord('mother-in-law') === 'mother-in-law',
    normalizeLookupWord('two words') === '',
    normalizeLookupWord('你好') === '',
    normalizeLookupWord('123') === '',
    normalizeLookupWord('a') === '',
    normalizeLookupWord(`${'a'.repeat(46)}`) === '',
    normalizeLookupWord('Hello!') === '',
  );

  // 桌面线写路径：新建/改想法/删除逐条走 notes 门面，内存同步墓碑，IndexedDB 零写入。
  const vaultWrites = [];
  const desktopBook = {
    id: 'bk_notes_desktop', recordId: 'bk_st_desktop:epub:' + 'a'.repeat(64),
    versionId: 'a'.repeat(64) + ':epub', updatedAt: 0, notes: [], currentChapter: 0,
  };
  let desktopSaves = 0;
  const desktopController = createReaderNotesController({
    state: { currentBook: desktopBook, readerComment: { open: false } },
    saveBookNow: async () => { desktopSaves += 1; },
    usesDesktopVault: () => true,
    vaultNotes: {
      save: async (_book, note) => {
        vaultWrites.push({ type: 'save', id: note.id, vaultNoteId: note.vaultNoteId,
          quote: note.quote, comment: note.comment });
        note.vaultNoteId = note.vaultNoteId || `nt_desktop_${vaultWrites.length}`;
        return { noteId: note.vaultNoteId, created: true, isDeleted: false };
      },
      remove: async (_book, noteId) => {
        vaultWrites.push({ type: 'remove', id: noteId });
        return { noteId, isDeleted: true };
      },
    },
    isPdfBook: () => false, getAdapter: () => null,
  });
  const desktopFirst = await desktopController.upsertHighlightOrNote({
    selection: {
      text: '桌面划线', chapterIndex: 0, pIdx: 0, startOffset: 0, endOffset: 4,
      paragraphText: '桌面划线测试',
    },
    color: 'green', style: 'marker', comment: '桌面想法',
  });
  checks.push(
    Boolean(desktopFirst && desktopFirst.vaultNoteId === 'nt_desktop_1'),
    vaultWrites.length === 1 && vaultWrites[0].type === 'save'
      && vaultWrites[0].quote === '桌面划线' && vaultWrites[0].comment === '桌面想法'
      && vaultWrites[0].vaultNoteId === undefined,
    desktopSaves === 0,
  );
  await desktopController.saveNotePatch(desktopFirst, { comment: '改后想法' });
  checks.push(
    vaultWrites.length === 2 && vaultWrites[1].type === 'save'
      && vaultWrites[1].id === desktopFirst.id && vaultWrites[1].vaultNoteId === 'nt_desktop_1'
      && desktopBook.notes.find(note => note.id === desktopFirst.id)?.comment === '改后想法'
      && desktopSaves === 0,
  );
  const desktopDeleted = await desktopController.deleteNote(desktopFirst);
  checks.push(
    desktopDeleted === true,
    desktopBook.notes.some(note => note.id === desktopFirst.id && note.isDeleted === true),
    vaultWrites.at(-1)?.type === 'remove' && vaultWrites.at(-1)?.id === 'nt_desktop_1',
    desktopSaves === 0,
  );

  const highlightRenders = [];
  const queuedMicrotasks = [];
  const highlightBook = {
    id: 'bk_microtask', updatedAt: 1, notes: [{
      id: 'note-a', cfi: 'epubcfi(/6/2)', color: 'yellow', styleType: 'marker', updatedAt: 1,
    }],
  };
  const highlightAdapter = { renderHighlights: payload => highlightRenders.push(payload) };
  const highlightController = createReaderNotesController({
    state: { currentBook: highlightBook, readerComment: { open: false } },
    getAdapter: () => highlightAdapter,
    isPdfBook: () => false,
    queueMicrotask: fn => queuedMicrotasks.push(fn),
  });
  for (let index = 0; index < 5; index += 1) highlightController.refreshHighlights();
  checks.push(highlightRenders.length === 0 && queuedMicrotasks.length === 1);
  queuedMicrotasks.shift()();
  checks.push(highlightRenders.length === 1 && highlightRenders[0].length === 1);
  highlightController.refreshHighlights();
  highlightController.refreshHighlights();
  const flushedPending = highlightController.flushHighlights();
  checks.push(flushedPending === true && highlightRenders.length === 2);
  while (queuedMicrotasks.length) queuedMicrotasks.shift()();
  checks.push(highlightRenders.length === 2);
  highlightController.refreshHighlights();
  highlightController.refreshHighlights({ immediate: true });
  while (queuedMicrotasks.length) queuedMicrotasks.shift()();
  checks.push(highlightRenders.length === 3);

  let cardShown = null;
  let regularShown = 0;
  const cardUpdates = [];
  let lookupCalls = 0;
  let cancelCalls = 0;
  const cardToolbar = {
    show() { regularShown += 1; },
    showWordCard(selection, initialState) { cardShown = { selection, initialState }; },
    updateWordCard(next) { cardUpdates.push(next); },
    hideWordCard() {},
  };
  const cardController = createReaderNotesController({
    state: { currentBook: book, readerComment: { open: false } },
    getToolbar: () => cardToolbar,
    lookupWordPreview: async () => {
      lookupCalls += 1;
      return { result: { phonetic: '/həˈloʊ/', definitions: [{ pos: 'int.', meaning: '你好' }] } };
    },
    cancelWordPreview: () => { cancelCalls += 1; },
  });
  const wordSelection = {
    text: 'hello', isDoubleClick: true,
    rect: { left: 20, top: 80, width: 50, height: 20 },
    paragraphText: 'She said hello to the room. Next sentence.',
  };
  const accepted = cardController.handleTextSelection(wordSelection);
  await Promise.resolve();
  await Promise.resolve();
  checks.push(
    accepted === wordSelection
      && cardShown?.initialState?.word === 'hello'
      && lookupCalls === 1
      && cardUpdates.some(update => update.result?.phonetic === '/həˈloʊ/'),
  );

  const ignored = cardController.handleTextSelection({
    text: 'two words', isDoubleClick: true,
    rect: { left: 20, top: 80, width: 80, height: 20 },
  });
  checks.push(ignored === null && regularShown === 0 && lookupCalls === 1);
  const normalSelection = { text: 'two words', rect: { left: 20, top: 80, width: 80, height: 20 } };
  cardController.handleTextSelection(normalSelection);
  checks.push(regularShown === 1 && cancelCalls > 0);
  cardController.cancelWordLookup();
  const targetId = liveNotes(book)[0]?.id;
  const beforeDelete = saves.length;
  const deleted = await controller.deleteNote(targetId);
  checks.push(
    Boolean(deleted && liveNotes(book).length === 0 && book.notes.some(note => note.id === targetId && note.isDeleted)),
    saves.length === beforeDelete + 1,
  );

  // D-14：saveReaderComment 形参补齐 + 事件冒泡拦截（含封板模板的首参 $event 形态）
  const commentBook = {
    id: 'bk_comment_evt', updatedAt: 1, currentChapter: 0,
    notes: [{
      id: 'note-evt', cfi: 'epubcfi(/6/2)', color: 'yellow', styleType: 'marker', comment: '旧想法', updatedAt: 1,
    }],
  };
  const commentSaves = [];
  const commentController = createReaderNotesController({
    state: {
      currentBook: commentBook,
      readerComment: { open: true, bookId: commentBook.id, noteId: 'note-evt', draft: ' 新想法 ' },
    },
    isPdfBook: () => false,
    saveBookNow: async snapshot => { commentSaves.push(snapshot); },
  });
  let stopCalls = 0;
  const mockEvent = { stopPropagation: () => { stopCalls += 1; }, preventDefault: () => {} };
  await commentController.saveReaderComment('note-evt', mockEvent);
  checks.push(
    stopCalls === 1,
    commentBook.notes[0].comment === '新想法' && commentBook.notes[0].styleType === 'marker',
    commentSaves.length === 1,
  );
  // 封板模板形态：saveReaderComment($event) —— 事件落在首参同样必须被拦截且不误存 noteId
  stopCalls = 0;
  await commentController.saveReaderComment(mockEvent);
  checks.push(stopCalls === 1 && commentSaves.length === 2);
  // 无实参（按钮点击）与脏实参均不得抛错，业务逻辑保持不变
  stopCalls = 0;
  const savesBeforeDirty = commentSaves.length;
  await commentController.saveReaderComment();
  await commentController.saveReaderComment('note-evt', { type: 'click' });
  await commentController.saveReaderComment(null, Symbol('evt'));
  checks.push(
    stopCalls === 0,
    commentSaves.length === savesBeforeDirty + 3,
    commentBook.notes[0].comment === '新想法',
  );

  // 已有划线原位改色 / 改线型：不受选区折叠拦截，不新建笔记，updatedAt 强制刷新。
  const formatBook = {
    id: 'bk_notes_format', updatedAt: 1, currentChapter: 0, notes: [{
      id: 'note-format', cfi: 'epubcfi(/6/2)', color: 'blue', styleType: 'underline', comment: '旧想法', updatedAt: 1,
    }],
  };
  const formatRenders = [];
  const formatSaves = [];
  const formatController = createReaderNotesController({
    state: { currentBook: formatBook, readerComment: { open: false } },
    getAdapter: () => ({ renderHighlights: payload => formatRenders.push(payload) }),
    isPdfBook: () => false,
    saveBookNow: async snapshot => { formatSaves.push(snapshot); },
  });
  await formatController.handleToolbarAction({
    type: 'note-format', noteId: 'note-format', color: 'pink', styleType: 'marker',
  });
  const formatted = formatBook.notes.find(note => note.id === 'note-format');
  checks.push(
    formatBook.notes.length === 1 && formatted.color === 'pink' && formatted.styleType === 'marker'
      && formatted.comment === '旧想法' && Number.isSafeInteger(formatted.updatedAt) && formatted.updatedAt > 1,
    formatRenders.at(-1)?.[0]?.styleType === 'marker' && Boolean(formatRenders.at(-1)?.[0]?.color),
    formatSaves.length === 1,
  );
  // 折叠选区（selection.text 为空）仍走 noteId 原位更新，而非新建/静默失败。
  await formatController.handleToolbarAction({
    type: 'highlight', selection: { noteId: 'note-format' }, color: 'purple', style: 'wavy',
  });
  const collapsed = formatBook.notes.find(note => note.id === 'note-format');
  checks.push(
    formatBook.notes.length === 1 && collapsed.color === 'purple' && collapsed.styleType === 'wavy',
  );
  // 保存想法时颜色 / 线型与文本一并落盘，杜绝“只存 comment”造成的格式回退。
  await formatController.handleToolbarAction({
    type: 'comment', noteId: 'note-format', text: '新想法', color: 'green', style: 'underline',
  });
  const merged = formatBook.notes.find(note => note.id === 'note-format');
  checks.push(
    merged.comment === '新想法' && merged.color === 'green' && merged.styleType === 'underline',
    formatSaves.length === 3,
  );
  // 高亮动作必须锁定选区 CFI；选区对象缺失 cfi 时回退 selectionMenu.cfi。
  const cfiTextNode = { nodeType: 3, data: 'hello world', ownerDocument: null };
  const cfiRoot = { ownerDocument: null, contains: node => node === cfiTextNode };
  const cfiDoc = {
    body: cfiRoot,
    documentElement: cfiRoot,
    createTreeWalker: () => {
      let emitted = false;
      return { nextNode() { if (emitted) return null; emitted = true; return cfiTextNode; } };
    },
    createRange: () => ({ setStart() {}, setEnd() {}, collapse() {}, compareBoundaryPoints() { return 0; } }),
  };
  cfiTextNode.ownerDocument = cfiDoc;
  cfiRoot.ownerDocument = cfiDoc;
  const cfiRange = {
    isCollapsed: false, collapsed: false,
    startContainer: cfiTextNode, endContainer: cfiTextNode,
    startOffset: 0, endOffset: 5,
    cloneRange() { return this; },
  };
  const cfiAdapter = {
    _view: {
      async resolveCFI() { return { index: 0, anchor: () => cfiRange }; },
      getCFI: () => 'epubcfi(/6/2!/4/2)',
    },
    renderHighlights() {},
  };
  const cfiBook = { id: 'bk_cfi_lock', updatedAt: 1, notes: [] };
  let cfiShown = null;
  const cfiController = createReaderNotesController({
    state: { currentBook: cfiBook, readerComment: { open: false } },
    getAdapter: () => cfiAdapter,
    getToolbar: () => ({ show: selection => { cfiShown = selection; }, hide() {}, showCommentEditor() {} }),
    isPdfBook: () => false,
    saveBookNow: async () => {},
  });
  const cfiSelection = {
    text: 'hello', cfi: 'epubcfi(/6/2)', range: cfiRange,
    rect: { left: 10, top: 20, width: 40, height: 18 },
  };
  cfiController.handleTextSelection(cfiSelection);
  await cfiController.handleToolbarAction({
    type: 'highlight', selection: { ...cfiSelection, cfi: '' }, color: 'yellow', style: 'marker',
  });
  const cfiNote = cfiBook.notes.find(note => note.cfi === 'epubcfi(/6/2!/4/2)');
  checks.push(
    cfiShown === cfiSelection
      && Boolean(cfiNote)
      && typeof cfiNote.cfi === 'string' && cfiNote.cfi.startsWith('epubcfi('),
  );
  // 后补想法：折叠选区下仅覆写 comment / color / styleType，定位元组与 createdAt 必须原样保全。
  const tupleBook = {
    id: 'bk_notes_tuple', updatedAt: 1, currentChapter: 0, notes: [{
      id: 'note-tuple', cfi: 'epubcfi(/6/8!/4/2)', chapterIndex: 2, pIdx: 3,
      startOffset: 11, endOffset: 29, quote: '原有摘录原文', comment: '旧想法',
      color: 'yellow', styleType: 'marker', createdAt: 111, updatedAt: 1,
    }],
  };
  const tupleRenders = []; const tupleSaves = [];
  const tupleController = createReaderNotesController({
    state: { currentBook: tupleBook, readerComment: { open: false } },
    getAdapter: () => ({ renderHighlights: payload => tupleRenders.push(payload) }),
    getToolbar: () => ({ hide() {}, showCommentEditor() {} }),
    isPdfBook: () => false,
    saveBookNow: async snapshot => { tupleSaves.push(snapshot); },
  });
  const tupleNote = tupleBook.notes[0];
  tupleController.openFloatingNoteEditor(tupleNote, { width: 300, height: 100 });
  await tupleController.confirmSaveFloatingNote('补录想法');
  const tupleSaved = tupleBook.notes.find(note => note.id === 'note-tuple');
  checks.push(
    tupleSaved === tupleNote && tupleBook.notes.length === 1
      && tupleSaved.cfi === tupleNote.cfi && tupleSaved.quote === tupleNote.quote
      && tupleSaved.chapterIndex === 2 && tupleSaved.pIdx === 3
      && tupleSaved.startOffset === 11 && tupleSaved.endOffset === 29
      && tupleSaved.createdAt === 111 && tupleSaved.comment === '补录想法'
      && tupleSaved.color === 'yellow' && tupleSaved.styleType === 'marker'
      && Number.isSafeInteger(tupleSaved.updatedAt) && tupleSaved.updatedAt > 1
      && tupleRenders.length === 1 && tupleSaves.length === 1,
  );
  // 左侧抽屉长引文折叠状态：>100 字符可展开，再次调用可收起。
  const longQuote = '长'.repeat(101);
  checks.push(
    controller.isLongNoteQuote({ quote: '短摘录' }) === false
      && controller.isLongNoteQuote({ quote: longQuote }) === true
      && controller.isNoteQuoteExpanded({ id: 'note-long', quote: longQuote }) === false
      && controller.toggleNoteQuoteExpanded({ id: 'note-long', quote: longQuote }) === true
      && controller.isNoteQuoteExpanded({ id: 'note-long', quote: longQuote }) === true
      && controller.toggleNoteQuoteExpanded('note-long') === false
      && controller.isNoteQuoteExpanded('note-long') === false,
  );
  // 委托跳转失败时按 CFI → chapterIndex 两级引擎兜底。
  const jumpTargets = [];
  const jumpAdapter = { renderHighlights() {}, goTo: async target => { jumpTargets.push(target); } };
  const jumpController = createReaderNotesController({
    state: { currentBook: { id: 'bk_notes_jump', notes: [], currentChapter: 0 }, readerComment: { open: false } },
    getAdapter: () => jumpAdapter,
    isPdfBook: () => false,
    getToolbar: () => ({ hide() {} }),
    jumpToNote: async () => false,
  });
  const cfiJumped = await jumpController.jumpToNote({ id: 'j1', cfi: 'epubcfi(/6/2!/4/2)', chapterIndex: 1, quote: '摘录' });
  const chapterJumped = await jumpController.jumpToNote({ id: 'j2', chapterIndex: 3, quote: '摘录' });
  checks.push(cfiJumped && chapterJumped && jumpTargets[0] === 'epubcfi(/6/2!/4/2)' && jumpTargets[1] === 3);

  let timeoutHides = 0;
  let timeoutSaves = 0;
  const timeoutToasts = [];
  const timeoutBook = { id: 'bk_notes_timeout', updatedAt: 0, notes: [], currentChapter: 0 };
  const timeoutEngine = {
    getCurrentLocation: () => ({ index: 0, title: '超时章节' }),
    _view: { resolveCFI: () => new Promise(() => {}) },
  };
  const timeoutController = createReaderNotesController({
    state: { currentBook: timeoutBook, readerComment: { open: false } },
    saveBookNow: async () => { timeoutSaves += 1; },
    isPdfBook: () => false,
    getAdapter: () => timeoutEngine,
    getToolbar: () => ({ show() {}, hide() { timeoutHides += 1; } }),
    showToast: message => timeoutToasts.push(String(message)),
    cfiResolveTimeoutMs: 5,
    setTimeout: fn => { Promise.resolve().then(fn); return 1; },
    clearTimeout: () => {},
  });
  const timeoutSelection = {
    text: 'timeout selection', cfi: 'epubcfi(/6/2!/4/2)', range: {},
    rect: { left: 10, top: 10 }, pIdx: 0,
  };
  timeoutController.handleTextSelection(timeoutSelection);
  const originalWarnForTimeout = console.warn;
  const timeoutWarnings = [];
  console.warn = (...args) => timeoutWarnings.push(args);
  let timeoutResult;
  try {
    timeoutResult = await timeoutController.upsertHighlightOrNote({ selection: timeoutSelection });
  } finally {
    console.warn = originalWarnForTimeout;
  }
  const timeoutBlocked = timeoutResult === null
    && timeoutSaves === 0
    && timeoutHides >= 1
    && timeoutController.selectionMenu.show === false
    && timeoutToasts.some(message => message.includes('熔断'))
    && timeoutWarnings.some(args => String(args[0]).includes('超时熔断'));
  checks.push(timeoutBlocked);
  const recoverySelection = {
    text: 'OK', chapterIndex: 0, pIdx: 0, startOffset: 0, endOffset: 2,
    paragraphText: 'OK', rect: { left: 20, top: 20 },
  };
  timeoutController.handleTextSelection(recoverySelection);
  await timeoutController.handleToolbarAction({ type: 'highlight', selection: recoverySelection });
  checks.push(timeoutBook.notes.length === 1 && timeoutSaves === 1
    && timeoutController.selectionMenu.show === false);

  let staleHides = 0;
  const staleController = createReaderNotesController({
    state: { currentBook: { id: 'bk_notes_stale', notes: [] }, readerComment: { open: false } },
    getAdapter: () => timeoutEngine,
    isPdfBook: () => false,
    getToolbar: () => ({ show() {}, hide() { staleHides += 1; } }),
    showToast: () => {},
    cfiResolveTimeoutMs: 5,
    setTimeout: fn => { Promise.resolve().then(fn); return 1; },
    clearTimeout: () => {},
  });
  const staleSelection = { text: 'stale', cfi: 'epubcfi(/6/4!/4/2)', range: {}, rect: { left: 1, top: 1 } };
  const freshSelection = { text: 'fresh', rect: { left: 2, top: 2 } };
  staleController.handleTextSelection(staleSelection);
  const stalePending = staleController.upsertHighlightOrNote({ selection: staleSelection });
  staleController.handleTextSelection(freshSelection);
  const staleResult = await stalePending;
  checks.push(staleResult === null && staleController.selectionMenu.show === true && staleHides === 0);

  // C-11 坏死 CFI 逐条熔断：单条畸形定位不得击穿整批合并，且必须输出点名警告。
  const mergeFakeRoot = { ownerDocument: null };
  const mergeSnapshot = [
    { id: 'n1', cfi: 'epubcfi(/6/2!/4/2)', chapterIndex: 9, startOffset: 1, endOffset: 2, updatedAt: 1 },
    { id: 'n2', cfi: 'epubcfi(/6/broken', chapterIndex: 9, startOffset: 1, endOffset: 2, updatedAt: 2 },
    { id: 'n3', cfi: 'epubcfi(/6/2!/4/6)', chapterIndex: 9, startOffset: 1, endOffset: 2, updatedAt: 3 },
  ];
  const mergeWarnLogs = [];
  const originalWarnForMerge = console.warn;
  console.warn = (...args) => mergeWarnLogs.push(args);
  let mergeResult = null;
  let mergeError = null;
  try {
    mergeResult = await normalizeOldHighlightsForMerge(mergeSnapshot, {
      target: { index: 0 },
      offsets: { root: mergeFakeRoot, coordinateSpace: 'chapter-text-v1' },
      doc: {},
      resolveCfi: async (cfi) => {
        if (cfi === 'epubcfi(/6/broken') throw new Error('CFI spine index out of range');
        return { index: 0, anchor: () => ({}) };
      },
      computeOffsets: () => ({ root: mergeFakeRoot, startOffset: 3, endOffset: 8, text: 'hello' }),
    });
  } catch (error) {
    mergeError = error;
  } finally {
    console.warn = originalWarnForMerge;
  }
  checks.push(
    mergeError === null,
    Array.isArray(mergeResult) && mergeResult.length === 3,
    mergeResult?.[0]?.id === 'n1' && mergeResult[0].chapterIndex === 0
      && mergeResult[0].startOffset === 3 && mergeResult[0].endOffset === 8
      && mergeResult[0].quote === 'hello' && mergeResult[0].coordinateSpace === 'chapter-text-v1',
    mergeResult?.[1] === mergeSnapshot[1],
    mergeResult?.[2]?.id === 'n3' && mergeResult[2].chapterIndex === 0 && mergeResult[2].endOffset === 8,
    mergeWarnLogs.length === 1
      && mergeWarnLogs[0][0] === '[notes] 跳过坏死划线定位'
      && mergeWarnLogs[0][1] === 'n2'
      && mergeWarnLogs[0][2] instanceof Error,
  );

  if (!checks.every(Boolean)) console.error('[reader-notes-test] failed', checks);
  return checks.every(Boolean);
}
