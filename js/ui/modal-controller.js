/**
 * @module ui/modal-controller
 * @description 弹窗、抽屉与浮层状态机控制器（Cut 26）。
 *
 * 归拢应用内全部模态层（Modals）、侧边抽屉（Drawers）与 Popover 浮层的
 * 开闭状态管理、排他互斥、草稿落盘与 Escape 逐级出栈收口：
 * ```
 *  轻量浮层（排版浮层 / 卡片「···」菜单）──互斥单开，打开新浮层自动关闭旧浮层
 *  二级业务弹窗（文件夹选择 / 详情 / 笔记编辑 / 标签编辑 / 挂载引导）
 *  一级全局抽屉（系统设置 / 归档抽屉 / 全部标签抽屉 / 文件夹视图）
 * ```
 * Escape 收口契约：`closeTopmostModal()` 单次调用仅关闭最上层元素并返回 `true`，
 * 无任何弹层开启时返回 `false`；`hasAnyOpenModal()` 提供纯查询判定。
 */

import { deepToRaw, flushSettingsPersistence } from './settings-controller.js';
/**
 * 弹层内可 Tab 的候选选择器。collectFocusable() 与真实 DOM 共用同一口径，
 * 避免模板、控制器与测试对“哪些元素算可聚焦”各说各话。
 */
export const FOCUSABLE_SELECTOR = 'a[href], button, input, select, textarea, [tabindex]';
/** 卡片「···」菜单的持久触发器锚点：菜单项会随菜单移除，不能作为焦点恢复目标。 */
export const MENU_TRIGGER_CARD_SELECTOR = '[data-card-menu-root]';
/** 卡片「···」按钮选择器；与模板中的 aria-label 保持一致。 */
export const MENU_TRIGGER_BUTTON_SELECTOR = 'button[aria-label="更多操作"]';

/**
 * 判定单个元素是否可进入弹层 Tab 循环。
 *
 * 排除：禁用、hidden 属性、aria-hidden="true"、tabindex 为负、
 * type="hidden|file" 的输入，以及不可渲染（display/visibility 或零尺寸）的元素。
 *
 * @param {Object} el 待判定元素（真实 DOM 或同形状 fake 节点）
 * @returns {boolean} 是否可聚焦
 */
function isFocusableElement(el) {
  if (!el || typeof el.focus !== 'function') return false;
  if (el.disabled === true || el.hidden === true) return false;
  const attr = (name) => (typeof el.getAttribute === 'function' ? el.getAttribute(name) : null);
  if (attr('aria-hidden') === 'true') return false;
  const tabindex = attr('tabindex');
  if (tabindex !== null && Number(tabindex) < 0) return false;
  if (String(el.tagName || '').toUpperCase() === 'INPUT') {
    const type = String(attr('type') || '').toLowerCase();
    if (type === 'hidden' || type === 'file') return false;
  }
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
  const view = el.ownerDocument && el.ownerDocument.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    const style = view.getComputedStyle(el);
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) return false;
  }
  return true;
}

/**
 * 收集容器内按文档顺序排列的可聚焦元素。
 *
 * @param {Object} container 弹层容器（真实 DOM 或实现 querySelectorAll 的等价物）
 * @returns {Array<Object>} 可聚焦元素数组；容器缺失时返回空数组
 */
export function collectFocusable(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(isFocusableElement);
}

/**
 * 弹层 Tab / Shift+Tab 圈定。
 *
 * 行为：首项 Shift+Tab 回到末项；末项 Tab 回到首项；焦点在容器外时按方向拉回首项或末项；
 * 容器内没有可聚焦元素时把容器自身作为兜底焦点。只有真正接管按键时才 preventDefault。
 *
 * @param {KeyboardEvent} event Tab 键按下事件（event.target 为当前焦点元素）
 * @param {Object} [container] 弹层容器；缺省取 event.currentTarget
 * @returns {boolean} 是否接管了本次按键
 */
export function trapModalFocus(event, container) {
  const root = container || (event && event.currentTarget) || null;
  if (!event || !root) return false;
  const nodes = collectFocusable(root);
  if (!nodes.length) {
    event.preventDefault?.();
    if (typeof root.focus === 'function') root.focus({ preventScroll: true });
    return true;
  }
  const first = nodes[0];
  const last = nodes[nodes.length - 1];
  const doc = root.ownerDocument || null;
  const active = event.target || (doc && doc.activeElement) || null;
  const inside = Boolean(active) && nodes.includes(active);
  if (!inside) {
    event.preventDefault?.();
    (event.shiftKey ? last : first).focus({ preventScroll: true });
    return true;
  }
  if (event.shiftKey && active === first) {
    event.preventDefault?.();
    last.focus({ preventScroll: true });
    return true;
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault?.();
    first.focus({ preventScroll: true });
    return true;
  }
  return false;
}

/**
 * 弹层初始焦点：优先命中首选元素，其次首个可聚焦元素，最后退回容器自身。
 *
 * @param {Object} container 弹层容器
 * @param {string} [preferredSelector] 首选元素选择器（如 textarea / #tag-editor-input）
 * @returns {boolean} 是否聚焦到了控件元素（false 表示退回了容器兜底）
 */
export function focusInitialControl(container, preferredSelector) {
  if (!container) return false;
  let preferred = null;
  if (preferredSelector && typeof container.querySelector === 'function') {
    preferred = container.querySelector(preferredSelector);
  }
  const target = isFocusableElement(preferred) ? preferred : collectFocusable(container)[0];
  if (target) {
    target.focus({ preventScroll: true });
    return true;
  }
  if (typeof container.focus === 'function') container.focus({ preventScroll: true });
  return false;
}

/**
 * 把焦点交还给打开弹层的持久触发器。
 *
 * @param {Object} target 触发器元素
 * @returns {boolean} 是否恢复成功（目标缺失或不可聚焦时返回 false）
 */
export function restoreFocusTo(target) {
  if (!target || typeof target.focus !== 'function') return false;
  target.focus({ preventScroll: true });
  return true;
}

