/**
 * @module ui/ai-chat-controller
 * @description AI 伴读多会话控制器。管理多会话列表、@ 技能联动、上下文组装及本地历史存储。
 *
 * 职责边界：
 *   - 多会话 CRUD（创建、切换、删除、清空）
 *   - 输入框 @ 技能匹配与下拉选中状态机
 *   - 会话引文与选区锚点管理
 *   - 会话持久化（经 deepToRaw 脱敏）
 *   - 会话滚动位置记忆
 *
 * 外部依赖：
 *   - state.chatSessions, state.activeSessionId（响应式状态）
 *   - state.aiProfiles, state.defaultModelId（模型配置）
 *   - state.aiSkills（技能列表）
 *   - ai-workspace: { serializeChatSessions, createChatSession, buildSessionTitle, normalizeAnchor }
 *   - Vue: { nextTick, computed, watch }
 *   - storage: { lsSet, lsGet, lsSetRaw }
 *   - utils: { deepToRaw }
 *
 * @fileoverview 纯 ESM 模块，零构建沙箱，无第三方依赖。
 */

import {
  serializeChatSessions,
  createChatSession,
  buildSessionTitle,
  normalizeChatSessions,
  normalizeAnchor,
  normalizeReasoningEffort,
  formatAIModelLabel,
} from '../services/ai-workspace.js';
import { STORAGE_KEYS } from '../config/constants.js';
import { createAssistantMarkdownRenderer } from '../services/markdown-renderer.js';

/**
 * 创建 AI 会话控制器。
 *
 * @param {Object} context 依赖注入上下文
 * @param {Object} context.state Vue 响应式状态（含 AI Profile、会话与输入态）
 * @param {Object} [context.aiService] AI 流式服务门面
 * @param {Function} [context.showToast] 轻量提示回调
 * @param {Function} [context.nextTick] Vue nextTick
 * @param {Function} [context.deepToRaw] 递归 Proxy 脱敏工具
 * @param {{lsSet?: Function, lsGet?: Function, lsSetRaw?: Function}} [context.storage] 持久化句柄
 * @param {Function} [context.computed] Vue computed
 * @param {Function} [context.watch] Vue watch
 * @param {Object} [context.aiInputHost] 输入框 DOM ref
 * @param {Object} [context.aiMessagesHost] 消息区 DOM ref
 * @param {Function} [context.isRestoringBackup] 冷备恢复态读取器
 * @param {Function} [context.openAiPane] 打开 AI 右栏
 * @param {Function} [context.onPersisted] 持久化完成后的单向通知
 * @param {Function} [context.onSessionChange] 会话切换通知
 * @returns {Object} 控制器动作闭包
 */