/**
 * 创建弹窗与浮层状态机控制器。
 *
 * @param {Object} context
 * @param {Object} context.state 全局响应式状态切片（弹层状态字段仍驻留 state，模板零改动）
 * @param {Function} [context.nextTick] Vue nextTick
 * @param {Function} [context.showToast] 轻提示回调
 * @param {Object} [context.db] 存储驱动门面（saveBookNow 缺省时的直写降级路径）
 * @param {Function} [context.scheduleSync] 云同步防抖调度回调
 * @param {Function} [context.saveBookNow] 宿主落盘管线（含防抖清理与指纹戳维护）
 * @param {Function} [context.getBooks] 获取当前书架响应式图书列表
 * @param {Function} [context.getTypography] 惰性获取排版布局控制器（含 showTypographyPopover / toggleTypographyPopover）
 * @param {Function} [context.getBookshelfActions] 惰性获取书架动作控制器（含 closeMoveFolderModal）
 * @param {Function} [context.closeReaderComment] 阅读器行内草稿关闭回调（梯次最高层）
 * @param {Function} [context.refreshHeatmap] 标签落盘后的热力图刷新回调
 * @returns {Object} 弹层状态机动作集合
 */
export function createModalController(context = {}) {
  const state = context.state;
  if (!state || typeof state !== 'object') throw new TypeError('缺少全局响应式状态');

  const nextTick = typeof context.nextTick === 'function' ? context.nextTick : (fn) => fn?.();
  const showToast = typeof context.showToast === 'function' ? context.showToast : () => {};
  const scheduleSync = typeof context.scheduleSync === 'function' ? context.scheduleSync : () => {};
  const getBooks = typeof context.getBooks === 'function' ? context.getBooks : () => [];
  const getTypography = typeof context.getTypography === 'function' ? context.getTypography : () => null;
  const getBookshelfActions = typeof context.getBookshelfActions === 'function'
    ? context.getBookshelfActions : () => null;
  const closeReaderCommentHook = typeof context.closeReaderComment === 'function'
    ? context.closeReaderComment : null;
  const refreshHeatmap = typeof context.refreshHeatmap === 'function' ? context.refreshHeatmap : null;
  const saveBookNow = typeof context.saveBookNow === 'function'
    ? context.saveBookNow
    : async (book) => { await context.db?.saveBook?.(deepToRaw(book)); };
  // 桌面线笔记写门面：测试可注入 vaultNotes；生产从 /vault-bookshelf.mjs 懒加载。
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

  /**
   * 单条笔记落盘：桌面态按条写入金库，网页态沿用整书 saveBookNow。
   * 失败照实抛出，由调用方 toast，不伪装成功。
   *
   * @param {Object} book 当前书籍。
   * @param {Object} note 渲染层笔记。
   * @returns {Promise<void>}
   */
  async function persistVaultNote(book, note) {
    if (!usesDesktopVault()) return saveBookNow(book);
    const writer = await loadVaultNoteWriter();
    await writer.save(book, note);
  }

  /**
   * 单条笔记墓碑：桌面态交给金库 remove，网页态整书软删。
   *
   * @param {Object} book 当前书籍。
   * @param {string} noteId 金库笔记 ID；缺省时网页态仍整书落盘。
   * @returns {Promise<void>}
   */
  async function persistVaultNoteRemoval(book, noteId) {
    if (!usesDesktopVault()) return saveBookNow(book);
    if (typeof noteId !== 'string' || !noteId) return undefined;
    const writer = await loadVaultNoteWriter();
    return writer.remove(book, noteId);
  }
  const updateBookFields = typeof context.updateBookFields === 'function'
    ? context.updateBookFields : null;

  // ───────────── 无障碍焦点管理（D-08） ─────────────

  const documentRef = context.documentRef
    || (typeof document !== 'undefined' ? document : null);
  /** 各弹层的焦点恢复目标：打开时记录持久触发器，关闭时一次性消费 */
  const focusReturn = new Map();
  /** menuAction 执行期间临时持有的卡片「···」按钮，避免指向随菜单移除的菜单项 */
  let pendingMenuTrigger = null;
  /** 当前候选决策请求；同一时刻只允许一个待决请求，后续请求得到明确拒绝。 */
  let wishImportActiveRequest = null;
  let wishImportRequestSequence = 0;

  /** 读取弹层宿主元素（Node/裸环境无 document 时返回 null） */
  function findFocusHost(id) {
    if (!documentRef || typeof documentRef.getElementById !== 'function') return null;
    return documentRef.getElementById(id);
  }

  /** 记录弹层关闭后要恢复焦点的持久触发器 */
  function rememberModalTrigger(id, trigger = null) {
    const target = trigger || pendingMenuTrigger || documentRef?.activeElement || null;
    if (target) focusReturn.set(id, target);
    else focusReturn.delete(id);
  }

  /** 关闭弹层后把焦点交还持久触发器；无目标时静默跳过 */
  function restoreModalTrigger(id) {
    const target = focusReturn.get(id) || null;
    focusReturn.delete(id);
    if (!target) return false;
    nextTick(() => {
      try {
        restoreFocusTo(target);
      } catch (error) {
        console.warn('[modal-controller] 焦点恢复失败', error);
      }
    });
    return true;
  }

  /** 从菜单项事件回溯卡片上的「···」按钮；菜单项本身会被移除，不能作为恢复目标 */
  function resolveMenuTrigger(event) {
    const item = event?.currentTarget;
    if (!item || typeof item.closest !== 'function') return null;
    const card = item.closest(MENU_TRIGGER_CARD_SELECTOR);
    if (!card || typeof card.querySelector !== 'function') return null;
    return card.querySelector(MENU_TRIGGER_BUTTON_SELECTOR) || null;
  }

  /** D-08 弹层的 Tab 圈定登记表：弹层 ID → 宿主元素 ID */
  const focusTraps = new Map();
  let trapListenerAttached = false;

  /**
   * 文档级捕获监听：弹层开启期间，焦点即使被辅助技术或脚本移到背景，
   * Tab 仍会先经过这里并被拉回弹层。
   *
   * 只在最上层弹层就是当前登记弹层时生效，避免抢走栈顶其他弹层的焦点；
   * 焦点已在弹层内时直接放行，交由模板上的 @keydown.tab 做首尾循环。
   *
   * @param {KeyboardEvent} event 文档捕获阶段收到的键盘事件
   * @returns {void}
   */
  function onFocusTrapKeydown(event) {
    if (!event || event.key !== 'Tab' || event.defaultPrevented) return;
    const top = topmostOpenEntry();
    if (!top || !focusTraps.has(top.id)) return;
    const host = findFocusHost(focusTraps.get(top.id));
    if (!host) return;
    const active = event.target || documentRef?.activeElement || null;
    if (active && typeof host.contains === 'function' && host.contains(active)) return;
    trapModalFocus(event, host);
  }

  /** 按登记表增删文档级捕获监听，避免无弹层时残留全局按键钩子 */
  function syncFocusTrapListener() {
    if (!documentRef) return;
    const attach = focusTraps.size > 0;
    if (attach && !trapListenerAttached && typeof documentRef.addEventListener === 'function') {
      documentRef.addEventListener('keydown', onFocusTrapKeydown, true);
      trapListenerAttached = true;
    } else if (!attach && trapListenerAttached && typeof documentRef.removeEventListener === 'function') {
      documentRef.removeEventListener('keydown', onFocusTrapKeydown, true);
      trapListenerAttached = false;
    }
  }

  /**
   * 登记/注销某个弹层的 Tab 圈定宿主。
   *
   * @param {string} id 注册表内的弹层 ID
   * @param {string|null} hostId 弹层容器元素 ID；传 null 表示注销
   * @returns {void}
   */
  function setFocusTrap(id, hostId) {
    if (hostId) focusTraps.set(id, hostId);
    else focusTraps.delete(id);
    syncFocusTrapListener();
  }

  // ───────────── Popover 浮层排他管理 ─────────────

  /** 判定排版浮层是否开启 */
  function isTypographyPopoverOpen() {
    return Boolean(getTypography()?.showTypographyPopover?.value);
  }

  /** 关闭排版浮层；原本开启并完成关闭时返回 true */
  function closeTypographyPopoverLayer() {
    const layout = getTypography();
    const open = Boolean(layout?.showTypographyPopover?.value);
    if (open) layout.closeTypographyPopover();
    dropModalStack('typography');
    return open;
  }

  /** 关闭卡片「···」菜单；原本开启并完成关闭时返回 true */
  function closeCardMenuLayer() {
    const open = Boolean(state.menu);
    state.menu = null;
    dropModalStack('menu');
    return open;
  }

  /** 关闭除 excludeId 之外的所有浮层（互斥收口）；app.js 显式委托包装函数调用此入口 */
  function closeOtherPopovers(excludeId) {
    if (excludeId !== 'typography') closeTypographyPopoverLayer();
    if (excludeId !== 'menu') closeCardMenuLayer();
  }

  /**
   * 关闭当前活动浮层（排版浮层 / 卡片菜单）。
   * @returns {boolean} 是否有浮层被关闭
   */
  function closeActivePopover() {
    if (closeTypographyPopoverLayer()) return true;
    return closeCardMenuLayer();
  }

  /** 打开/关闭某本书的「···」菜单；stopPropagation 双保险，杜绝点击穿透到卡片 */
  function toggleMenu(id, event) {
    event?.stopPropagation();
    const next = state.menu === id ? null : id;
    if (next) {
      closeOtherPopovers('menu');
      openModal('menu');
    } else {
      dropModalStack('menu');
    }
    state.menu = next;
  }

  /**
   * 菜单项统一入口：阻断冒泡、先捕获持久触发器、收起菜单、再执行动作。
   *
   * 卡片菜单项会随菜单一起移除，因此恢复目标必须是卡片上的「···」按钮：
   * 打开笔记/标签弹层时由该触发器接管关闭后的焦点。
   */
  function menuAction(fn, book, event) {
    event?.stopPropagation();
    pendingMenuTrigger = resolveMenuTrigger(event);
    closeCardMenuLayer();
    try {
      return fn(book);
    } finally {
      pendingMenuTrigger = null;
    }
  }

  /** 排版浮层开合由 app.js 显式委托包装编排（closeOtherPopovers + readerLayout.toggleTypographyPopover），
   *  控制器不再导出同名方法，杜绝展开链隐式同名覆盖。 */

  /** 点击空白处收起「···」菜单 */
  function onDocClick() {
    closeCardMenuLayer();
  }

  // ───────────── 业务弹窗与侧边抽屉 ─────────────

  /** 打开书籍详情弹窗 */
  function openDetail(bookId) {
    openModal('detail');
    state.detailBookId = bookId || null;
  }

  /** 关闭书籍详情弹窗；原本开启时返回 true */
  function closeDetail() {
    const open = Boolean(state.detailBookId);
    state.detailBookId = null;
    dropModalStack('detail');
    return open;
  }

  /** 打开想法/笔记编辑器：记录触发器并把初始焦点放到首个 textarea */
  function openNoteEditor(book) {
    rememberModalTrigger('noteEditor');
    openModal('noteEditor');
    setFocusTrap('noteEditor', 'shelf-note-editor');
    state.noteEditorBookId = book?.id || null;
    nextTick(() => focusInitialControl(findFocusHost('shelf-note-editor'), 'textarea'));
  }

  /** 关闭想法/笔记编辑器；原本开启时返回 true，并把焦点交还触发器 */
  function closeNoteEditor() {
    const open = Boolean(state.noteEditorBookId);
    state.noteEditorBookId = null;
    dropModalStack('noteEditor');
    setFocusTrap('noteEditor', null);
    restoreModalTrigger('noteEditor');
    return open;
  }

  /** 编辑器内联更新笔记字段（毫秒时间戳 + 宿主落盘管线） */
  function updateNote(book, note, field, value) {
    note[field] = value;
    note.updatedAt = Date.now();
    void Promise.resolve().then(() => persistVaultNote(book, note)).catch((error) => {
      console.error('[modal-controller] 笔记保存失败', error);
      showToast(`保存失败：${error?.message || error}`, 4500);
    });
  }

  /** 编辑器内删除划线：内存置墓碑，桌面态走金库 remove，网页态整书软删传播。 */
  function deleteNoteFromEditor(book, note) {
    const now = Date.now();
    let tombstone = null;
    book.notes = (book.notes || []).map((entry) => {
      if (entry.id !== note.id || entry.isDeleted) return entry;
      tombstone = { ...entry, isDeleted: true, updatedAt: now };
      return tombstone;
    });
    if (!tombstone) return;
    void Promise.resolve().then(() => persistVaultNoteRemoval(book, tombstone.vaultNoteId)).catch((error) => {
      console.error('[modal-controller] 笔记删除失败', error);
      showToast(`保存失败：${error?.message || error}`, 4500);
    });
  }

  /** 打开标签编辑弹窗并初始化草稿：记录触发器并把初始焦点放到自定义标签输入 */
  function openTagEditor(book) {
    rememberModalTrigger('tagEditor');
    openModal('tagEditor');
    setFocusTrap('tagEditor', 'shelf-tag-editor');
    state.tagEditorBookId = book?.id || null;
    state.tagDraft = (book?.tags || []).join(', ');
    nextTick(() => focusInitialControl(findFocusHost('shelf-tag-editor'), '#tag-editor-input'));
  }

  /** 快捷预设切换：解析逗号/中文逗号草稿后增删预设再回写 */
  function toggleTagPreset(tag) {
    const values = String(state.tagDraft || '').split(/[,，]/).map(t => t.trim()).filter(Boolean);
    state.tagDraft = (values.includes(tag)
      ? values.filter(t => t !== tag)
      : [...values, tag]).join(', ');
  }

  /** 关闭标签编辑弹窗并丢弃草稿；原本开启时返回 true，并把焦点交还触发器 */
  function closeTagEditor() {
    const open = Boolean(state.tagEditorBookId);
    state.tagEditorBookId = null;
    state.tagDraft = '';
    dropModalStack('tagEditor');
    setFocusTrap('tagEditor', null);
    restoreModalTrigger('tagEditor');
    return open;
  }

  /** 保存标签草稿：候选快照落盘成功后才回写响应式书籍并关闭弹窗 */
  async function saveTagEditor() {
    const book = getBooks().find(b => b.id === state.tagEditorBookId);
    if (!book) {
      closeTagEditor();
      return false;
    }
    const parsedTags = [...new Set(String(state.tagDraft || '').split(/[,，]/).map(t => t.trim()).filter(Boolean))];
    const now = Date.now();
    if (!Number.isSafeInteger(now)) throw new TypeError('[modal-controller] Invalid timestamp');

    try {
      // 1. 只构造标签字段补丁，禁止复制章节正文与无关元数据
      const patch = deepToRaw({ tags: parsedTags, updatedAt: now });
      let savedUpdatedAt = now;
      if (updateBookFields) {
        const saved = await updateBookFields(book.id, patch);
        if (saved === false) throw new Error('标签存储不可用');
        savedUpdatedAt = Number(saved?.updatedAt) || now;
      } else {
        const snapshot = deepToRaw(book);
        snapshot.tags = parsedTags;
        snapshot.updatedAt = now;
        await saveBookNow(snapshot);
      }

      // 2. 真实持久化成功后再提交内存状态
      book.tags = [...parsedTags];
      book.updatedAt = savedUpdatedAt;
      closeTagEditor();
      showToast('标签已更新');
      scheduleSync();

      // 3. 热力图刷新为尽力而为，同步异常与异步拒绝均不得击穿保存事务
      if (typeof nextTick === 'function') {
        try {
          const pending = nextTick(() => {
            try {
              const result = typeof refreshHeatmap === 'function' ? refreshHeatmap() : null;
              if (result && typeof result.catch === 'function') {
                result.catch((error) => console.error('[modal-controller] 热力图刷新失败', error));
              }
            } catch (error) {
              console.error('[modal-controller] 热力图刷新失败', error);
            }
          });
          if (pending && typeof pending.catch === 'function') {
            pending.catch((error) => console.error('[modal-controller] 热力图刷新调度失败', error));
          }
        } catch (error) {
          console.error('[modal-controller] 热力图刷新调度失败', error);
        }
      }
      return true;
    } catch (error) {
      console.error('[modal-controller] 保存标签失败', error);
      showToast('保存标签失败，请重试', 4500);
      return false;
    }
  }

  /** 打开全部标签抽屉 */
  function openAllTagsDrawer() {
    openModal('allTags');
    state.showAllTagsDrawer = true;
  }

  /** 关闭全部标签抽屉；原本开启时返回 true */
  function closeAllTagsDrawer() {
    const open = Boolean(state.showAllTagsDrawer);
    state.showAllTagsDrawer = false;
    dropModalStack('allTags');
    return open;
  }

  /** 切换全部标签抽屉；返回切换后的开启态 */
  function toggleAllTagsDrawer() {
    if (state.showAllTagsDrawer) closeAllTagsDrawer();
    else openAllTagsDrawer();
    return state.showAllTagsDrawer;
  }

  /** 设置标签筛选（与 shelf.currentTag 联动由模板层维系） */
  function setSelectedTagFilter(tag) {
    state.selectedTagFilter = tag || null;
  }

  /**
   * 打开批量移入文件夹弹层：先登记 folderSheet 栈位，再委托书架动作写入队列。
   *
   * 队列与触发器由书架动作控制器持有，因此初始焦点与关闭恢复也在该控制器内完成。
   *
   * @param {Array<string>|null} targetBookIds 目标书籍 ID；null 表示沿用当前批选
   * @param {Event} [event] 打开事件，用于捕获持久触发器
   * @returns {boolean} 是否成功打开
   */
  function openFolderSheet(targetBookIds = null, event = null) {
    event?.stopPropagation?.();
    const actions = getBookshelfActions();
    if (typeof actions?.openMoveFolderModal !== 'function') return false;
    const trigger = event?.currentTarget || documentRef?.activeElement || null;
    const opened = actions.openMoveFolderModal(targetBookIds, trigger, closeFolderPicker);
    if (!opened) return false;
    openModal('folderSheet');
    setFocusTrap('folderSheet', 'shelf-folder-sheet');
    // 动作控制器若已在同一帧聚焦名称输入，控制器只做幂等兜底，避免重复聚焦
    nextTick(() => {
      const host = findFocusHost('shelf-folder-sheet');
      const active = documentRef?.activeElement || null;
      if (host && active && typeof host.contains === 'function' && host.contains(active)) return;
      focusInitialControl(host, '#folder-sheet-name');
    });
    return true;
  }

  /** 关闭批量移入文件夹选择器（优先委托书架动作控制器，保持清空语义一致） */
  function closeFolderPicker() {
    const sheet = state.folderSheet;
    const open = Boolean(sheet?.open);
    const actions = getBookshelfActions();
    if (typeof actions?.closeMoveFolderModal === 'function') actions.closeMoveFolderModal();
    else if (sheet) sheet.open = false;
    dropModalStack('folderSheet');
    setFocusTrap('folderSheet', null);
    return open;
  }

  /** 请求导入候选决策；返回 Promise，由三个明确操作之一或 Esc 收口。 */
  function requestWishImportMerge(payload = {}) {
    if (wishImportActiveRequest || state.wishImportMerge?.open) {
      return Promise.resolve({ action: 'reject', reason: 'wish-import-decision-pending' });
    }
    const requestId = ++wishImportRequestSequence;
    rememberModalTrigger('wishImportMerge');
    openModal('wishImportMerge');
    setFocusTrap('wishImportMerge', 'shelf-wish-import-merge');
    state.wishImportMerge = {
      ...payload,
      requestId,
      open: true,
      selectedWishId: payload.candidates?.[0]?.wishId || null,
      retrying: false,
    };
    nextTick(() => focusInitialControl(
      findFocusHost('shelf-wish-import-merge'),
      'input[type="radio"]',
    ));
    return new Promise((resolve) => {
      wishImportActiveRequest = { requestId, resolve };
    });
  }

  /** 展示墓碑写入失败后的幂等重试入口。 */
  function showWishImportMergeRetry(payload = {}) {
    rememberModalTrigger('wishImportMerge');
    openModal('wishImportMerge');
    setFocusTrap('wishImportMerge', 'shelf-wish-import-merge');
    state.wishImportMerge = {
      importedTitle: payload.book?.title || payload.sourceWishTitle || '',
      importedAuthor: payload.book?.author || '',
      candidates: [{
        wishId: payload.sourceWishId,
        title: payload.sourceWishTitle || '',
        author: '',
        exact: true,
        similarity: 1,
        authorConflict: false,
        reason: '想读状态待重试',
      }],
      open: true,
      retrying: true,
      selectedWishId: payload.sourceWishId || null,
      errorMessage: payload.error?.message || String(payload.error || ''),
    };
    nextTick(() => focusInitialControl(
      findFocusHost('shelf-wish-import-merge'),
      '#wish-import-retry',
    ));
  }

  /** 关闭候选弹窗并解析决策；可传 requestId 阻止过期请求关闭新弹窗。 */
  function closeWishImportMerge(decision = null, requestId) {
    const active = wishImportActiveRequest;
    const currentRequestId = active?.requestId ?? state.wishImportMerge?.requestId;
    if (requestId !== undefined && requestId !== currentRequestId) return false;
    const open = Boolean(state.wishImportMerge?.open);
    state.wishImportMerge = null;
    dropModalStack('wishImportMerge');
    setFocusTrap('wishImportMerge', null);
    restoreModalTrigger('wishImportMerge');
    if (active) wishImportActiveRequest = null;
    active?.resolve(decision || { action: 'cancel' });
    return open;
  }

  /** 确认合并；重试模式按 sourceWishId 调幂等动作，成功后才关闭。 */
  async function mergeWishImport() {
    const current = state.wishImportMerge;
    if (!current) return false;
    if (current.retrying) {
      const ok = await getBookshelfActions()?.retryWishMerge?.(current.selectedWishId);
      if (ok) closeWishImportMerge({ action: 'retried' });
      else showToast('想读状态仍未保存，请稍后重试', 4500);
      return Boolean(ok);
    }
    closeWishImportMerge({ action: 'merge', wishId: current.selectedWishId });
    return true;
  }

  /** 明确选择作为新书导入，不改写任何想读。 */
  function importAsNewBook() {
    if (!state.wishImportMerge) return false;
    closeWishImportMerge({ action: 'new' });
    return true;
  }

  /** 打开系统设置抽屉 */
  function openSettings() {
    openModal('settings');
    state.settings.open = true;
  }

  /** 关闭系统设置抽屉；原本开启时返回 true */
  function closeSettings() {
    const open = Boolean(state.settings?.open);
    void flushSettingsPersistence();
    if (state.settings) state.settings.open = false;
    dropModalStack('settings');
    return open;
  }

  /** 打开挂载引导弹层 */
  function openMount(bookId) {
    openModal('mount');
    state.mountBookId = bookId || null;
    state.mountDrag = false;
  }

  /** 关闭挂载引导弹层；原本开启时返回 true */
  function closeMount() {
    const open = Boolean(state.mountBookId);
    state.mountBookId = null;
    state.mountDrag = false;
    dropModalStack('mount');
    return open;
  }

  /** 进入文件夹视图 */
  function openFolderView(folderId) {
    openModal('folderView');
    state.openFolderId = folderId || null;
  }

  /** 退出文件夹视图；原本处于文件夹视图时返回 true */
  function closeFolderView() {
    const open = Boolean(state.openFolderId);
    state.openFolderId = null;
    dropModalStack('folderView');
    return open;
  }

  // ───────────── Escape 梯次出栈收口：Modal Stack + 注册表兜底 ─────────────

  /** 打开归档抽屉 */
  function openArchiveDrawer() {
    openModal('archive');
    state.archiveOpen = true;
  }

  /** 归档抽屉关闭器 */
  function closeArchiveDrawer() {
    const open = Boolean(state.archiveOpen);
    state.archiveOpen = false;
    dropModalStack('archive');
    return open;
  }

  /** 切换归档抽屉；返回切换后的开启态 */
  function toggleArchiveDrawer() {
    if (state.archiveOpen) closeArchiveDrawer();
    else openArchiveDrawer();
    return state.archiveOpen;
  }

  /**
   * 弹层注册表：单一事实来源。
   * tier 1 = 行内草稿/轻量浮层（最优先关闭），tier 2 = 业务弹窗，tier 3 = 全局抽屉。
   */
  const MODAL_REGISTRY = {
    readerComment: { tier: 1, isOpen: () => Boolean(state.readerComment?.open),
      close: () => (closeReaderCommentHook ? Boolean(closeReaderCommentHook()) : false) },
    typography: { tier: 1, isOpen: isTypographyPopoverOpen, close: closeTypographyPopoverLayer },
    menu: { tier: 1, isOpen: () => Boolean(state.menu), close: closeCardMenuLayer },
    folderSheet: { tier: 2, isOpen: () => Boolean(state.folderSheet?.open), close: closeFolderPicker },
    wishImportMerge: { tier: 2, isOpen: () => Boolean(state.wishImportMerge?.open), close: () => closeWishImportMerge() },
    detail: { tier: 2, isOpen: () => Boolean(state.detailBookId), close: closeDetail },
    noteEditor: { tier: 2, isOpen: () => Boolean(state.noteEditorBookId), close: closeNoteEditor },
    tagEditor: { tier: 2, isOpen: () => Boolean(state.tagEditorBookId), close: closeTagEditor },
    mount: { tier: 2, isOpen: () => Boolean(state.mountBookId), close: closeMount },
    settings: { tier: 3, isOpen: () => Boolean(state.settings?.open), close: closeSettings },
    archive: { tier: 3, isOpen: () => Boolean(state.archiveOpen), close: closeArchiveDrawer },
    allTags: { tier: 3, isOpen: () => Boolean(state.showAllTagsDrawer), close: closeAllTagsDrawer },
    folderView: { tier: 3, isOpen: () => Boolean(state.openFolderId), close: closeFolderView },
  };
  // 回填 id 键名到条目上：出栈排序与栈清理均依赖 entry.id（键名 ≠ 属性）
  const REGISTRY_ENTRIES = Object.entries(MODAL_REGISTRY)
    .map(([id, entry]) => Object.assign({ id }, entry));

  /** 显式弹层栈：存储 { id, tier }，同层内严格 LIFO（后开者先出栈） */
  let modalStack = [];
  function pushModalStack(id) {
    const tier = MODAL_REGISTRY[id]?.tier;
    const at = modalStack.findIndex(item => item.id === id);
    if (at >= 0) modalStack.splice(at, 1);
    modalStack.push({ id, tier });
  }
  function dropModalStack(id) {
    const at = modalStack.findIndex(item => item.id === id);
    if (at >= 0) modalStack.splice(at, 1);
  }
  /** 惰性剔除已关闭条目，避免失效 ID 影响后续同层排序 */
  function pruneModalStack() {
    modalStack = modalStack.filter(item => Boolean(MODAL_REGISTRY[item.id]?.isOpen()));
  }

  /**
   * 登记并压栈一个弹层。查表确认已登记，重复打开时提升至栈顶。
   * @param {string} id 注册表内的弹层 ID
   * @returns {string} 回传弹层 ID（便于 open* 系列内联调用）
   */
  function openModal(id) {
    if (!MODAL_REGISTRY[id]) throw new TypeError(`[modal-controller] 未登记的弹层: ${id}`);
    pushModalStack(id);
    return id;
  }

  /** 是否存在任意开启中的弹层（注册表单一事实来源） */
  function hasAnyOpenModal() {
    return REGISTRY_ENTRIES.some(entry => entry.isOpen());
  }

  /** 关闭指定注册表项并同步清理栈位；开启中的层一旦触发关闭即消费本次 Escape */
  function dispatchClose(entry) {
    if (!entry || typeof entry.isOpen !== 'function' || !entry.isOpen()) return false;
    dropModalStack(entry.id);
    try {
      entry.close();
    } catch (error) {
      console.error(`[modal-controller] 关闭弹层 ${entry.id} 异常:`, error);
    }
    return true;
  }

  /**
   * 关闭最上层弹层：优先按最高 tier（草稿/浮层 ➔ 业务弹窗 ➔ 全局抽屉）检索，
   * 同层内严格按 modalStack 的后进先出弹出；外部直写 state 逃逸的弹层
   * （不在栈中）视为同层最旧，按注册表定义序兜底关闭。单次调用不击穿底层。
   * @returns {boolean} 是否有弹层被关闭
   */
  function closeTopmostModal() {
    const top = topmostOpenEntry();
    if (!top) return false;
    return dispatchClose(top);
  }

  /**
   * 当前最上层的已开启弹层；与 closeTopmostModal 使用同一排序口径。
   *
   * @returns {Object|null} 弹层注册表条目，或 null
   */
  function topmostOpenEntry() {
    pruneModalStack();
    const openEntries = REGISTRY_ENTRIES.filter(entry => entry.isOpen());
    if (!openEntries.length) return null;
    openEntries.sort((a, b) => (a.tier - b.tier)
      || (modalStack.findLastIndex(item => item.id === b.id)
        - modalStack.findLastIndex(item => item.id === a.id)));
    return openEntries[0];
  }

  return {
    // Popover 浮层排他管理（排版浮层开合由 app.js 显式委托编排，控制器不导出同名覆盖）
    closeActivePopover,
    closeOtherPopovers,
    toggleMenu,
    menuAction,
    onDocClick,
    // 显式弹层栈登记入口
    openModal,
    // 书架弹层无障碍入口（D-08）
    openFolderSheet,
    trapModalFocus,
    requestWishImportMerge,
    showWishImportMergeRetry,
    closeWishImportMerge,
    mergeWishImport,
    importAsNewBook,
    // 书籍详情弹窗
    openDetail,
    closeDetail,
    // 想法/笔记编辑器
    openNoteEditor,
    closeNoteEditor,
    updateNote,
    deleteNoteFromEditor,
    // 标签编辑弹窗与草稿
    openTagEditor,
    editTags: openTagEditor,
    toggleTagPreset,
    saveTagEditor,
    closeTagEditor,
    // 全部标签抽屉
    openAllTagsDrawer,
    closeAllTagsDrawer,
    toggleAllTagsDrawer,
    setSelectedTagFilter,
    // 归档/文件夹选择器与文件夹视图
    closeFolderPicker,
    openArchiveDrawer,
    closeArchiveDrawer,
    toggleArchiveDrawer,
    openFolderView,
    closeFolderView,
    // 系统设置抽屉
    openSettings,
    closeSettings,
    // 挂载引导弹层
    openMount,
    closeMount,
    // Escape 梯次出栈收口
    hasAnyOpenModal,
    closeTopmostModal,
  };
}