export function createAiChatController(context = {}) {
  const state = context.state;
  if (!state || typeof state !== 'object') {
    throw new Error('createAiChatController 需要注入响应式 state');
  }
  const aiService = context.aiService || {};
  const showToast = typeof context.showToast === 'function' ? context.showToast : () => {};
  const nextTick = typeof context.nextTick === 'function'
    ? context.nextTick
    : () => Promise.resolve();
  const deepToRaw = typeof context.deepToRaw === 'function' ? context.deepToRaw : value => value;
  const storage = context.storage || {};
  const lsSet = typeof storage.lsSet === 'function' ? storage.lsSet : () => false;
  const lsSetRaw = typeof storage.lsSetRaw === 'function'
    ? storage.lsSetRaw
    : (key, value) => lsSet(key, value);
  const computed = typeof context.computed === 'function'
    ? context.computed
    : fn => ({ get value() { return fn(); } });
  const watch = typeof context.watch === 'function' ? context.watch : null;
  const aiInputHost = context.aiInputHost;
  const aiMessagesHost = context.aiMessagesHost;
  const documentRef = context.documentRef || globalThis.document;
  const isRestoringBackup = typeof context.isRestoringBackup === 'function'
    ? context.isRestoringBackup
    : () => false;
  const openAiPane = typeof context.openAiPane === 'function' ? context.openAiPane : () => {};
  const onPersisted = context.onPersisted;
  const onSessionChange = context.onSessionChange;

  if (!Array.isArray(state.chatSessions)) state.chatSessions = [];
  if (!Array.isArray(state.aiProfiles)) state.aiProfiles = [];
  if (!Array.isArray(state.aiSkills)) state.aiSkills = [];
  if (typeof state.aiSessionDrawerOpen !== 'boolean') state.aiSessionDrawerOpen = false;
  if (!state.aiSessionGroupToggles || typeof state.aiSessionGroupToggles !== 'object'
    || Array.isArray(state.aiSessionGroupToggles)) {
    state.aiSessionGroupToggles = {};
  }
  for (const session of state.chatSessions) {
    session.bookId = String(session.bookId ?? '').trim() || null;
    session.bookTitle = String(session.bookTitle ?? '').trim() || null;
    session.chapterTitle = String(session.chapterTitle ?? '').trim() || null;
  }
  if (!state.chatSessions.length && typeof storage.lsGet === 'function') {
    const normalized = normalizeChatSessions(
      storage.lsGet(STORAGE_KEYS.AI_CHAT_SESSIONS, null),
      state.defaultModelId,
    );
    state.chatSessions.push(...normalized.sessions);
    state.activeSessionId = normalized.activeSessionId;
  }

  // ───────────────────────────── 内部状态 ─────────────────────────────

  let sessionPersistTimer = 0;
  const dirtyPersistence = new Set();
  let initializing = true;
  const sessionStreams = new Map();
  const pendingReplyFrames = new Set();
  let markdownMessages;
  let renderMarkdown = createAssistantMarkdownRenderer();
  const sessionHistory = [];
  let stopWatchers = [];
  let disposed = false; // 销毁守卫标志
  let skillMenuTrigger = ''; // 'button' | 'mention'
  let documentDismissBound = false;

  // ───────────────────────────── 计算属性 ─────────────────────────────

  /** 去掉输入开头的 @技能名，避免发送时与 user 消息前缀重复。 */
  function stripLeadingSkillMention(value) {
    const text = String(value || '').trim();
    const match = text.match(/^@([^\s@]+)\s*/u);
    if (!match) return text;
    const known = (Array.isArray(state.aiSkills) ? state.aiSkills : [])
      .some(skill => String(skill.name || '').trim() === match[1]);
    return known ? text.slice(match[0].length).trim() : text;
  }

  /** 按使用频次降序排列技能，频次相同时按名称稳定排序。 */
  function sortedSkills() {
    return [...(Array.isArray(state.aiSkills) ? state.aiSkills : [])]
      .sort((left, right) => {
        const usageDiff = (Number(right?.usageCount) || 0) - (Number(left?.usageCount) || 0);
        if (usageDiff) return usageDiff;
        return String(left?.name || '').localeCompare(String(right?.name || ''));
      });
  }

  /**
   * 过滤后的技能菜单列表（响应式）。
   * 仅在 @ / [+] 菜单打开时按查询文本过滤，并始终按 usageCount 降序。
   */
  const filteredAISkills = computed(() => {
    if (!state.aiInputMentionOpen) return [];
    const query = String(state.aiInputMentionQuery || '').trim().toLowerCase();
    const skills = sortedSkills();
    if (!query) return skills;
    return skills.filter(skill =>
      String(skill.name ?? '').toLowerCase().includes(query));
  });

  const currentSession = computed(() =>
    state.chatSessions.find(session => session.id === state.activeSessionId)
    || state.chatSessions[0]
    || null);
  const defaultAIProfile = computed(() =>
    state.aiProfiles.find(profile => profile.id === state.defaultModelId)
    || state.aiProfiles[0]
    || null);
  const currentAIProfile = computed(() =>
    state.aiProfiles.find(profile => profile.id === currentSession.value?.modelId)
    || defaultAIProfile.value);
  const isStreaming = computed(() => currentSession.value?.busy === true);

  /** 复用当前消息列表的安全 HTML，兼容模板的原有两个参数。 */
  function renderAssistantMarkdown(markdown, streaming = false) {
    const messages = currentSession.value?.messages;
    if (markdownMessages !== messages) {
      markdownMessages = messages;
      renderMarkdown = createAssistantMarkdownRenderer();
    }
    return renderMarkdown(markdown, streaming);
  }

  const skillMenuOpen = computed(() => state.aiInputMentionOpen === true);
  const canSend = computed(() => {
    const session = currentSession.value;
    if (!session || session.busy) return false;
    const query = stripLeadingSkillMention(session.input);
    const hasContext = Boolean(query || String(session.quote || '').trim());
    return hasContext;
  });
  const selectedSkillName = computed(() => {
    const selectedId = currentSession.value?.selectedSkillId;
    const skill = (state.aiSkills || []).find(item => item.id === selectedId)
      || null;
    return skill?.name || '';
  });
  const sessionDrawerOpen = computed(() => state.aiSessionDrawerOpen === true);
  /** 顶部 Tab：当前书籍会话优先，并保证活动会话始终有可见入口。 */
  const currentBookSessions = computed(() => {
    const sessions = Array.isArray(state.chatSessions) ? state.chatSessions : [];
    const currentBookId = state.currentBook?.id || null;
    const scoped = currentBookId
      ? sessions.filter(session => session.bookId === currentBookId)
      : [];
    const active = sessions.find(session => session.id === state.activeSessionId) || null;
    if (active && !scoped.some(session => session.id === active.id)) {
      return [active, ...scoped];
    }
    return scoped.length ? scoped : sessions;
  });
  /** 抽屉按书籍折叠：当前书默认展开，其它书籍与自由漫游默认收起。 */
  const sessionGroups = computed(() => {
    const currentBookId = state.currentBook?.id || null;
    const sessions = [...(Array.isArray(state.chatSessions) ? state.chatSessions : [])]
      .sort((left, right) => (Number(right.updatedAt) || 0) - (Number(left.updatedAt) || 0));
    const byId = new Map();
    for (const session of sessions) {
      const groupId = session.bookId ? `book:${session.bookId}` : 'general';
      let group = byId.get(groupId);
      if (!group) {
        const isCurrentBook = Boolean(session.bookId && session.bookId === currentBookId);
        group = {
          id: groupId,
          bookId: session.bookId || null,
          isCurrentBook,
          label: session.bookId
            ? `${isCurrentBook ? '📖 本书 · ' : '📚 '}《${session.bookTitle || '未知书籍'}》`
            : '💬 自由漫游',
          items: [],
          updatedAt: 0,
        };
        byId.set(groupId, group);
      }
      group.items.push(session);
      if (!group.updatedAt) group.updatedAt = Number(session.updatedAt) || 0;
    }
    const toggles = state.aiSessionGroupToggles || {};
    const groups = [...byId.values()];
    for (const group of groups) {
      group.hasActive = group.items.some(session => session.id === state.activeSessionId);
      group.expanded = toggles[group.id] !== undefined
        ? toggles[group.id] === true
        : group.isCurrentBook;
    }
    groups.sort((left, right) => {
      if (left.isCurrentBook !== right.isCurrentBook) return left.isCurrentBook ? -1 : 1;
      if ((left.id === 'general') !== (right.id === 'general')) return left.id === 'general' ? 1 : -1;
      return right.updatedAt - left.updatedAt;
    });
    return groups;
  });

  // ───────────────────────────── 工具函数 ─────────────────────────────

  /** 记录最近激活顺序，关闭当前 Tab 时按 LIFO 回退。 */
  function rememberSession(sessionId) {
    if (!sessionId) return;
    const index = sessionHistory.indexOf(sessionId);
    if (index >= 0) sessionHistory.splice(index, 1);
    sessionHistory.unshift(sessionId);
  }

  /** 解析关闭当前会话后的 LIFO 回退目标。 */
  function previousSessionId(excludeId) {
    const exists = id => state.chatSessions.some(session => session.id === id);
    return sessionHistory.find(id => id !== excludeId && exists(id)) || '';
  }

  /**
   * 获取当前活动会话，必要时修复失效的活动 ID。
   * @returns {Object|null} 会话对象
   */
  function getActiveSession() {
    let session = state.chatSessions.find(item => item.id === state.activeSessionId);
    if (!session) {
      session = state.chatSessions[0] || null;
      state.activeSessionId = session?.id || '';
    }
    if (session) rememberSession(session.id);
    return session;
  }

  /**
   * 获取会话绑定的模型配置。
   * @param {Object} session 会话对象
   * @returns {Object|null} 模型配置对象
   */
  function profileForSession(session) {
    const profiles = Array.isArray(state.aiProfiles) ? state.aiProfiles : [];
    const profile = profiles.find(item => item.id === session?.modelId) || profiles[0] || null;
    if (session && profile && session.modelId !== profile.id) session.modelId = profile.id;
    return profile;
  }

  /** 解析新建会话使用的模型：优先实时读取默认模型，失效时回退模型池首项。 */
  function defaultProfileForNewSession() {
    const profiles = Array.isArray(state.aiProfiles) ? state.aiProfiles : [];
    const requestedId = String(state.defaultModelId || '');
    return profiles.find(profile => profile.id === requestedId) || profiles[0] || null;
  }

  /**
   * 记录当前消息区滚动位置，供切换 Tab 时恢复视觉上下文。
   */
  function rememberAIScroll() {
    const session = getActiveSession();
    if (session && aiMessagesHost?.value) session.scrollTop = aiMessagesHost.value.scrollTop;
  }

  /** 将当前激活 Tab 平滑滚入视口中央。 */
  function scrollActiveSessionTabIntoView() {
    const doc = documentRef;
    if (!doc?.querySelectorAll || !state.activeSessionId) return;
    const tabs = Array.from(doc.querySelectorAll('.ai-session-tabs [data-session-id]') || []);
    const activeTab = tabs.find(tab => tab.dataset?.sessionId === state.activeSessionId);
    activeTab?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'center' });
  }

  /**
   * 将内核选区转为会话锚点。
   * range 仅驻留内存，持久化时由 workspace 序列化器剥离。
   * @param {Object} data 阅读内核 select 事件载荷
   * @returns {Object|null} 选区锚点
   */
  function selectionAnchor(data) {
    if (!data || typeof data !== 'object') return null;
    const anchor = normalizeAnchor({ ...data, bookId: state.currentBook?.id || '' });
    anchor.range = data.range || null;
    return anchor;
  }

  /** 捕获当前阅读中的书籍/章节快照，作为新会话的血统字段。 */
  function currentBookLineage() {
    const book = state.currentBook || null;
    const tocEntry = Number.isSafeInteger(state.activeTocIndex)
      ? state.toc?.[state.activeTocIndex]
      : null;
    return {
      bookId: book?.id || null,
      bookTitle: book?.title || null,
      chapterTitle: tocEntry?.label || book?.lastChapterTitle || null,
    };
  }

  // ───────────────────────────── 动作方法 ─────────────────────────────

  /**
   * 创建新会话并自动生成首句标题。
   * @param {string} [quoteContext] 引文上下文（用于生成标题）
   * @returns {Object} 新创建的会话对象
   */
  function createSession(quoteContext) {
    rememberAIScroll();
    closeAIInputMention();
    closeSessionDrawer();
    const currentProfile = defaultProfileForNewSession();
    const session = createChatSession({
      modelId: currentProfile?.id || '',
      index: state.chatSessions.length + 1,
      ...currentBookLineage(),
    });
    if (typeof quoteContext === 'string' && quoteContext.trim()) {
      session.quote = quoteContext.trim();
    }
    state.chatSessions.push(session);
    state.activeSessionId = session.id;
    rememberSession(session.id);
    schedulePersistence();
    nextTick(() => {
      if (aiMessagesHost?.value) aiMessagesHost.value.scrollTop = 0;
      resizeAIInput();
    });
    return session;
  }

  /**
   * 切换当前激活会话。
   * @param {string} sessionId 目标会话 ID
   * @returns {Promise<void>}
   */
  async function switchSession(sessionId) {
    closeSessionDrawer();
    if (sessionId === state.activeSessionId) return;
    rememberAIScroll();
    if (!state.chatSessions.some(session => session.id === sessionId)) return;
    closeAIInputMention();
    state.activeSessionId = sessionId;
    rememberSession(sessionId);
    schedulePersistence();
    await nextTick();
    if (aiMessagesHost?.value) {
      aiMessagesHost.value.scrollTop = getActiveSession()?.scrollTop || 0;
    }
    resizeAIInput();
    if (onSessionChange) onSessionChange(sessionId);
  }

  /** 打开会话分组抽屉；与技能菜单互斥。 */
  function openSessionDrawer() {
    closeAIInputMention();
    state.aiSessionDrawerOpen = true;
  }

  function closeSessionDrawer() {
    state.aiSessionDrawerOpen = false;
  }

  function toggleSessionDrawer() {
    if (state.aiSessionDrawerOpen) closeSessionDrawer();
    else openSessionDrawer();
  }

  /** 从抽屉切换会话并立即收起抽屉。 */
  async function selectSessionFromDrawer(sessionId) {
    closeSessionDrawer();
    await switchSession(sessionId);
  }

  /** 手风琴分组开合：当前书籍默认展开，其它分组默认收起。 */
  function toggleSessionGroup(groupId) {
    const group = sessionGroups.value.find(item => item.id === groupId);
    if (!group) return;
    state.aiSessionGroupToggles[groupId] = !group.expanded;
  }

  /**
   * 删除会话（支持保留最后兜底会话）。
   * @param {string} sessionId 目标会话 ID
   * @returns {Promise<void>}
   */
  async function deleteSession(sessionId) {
    const index = state.chatSessions.findIndex(session => session.id === sessionId);
    if (index < 0) return;
    closeAIInputMention();
    sessionStreams.get(sessionId)?.abort();
    sessionStreams.delete(sessionId);
    const wasActive = state.activeSessionId === sessionId;
    const historyIndex = sessionHistory.indexOf(sessionId);
    if (historyIndex >= 0) sessionHistory.splice(historyIndex, 1);
    state.chatSessions.splice(index, 1);
    if (!state.chatSessions.length) {
      const currentProfile = defaultProfileForNewSession();
      const fallbackSession = createChatSession({
        modelId: currentProfile?.id || '',
        title: '新会话 1',
        index: 1,
        ...currentBookLineage(),
      });
      state.chatSessions.push(fallbackSession);
      rememberSession(fallbackSession.id);
    }
    if (wasActive) {
      const fallbackId = previousSessionId(sessionId);
      const next = state.chatSessions.find(session => session.id === fallbackId)
        || state.chatSessions[Math.min(index, state.chatSessions.length - 1)]
        || null;
      state.activeSessionId = next?.id || '';
      if (next) rememberSession(next.id);
    }
    schedulePersistence();
    await nextTick();
    if (aiMessagesHost?.value) {
      aiMessagesHost.value.scrollTop = getActiveSession()?.scrollTop || 0;
    }
  }

  /**
   * 清空当前会话消息流。
   * 在清空前先中断正在生成的流，避免后台 Token 消耗与 busy 锁死。
   * @returns {Object|null} 被清空的会话对象
   */
  function clearCurrentSession() {
    const session = getActiveSession();
    if (!session) return null;

    // 流守卫：中断当前会话的流式请求
    const controller = sessionStreams.get(session.id);
    if (controller) {
      controller.abort();
      sessionStreams.delete(session.id);
    }

    // 强制重置 busy 锁
    session.busy = false;

    // 清空消息与引文
    session.messages = [];
    session.quote = '';
    session.anchor = null;
    session.updatedAt = Date.now();
    schedulePersistence();
    return session;
  }

  /**
   * 拦截输入框上下键与回车选中技能。
   * 优先处理 Escape 键关闭菜单，支持 Tab 键确认选中。
   * @param {KeyboardEvent} event textarea 键盘事件
   * @returns {void}
   */
  function handleMentionKeydown(event) {
    if (!state.aiInputMentionOpen || event?.isComposing
      || event?.keyCode === 229 || event?.which === 229
      || event?.ctrlKey || event?.metaKey || event?.altKey) return;

    // 优先处理 Escape 键（无论候选列表是否为空）
    if (event.key === 'Escape') {
      event.preventDefault();
      closeAIInputMention();
      return;
    }

    const skills = filteredAISkills.value;
    if (!skills.length) return;

    const current = Math.min(Math.max(state.aiInputMentionIndex, 0), skills.length - 1);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      state.aiInputMentionIndex = (current + delta + skills.length) % skills.length;
      return;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      insertMentionSkill(skills[current]);
    }
  }

  /**
   * 向输入框插入选定 @Skill。
   * @param {Object} skill 选中的技能对象
   * @returns {Promise<void>}
   */
  async function insertMentionSkill(skill) {
    if (disposed || !skill) return; // 异步防御守卫
    const session = getActiveSession();
    if (!session) return;
    const insertMention = skillMenuTrigger !== 'button';
    const value = String(session.input || '');
    const caret = Math.min(Math.max(state.aiInputCaretPosition, 0), value.length);
    let start = caret;
    let nextCaret = insertMention ? caret : value.length;
    if (insertMention) {
      start = caret - String(state.aiInputMentionQuery || '').length - 1;
      if (start < 0 || value[start] !== '@') {
        start = value.lastIndexOf('@', Math.max(0, caret - 1));
        if (start < 0) start = caret;
      }
      const insertion = `@${String(skill.name || '').trim()} `;
      session.input = `${value.slice(0, start)}${insertion}${value.slice(caret)}`;
      nextCaret = start + insertion.length;
    }
    session.selectedSkillId = skill.id || '';
    session.updatedAt = Date.now();
    closeAIInputMention();
    schedulePersistence();
    await nextTick();
    const input = aiInputHost?.value;
    state.aiInputCaretPosition = Math.min(nextCaret, String(session.input || '').length);
    if (input) {
      input.focus();
      input.setSelectionRange(state.aiInputCaretPosition, state.aiInputCaretPosition);
      resizeAIInput(input);
    }
  }

  /** 保留失败写入的脏标记，直到对应数据实际写入成功。 */
  function recordPersistenceResult(key, saved, label) {
    if (saved === true) {
      dirtyPersistence.delete(key);
      return true;
    }
    const firstFailure = !dirtyPersistence.has(key);
    dirtyPersistence.add(key);
    if (firstFailure) {
      const notify = () => showToast(`${label}保存失败，请检查本地存储后重试`);
      if (initializing) {
        queueMicrotask(() => { if (!disposed && dirtyPersistence.has(key)) notify(); });
      } else {
        notify();
      }
    }
    return false;
  }

  /** 统一写入模型池，并维护默认模型、查词绑定与会话模型的单一事实来源。 */
  function persistProfiles() {
    if (disposed || isRestoringBackup()) return '';
    const profiles = Array.isArray(state.aiProfiles) ? state.aiProfiles : [];
    const validIds = new Set(profiles.map(profile => profile.id));
    if (
      state.dictConfig
      && state.dictConfig.boundModelId !== 'default'
      && !validIds.has(state.dictConfig.boundModelId)
    ) {
      state.dictConfig.boundModelId = 'default';
    }
    const fallbackId = validIds.has(state.defaultModelId)
      ? state.defaultModelId
      : profiles[0]?.id || '';
    if (state.defaultModelId !== fallbackId) state.defaultModelId = fallbackId;
    for (const profile of profiles) profile.isDefault = profile.id === state.defaultModelId;
    let sessionsRepaired = false;
    for (const session of state.chatSessions) {
      if (!validIds.has(session.modelId)) {
        session.modelId = fallbackId;
        sessionsRepaired = true;
      }
    }
    if (sessionsRepaired) schedulePersistence();
    const profilesSaved = lsSet(STORAGE_KEYS.AI_PROFILES, deepToRaw(profiles));
    const defaultSaved = lsSetRaw(STORAGE_KEYS.AI_DEFAULT_MODEL_ID, fallbackId);
    return recordPersistenceResult(STORAGE_KEYS.AI_PROFILES,
      profilesSaved === true && defaultSaved === true, 'AI 模型配置') ? fallbackId : '';
  }

  /** 持久化用户可编辑的 Skill 列表。 */
  function persistSkills() {
    if (disposed || isRestoringBackup()) return false;
    const saved = lsSet(STORAGE_KEYS.AI_SKILLS, deepToRaw(state.aiSkills || []));
    return recordPersistenceResult(STORAGE_KEYS.AI_SKILLS, saved, 'AI 技能');
  }

  /** 注册 Profile、Skill 与会话工作区的持久化监听。 */
  function startWatching() {
    if (!watch || stopWatchers.length) return;
    stopWatchers = [
      watch(() => [state.aiProfiles, state.defaultModelId], persistProfiles, { deep: true }),
      watch(() => state.aiSkills, persistSkills, { deep: true }),
      watch(
        () => [state.chatSessions, state.activeSessionId],
        schedulePersistence,
        { deep: true },
      ),
      watch(
        () => [state.activeSessionId, state.view, state.rightTab, state.currentBook?.id],
        () => { nextTick(() => scrollActiveSessionTabIntoView()); },
      ),
    ].filter(stop => typeof stop === 'function');
  }

  /** 停止持久化监听，避免卸载或冷备事务后产生迟到写入。 */
  function stopWatching() {
    for (const stop of stopWatchers) stop();
    stopWatchers = [];
  }

  /**
   * 立即把多会话工作区落盘，剥离 DOM Range 与流式临时字段。
   * @returns {boolean} 会话是否写入成功。
   */
  function persistSessions() {
    if (disposed || isRestoringBackup()) return false;
    for (const flush of pendingReplyFrames) flush();
    clearTimeout(sessionPersistTimer);
    sessionPersistTimer = 0;
    const saved = lsSet(
      STORAGE_KEYS.AI_CHAT_SESSIONS,
      serializeChatSessions(deepToRaw(state.chatSessions), state.activeSessionId),
    );
    const committed = recordPersistenceResult(STORAGE_KEYS.AI_CHAT_SESSIONS, saved, 'AI 会话');
    if (committed && !dirtyPersistence.size && typeof onPersisted === 'function') {
      try {
        onPersisted();
      } catch (error) {
        console.error('[ai-chat-controller] onPersisted callback error:', error);
      }
    }
    return committed;
  }

  /** 冲刷会话，并重试之前失败的模型与技能写入。 */
  function flushPersistence() {
    if (disposed || isRestoringBackup()) return false;
    if (dirtyPersistence.has(STORAGE_KEYS.AI_PROFILES)) persistProfiles();
    if (dirtyPersistence.has(STORAGE_KEYS.AI_SKILLS)) persistSkills();
    return persistSessions() && !dirtyPersistence.size;
  }

  /**
   * 使用防抖减少流式 token 对 localStorage 的写入压力。
   * 定时器生命周期完全由控制器内部管理，防抖 300ms。
   * @returns {void}
   */
  function schedulePersistence() {
    if (disposed || isRestoringBackup()) return; // 销毁/恢复守卫
    clearTimeout(sessionPersistTimer);
    sessionPersistTimer = setTimeout(persistSessions, 300);
  }

  /**
   * 将引文与正文坐标写入当前会话。
   * @param {string} text 引文文本
   * @param {Object|null} [anchor] 选区锚点
   * @returns {Object|null} 写入成功时返回会话对象
   */
  function setActiveSessionQuote(text, anchor = null) {
    if (typeof text !== 'string') return null;
    let session = getActiveSession();
    if (!session) {
      session = createChatSession({
        modelId: defaultProfileForNewSession()?.id || '',
        index: 1,
        ...currentBookLineage(),
      });
      state.chatSessions.push(session);
      state.activeSessionId = session.id;
      rememberSession(session.id);
    }
    session.quote = text.trim();
    session.anchor = anchor || null;
    session.updatedAt = Date.now();
    schedulePersistence();
    return session;
  }

  /**
   * 清空当前会话引文，但保留历史消息与当前输入。
   * @returns {Object|null} 会话对象
   */
  function clearActiveSessionQuote() {
    const session = getActiveSession();
    if (!session) return null;
    session.quote = '';
    session.anchor = null;
    session.updatedAt = Date.now();
    schedulePersistence();
    return session;
  }

  /**
   * 从笔记列表把引文送入当前 AI 会话，并保留可用的定位信息。
   * @param {Object} note 笔记对象
   * @param {Function} onOpenDrawer 打开右侧抽屉的回调
   * @returns {void}
   */
  function askAIAboutNote(note, onOpenDrawer) {
    if (!note || typeof note.quote !== 'string') return;
    setActiveSessionQuote(note.quote, normalizeAnchor({
      bookId: state.currentBook?.id || '',
      text: note.quote,
      cfi: note.cfi || '',
      pageNumber: note.pageNumber || null,
      rawData: note.rects?.length ? { rects: note.rects } : null,
    }));
    if (typeof onOpenDrawer === 'function') onOpenDrawer();
    else openAiPane();
  }

  /**
   * 设置会话绑定的模型；每个会话独立记忆模型选择。
   * @param {string} profileId 模型 ID
   * @returns {void}
   */
  function setSessionModel(profileId) {
    const session = getActiveSession();
    if (!session || !(state.aiProfiles || []).some(profile => profile.id === profileId)) return;
    session.modelId = profileId;
    session.updatedAt = Date.now();
    schedulePersistence();
  }

  /** 调整当前会话模型的思考强度；选择即时写入 Profile 与编辑草稿。 */
  function setProfileReasoningEffort(value) {
    const profile = profileForSession(getActiveSession());
    if (!profile) return;
    profile.reasoningEffort = normalizeReasoningEffort(value);
    if (state.settings?.aiEditingProfileId === profile.id && state.settings?.aiProfileDraft) {
      state.settings.aiProfileDraft.reasoningEffort = profile.reasoningEffort;
    }
    persistProfiles();
  }

  /** 记录技能使用频次；aiSkills 的响应式监听与显式落盘共同保证持久化。 */
  function recordSkillUsage(skillId) {
    const skill = (Array.isArray(state.aiSkills) ? state.aiSkills : [])
      .find(item => item.id === skillId);
    if (!skill) return;
    skill.usageCount = Math.max(0, Math.floor(Number(skill.usageCount) || 0)) + 1;
    persistSkills();
  }

  /** 发送当前会话：技能是可选项；未绑定技能时按普通对话发送。 */
  function sendAI() {
    const session = getActiveSession();
    if (!session || session.busy) return false;
    const skill = (state.aiSkills || []).find(item => item.id === session.selectedSkillId) || null;
    askAI(skill);
    return true;
  }

  /**
   * 取消当前会话绑定的技能；输入框里的 `@技能名` 由发送前净化处理。
   * @returns {boolean} 是否清除了绑定。
   */
  function clearSelectedSkill() {
    const session = getActiveSession();
    if (!session || !session.selectedSkillId) return false;
    session.selectedSkillId = '';
    session.updatedAt = Date.now();
    schedulePersistence();
    return true;
  }

  /**
   * 使用当前会话的 Skill、模型、引文、历史消息与临时问题发起一次流式请求。
   * 思考链与 reasoning 字段由 aiService 分离，正文不会回流控制标签。
   *
   * @param {{id?: string, name: string, prompt: string}|null} [skill] 当前 Skill；空值表示普通对话。
   * @returns {void}
   */
  function askAI(skill) {
    const session = getActiveSession();
    if (!session || session.busy) return;
    closeAIInputMention();
    closeSessionDrawer();
    const profile = profileForSession(session);
    if (!profile) {
      state.settings.open = true;
      showToast('请先在设置中添加一个 AI 模型');
      return;
    }
    const quote = String(session.quote || '').trim();
    const query = stripLeadingSkillMention(session.input);
    if (!quote && !query) {
      showToast('请输入问题，或先在正文划词后点击「🤖 问 AI」');
      return;
    }
    const buildMessages = aiService.buildAiContextMessages;
    const createMessage = aiService.createChatMessage;
    const streamChatCompletion = aiService.streamChatCompletion;
    if (
      typeof buildMessages !== 'function'
      || typeof createMessage !== 'function'
      || typeof streamChatCompletion !== 'function'
    ) {
      showToast('AI 服务未注入，暂时无法发起伴读请求');
      return;
    }
    let requestMessages;
    try {
      requestMessages = buildMessages({
        quote,
        bookTitle: state.currentBook?.title || '',
        skill: skill || undefined,
        chatHistory: session.messages || [],
        userPrompt: query,
      });
    } catch (error) {
      showToast(error.message);
      return;
    }
    if (!Array.isArray(session.messages)) session.messages = [];
    if (skill?.id) {
      session.selectedSkillId = skill.id;
      recordSkillUsage(skill.id);
    } else {
      session.selectedSkillId = '';
    }
    const anchor = session.anchor ? { ...session.anchor } : null;
    const now = Date.now();
    const skillName = String(skill?.name || '').trim();
    const userContent = skillName
      ? `${skillName}${query ? `：${query}` : ''}`
      : (query || '请解读这段引文');
    session.messages.push(createMessage('user', userContent, {
      quote,
      anchor,
      skillId: skill?.id || '',
      skillName,
      modelId: profile.id,
      modelName: profile.name,
      createdAt: now,
    }));
    session.messages.push(createMessage('assistant', '', {
      thinking: '',
      error: '',
      interrupted: false,
      streaming: true,
      quote,
      anchor,
      skillId: skill?.id || '',
      skillName,
      modelId: profile.id,
      modelName: profile.name,
      createdAt: now + 1,
    }));
    const reply = session.messages[session.messages.length - 1];
    session.input = '';
    session.busy = true;
    session.updatedAt = now;
    nextTick(() => resizeAIInput());
    if (/^新会话 \d+$/u.test(session.title)) {
      session.title = buildSessionTitle(skillName || '普通对话', quote || query);
    }
    const controller = new AbortController();
    let pendingContent = '';
    let pendingThinking = '';
    let cancelFrame = null;
    const flushReplyFrame = () => {
      pendingReplyFrames.delete(flushReplyFrame);
      cancelFrame?.();
      cancelFrame = null;
      if (pendingThinking) reply.thinking = String(reply.thinking || '') + pendingThinking;
      if (pendingContent) reply.content = String(reply.content || '') + pendingContent;
      pendingContent = '';
      pendingThinking = '';
    };
    const scheduleReplyFrame = () => {
      if (cancelFrame) return;
      pendingReplyFrames.add(flushReplyFrame);
      if (typeof globalThis.requestAnimationFrame === 'function' && !documentRef?.hidden) {
        const frame = globalThis.requestAnimationFrame(flushReplyFrame);
        cancelFrame = () => globalThis.cancelAnimationFrame?.(frame);
      } else {
        const timer = setTimeout(flushReplyFrame, 16);
        cancelFrame = () => clearTimeout(timer);
      }
    };
    controller.signal.addEventListener('abort', flushReplyFrame, { once: true });
    const finish = () => {
      controller.signal.removeEventListener('abort', flushReplyFrame);
      if (sessionStreams.get(session.id) === controller) {
        session.busy = false;
        sessionStreams.delete(session.id);
      }
      session.updatedAt = Date.now();
      schedulePersistence();
    };
    sessionStreams.set(session.id, controller);
    void (async () => {
      try {
        for await (const chunk of streamChatCompletion({
          baseUrl: profile.baseUrl,
          apiKey: profile.apiKey,
          model: profile.model,
          messages: requestMessages,
          temperature: profile.temperature,
          reasoningEffort: profile.reasoningEffort,
          signal: controller.signal,
        })) {
          if (controller.signal.aborted) break;
          const content = String(chunk.content || '');
          if (chunk.type === 'reasoning') pendingThinking += content;
          else pendingContent += content;
          scheduleReplyFrame();
          session.updatedAt = Date.now();
          schedulePersistence();
        }
        flushReplyFrame();
        reply.streaming = false;
        reply.interrupted = controller.signal.aborted;
        finish();
      } catch (error) {
        flushReplyFrame();
        reply.streaming = false;
        reply.interrupted = controller.signal.aborted || error?.name === 'AbortError';
        reply.error = reply.interrupted
          ? ''
          : `${error?.message || error}（请检查顶部模型或设置中的连接信息）`;
        finish();
      }
    })();
  }

  /** 将指定会话的流式消息封口，保留已生成正文与思考内容。 */
  function settleStoppedSession(session) {
    if (!session) return false;
    let changed = session.busy === true;
    session.busy = false;
    const messages = Array.isArray(session.messages) ? session.messages : [];
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role === 'assistant' && message.streaming) {
        message.streaming = false;
        message.interrupted = true;
        message.error = '';
        changed = true;
        break;
      }
    }
    if (changed) session.updatedAt = Date.now();
    return changed;
  }

  /**
   * 停止指定会话（缺省为当前会话）的生成。
   * 先移除并 abort 控制器，再立即封口消息，避免悬挂引用与永久 busy。
   * @param {string} [sessionId] 目标会话 ID。
   * @returns {boolean} 是否命中并中断了一个真实流式控制器。
   */
  function stopGeneration(sessionId = state.activeSessionId) {
    const session = state.chatSessions.find(item => item.id === sessionId) || null;
    if (!session) return false;
    closeAIInputMention();
    const controller = sessionStreams.get(session.id);
    sessionStreams.delete(session.id);
    if (controller) controller.abort();
    if (settleStoppedSession(session)) schedulePersistence();
    return Boolean(controller);
  }

  /** 兼容旧入口：仅停止当前活动会话，不影响其他 Tab 的并行请求。 */
  function stopAI() {
    return stopGeneration();
  }

  /** 中止全部流式请求、封口消息并释放会话 busy 锁。 */
  function abortAllStreams() {
    closeAIInputMention();
    closeSessionDrawer();
    const controllers = [...sessionStreams.values()];
    sessionStreams.clear();
    for (const controller of controllers) controller.abort();
    let changed = false;
    for (const session of state.chatSessions) {
      changed = settleStoppedSession(session) || changed;
    }
    if (changed) schedulePersistence();
  }

  /**
   * 收起 @ 技能菜单并清除本次过滤态。
   * @returns {void}
   */
  function closeAIInputMention() {
    state.aiInputMentionOpen = false;
    state.aiInputMentionIndex = 0;
    state.aiInputMentionQuery = '';
    skillMenuTrigger = '';
  }

  /** 打开完整技能菜单（[+] 入口），清空上一次 @ 查询。 */
  function openSkillMenu() {
    closeSessionDrawer();
    skillMenuTrigger = 'button';
    state.aiInputMentionOpen = true;
    state.aiInputMentionIndex = 0;
    state.aiInputMentionQuery = '';
  }

  /** [+] 与 @ 菜单共用开合状态，避免出现两个独立浮层。 */
  function toggleSkillMenu() {
    if (state.aiInputMentionOpen) closeAIInputMention();
    else openSkillMenu();
  }

  /** 将 textarea 高度限制在 84px~140px，并随内容弹性增长。 */
  function resizeAIInput(input = aiInputHost?.value) {
    if (!input || !input.style) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(140, Math.max(84, Number(input.scrollHeight) || 84))}px`;
  }

  /**
   * 根据输入光标前的最近一个 @ 片段，控制技能菜单的展开与过滤。
   * @param {InputEvent} event textarea 输入事件
   * @returns {void}
   */
  function handleAIInput(event) {
    const input = event?.target;
    if (!input || typeof input.value !== 'string') return;
    resizeAIInput(input);
    const value = input.value;
    const caret = Number.isSafeInteger(input.selectionStart) ? input.selectionStart : value.length;
    state.aiInputCaretPosition = caret;
    const mentionMatch = value.slice(0, caret).match(/@([^\s@]*)$/u);
    if (!mentionMatch) {
      closeAIInputMention();
      return;
    }
    skillMenuTrigger = 'mention';
    state.aiInputMentionOpen = true;
    state.aiInputMentionQuery = mentionMatch[1];
    state.aiInputMentionIndex = 0;
  }

  /** 文档级 Outside-Click：技能浮层仅豁免自身与 [+]，会话抽屉仅豁免自身与入口。 */
  function handleDocumentPointerDown(event) {
    // B-06：双浮层均闭合时首行短路，高频指针事件下零 DOM 祖先树遍历。
    if (state.aiInputMentionOpen !== true && state.aiSessionDrawerOpen !== true) return;
    const target = event?.target;
    const insideSkillMenu = Boolean(target?.closest?.('.ai-skill-menu, .ai-dock-plus'));
    if (state.aiInputMentionOpen && !insideSkillMenu) closeAIInputMention();
    const insideSessionDrawer = Boolean(target?.closest?.('.ai-session-drawer, .ai-session-drawer-trigger'));
    if (state.aiSessionDrawerOpen && !insideSessionDrawer) closeSessionDrawer();
  }

  /** 全局 Esc：同时收起技能浮层与会话抽屉。 */
  function handleDocumentKeyDown(event) {
    if (event?.key !== 'Escape') return;
    closeAIInputMention();
    closeSessionDrawer();
  }

  function bindDocumentDismiss() {
    if (documentDismissBound || typeof documentRef?.addEventListener !== 'function') return;
    documentRef.addEventListener('pointerdown', handleDocumentPointerDown, true);
    documentRef.addEventListener('keydown', handleDocumentKeyDown, true);
    documentDismissBound = true;
  }

  function unbindDocumentDismiss() {
    if (!documentDismissBound || typeof documentRef?.removeEventListener !== 'function') return;
    documentRef.removeEventListener('pointerdown', handleDocumentPointerDown, true);
    documentRef.removeEventListener('keydown', handleDocumentKeyDown, true);
    documentDismissBound = false;
  }

  /**
   * 获取流式控制器映射（用于停止生成）。
   * @returns {Map<string, AbortController>}
   */
  function getSessionStreams() {
    return sessionStreams;
  }

  /**
   * 设置流式控制器（用于发起请求时注册）。
   * @param {string} sessionId 会话 ID
   * @param {AbortController} controller 流式控制器
   * @returns {void}
   */
  function setSessionStream(sessionId, controller) {
    sessionStreams.set(sessionId, controller);
  }

  /**
   * 清理未完成的持久化防抖句柄与事件监听。
   * 设置销毁守卫标志，阻断后续所有持久化与异步回流任务。
   * @returns {void}
   */
  function cleanup() {
    disposed = true; // 设置销毁守卫
    clearTimeout(sessionPersistTimer);
    sessionPersistTimer = 0;
    stopWatching();
    unbindDocumentDismiss();
    abortAllStreams();
    closeAIInputMention();
    closeSessionDrawer();
  }

  /** 从临时停流状态恢复控制器；仅在宿主确认继续运行时调用。 */
  function reset() {
    disposed = false;
    startWatching();
    bindDocumentDismiss();
  }

  bindDocumentDismiss();
  startWatching();
  persistProfiles();
  persistSkills();
  persistSessions();
  initializing = false;
  nextTick(() => scrollActiveSessionTabIntoView());

  // ───────────────────────────── 导出接口 ─────────────────────────────

  return {
    // 计算属性
    filteredAISkills,
    currentSession,
    currentAIProfile,
    defaultAIProfile,
    isStreaming,
    skillMenuOpen,
    canSend,
    selectedSkillName,
    currentBookSessions,
    sessionGroups,
    sessionDrawerOpen,
    formatAIModelLabel,

    // 助手消息 Markdown 安全渲染（v-html 专用）
    renderAssistantMarkdown,

    // 会话 CRUD
    createSession,
    switchSession,
    deleteSession,
    clearCurrentSession,
    activateChatSession: switchSession,
    addChatSession: createSession,
    closeChatSession: deleteSession,
    toggleSessionDrawer,
    openSessionDrawer,
    closeSessionDrawer,
    selectSessionFromDrawer,
    toggleSessionGroup,

    // 引文管理
    setActiveSessionQuote,
    clearActiveSessionQuote,
    askAIAboutNote,
    selectionAnchor,
    rememberAIScroll,

    // 模型绑定
    setSessionModel,
    setProfileReasoningEffort,
    profileForSession,
    getActiveSession,

    // @ 技能联动
    handleMentionKeydown,
    insertMentionSkill,
    handleAIInput,
    closeAIInputMention,
    openSkillMenu,
    toggleSkillMenu,
    handleAIInputKeydown: handleMentionKeydown,
    selectAISkill: insertMentionSkill,
    clearSelectedSkill,

    // 持久化
    flushPersistence,
    schedulePersistence,
    persistProfiles,
    persistSkills,
    persistAIProfiles: persistProfiles,
    persistAISkills: persistSkills,
    flushAIPersistence: flushPersistence,
    scheduleAIPersistence: schedulePersistence,

    // 问答流式调度
    askAI,
    sendAI,
    stopAI,
    stopGeneration,
    abortCurrentTask: stopGeneration,
    abortAllStreams,

    // 流式控制
    getSessionStreams,
    setSessionStream,

    // 清理
    cleanup,
    reset,
  };
}

// ───────────────────────────── 自测套件 ─────────────────────────────

/**
 * 纯内存自测套件。
 * 断言覆盖：
 *   - 多会话 CRUD 状态自洽断言
 *   - 输入框 @ 技能正则过滤与补全结果断言
 *   - 持久化脱敏安全断言（无 Proxy 残留）
 *
 * @returns {Promise<boolean>} 全部通过返回 true，否则抛出 Error
 */
export async function __testAiChatControllerSuite() {
  const assert = (c, m) => { if (!c) throw new Error(`[ai-chat-controller] ${m}`); };
  const state = {
    chatSessions: [],
    activeSessionId: '',
    aiProfiles: [
      { id: 'p1', name: 'GPT-4', model: 'gpt-4', reasoningEffort: 'medium' },
      { id: 'p2', name: 'Claude', model: 'claude-3', reasoningEffort: 'low' },
    ],
    defaultModelId: 'p1',
    aiSkills: [
      { id: 's1', name: '翻译', prompt: 'Translate', usageCount: 1 },
      { id: 's2', name: '总结', prompt: 'Summarize', usageCount: 6 },
      { id: 's3', name: '解释', prompt: 'Explain', usageCount: 3 },
    ],
    aiInputMentionOpen: false,
    aiInputMentionIndex: 0,
    aiInputMentionQuery: '',
    aiInputCaretPosition: 0,
    currentBook: { id: 'book_1', title: '测试书', lastChapterTitle: '第一章' },
    toc: [],
    activeTocIndex: null,
    settings: {
      open: false,
      aiEditingProfileId: '',
      aiProfileDraft: { reasoningEffort: 'medium' },
    },
    dictConfig: { boundModelId: 'p1' },
  };
  let writeCount = 0;
  let rawCalls = 0;
  let openDrawerCalls = 0;
  const stoppedWatchers = [];
  const documentListeners = new Map();
  const documentRef = {
    addEventListener(type, handler, capture = false) {
      const key = `${type}:${capture === true}`;
      if (!documentListeners.has(key)) documentListeners.set(key, new Set());
      documentListeners.get(key).add(handler);
    },
    removeEventListener(type, handler, capture = false) {
      documentListeners.get(`${type}:${capture === true}`)?.delete(handler);
    },
  };
  const dispatchPointerDown = target => {
    const event = { target };
    for (const handler of documentListeners.get('pointerdown:true') || []) handler(event);
  };
  const dispatchKeyDown = key => {
    const event = { key };
    for (const handler of documentListeners.get('keydown:true') || []) handler(event);
  };
  const storage = {
    lsSet: () => { writeCount += 1; return true; },
    lsSetRaw: () => { writeCount += 1; return true; },
  };
  const computed = fn => ({ get value() { return fn(); } });
  const watch = () => () => stoppedWatchers.push(true);
  const deepToRaw = value => { rawCalls += 1; return value; };
  const aiService = {
    buildAiContextMessages: ({ quote, userPrompt }) => [{ role: 'user', content: userPrompt || quote }],
    createChatMessage: (role, content, extra = {}) => ({ ...extra, role, content }),
    async *streamChatCompletion() {
      yield { type: 'reasoning', content: '内部思考' };
      yield { type: 'content', content: '正式回答' };
    },
  };
  const controller = createAiChatController({
    state,
    aiService,
    showToast: () => {},
    nextTick: () => Promise.resolve(),
    deepToRaw,
    storage,
    computed,
    watch,
    documentRef,
    openAiPane: () => { openDrawerCalls += 1; },
  });

  assert(typeof controller.handleAIInputKeydown === 'function', '模板别名 handleAIInputKeydown 必须是函数');
  assert(typeof controller.selectAISkill === 'function', '模板别名 selectAISkill 必须是函数');
  assert(controller.handleAIInputKeydown === controller.handleMentionKeydown,
    'handleAIInputKeydown 应指向 handleMentionKeydown');
  assert(controller.selectAISkill === controller.insertMentionSkill,
    'selectAISkill 应指向 insertMentionSkill');
  assert(controller.abortCurrentTask === controller.stopGeneration,
    'abortCurrentTask 应指向 stopGeneration');
  assert((documentListeners.get('pointerdown:true')?.size || 0) === 1,
    '控制器应绑定文档级 pointerdown 关闭监听');
  assert((documentListeners.get('keydown:true')?.size || 0) === 1,
    '控制器应绑定文档级 keydown 监听');

  // 会话新增、激活与 LIFO 关闭回退
  const s1 = controller.createSession('第一段');
  const s2 = controller.createSession('第二段');
  const s3 = controller.createSession('第三段');
  assert(state.chatSessions.length === 3, '应创建三个会话');
  assert(state.activeSessionId === s3.id, '新会话应自动激活');
  assert(s1.bookId === 'book_1' && s1.bookTitle === '测试书' && s1.chapterTitle === '第一章',
    '新建会话应捕获当前书籍与章节血统');
  await controller.switchSession(s1.id);
  assert(state.activeSessionId === s1.id, '应切换到指定会话');
  await controller.closeChatSession(s1.id);
  assert(state.activeSessionId === s3.id, '关闭当前 Tab 应 LIFO 回退到上一个活跃会话');
  await controller.closeChatSession(s3.id);
  assert(state.activeSessionId === s2.id, '继续关闭应回退到更早的活跃会话');
  await controller.closeChatSession(s2.id);
  assert(state.chatSessions.length === 1, '关闭最后一个会话应自动创建兜底会话');
  assert(/^新会话 \d+$/u.test(state.chatSessions[0].title), '兜底会话标题应符合规范');
  assert(state.chatSessions[0].bookId === 'book_1', '兜底会话应继承当前书籍血统');

  // 会话血统分组与顶部 Tab 聚焦
  const otherSession = createChatSession({ modelId: 'p1', bookId: 'book_2', bookTitle: '另一本书' });
  const generalSession = createChatSession({ modelId: 'p1' });
  state.chatSessions.push(otherSession, generalSession);
  state.activeSessionId = state.chatSessions[0].id;
  const groups = controller.sessionGroups.value;
  const bookGroup = groups.find(group => group.isCurrentBook);
  const otherGroup = groups.find(group => group.bookId === 'book_2');
  const generalGroup = groups.find(group => group.id === 'general');
  assert(bookGroup.items.every(session => session.bookId === 'book_1'), '本书分组混入其它血统');
  assert(bookGroup.label.includes('测试书') && bookGroup.expanded === true,
    '当前书籍分组应默认展开并展示书名');
  assert(otherGroup.items.some(session => session.id === otherSession.id)
    && otherGroup.items[0].bookTitle === '另一本书', '其它书籍分组缺少书名快照');
  assert(otherGroup.expanded === false && generalGroup.expanded === false,
    '其它书籍与自由漫游分组应默认折叠');
  assert(generalGroup.items.some(session => session.id === generalSession.id), '自由漫游分组缺失');
  controller.toggleSessionGroup(otherGroup.id);
  assert(controller.sessionGroups.value.find(group => group.id === otherGroup.id)?.expanded === true,
    '点击分组头部应展开对应书籍');
  controller.toggleSessionGroup(otherGroup.id);
  assert(controller.sessionGroups.value.find(group => group.id === otherGroup.id)?.expanded === false,
    '再次点击分组头部应折叠');
  assert(controller.currentBookSessions.value.every(session =>
    session.bookId === 'book_1' || session.id === state.activeSessionId), '顶部 Tab 未聚焦当前书籍');
  state.activeSessionId = otherSession.id;
  assert(controller.currentBookSessions.value[0].id === otherSession.id,
    '非本书活动会话应保留在顶部 Tab');
  state.activeSessionId = state.chatSessions[0].id;

  // 引文精准挂载与清空
  const note = {
    quote: '笔记原文',
    cfi: 'epubcfi(/6/4[ch1]!/4/2/1:0)',
    pageNumber: 7,
    rects: [{ x: 1, y: 2, w: 3, h: 4 }],
  };
  controller.askAIAboutNote(note);
  const quoted = controller.getActiveSession();
  assert(quoted.quote === note.quote, 'askAIAboutNote 应挂载笔记引文');
  assert(quoted.anchor?.bookId === 'book_1' && quoted.anchor?.cfi === note.cfi,
    'askAIAboutNote 应保留笔记定位锚点');
  assert(openDrawerCalls === 1, 'askAIAboutNote 应打开 AI 抽屉');
  controller.clearActiveSessionQuote();
  assert(quoted.quote === '' && quoted.anchor === null, '清空引文应同时清空锚点');
  assert(controller.setActiveSessionQuote({ type: 'PointerEvent' }) === null,
    '非字符串引文应被类型守卫拦截');
  assert(quoted.quote === '', '非法引文不得污染会话');

  // 模型与思考强度响应式变更
  controller.setSessionModel('p2');
  assert(controller.getActiveSession().modelId === 'p2', '会话模型应正确更新');
  state.settings.aiEditingProfileId = 'p2';
  controller.setProfileReasoningEffort('high');
  assert(state.aiProfiles[1].reasoningEffort === 'high', '思考强度应写入会话模型');
  assert(state.settings.aiProfileDraft.reasoningEffort === 'high',
    '思考强度应同步编辑草稿');

  // @ 技能过滤与插入
  controller.handleAIInput({ target: { value: '@翻译', selectionStart: 3 } });
  assert(state.aiInputMentionOpen === true, '@ 符号应触发菜单打开');
  assert(controller.filteredAISkills.value.length === 1, '@ 菜单应只显示匹配技能');
  controller.closeAIInputMention();
  assert(state.aiInputMentionOpen === false, '@ 菜单应可关闭');

  // [+] 频次菜单、技能绑定与发送按钮状态
  controller.openSkillMenu();
  assert(controller.skillMenuOpen.value === true, '[+] 应打开技能菜单');
  assert(controller.filteredAISkills.value[0].id === 's2', '技能菜单应按 usageCount 降序');
  assert(controller.canSend.value === false, '空输入时发送按钮应禁用');
  const composeTarget = controller.getActiveSession();
  composeTarget.input = '请总结';
  assert(controller.canSend.value === true, '有输入且有技能时发送按钮应启用');
  composeTarget.input = '';
  const insertTarget = controller.getActiveSession();
  insertTarget.input = '前缀';
  state.aiInputCaretPosition = 2;
  controller.openSkillMenu();
  await controller.selectAISkill(state.aiSkills[1]);
  assert(insertTarget.selectedSkillId === 's2', '[+] 菜单选择应绑定当前技能');
  assert(insertTarget.input === '前缀', '[+] 选择应绑定上下文而不污染输入');
  assert(state.aiInputMentionOpen === false, '选择技能后应关闭浮层');
  assert(controller.selectedSkillName.value === '总结', '选中技能名应可用于底座提示');
  const mentionTarget = controller.getActiveSession();
  mentionTarget.input = '@总结';
  controller.handleAIInput({ target: { value: '@总结', selectionStart: 3 } });
  await controller.selectAISkill(state.aiSkills[1]);
  assert(mentionTarget.input.trim() === '@总结', '@ 菜单选择应补全技能名');

  // Outside-Click 仅豁免 [+] 与浮层自身；Context/正文/消息流均应立即关闭
  controller.openSkillMenu();
  dispatchPointerDown({ closest: selector => selector.includes('.ai-skill-menu') ? {} : null });
  assert(controller.skillMenuOpen.value === true, '浮层内部指针不应关闭菜单');
  dispatchPointerDown({ closest: selector => selector.includes('.ai-dock-plus') ? {} : null });
  assert(controller.skillMenuOpen.value === true, '[+] 指针不应被全局监听关闭');
  dispatchPointerDown({ closest: () => null });
  assert(controller.skillMenuOpen.value === false, 'Context/正文等外部指针应关闭菜单');

  // B-06：双浮层闭合时首行早退，零 DOM 祖先树遍历；任一浮层打开时 Outside-Click 不受影响
  let closestCalls = 0;
  const probeTarget = { closest: () => { closestCalls += 1; return null; } };
  assert(controller.skillMenuOpen.value === false && controller.sessionDrawerOpen.value === false,
    'B-06 前置条件：技能浮层与会话抽屉均应为闭合态');
  for (let round = 0; round < 24; round += 1) dispatchPointerDown(probeTarget);
  assert(closestCalls === 0, '双浮层闭合时 24 次 pointerdown 不得触发任何 closest 祖先树遍历');
  assert(controller.skillMenuOpen.value === false && controller.sessionDrawerOpen.value === false,
    '早退短路不得误改浮层开合状态');
  dispatchPointerDown(undefined);
  dispatchPointerDown({});
  assert(closestCalls === 0, '空事件/无 target 事件在闭合态下同样必须安全早退不抛错');
  controller.openSkillMenu();
  dispatchPointerDown(probeTarget);
  assert(closestCalls > 0, '技能浮层打开后必须恢复祖先树查找');
  assert(controller.skillMenuOpen.value === false, '技能浮层打开后外部指针仍应关闭菜单');
  closestCalls = 0;
  controller.openSessionDrawer();
  dispatchPointerDown(probeTarget);
  assert(closestCalls > 0 && controller.sessionDrawerOpen.value === false,
    '会话抽屉打开后外部指针仍应关闭抽屉');
  closestCalls = 0;
  dispatchPointerDown(probeTarget);
  assert(closestCalls === 0 && controller.sessionDrawerOpen.value === false,
    '双浮层回落闭合态后应重新恢复零 DOM 开销早退');

  // 流式问答与思考链隔离
  const active = controller.getActiveSession();
  active.input = '请解释引文';
  controller.askAI({ id: 's1', name: '翻译', prompt: 'Translate' });
  for (let i = 0; i < 20 && active.busy; i += 1) await Promise.resolve();
  assert(active.messages.length === 2, '问答应写入 user/assistant 两条消息');
  assert(active.messages[1].content === '正式回答', '正文应写入 content');
  assert(active.messages[1].thinking === '内部思考', '思考字段应独立保存');
  assert(!active.messages[1].content.includes('内部思考'), '思考链不得泄漏到正文');
  assert(active.busy === false, '流式完成后应释放 busy 锁');
  assert(rawCalls > 0, '持久化前必须调用 deepToRaw 脱敏');

  // 发送按钮复用已绑定技能，并累计 usageCount
  const sendTarget = controller.getActiveSession();
  sendTarget.input = '@总结 请继续';
  sendTarget.selectedSkillId = 's2';
  const usageBeforeSend = state.aiSkills[1].usageCount;
  assert(controller.sendAI() === true, 'sendAI 应使用已绑定技能发送');
  for (let i = 0; i < 20 && sendTarget.busy; i += 1) await Promise.resolve();
  assert(sendTarget.messages.at(-2).content.includes('总结：请继续'), '发送内容应包含当前技能名');
  assert(!sendTarget.messages.at(-2).content.includes('@总结'), '发送时应剥离技能 mention');
  assert(state.aiSkills[1].usageCount === usageBeforeSend + 1, '发送后应累计技能频次');
  assert(controller.isStreaming.value === false, '发送完成后流式状态应复位');

  // 用户主动停止：释放控制器、封口消息并保留已生成内容
  const stopTarget = controller.getActiveSession();
  stopTarget.messages.push({
    role: 'assistant',
    content: '半截正文',
    thinking: '半截思考',
    streaming: true,
    interrupted: false,
    error: '',
  });
  stopTarget.busy = true;
  let abortCalls = 0;
  controller.setSessionStream(stopTarget.id, { abort() { abortCalls += 1; } });
  assert(controller.isStreaming.value === true, '流式状态应反映当前会话 busy');
  assert(controller.stopGeneration(stopTarget.id) === true, 'stopGeneration 应命中流式控制器');
  assert(abortCalls === 1, 'stopGeneration 应调用 abort()');
  assert(controller.isStreaming.value === false, '停止后流式状态应复位');
  const stoppedMessage = stopTarget.messages.at(-1);
  assert(stoppedMessage.streaming === false && stoppedMessage.interrupted === true,
    '停止后消息应封口并标记 interrupted');
  assert(stoppedMessage.error === '', '用户中断不应写入红色错误');
  assert(stoppedMessage.content === '半截正文' && stoppedMessage.thinking === '半截思考',
    '中断必须保留已生成正文与思考');
  assert(controller.getSessionStreams().size === 0, '停止后不得残留控制器引用');

  // 会话抽屉：分组入口、Outside-Click、Esc 与切换闭环
  controller.openSessionDrawer();
  assert(controller.sessionDrawerOpen.value === true, '会话抽屉应可打开');
  dispatchPointerDown({ closest: selector => selector.includes('.ai-session-drawer') ? {} : null });
  assert(controller.sessionDrawerOpen.value === true, '抽屉内部指针不应关闭抽屉');
  dispatchPointerDown({ closest: selector => selector.includes('.ai-session-drawer-trigger') ? {} : null });
  assert(controller.sessionDrawerOpen.value === true, '抽屉入口指针不应被全局监听关闭');
  dispatchPointerDown({ closest: () => null });
  assert(controller.sessionDrawerOpen.value === false, '抽屉外部指针应关闭抽屉');
  controller.openSessionDrawer();
  dispatchKeyDown('Escape');
  assert(controller.sessionDrawerOpen.value === false, 'Esc 应收起会话抽屉');
  controller.openSessionDrawer();
  await controller.selectSessionFromDrawer(otherSession.id);
  assert(state.activeSessionId === otherSession.id && controller.sessionDrawerOpen.value === false,
    '抽屉选择应切换活动会话并收起');
  const guardedSession = controller.createSession({ type: 'PointerEvent' });
  assert(guardedSession.quote === '', '非字符串 quoteContext 不应写入引文');
  await controller.deleteSession(guardedSession.id);

  // cleanup 应清理防抖计时器、监听与流
  controller.schedulePersistence();
  const writesBeforeCleanup = writeCount;
  controller.cleanup();
  assert(controller.getSessionStreams().size === 0, 'cleanup 应清空流控制器');
  assert(stoppedWatchers.length >= 3, 'cleanup 应停止持久化监听');
  assert((documentListeners.get('pointerdown:true')?.size || 0) === 0,
    'cleanup 应解绑文档级 pointerdown 监听');
  assert((documentListeners.get('keydown:true')?.size || 0) === 0,
    'cleanup 应解绑文档级 keydown 监听');
  controller.schedulePersistence();
  await new Promise(resolve => setTimeout(resolve, 350));
  assert(writeCount === writesBeforeCleanup, 'cleanup 后不应产生迟到持久化写入');

  console.log('[ai-chat-controller] 自测套件全部通过');
  return true;
}