/**
 * 弹窗与浮层状态机控制器纯内存自测。
 * @returns {Promise<boolean>} 所有断言通过返回 true
 */
export async function __testModalControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[modal-controller] ${message}`);
  };

  // ── 场景一：Popover 浮层互斥流转 + 显式委托契约透传 ──
  {
    const layoutStub = {
      showTypographyPopover: { value: false },
      toggleTypographyPopover() {
        this.showTypographyPopover.value = !this.showTypographyPopover.value;
        return this.showTypographyPopover.value;
      },
      closeTypographyPopover() { this.showTypographyPopover.value = false; },
    };
    const state = { menu: null };
    const controller = createModalController({ state, getTypography: () => layoutStub });

    controller.toggleMenu('book-a');
    assert(state.menu === 'book-a', '首次 toggleMenu 应打开菜单');

    // 模拟 app.js 显式委托包装：closeOtherPopovers 后透传布局控制器翻转
    controller.closeOtherPopovers('typography');
    assert(state.menu === null, '显式包装第一步应互斥关闭卡片菜单');
    assert(layoutStub.toggleTypographyPopover() === true, '显式包装第二步应透传排版浮层翻转契约');
    assert(layoutStub.showTypographyPopover.value === true, '排版浮层应处于开启态');

    controller.toggleMenu('book-b');
    assert(state.menu === 'book-b' && layoutStub.showTypographyPopover.value === false,
      '打开卡片菜单应互斥关闭排版浮层');
    controller.toggleMenu('book-b');
    assert(state.menu === null, '再次 toggleMenu 同一目标应关闭菜单');
    assert(controller.closeActivePopover() === false, '无浮层开启时 closeActivePopover 应返回 false');

    // 契约红线：控制器不得再导出隐式同名覆盖源
    assert(typeof controller.toggleTypographyPopover === 'undefined',
      '控制器不得导出 toggleTypographyPopover（由 app.js 显式委托编排）');
    assert(typeof controller.closeOtherPopovers === 'function',
      '控制器应显式导出 closeOtherPopovers 供宿主包装调用');
  }

  // ── 场景二：多层弹窗并发时 Escape 梯次逐层退出 ──
  {
    const state = {
      settings: { open: false },
      folderSheet: { open: false, name: '', bookIds: [] },
      readerComment: { open: false },
      menu: null,
      detailBookId: null,
      noteEditorBookId: null,
      tagEditorBookId: null,
      mountBookId: null,
      archiveOpen: false,
      showAllTagsDrawer: false,
      openFolderId: null,
    };
    const controller = createModalController({ state });

    assert(controller.closeTopmostModal() === false, '无弹层时 closeTopmostModal 应返回 false');
    assert(controller.hasAnyOpenModal() === false, '无弹层时 hasAnyOpenModal 应为 false');

    controller.openSettings();
    controller.openDetail('bk-1');
    controller.openTagEditor({ id: 'bk-2', tags: ['a'] });
    state.menu = 'bk-1';
    assert(controller.hasAnyOpenModal() === true, '多层并发时 hasAnyOpenModal 应为 true');

    assert(controller.closeTopmostModal() === true && state.menu === null,
      '最上层轻量浮层（卡片菜单，外部直写逃逸）应先退出');
    assert(state.tagEditorBookId === 'bk-2' && state.detailBookId === 'bk-1' && state.settings.open,
      '单次出栈不得击穿底层弹窗');

    assert(controller.closeTopmostModal() === true && state.tagEditorBookId === null,
      '同层 LIFO：后打开的标签编辑应先于书籍详情退出');
    assert(controller.closeTopmostModal() === true && state.detailBookId === null,
      '二级业务弹窗（书籍详情）应次层退出');
    assert(controller.closeTopmostModal() === true && state.settings.open === false,
      '一级全局抽屉（系统设置）最后退出');
    assert(controller.closeTopmostModal() === false, '全部退出后应返回 false');
  }

  // ── 场景二补充：外部直写 state 逃逸的兜底出栈 ──
  {
    const state = {
      settings: { open: false },
      folderSheet: { open: false, name: '', bookIds: [] },
      readerComment: { open: false },
      menu: null,
      detailBookId: null,
      noteEditorBookId: null,
      tagEditorBookId: null,
      mountBookId: null,
      archiveOpen: false,
      showAllTagsDrawer: false,
      openFolderId: null,
    };
    const controller = createModalController({ state });

    // 栈空 + 外部直写逃逸（模板层 @click="state.xxx = true" 场景）
    state.detailBookId = 'bk-9';
    state.tagEditorBookId = 'bk-8';
    assert(controller.closeTopmostModal() === true && state.detailBookId === null
      && state.tagEditorBookId === 'bk-8', '栈空逃逸兜底：按注册表序单层关闭，不漏关不击穿');
    assert(controller.closeTopmostModal() === true && state.tagEditorBookId === null,
      '逃逸兜底逐层退出');
    assert(controller.closeTopmostModal() === false, '逃逸清理后应返回 false');

    // 栈内登记与逃逸同层并存：登记项（更上层）优先，逃逸项最后
    controller.openSettings();
    state.archiveOpen = true;
    state.showAllTagsDrawer = true;
    assert(controller.closeTopmostModal() === true && state.settings.open === false
      && state.archiveOpen && state.showAllTagsDrawer,
      '栈内登记项应先于同层逃逸项出栈');
    assert(controller.closeTopmostModal() === true && state.archiveOpen === false
      && state.showAllTagsDrawer, '逃逸兜底按注册表序关闭归档抽屉');
    assert(controller.closeTopmostModal() === true && state.showAllTagsDrawer === false,
      '逃逸兜底最后关闭全部标签抽屉');

    // openModal 幂等重开：重复登记提升至栈顶而非重复压栈
    controller.openDetail('bk-1');
    controller.openDetail('bk-2');
    assert(controller.closeTopmostModal() === true && state.detailBookId === null,
      '重复 openModal 应幂等并保持单层出栈');
    assert(controller.closeTopmostModal() === false, '无残留幽灵栈位');
  }
  // ── 场景二补充二：手动关闭清理栈位，直写重开后 LIFO 不乱序 ──
  {
    const state = { detailBookId: null, tagEditorBookId: null, tagDraft: '' };
    const controller = createModalController({ state });
    controller.openDetail('bk-a');
    controller.openTagEditor({ id: 'bk-b', tags: [] });
    controller.openDetail('bk-a2');
    controller.closeDetail();
    state.detailBookId = 'bk-a3';
    assert(controller.closeTopmostModal() === true && state.tagEditorBookId === null
      && state.detailBookId === 'bk-a3',
      '手动关闭 detail 应清理旧栈位，直写重开的 detail 作为逃逸项最后关闭');
    assert(controller.closeTopmostModal() === true && state.detailBookId === null,
      '随后关闭直写重开的 detail');

    controller.openDetail('bk-c');
    state.detailBookId = null;
    assert(controller.closeTopmostModal() === false, '惰性清理应剔除已关闭的幽灵栈位');
  }

  // ── 场景三：行内草稿梯次最高位 ──
  {
    const state = {
      settings: { open: true },
      readerComment: { open: true },
    };
    let commentClosed = 0;
    const controller = createModalController({
      state,
      closeReaderComment: () => { commentClosed += 1; state.readerComment.open = false; },
    });
    assert(controller.closeTopmostModal() === true && commentClosed === 1 && state.settings.open,
      '行内草稿（阅读器想法框）应最优先退出且不波及设置抽屉');
    assert(controller.closeTopmostModal() === true && state.settings.open === false,
      '再次出栈应关闭设置抽屉');
  }

  // ── 场景四：标签草稿修改与保存落盘、时间戳安全整数与脱敏验证 ──
  {
    const saved = [];
    const fullSaves = [];
    let syncScheduled = 0;
    let heatmapRefreshed = 0;
    const state = { tagEditorBookId: null, tagDraft: '' };
    const bookTarget = {
      id: 'bk-tag',
      tags: ['旧标签'],
      updatedAt: 0,
      chapters: [{ title: '不应入库的大章节', blocks: [{ text: '正文' }] }],
    };
    // 以 Proxy 模拟 Vue 响应式代理，验证落盘载荷不渗透 Proxy 引用
    const bookProxy = new Proxy(bookTarget, {});
    const controller = createModalController({
      state,
      nextTick: (fn) => fn?.(),
      getBooks: () => [bookProxy],
      updateBookFields: async (id, patch) => { saved.push({ id, ...patch }); return patch; },
      saveBookNow: async (book) => { fullSaves.push(book); },
      scheduleSync: () => { syncScheduled += 1; },
      refreshHeatmap: () => { heatmapRefreshed += 1; },
    });

    controller.openTagEditor(bookProxy);
    assert(state.tagEditorBookId === 'bk-tag' && state.tagDraft === '旧标签',
      '打开标签编辑器应初始化草稿');
    controller.toggleTagPreset('💡 深度启发');
    controller.toggleTagPreset('💡 深度启发');
    assert(state.tagDraft === '旧标签', '预设二次切换应从草稿中移除');
    controller.toggleTagPreset('💡 深度启发');
    controller.toggleTagPreset('旧标签');
    assert(state.tagDraft === '💡 深度启发', '草稿应随预设增删流转');

    assert(await controller.saveTagEditor() === true, '保存应成功');
    assert(saved.length === 1 && bookTarget.tags.length === 1 && bookTarget.tags[0] === '💡 深度启发',
      '落盘标签应为去重后的草稿内容');
    assert(fullSaves.length === 0, '标签保存不得回退为整书落盘');
    assert(Number.isSafeInteger(bookTarget.updatedAt) && bookTarget.updatedAt <= Date.now(),
      'updatedAt 必须为毫秒安全整数时间戳');
    assert(Number.isSafeInteger(saved[0].updatedAt), '落盘载荷时间戳必须通过安全整数断言');
    assert(!('chapters' in saved[0]) && !('notes' in saved[0]),
      '标签落盘载荷不得携带章节正文或笔记全集');
    assert(saved[0] !== bookProxy && saved[0].id === 'bk-tag',
      '窄载荷必须携带目标标识并脱离响应式 Proxy 引用');
    assert(Object.getPrototypeOf(saved[0]) === Object.prototype
      && JSON.stringify(saved[0].tags) === JSON.stringify(['💡 深度启发']),
      '落盘载荷应为干净纯对象快照');
    assert(state.tagEditorBookId === null && state.tagDraft === '',
      '保存后应关闭弹窗并清空草稿');
    assert(syncScheduled === 1 && heatmapRefreshed === 1, '保存后应调度同步并刷新热力图');

    state.tagEditorBookId = 'bk-missing';
    assert(await controller.saveTagEditor() === false, '目标书不存在时保存应静默失败');
    controller.closeTagEditor();
  }
  // ── 场景四补充：保存拒绝时保持草稿与弹窗，内存书不被污染 ──
  {
    const state = { tagEditorBookId: null, tagDraft: '' };
    const book = { id: 'bk-fail', tags: ['旧'], updatedAt: 1, chapters: [{ text: '正文' }] };
    let syncCount = 0;
    let fullSaves = 0;
    const controller = createModalController({
      state,
      getBooks: () => [book],
      updateBookFields: async () => { throw new Error('disk full'); },
      saveBookNow: async () => { fullSaves += 1; },
      scheduleSync: () => { syncCount += 1; },
      nextTick: (fn) => fn?.(),
      showToast: () => {},
    });

    controller.openTagEditor(book);
    state.tagDraft = '新标签';
    assert(await controller.saveTagEditor() === false, '落盘拒绝时 saveTagEditor 应返回 false');
    assert(state.tagEditorBookId === 'bk-fail' && state.tagDraft === '新标签',
      '保存失败必须保留弹窗与草稿供重试');
    assert(book.tags.length === 1 && book.tags[0] === '旧', '保存失败不得提前污染内存书籍');
    assert(fullSaves === 0, '窄字段事务失败不得回退为整书覆盖');
    assert(syncCount === 0, '保存失败不得调度云同步');
  }

  // ── 场景五：openModal 注册表契约与未登记弹层防御 ──
  {
    const state = { settings: { open: false } };
    const controller = createModalController({ state });
    assert(controller.openModal('settings') === 'settings', 'openModal 应回传弹层 ID');
    assert(controller.hasAnyOpenModal() === false, 'openModal 仅登记压栈，不改动 state');
    let thrown = null;
    try { controller.openModal('ghost'); } catch (error) { thrown = error; }
    assert(thrown instanceof TypeError, '未登记弹层应抛出 TypeError 防御');
  }

  return true;
}
