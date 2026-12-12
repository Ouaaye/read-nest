/**
 * @fileoverview 查词与 AI 选区流转交互控制器
 * @module ui/dict-controller
 *
 * 职责边界：
 *   - 查词配置读取、防抖持久化与模型降级
 *   - 双态视图切换、目标语言变更与查词竞态控制
 *   - 选区送入 AI 工作台、AI 回答沉淀为当前书籍笔记
 *   - 查词结果触发 AI 问答与选区桥接
 *
 * 本模块不访问 window.app 或未注入的宿主 DOM；Vue、存储与阅读器能力
 * 均通过 createDictController(context) 注入。
 */

import { DEFAULT_TRANSLATE_TARGET_LANGS } from '../config/constants.js';
import {
  DEFAULT_DICT_CONFIG,
  DICT_CUSTOM_PROVIDERS,
  DICT_ENGINE_TYPES,
  DICT_FALLBACK_TARGETS,
  deepToRaw,
  mirrorSensitiveSettingsToIndexedDb,
  normalizeDictConfig,
  persistSetting,
} from './settings-controller.js';
import { normalizeAnchor } from '../services/ai-workspace.js';
import { getSelectionAbsoluteOffsets } from './selection-toolbar.js';
import {
  createDictLanguageStore,
  extractCustomLanguages,
  mergeLanguages,
  normalizeDictLanguageEntry,
} from '../storage/dict-language-store.js';

/**
 * C-08：模型名 Unicode 全集控制字符强校验。
 * 命中 \p{C}（Cc 控制码 / Cf 零宽格式符 / Cs 代理 / Co 私用 / Cn 未分配）即判非法，
 * 杜绝零宽字符与回车换行把请求头写畸形或被上游网关拒绝；
 * 字母、数字、点号、短横线、斜杠与下划线正常放行（如 deepseek-ai/DeepSeek-V3）。
 *
 * @param {*} value 原始模型名输入。
 * @returns {boolean} 是否为可安全上送的模型名。
 */
export function isSafeDictModelName(value) {
  const name = String(value ?? '');
  return Boolean(name.trim()) && !/\p{C}/u.test(name);
}

const DICT_CONFIG_STORAGE_KEY = 'dict.weread_dict_config';
const DICT_CONFIG_PERSIST_DELAY = 300;
const DICT_FALLBACK_TOAST_MS = 3600;
/** 段落句级对照固定英译中目标：与用户的中译外目标语言解耦，稳定缓存键。 */
const BILINGUAL_TARGET_LANG = Object.freeze({
  code: 'zh-CN',
  label: '简体中文',
  promptName: '简体中文',
});

/** 查词面板双态视图。 */
export const DICT_VIEW_MODES = Object.freeze({
  DEFINITION: 'definition',
  TRANSLATION: 'translation',
  SENTENCE: 'sentence',
});

/** 查词双向互译方向；显式方向优先于根据查询文本推断的默认方向。 */
export const DICT_TRANSLATE_DIRECTIONS = Object.freeze({
  ZH_TO_TARGET: 'zh-to-target',
  TARGET_TO_ZH: 'target-to-zh',
});

/**
 * 标准化双态视图；兼容 dict / translate 等 UI 口语别名。
 *
 * @param {string} mode 原始视图模式。
 * @returns {'definition'|'translation'} 标准化后的视图模式。
 */
export function normalizeDictViewMode(mode) {
  const normalized = String(mode ?? '').trim().toLowerCase();
  if (
    normalized === DICT_VIEW_MODES.TRANSLATION
    || normalized === 'translate'
    || normalized === 'target'
  ) {
    return DICT_VIEW_MODES.TRANSLATION;
  }
  return DICT_VIEW_MODES.DEFINITION;
}

/**
 * 显式方向优先；未显式指定时根据查询首个有效字符推断。
 *
 * @param {string} query 查询文本。
 * @param {string} [requestedDirection] 用户手动翻转后的显式方向。
 * @returns {'zh-to-target'|'target-to-zh'}
 */
export function resolveDictTranslateDirection(query, requestedDirection = '') {
  if (
    requestedDirection === DICT_TRANSLATE_DIRECTIONS.ZH_TO_TARGET
    || requestedDirection === DICT_TRANSLATE_DIRECTIONS.TARGET_TO_ZH
  ) {
    return requestedDirection;
  }
  return /^\p{Script=Han}/u.test(String(query ?? '').trim())
    ? DICT_TRANSLATE_DIRECTIONS.ZH_TO_TARGET
    : DICT_TRANSLATE_DIRECTIONS.TARGET_TO_ZH;
}

const providerLabels = new Map([
  ['DeepL 免费版 API', ['deepl', 'DeepL']],
  ['DeepL 专业版 API', ['deepl', 'DeepL']],
  ['dictionaryapi.dev', ['english', '免费词典·英文']],
  ['zh.wiktionary.org', ['chinese', '免费词典·中文']],
  ['Google Translate public endpoint', ['google', '免费翻译·Google']],
]);

/** 从最终来源和服务生成的降级摘要派生徽标；不读配置，未知来源返回 null。 */
export function resolveDictProviderBadge(source, result = {}) {
  if (typeof source !== 'string') return null;
  const normalized = source.trim();
  if (providerLabels.has(normalized)) {
    const [id, label] = providerLabels.get(normalized);
    return { id, label };
  }
  if (source.trimStart().startsWith('AI · ')) {
    const model = normalized.slice(5).trim();
    const safe = /^[\p{L}\p{N}._/:@+-]+$/u.test(model) && !/:\/\/|^sk[-_]/iu.test(model);
    return { id: 'ai', label: safe ? `AI · ${model}` : 'AI' };
  }
  if (normalized === 'local-fallback') {
    const detail = result.failedChannels?.join('；');
    const reason = result.reason ? `·${result.reason}` : '';
    return { id: 'local', label: `本地降级${reason}${detail ? `（${detail}）` : ''}` };
  }
  return null;
}

/** 将最终结果映射为来源行纯文本；未知来源不透传任意文本。 */
export function formatDictSource(result) {
  return resolveDictProviderBadge(result?.source, result)?.label ?? '未知来源';
}

/** 无 Vue 运行时（纯内存自测）下的只读 computed 替身。 */
function createReadonlyComputed(fn) {
  return {
    get value() {
      return fn();
    },
  };
}

function resolveTranslateTargets(state) {
  return Array.isArray(state.translateTargetLangs) && state.translateTargetLangs.length
    ? state.translateTargetLangs
    : DEFAULT_TRANSLATE_TARGET_LANGS;
}

function createAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('请求已中止', 'AbortError');
  }
  const error = new Error('请求已中止');
  error.name = 'AbortError';
  return error;
}

/**
 * 创建查词与伴读调度控制器实例。
 *
 * @param {Object} context 依赖注入上下文
 * @param {Object} context.state Vue 响应式状态切片（含 dictConfig、dict、activeBook 等）
 * @param {{lookup: Function}} context.dictService 查词底层服务门面
 * @param {Object} [context.aiChat] AI 多会话控制器
 * @param {Object} [context.db] 存储驱动门面
 * @param {Function} [context.showToast] 轻量提示回调
 * @param {Function} [context.scheduleSync] 增量漫游同步调度器
 * @param {Function} [context.saveBookNow] 图书即时脱敏落盘管道
 * @param {Function} [context.persistSetting] 设置持久化代理
 * @param {Function} [context.deepToRaw] 递归 Proxy 脱敏实现
 * @param {Function} [context.computed] Vue computed
 * @param {Function} [context.watch] Vue watch
 * @param {Function} [context.getActiveAIProfile] 当前会话伴读模型读取器
 * @param {Function} [context.getDefaultAIProfile] 默认模型读取器
 * @param {Function} [context.openDictPane] 打开查词右栏
 * @param {Function} [context.openAiPane] 打开 AI 右栏
 * @param {Function} [context.createNote] 划线笔记创建器
 * @param {Function} [context.isPdfBook] PDF 书籍判定器
 * @param {Function} [context.isRestoringBackup] 冷备份恢复态读取器
 * @returns {Object} 查词与伴读控制器动作方法集合
 */
export function createDictController(context = {}) {
  const state = context.state;
  if (!state || typeof state !== 'object') {
    throw new Error('createDictController 需要注入响应式 state');
  }

  const dictService = context.dictService || {};
  const aiChat = context.aiChat || {};
  const db = context.db || null;
  const showToast = typeof context.showToast === 'function'
    ? context.showToast
    : () => {};
  const scheduleSync = typeof context.scheduleSync === 'function'
    ? context.scheduleSync
    : () => {};
  const saveBookNow = typeof context.saveBookNow === 'function'
    ? context.saveBookNow
    : async book => context.db?.saveBook?.(book);
  const sanitize = typeof context.deepToRaw === 'function'
    ? context.deepToRaw
    : deepToRaw;
  const persistConfig = typeof context.persistSetting === 'function'
    ? context.persistSetting
    : persistSetting;
  const vueComputed = typeof context.computed === 'function'
    ? context.computed
    : createReadonlyComputed;
  const vueWatch = typeof context.watch === 'function' ? context.watch : null;
  const getDefaultAIProfile = typeof context.getDefaultAIProfile === 'function'
    ? context.getDefaultAIProfile
    : () => (Array.isArray(state.aiProfiles) ? state.aiProfiles[0] : null);
  const getActiveAIProfile = typeof context.getActiveAIProfile === 'function'
    ? context.getActiveAIProfile
    : getDefaultAIProfile;
  const isPdfBook = typeof context.isPdfBook === 'function'
    ? context.isPdfBook
    : () => false;
  const openDictPane = typeof context.openDictPane === 'function'
    ? context.openDictPane
    : () => {};
  const openAiPane = typeof context.openAiPane === 'function'
    ? context.openAiPane
    : () => {};
  const isRestoringBackup = typeof context.isRestoringBackup === 'function'
    ? context.isRestoringBackup
    : () => false;
  const normalizeSelectionAnchor = typeof context.normalizeAnchor === 'function'
    ? context.normalizeAnchor
    : normalizeAnchor;
  const createNote = typeof context.createNote === 'function'
    ? context.createNote
    : null;
  const vaultAdapter = context.vaultAdapter || null;
  const builtinLanguageCodes = new Set(
    DEFAULT_TRANSLATE_TARGET_LANGS.map(item => item.code),
  );
  const withBuiltinFlags = (languages) => (Array.isArray(languages) ? languages : [])
    .map(item => ({ ...item, builtin: builtinLanguageCodes.has(item.code) }));
  const dictLanguageStore = createDictLanguageStore({ adapter: vaultAdapter });

  if (!state.dict || typeof state.dict !== 'object') state.dict = {};
  if (!state.dictConfig || typeof state.dictConfig !== 'object') {
    state.dictConfig = normalizeDictConfig(DEFAULT_DICT_CONFIG);
  } else {
    state.dictConfig = normalizeDictConfig(state.dictConfig);
  }
  state.translateTargetLangs = withBuiltinFlags(
    Array.isArray(state.translateTargetLangs) && state.translateTargetLangs.length
      ? state.translateTargetLangs
      : DEFAULT_TRANSLATE_TARGET_LANGS,
  );
  state.dictLangDraft ??= { code: '', label: '', promptName: '' };
  state.dictLanguageStatus ??= '使用内置语种与本机缓存';

  let lookupSeq = 0;
  let lookupAbort = null;
  let previewAbort = null;
  let configPersistTimer = 0;
  let disposed = false;
  let stopConfigWatch = null;
  const fallbackNoticeKeys = new Set();

  /** 当前查询是否以汉字开头，供词典拼音/音标标签使用。 */
  const isChineseQuery = vueComputed(() => (
    /^\p{Script=Han}/u.test(String(state.dict.query || '').trim())
  ));

  const currentTranslateTarget = vueComputed(() => {
    const targets = resolveTranslateTargets(state);
    return targets.find(lang => lang.code === state.dictConfig.targetLang)
      || targets[0]
      || DEFAULT_TRANSLATE_TARGET_LANGS[0];
  });

  /** 自定义模型下拉候选：复用伴读模型池中的模型名，并保留当前手填值。 */
  const dictCustomModelOptions = vueComputed(() => {
    const models = new Set();
    for (const profile of Array.isArray(state.aiProfiles) ? state.aiProfiles : []) {
      const model = String(profile?.model || '').trim();
      if (model) models.add(model);
    }
    const current = String(state.dictConfig?.customModel || '').trim();
    if (current) models.add(current);
    return [...models];
  });

  const dictTranslateDirection = vueComputed(() => (
    resolveDictTranslateDirection(state.dict.query, state.dict.direction)
  ));

  const dictViewToggleLabel = vueComputed(() => (
    state.dictViewMode === DICT_VIEW_MODES.DEFINITION
      ? `⇄ 译为${currentTranslateTarget.value.label}`
      : '⇄ 返回源文释义'
  ));

  /** 结果区 Provider 徽标：只读取最终结果来源，未知来源保持 null。 */
  const dictProviderBadge = vueComputed(() => (
    resolveDictProviderBadge(state.dict?.result?.source, state.dict?.result)
  ));

  function clearFallbackNotices() {
    fallbackNoticeKeys.clear();
  }

  /** 同一阅读会话内的配置/通道降级提示只出现一次，避免连续查词弹窗轰炸。 */
  function noticeDictFallbackOnce(key, message) {
    if (!key || !message || fallbackNoticeKeys.has(key)) return;
    fallbackNoticeKeys.add(key);
    showToast(message, DICT_FALLBACK_TOAST_MS);
  }

  /** 持久化查词配置；防抖只作用于连续修改，不在读取阶段回写。 */
  function persistDictConfig() {
    clearTimeout(configPersistTimer);
    configPersistTimer = 0;
    if (isRestoringBackup()) return false;
    const saved = persistConfig(DICT_CONFIG_STORAGE_KEY, sanitize(state.dictConfig));
    if (saved && db) {
      void mirrorSensitiveSettingsToIndexedDb(db).catch(error => {
        console.warn('[dict-controller] 查词配置 IndexedDB 快照失败', error);
      });
    }
    return saved;
  }

  function scheduleDictConfigPersistence() {
    clearTimeout(configPersistTimer);
    configPersistTimer = setTimeout(() => {
      configPersistTimer = 0;
      persistDictConfig();
    }, DICT_CONFIG_PERSIST_DELAY);
  }

  /**
   * 自定义协议切换只接受白名单值；落盘统一走防抖，避免分段控件瞬时空态写回。
   *
   * @param {'openai'|'deepl'} provider
   * @returns {boolean} 是否接受了本次切换
   */
  function onDictProviderChange(provider) {
    const next = String(provider ?? '').trim().toLowerCase();
    if (
      next !== DICT_CUSTOM_PROVIDERS.OPENAI
      && next !== DICT_CUSTOM_PROVIDERS.DEEPL
    ) {
      return false;
    }
    if (state.dictConfig.provider !== next) {
      state.dictConfig.provider = next;
      scheduleDictConfigPersistence();
    }
    return true;
  }

  /**
   * 回退策略变更同样只接受枚举值，并延迟持久化以合并连续点击。
   *
   * @param {'follow'|'free'|'none'} target
   * @returns {boolean} 是否接受了本次切换
   */
  function onDictFallbackTargetChange(target) {
    const next = String(target ?? '').trim().toLowerCase();
    if (!Object.values(DICT_FALLBACK_TARGETS).includes(next)) return false;
    if (state.dictConfig.fallbackTarget !== next) {
      state.dictConfig.fallbackTarget = next;
      scheduleDictConfigPersistence();
    }
    return true;
  }

  /**
   * A-13：模型下拉/自动补全切换时先做非空与控制字符校验。
   * 空值只恢复输入框显示，不写入响应式状态，也不触发空值落盘；
   * 合法值统一延迟 300ms 持久化，避免列表刷新造成的瞬时空值震荡。
   *
   * @param {Event|string} eventOrValue change 事件或模型名
   * @returns {boolean} 是否写入了新的有效模型名
   */
  function onDictCustomModelChange(eventOrValue) {
    const eventLike = eventOrValue && typeof eventOrValue === 'object';
    const input = eventLike ? eventOrValue.target : null;
    if (eventLike && !input) return false;
    const raw = input ? input.value : eventOrValue;
    const next = String(raw ?? '').trim();
    const previous = String(state.dictConfig.customModel || '').trim();
    if (
      !next
      || next.length > 160
      || !isSafeDictModelName(String(raw ?? ''))
    ) {
      if (input) input.value = previous;
      return false;
    }
    if (next !== previous) {
      state.dictConfig.customModel = next;
      scheduleDictConfigPersistence();
    }
    return true;
  }

  if (vueWatch) {
    stopConfigWatch = vueWatch(
      () => state.dictConfig,
      scheduleDictConfigPersistence,
      { deep: true },
    );
  }

  /**
   * 判断 Profile 是否具备完整可用的连接信息。
   * @param {Object|null|undefined} profile 待检查的参与模型。
   * @returns {boolean} Key、地址与模型名均非空时为 true。
   */
  function isUsableAIProfile(profile) {
    return Boolean(profile
      && String(profile.apiKey || '').trim()
      && String(profile.baseUrl || '').trim()
      && String(profile.model || '').trim());
  }

  /**
   * 解析当前激活的伴读模型，供 follow 通道与自定义引擎的运行时回退共用。
   * 当前会话绑定的模型缺少 Key/地址/模型名时，按「默认模型 → 其余可用模型」回退，
   * 避免历史会话把 follow 通道锁死在无 Key 的旧 Profile 上。
   * 配置不完整时返回稳定原因键，但不抛出，避免阻断自定义通道本身。
   *
   * @returns {{modelConfig: Object|null, modelId: string, reason: string, fallbackKey: string}}
   */
  function resolveFollowModelConfig() {
    const activeProfile = getActiveAIProfile();
    const defaultProfile = getDefaultAIProfile();
    const usableFallback = isUsableAIProfile(activeProfile)
      ? null
      : [defaultProfile, ...(Array.isArray(state.aiProfiles) ? state.aiProfiles : [])]
        .find(profile => profile && profile !== activeProfile && isUsableAIProfile(profile));
    const profile = isUsableAIProfile(activeProfile)
      ? activeProfile
      : (usableFallback || activeProfile || defaultProfile);
    if (!profile) {
      return {
        modelConfig: null,
        modelId: '',
        reason: '尚未配置可用的伴读模型，已切换为免费通道',
        fallbackKey: 'follow:model-missing',
      };
    }
    const modelConfig = {
      provider: DICT_CUSTOM_PROVIDERS.OPENAI,
      apiKey: String(profile.apiKey || '').trim(),
      baseUrl: String(profile.baseUrl || '').trim(),
      model: String(profile.model || '').trim(),
    };
    const profileKey = String(profile.id || 'default');
    if (!modelConfig.apiKey) {
      return {
        modelConfig: null,
        modelId: '',
        reason: '伴读模型缺少有效 API Key，已切换为免费通道',
        fallbackKey: `${profileKey}:api-key-missing`,
      };
    }
    if (!modelConfig.baseUrl) {
      return {
        modelConfig: null,
        modelId: '',
        reason: '伴读模型缺少 API 地址，已切换为免费通道',
        fallbackKey: `${profileKey}:base-url-missing`,
      };
    }
    if (!modelConfig.model) {
      return {
        modelConfig: null,
        modelId: '',
        reason: '伴读模型缺少模型名称，已切换为免费通道',
        fallbackKey: `${profileKey}:model-name-missing`,
      };
    }
    return {
      modelConfig,
      modelId: profileKey,
      reason: '',
      fallbackKey: '',
    };
  }

  /**
   * 解析当前查词通道。DeepL 只校验专属 Key；OpenAI 兼容模式继续校验
   * Base URL 与模型名。配置缺失仍降级免费通道并返回稳定原因键。
   *
   * @returns {{engineType: 'free'|'ai', channel: 'free'|'follow'|'custom', modelConfig: Object|null, modelId: string, fallbackTarget: 'follow'|'free'|'none', fallbackModelConfig: Object|null, fallbackModelId: string, fallbackReason: string, fallbackKey: string}}
   */
  function getEffectiveDictModel() {
    const config = normalizeDictConfig(state.dictConfig || DEFAULT_DICT_CONFIG);
    const freeFallback = (reason = '', fallbackKey = '') => ({
      engineType: 'free',
      channel: DICT_ENGINE_TYPES.FREE,
      modelConfig: null,
      modelId: '',
      fallbackTarget: DICT_FALLBACK_TARGETS.FREE,
      fallbackModelConfig: null,
      fallbackModelId: '',
      fallbackReason: reason,
      fallbackKey,
    });
    const follow = resolveFollowModelConfig();

    if (config.engineType === DICT_ENGINE_TYPES.FREE) {
      return freeFallback();
    }

    if (config.engineType === DICT_ENGINE_TYPES.CUSTOM) {
      if (config.provider === DICT_CUSTOM_PROVIDERS.DEEPL) {
        const apiKey = String(config.deeplApiKey || '').trim();
        if (!apiKey) {
          return freeFallback(
            'DeepL 查词通道缺少 API Key，已切换为免费通道',
            'custom:deepl-api-key-missing',
          );
        }
        const modelConfig = {
          provider: DICT_CUSTOM_PROVIDERS.DEEPL,
          apiKey,
          baseUrl: '',
          model: 'DeepL',
          corsProxyEnabled: config.corsProxyEnabled,
          corsProxyUrl: config.corsProxyUrl,
        };
        return {
          engineType: 'ai',
          channel: DICT_ENGINE_TYPES.CUSTOM,
          modelConfig,
          modelId: `deepl:${/:fx\s*$/iu.test(apiKey) ? 'free' : 'pro'}`,
          fallbackTarget: config.fallbackTarget,
          fallbackModelConfig: follow.modelConfig,
          fallbackModelId: follow.modelId,
          fallbackReason: '',
          fallbackKey: '',
        };
      }

      const modelConfig = {
        provider: DICT_CUSTOM_PROVIDERS.OPENAI,
        apiKey: config.customApiKey,
        baseUrl: config.customBaseUrl,
        model: config.customModel,
      };
      if (!modelConfig.apiKey) {
        return freeFallback('自定义查词 API 通道缺少有效 API Key，已切换为免费通道', 'custom:api-key-missing');
      }
      if (!modelConfig.baseUrl) {
        return freeFallback('自定义查词 API 通道缺少 API 地址，已切换为免费通道', 'custom:base-url-missing');
      }
      if (!modelConfig.model) {
        return freeFallback('自定义查词 API 通道缺少模型名称，已切换为免费通道', 'custom:model-name-missing');
      }
      return {
        engineType: 'ai',
        channel: DICT_ENGINE_TYPES.CUSTOM,
        modelConfig,
        modelId: `custom:${modelConfig.baseUrl}:${modelConfig.model}`,
        fallbackTarget: config.fallbackTarget,
        fallbackModelConfig: follow.modelConfig,
        fallbackModelId: follow.modelId,
        fallbackReason: '',
        fallbackKey: '',
      };
    }

    if (follow.reason) {
      return freeFallback(follow.reason, follow.fallbackKey);
    }
    return {
      engineType: 'ai',
      channel: DICT_ENGINE_TYPES.FOLLOW,
      modelConfig: follow.modelConfig,
      modelId: follow.modelId,
      fallbackTarget: DICT_FALLBACK_TARGETS.FREE,
      fallbackModelConfig: null,
      fallbackModelId: '',
      fallbackReason: '',
      fallbackKey: '',
    };
  }

  /** 提取当前段落作为 AI 消歧上下文；无可靠段落容器时不扩大读取范围。 */
  function getLookupContextText(selection) {
    if (!state.dictConfig.sendContextToAI || !selection?.range) return '';
    const node = selection.range.commonAncestorContainer;
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    const paragraph = element?.closest?.('p, li, blockquote, dd, td, figcaption');
    return String(paragraph?.textContent || '').replace(/\s+/gu, ' ').trim().slice(0, 1600);
  }


  /** 取消双击微卡片未决查询。 */
  function cancelWordPreview() {
    previewAbort?.abort();
    previewAbort = null;
  }

  /**
   * 双击微卡片专用查词入口：复用现有三态通道与内存缓存，不打开右侧查词栏。
   *
   * @param {string} text 单词文本
   * @param {Object} selection 选区数据
   * @returns {Promise<{result:Object|null, error?:string}|null>}
   */
  async function lookupWordPreview(text, selection = null) {
    const query = String(text ?? '').trim();
    if (!query) return null;
    const resolved = getEffectiveDictModel();
    if (resolved.fallbackReason) {
      noticeDictFallbackOnce(`preview:${resolved.fallbackKey}`, resolved.fallbackReason);
    }
    const targetLang = String(state.dictConfig?.targetLang || DEFAULT_DICT_CONFIG.targetLang)
      .trim() || DEFAULT_DICT_CONFIG.targetLang;
    const targets = resolveTranslateTargets(state);
    const targetLangMeta = targets.find(lang => lang.code === targetLang)
      || targets[0]
      || DEFAULT_TRANSLATE_TARGET_LANGS[0];
    const direction = resolveDictTranslateDirection(query, '');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    cancelWordPreview();
    previewAbort = controller;
    try {
      if (typeof dictService.lookup !== 'function') throw new Error('查词服务未注入');
      const result = await dictService.lookup(query, {
        engineType: resolved.engineType,
        dictChannel: resolved.channel,
        modelConfig: resolved.modelConfig,
        modelId: resolved.modelId,
        fallbackTarget: resolved.fallbackTarget,
        fallbackModelConfig: resolved.fallbackModelConfig,
        fallbackModelId: resolved.fallbackModelId,
        contextText: resolved.engineType === 'ai' ? getLookupContextText(selection) : '',
        targetLang,
        targetLangMeta,
        direction,
        mode: DICT_VIEW_MODES.DEFINITION,
        signal: controller?.signal,
      });
      if (controller?.signal.aborted) return null;
      return { result };
    } catch (error) {
      if (error?.name === 'AbortError' || controller?.signal.aborted) return null;
      console.warn('[dict-controller] 双击微卡片查词失败', error);
      return {
        result: null,
        error: error?.message || '查词暂不可用',
      };
    } finally {
      if (previewAbort === controller) previewAbort = null;
    }
  }

  /**
   * 段落级句级平行对照入口：复用当前查词通道与 DICT_MEMORY_CACHE，
   * 强制“外语 → 简体中文”完整句对态；不打开右栏、不改写划词状态。
   *
   * @param {string} text 段落纯文本
   * @param {{signal?: AbortSignal}} [options]
   * @returns {Promise<Object|null>} 查词服务原始结果
   */
  async function translateParagraph(text, options = {}) {
    const query = String(text ?? '').trim();
    if (!query || disposed) return null;
    const resolved = getEffectiveDictModel();
    if (resolved.fallbackReason) {
      noticeDictFallbackOnce(`bilingual:${resolved.fallbackKey}`, resolved.fallbackReason);
    }
    if (typeof dictService.lookup !== 'function') throw new Error('查词服务未注入');
    return dictService.lookup(query, {
      engineType: resolved.engineType,
      dictChannel: resolved.channel,
      modelConfig: resolved.modelConfig,
      modelId: resolved.modelId,
      fallbackTarget: resolved.fallbackTarget,
      fallbackModelConfig: resolved.fallbackModelConfig,
      fallbackModelId: resolved.fallbackModelId,
      contextText: '',
      targetLang: BILINGUAL_TARGET_LANG.code,
      targetLangMeta: BILINGUAL_TARGET_LANG,
      direction: DICT_TRANSLATE_DIRECTIONS.TARGET_TO_ZH,
      mode: DICT_VIEW_MODES.SENTENCE,
      timeout: 20000,
      signal: options.signal,
    });
  }


  /**
   * 核心查词调度。每次调用替换旧 AbortController，并用递增序号阻断旧回包写回。
   *
   * @param {string} text 查询文本。
   * @param {Object|Object|null} [selectionOrOptions] 选区对象或查询选项。
   * @returns {Promise<Object|null>} 最新查询结果；被中止或过期时返回 null。
   */
  async function runLookup(text, selectionOrOptions = null) {
    if (disposed) return null;
    const optionsOnly = selectionOrOptions
      && typeof selectionOrOptions === 'object'
      && (
        Object.prototype.hasOwnProperty.call(selectionOrOptions, 'targetLang')
        || Object.prototype.hasOwnProperty.call(selectionOrOptions, 'direction')
        || Object.prototype.hasOwnProperty.call(selectionOrOptions, 'mode')
      )
      && !selectionOrOptions.range;
    const selection = optionsOnly ? null : selectionOrOptions;
    const lookupOptions = optionsOnly ? selectionOrOptions : {};
    const query = String(text ?? '').trim();
    if (!query) {
      showToast('请先选择需要查询的文字');
      return null;
    }

    const targetLang = String(
      lookupOptions.targetLang
      || state.dictConfig?.targetLang
      || DEFAULT_DICT_CONFIG.targetLang,
    ).trim() || DEFAULT_DICT_CONFIG.targetLang;
    const targets = resolveTranslateTargets(state);
    const targetLangMeta = targets.find(lang => lang.code === targetLang)
      || currentTranslateTarget.value;
    const direction = resolveDictTranslateDirection(query, lookupOptions.direction);
    const viewMode = optionsOnly
      ? normalizeDictViewMode(lookupOptions.mode)
      : DICT_VIEW_MODES.DEFINITION;

    openDictPane();
    const seq = ++lookupSeq;
    lookupAbort?.abort();
    const controller = typeof AbortController === 'function'
      ? new AbortController()
      : null;
    lookupAbort = controller;

    const resolved = getEffectiveDictModel();
    state.dict.query = query;
    state.dict.direction = direction;
    state.dictViewMode = viewMode;
    state.dict.loading = true;
    state.dict.result = null;
    if (resolved.fallbackReason) {
      noticeDictFallbackOnce(`config:${resolved.fallbackKey}`, resolved.fallbackReason);
    }

    try {
      if (typeof dictService.lookup !== 'function') {
        throw new Error('查词服务未注入');
      }
      const result = await dictService.lookup(query, {
        engineType: resolved.engineType,
        dictChannel: resolved.channel,
        modelConfig: resolved.modelConfig,
        modelId: resolved.modelId,
        fallbackTarget: resolved.fallbackTarget,
        fallbackModelConfig: resolved.fallbackModelConfig,
        fallbackModelId: resolved.fallbackModelId,
        contextText: resolved.engineType === 'ai' ? getLookupContextText(selection) : '',
        targetLang,
        targetLangMeta,
        direction,
        mode: viewMode,
        signal: controller?.signal,
      });
      if (disposed || seq !== lookupSeq || controller?.signal.aborted) return null;
      state.dict.result = result;
      if (result?.fallbackFromAI) {
        noticeDictFallbackOnce(
          `ai-fallback:${resolved.channel}:${resolved.modelId || 'default'}`,
          result.fallbackReason || 'AI 查词暂不可用，已切换到免费通道',
        );
      }
      return result;
    } catch (error) {
      if (
        error?.name === 'AbortError'
        || controller?.signal.aborted
        || disposed
        || seq !== lookupSeq
      ) {
        return null;
      }
      showToast(error?.message || '查词失败，请稍后重试', 4500);
      return null;
    } finally {
      if (seq === lookupSeq) {
        if (!disposed) state.dict.loading = false;
        if (lookupAbort === controller) lookupAbort = null;
      }
    }
  }

  /** 在源文释义与目标译文之间切换；缓存命中时不重复发起网络请求。 */
  function toggleDictViewMode(targetMode) {
    if (!state.dict.query) return null;
    const requestedMode = typeof targetMode === 'string' ? targetMode : '';
    state.dictViewMode = requestedMode
      ? normalizeDictViewMode(requestedMode)
      : (
        state.dictViewMode === DICT_VIEW_MODES.DEFINITION
          ? DICT_VIEW_MODES.TRANSLATION
          : DICT_VIEW_MODES.DEFINITION
      );
    return runLookup(state.dict.query, {
      mode: state.dictViewMode,
      targetLang: state.dictConfig.targetLang,
      direction: state.dict.direction,
    });
  }

  /** 目标语言实时持久化，并按当前双态视图重查。 */
  function onTargetLangChange(lang) {
    if (typeof lang === 'string' && lang.trim()) {
      state.dictConfig.targetLang = lang.trim();
    }
    persistDictConfig();
    if (!state.dict.query) return null;
    return runLookup(state.dict.query, {
      mode: state.dictViewMode,
      targetLang: state.dictConfig.targetLang,
      direction: state.dict.direction,
    });
  }

  /** 自定义语种 = 当前有效表减去内置 code。 */
  function currentCustomLanguages() {
    return extractCustomLanguages(state.translateTargetLangs, DEFAULT_TRANSLATE_TARGET_LANGS);
  }

  /** 把存储层结果写回响应式语种表，并保证当前目标语言仍存在。 */
  function applyLanguageResult(result) {
    const languages = withBuiltinFlags(result?.languages || DEFAULT_TRANSLATE_TARGET_LANGS);
    state.translateTargetLangs = languages;
    if (!languages.some(item => item.code === state.dictConfig.targetLang)) {
      state.dictConfig.targetLang = DEFAULT_TRANSLATE_TARGET_LANGS[0].code;
    }
    const source = result?.source || 'builtin';
    state.dictLanguageStatus = source === 'vault'
      ? '已从本地金库 config/dict-languages.json 读取'
      : source === 'damaged'
        ? '语种文件损坏，已保留本机缓存'
        : source === 'error'
          ? '语种文件读取失败，已保留本机缓存'
        : source === 'cache'
          ? '未绑定金库，使用本机缓存'
          : '使用内置语种';
    return languages;
  }

  /**
   * 从金库或缓存重新载入语种表。
   *
   * @param {{silent?: boolean}} [options] 是否静默。
   * @returns {Promise<Object|null>} 载入结果。
   */
  async function reloadDictLanguages(options = {}) {
    try {
      const result = await dictLanguageStore.load();
      applyLanguageResult(result);
      if (!options.silent) {
        showToast(result.source === 'vault' ? '已从本地金库载入语种表' : '已载入本机语种缓存');
      }
      return result;
    } catch (error) {
      state.dictLanguageStatus = '语种表读取失败，已保留当前设置';
      console.warn('[dict-controller] 语种表读取失败', error);
      if (!options.silent) showToast('语种表读取失败，已保留当前设置');
      return null;
    }
  }

  /** 写入语种表；金库写入失败时明确提示但保留缓存。 */
  async function persistLanguageTable(languages, successMessage) {
    const result = await dictLanguageStore.save(
      extractCustomLanguages(languages, DEFAULT_TRANSLATE_TARGET_LANGS),
    );
    if (!result.ok) {
      state.dictLanguageStatus = '写入本地金库失败，已保留本机缓存';
      showToast('语种已写入本机缓存，但写入本地金库失败', 4800);
      return false;
    }
    state.dictLanguageStatus = result.source === 'vault'
      ? '已写入本地金库 config/dict-languages.json'
      : '未绑定金库，已写入本机缓存';
    showToast(successMessage);
    return true;
  }

  /** 新增自定义语种；非法、重复或内置冲突均拒绝。 */
  async function addDictLanguage() {
    const entry = normalizeDictLanguageEntry(state.dictLangDraft || {});
    if (!entry) {
      showToast('语种代号、显示名与 Prompt 名称都必须合法且非空');
      return false;
    }
    if (state.translateTargetLangs.some(item => item.code === entry.code)) {
      showToast('该语种已存在，请直接选择或删除后重建');
      return false;
    }
    const next = mergeLanguages(state.translateTargetLangs, [entry]);
    applyLanguageResult({ languages: next, source: state.dictLanguageStatus.includes('金库') ? 'vault' : 'cache' });
    state.dictConfig.targetLang = entry.code;
    state.dictLangDraft = { code: '', label: '', promptName: '' };
    persistDictConfig();
    await persistLanguageTable(next, `已添加语种 ${entry.label}`);
    return true;
  }

  /** 删除自定义语种；内置语种不可删除。 */
  async function removeDictLanguage(code) {
    const value = String(code || '').trim().toLowerCase();
    if (builtinLanguageCodes.has(value)) {
      showToast('内置语种不可删除');
      return false;
    }
    const next = state.translateTargetLangs.filter(item => item.code !== value);
    if (next.length === state.translateTargetLangs.length) return false;
    applyLanguageResult({ languages: next, source: state.dictLanguageStatus.includes('金库') ? 'vault' : 'cache' });
    if (state.dictConfig.targetLang === value) {
      state.dictConfig.targetLang = DEFAULT_TRANSLATE_TARGET_LANGS[0].code;
      persistDictConfig();
    }
    await persistLanguageTable(next, '已删除自定义语种');
    return true;
  }

  /** 拆分 AI 词典分层字段，忽略空行并按行保留内容。 */
  function splitDictionaryLines(value) {
    return String(value ?? '')
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean);
  }

  /** 并列词群中的短促连接词，不作为独立词条输出。 */
  const CLUSTER_STOP_WORDS = new Set([
    'and', 'or', 'vs', 'v', 'et', 'nor', '与', '和', '或', '及', '以及',
  ]);

  /** 单段是否短到可视为并列词群成员；长句保留整行，防止把释义句切碎。 */
  function isClusterSegment(segment) {
    const value = segment.trim();
    if (!value) return false;
    if (Array.from(value).length > 42) return false;
    if (CLUSTER_STOP_WORDS.has(value.toLowerCase())) return false;
    return true;
  }

  /**
   * 将含并列释义/对等词的字符串拆解为独立条目。
   * 优先按换行，再按分号（全角/半角）拆短词群；
   * 斜杠仅在 ≥3 段且各段皆短时拆分，避免误伤 "英里/小时" 这类复合单位。
   *
   * @param {string} value meaning 原文。
   * @returns {string[]} 词条条目数组；不可拆时保留整行。
   */
  function splitDictionaryEntries(value) {
    const entries = [];
    for (const line of splitDictionaryLines(value)) {
      const semicolonParts = line.split(/[;；]/u)
        .map(part => part.trim())
        .filter(Boolean);
      if (semicolonParts.length > 1 && semicolonParts.every(isClusterSegment)) {
        entries.push(...semicolonParts);
        continue;
      }
      const hasSemicolon = /[;；]/u.test(line);
      if (!hasSemicolon) {
        const slashParts = line.split(/\s*[/／]\s*/u)
          .map(part => part.trim())
          .filter(Boolean);
        const slashEligible = slashParts.length >= 3
          && slashParts.every(part => Array.from(part).length <= 24)
          && slashParts.every(part => !CLUSTER_STOP_WORDS.has(part.toLowerCase()))
          && slashParts.some(part => /\p{L}/u.test(part))
          && !slashParts.every(part => /^\d+$/u.test(part));
        if (slashEligible) {
          entries.push(...slashParts);
          continue;
        }
      }
      entries.push(line);
    }
    return entries;
  }

  /**
   * 将 meaning 字段结构化为行模型：并列词群行输出 entries（渲染为列表或胶囊），
   * 其余行保留整句文本；首行标记 primary 供模板套用对等词群的强调样式。
   *
   * @param {string} value meaning 原文。
   * @returns {Array<{kind: 'entries'|'line', primary: boolean, entries: string[], text: string}>}
   */
  function dictMeaningRows(value) {
    return splitDictionaryLines(value).map((line, index) => {
      const entries = splitDictionaryEntries(line);
      return entries.length > 1
        ? { kind: 'entries', primary: index === 0, entries, text: '' }
        : { kind: 'line', primary: index === 0, entries: [], text: line };
    });
  }

  /** 将译文态双语例句按“源句 / 译文”成对拆分，缺失译文时仅渲染源句。 */
  function dictExampleRows(value) {
    const lines = splitDictionaryLines(value);
    const rows = [];
    for (let index = 0; index < lines.length; index += 2) {
      rows.push({
        source: lines[index],
        translation: lines[index + 1] || '',
      });
    }
    return rows;
  }

  /**
   * 将正文划词选区格式化送入右侧 AI 工作台。
   *
   * @param {string} text 选区文本。
   * @param {Object|null} [selectionContext] 选区载荷；也接受含 anchor 的上下文。
   * @returns {boolean} 是否成功写入会话引文。
   */
  function sendSelectionToAiWorkbench(text, selectionContext = null) {
    const value = String(text ?? '').trim();
    if (!value) {
      showToast('请先在正文中选择要提问的文字');
      return false;
    }
    if (typeof aiChat.setActiveSessionQuote !== 'function') {
      showToast('AI 会话尚未就绪');
      return false;
    }
    let anchor = null;
    if (
      selectionContext
      && typeof selectionContext === 'object'
      && Object.prototype.hasOwnProperty.call(selectionContext, 'anchor')
    ) {
      anchor = selectionContext.anchor || null;
    } else if (selectionContext && typeof aiChat.selectionAnchor === 'function') {
      anchor = aiChat.selectionAnchor(selectionContext);
    }
    aiChat.setActiveSessionQuote(value, anchor);
    openAiPane();
    return true;
  }

  /**
   * 将 AI 见解、释义或批注逆向沉淀为当前书籍的紫色划线笔记。
   *
   * @param {Object|string} insight AI 回答对象或正文。
   * @param {Object} [noteContext] 笔记上下文（anchor/book/content）。
   * @returns {Promise<Object|null>} 新建笔记；失败时返回 null。
   */
  async function collectAiInsightToNote(insight, noteContext = {}) {
    try {
      const content = String(
        noteContext?.content
        ?? insight?.content
        ?? insight?.answer
        ?? insight
        ?? '',
      ).trim();
      const anchor = noteContext?.anchor || insight?.anchor || null;
      const book = noteContext?.book || state.currentBook || null;
      if (!anchor?.text || !book || anchor.bookId !== book.id) {
        showToast('该回答对应的正文不在当前书籍中');
        return null;
      }
      if (!isPdfBook(book) && !anchor.range) {
        showToast('该历史回答的选区已失效，请在正文重新划词后再保存');
        return null;
      }
      if (!content) {
        showToast('AI 见解内容为空，无法保存');
        return null;
      }
      if (!createNote) {
        showToast('笔记服务未注入，暂时无法保存');
        return null;
      }

      const note = await createNote(anchor, {
        color: 'purple',
        style: 'underline',
        comment: content,
      });
      if (!note) return null;

      const savedAt = Date.now();
      if (note && typeof note === 'object') {
        const createdAt = Number(note.createdAt);
        const updatedAt = Number(note.updatedAt);
        note.createdAt = Number.isFinite(createdAt) ? createdAt : savedAt;
        note.updatedAt = Number.isFinite(updatedAt) ? updatedAt : savedAt;
      }
      if (book && typeof book === 'object') {
        const bookUpdatedAt = Number(book.updatedAt);
        if (!Number.isFinite(bookUpdatedAt)) book.updatedAt = savedAt;
      }

      const snapshot = sanitize(book);
      if (snapshot) await saveBookNow(snapshot);
      scheduleSync();
      showToast('已保存为想法');
      return note;
    } catch (error) {
      console.error('[dict-controller] 保存 AI 见解失败', error);
      showToast(error?.message || '保存 AI 见解失败');
      return null;
    }
  }

  /** 兼容既有模板入口：把回答保存到该回答发起时绑定的选区。 */
  function saveAnswerAsNote(reply) {
    return collectAiInsightToNote(reply, {
      anchor: reply?.anchor,
    });
  }

  /** 用当前查词结果发起 AI 深度释义。 */
  function askAIAboutQuery() {
    const skill = Array.isArray(state.aiSkills) ? state.aiSkills[0] : null;
    if (!skill) {
      state.skillManagerOpen = true;
      showToast('请先添加一个 Skill');
      return;
    }
    const query = String(state.dict.query || '').trim();
    if (!query) {
      showToast('请先完成一次查词');
      return;
    }
    sendSelectionToAiWorkbench(query, {
      anchor: normalizeSelectionAnchor({
        bookId: state.currentBook?.id || '',
        text: query,
      }),
    });
    aiChat.askAI?.(skill);
  }

  function cancelPendingLookup() {
    lookupSeq += 1;
    lookupAbort?.abort();
    lookupAbort = null;
    if (state.dict) state.dict.loading = false;
  }

  function cancelPendingConfigPersistence() {
    clearTimeout(configPersistTimer);
    configPersistTimer = 0;
  }

  /** 冷备份恢复等宿主事务使用：中止未决请求但保留控制器可继续运行。 */
  function cancelPending() {
    cancelPendingLookup();
    cancelWordPreview();
    cancelPendingConfigPersistence();
  }

  /** 组件卸载闭环：冲刷配置、停止监听并中止未决查词。 */
  function cleanup() {
    if (disposed) return;
    try {
      persistDictConfig();
    } catch (error) {
      console.error('[dict-controller] 退出时持久化查词配置失败', error);
    }
    disposed = true;
    cancelPending();
    if (typeof stopConfigWatch === 'function') stopConfigWatch();
    stopConfigWatch = null;
    state.dict.loading = false;
  }

  reloadDictLanguages({ silent: true }).catch(error => {
    console.warn('[dict-controller] 初始化语种表失败', error);
  });

  return {
    // 查词面板派生视图
    isChineseQuery,
    dictTranslateDirection,
    dictViewToggleLabel,
    dictProviderBadge,
    formatDictSource,
    dictCustomModelOptions,

    // 查词配置与通道
    getEffectiveDictModel,
    persistDictConfig,
    scheduleDictConfigPersistence,
    onDictProviderChange,
    onDictFallbackTargetChange,
    onDictCustomModelChange,
    clearFallbackNotices,

    // 双态视图与多语言
    normalizeDictViewMode,
    resolveDictTranslateDirection,
    toggleDictViewMode,
    onTargetLangChange,
    addDictLanguage,
    removeDictLanguage,
    reloadDictLanguages,

    // 查词调度
    runLookup,
    lookupWordPreview,
    translateParagraph,
    cancelWordPreview,
    getLookupContextText,

    // AI 选区流转与见解沉淀
    sendSelectionToAiWorkbench,
    collectAiInsightToNote,
    saveAnswerAsNote,
    askAIAboutQuery,

    // 词典内容格式化
    splitDictionaryLines,
    splitDictionaryEntries,
    dictMeaningRows,
    dictExampleRows,

    // 生命周期
    cancelPending,
    cleanup,
  };
}

/**
 * 纯内存自测套件。
 *
 * 覆盖：视图模式标准化、模型降级、AI 见解 Proxy 脱敏与毫秒时间戳、
 * cleanup 中止未决查词并阻断旧回包写回。
 *
 * @returns {Promise<boolean>} 全部通过返回 true，否则抛出断言错误。
 */
export async function __testDictControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[dict-controller] ${message}`);
  };
  const makeState = (overrides = {}) => ({
    dict: {
      query: '',
      direction: '',
      result: null,
      loading: false,
    },
    dictConfig: normalizeDictConfig(DEFAULT_DICT_CONFIG),
    dictViewMode: DICT_VIEW_MODES.DEFINITION,
    translateTargetLangs: DEFAULT_TRANSLATE_TARGET_LANGS,
    aiProfiles: [],
    defaultModelId: 'default',
    currentBook: null,
    settings: { open: false },
    aiSkills: [],
    ...overrides,
  });
  const noopWatch = () => () => {};
  const createTestController = (state, extra = {}) => createDictController({
    state,
    watch: noopWatch,
    showToast: () => {},
    persistSetting: () => true,
    ...extra,
  });

  assert(
    normalizeDictViewMode('translation') === DICT_VIEW_MODES.TRANSLATION
    && normalizeDictViewMode('translate') === DICT_VIEW_MODES.TRANSLATION
    && normalizeDictViewMode('dict') === DICT_VIEW_MODES.DEFINITION
    && normalizeDictViewMode('invalid') === DICT_VIEW_MODES.DEFINITION,
    '双态视图必须标准化 translation/translate/dict 并回退 definition',
  );

  const fallbackState = makeState({
    dictConfig: {
      ...DEFAULT_DICT_CONFIG,
      engineType: 'ai',
      boundModelId: 'default',
    },
    aiProfiles: [{
      id: 'p1',
      name: '缺 Key 模型',
      apiKey: '',
      baseUrl: 'https://example.invalid/v1',
      model: 'test-model',
    }],
  });
  const fallbackController = createTestController(fallbackState);
  const fallback = fallbackController.getEffectiveDictModel();
  assert(
    fallback.engineType === 'free'
    && fallback.channel === 'free'
    && fallback.fallbackKey === 'p1:api-key-missing'
    && fallback.fallbackReason.includes('API Key'),
    'AI 模型缺 Key 时必须降级免费通道并返回稳定原因键',
  );

  const customState = makeState({
    dictConfig: normalizeDictConfig({
      engineType: 'custom',
      customBaseUrl: 'https://dict.example.com/v1',
      customApiKey: 'sk-dict',
      customModel: 'dict-mini',
    }),
  });
  const customController = createTestController(customState);
  const custom = customController.getEffectiveDictModel();
  assert(
    custom.engineType === 'ai'
    && custom.channel === 'custom'
    && custom.modelConfig?.apiKey === 'sk-dict'
    && custom.modelConfig?.model === 'dict-mini',
    '独立查词通道必须与伴读模型池物理隔离',
  );
  const customMissingKey = createTestController(makeState({
    dictConfig: normalizeDictConfig({
      engineType: 'custom',
      customBaseUrl: 'https://dict.example.com/v1',
      customModel: 'dict-mini',
    }),
  })).getEffectiveDictModel();
  assert(
    customMissingKey.engineType === 'free'
    && customMissingKey.fallbackKey === 'custom:api-key-missing',
    '独立查词通道缺 Key 时必须独立降级并返回专属原因键',
  );

  const deepLProfile = {
    id: 'deepL-follow',
    apiKey: 'sk-follow',
    baseUrl: 'https://follow.example.com/v1',
    model: 'follow-model',
  };
  const deepLController = createTestController(makeState({
    dictConfig: normalizeDictConfig({
      engineType: 'custom',
      provider: 'deepl',
      deeplApiKey: 'deepL-key:fx',
      fallbackTarget: 'none',
    }),
    aiProfiles: [deepLProfile],
  }), {
    getActiveAIProfile: () => deepLProfile,
  });
  const deepL = deepLController.getEffectiveDictModel();
  assert(
    deepL.engineType === 'ai'
    && deepL.channel === 'custom'
    && deepL.modelConfig?.provider === 'deepl'
    && deepL.modelConfig?.apiKey === 'deepL-key:fx'
    && deepL.modelId === 'deepl:free'
    && deepL.fallbackTarget === 'none'
    && deepL.fallbackModelConfig?.model === 'follow-model',
    'DeepL 通道必须只校验专属 Key，并携带当前伴读模型作为可选回退',
  );
  const deepLMissingKey = createTestController(makeState({
    dictConfig: normalizeDictConfig({
      engineType: 'custom',
      provider: 'deepl',
      fallbackTarget: 'free',
    }),
  })).getEffectiveDictModel();
  assert(
    deepLMissingKey.engineType === 'free'
    && deepLMissingKey.fallbackKey === 'custom:deepl-api-key-missing',
    'DeepL 缺 Key 时必须返回专属降级原因键',
  );

  let guardPersistCalls = 0;
  const guardState = makeState({
    dictConfig: normalizeDictConfig({
      engineType: 'custom',
      customBaseUrl: 'https://dict.example.com/v1',
      customApiKey: 'sk-dict',
      customModel: 'dict-mini',
      fallbackTarget: 'follow',
    }),
  });
  const guardController = createTestController(guardState, {
    persistSetting: () => {
      guardPersistCalls += 1;
      return true;
    },
  });
  const emptyModelInput = { target: { value: '' } };
  assert(
    guardController.onDictCustomModelChange(emptyModelInput) === false
    && guardState.dictConfig.customModel === 'dict-mini'
    && emptyModelInput.target.value === 'dict-mini'
    && guardPersistCalls === 0,
    'A-13：模型下拉瞬时空值不得写入响应式状态或触发落盘',
  );
  assert(
    guardController.onDictCustomModelChange(' next-model ') === true
    && guardState.dictConfig.customModel === 'next-model'
    && guardPersistCalls === 0,
    'A-13：合法模型值必须先做防抖，不得同步落盘',
  );
  assert(
    guardController.onDictCustomModelChange('bad\nmodel') === false
    && guardState.dictConfig.customModel === 'next-model',
    'A-13：含控制字符的非法模型名必须拒绝',
  );
  assert(
    ['deepseek-chat', 'gpt-4o', 'claude-3-5-sonnet/v2'].every(name => isSafeDictModelName(name))
    && guardController.onDictCustomModelChange('claude-3-5-sonnet/v2') === true
    && guardState.dictConfig.customModel === 'claude-3-5-sonnet/v2',
    'C-08：字母/数字/点号/短横线/斜杠模型名必须放行并可写入',
  );
  assert(
    ['model\u0000name', 'deepseek\u200B-chat', 'gpt\r\n4'].every(name => !isSafeDictModelName(name))
    && guardController.onDictCustomModelChange('deepseek\u200B-chat') === false
    && guardState.dictConfig.customModel === 'claude-3-5-sonnet/v2',
    'C-08：控制码/零宽字符/回车换行模型名必须拦截且不写入状态',
  );
  assert(
    guardController.onDictProviderChange('deepl') === true
    && guardState.dictConfig.provider === 'deepl'
    && guardController.onDictProviderChange('invalid') === false
    && guardController.onDictFallbackTargetChange('free') === true
    && guardState.dictConfig.fallbackTarget === 'free'
    && guardController.onDictFallbackTargetChange('invalid') === false,
    '子协议与回退策略必须只接受白名单枚举值',
  );
  await new Promise(resolve => setTimeout(resolve, 340));
  assert(guardPersistCalls === 1, 'A-13：防抖到期后模型配置必须恰好落盘一次');

  let capturedFallbackOptions = null;
  const fallbackWiringController = createTestController(makeState({
    dictConfig: normalizeDictConfig({
      engineType: 'custom',
      provider: 'deepl',
      deeplApiKey: 'deepL-key:fx',
      fallbackTarget: 'follow',
    }),
    aiProfiles: [deepLProfile],
  }), {
    getActiveAIProfile: () => deepLProfile,
    openDictPane: () => {},
    dictService: {
      lookup: async (query, options) => {
        capturedFallbackOptions = options;
        return {
          query,
          type: 'translation',
          definitions: [],
          translatedText: '测试',
          source: 'test',
        };
      },
    },
  });
  await fallbackWiringController.runLookup('hello');
  assert(
    capturedFallbackOptions?.fallbackTarget === 'follow'
    && capturedFallbackOptions?.fallbackModelConfig?.model === 'follow-model'
    && capturedFallbackOptions?.fallbackModelId === 'deepL-follow',
    '查词调度必须把回退策略与激活伴读模型完整传给服务层',
  );

  const activeProfile = {
    id: 'active-profile',
    name: '当前会话模型',
    apiKey: 'sk-active',
    baseUrl: 'https://active.example.com/v1',
    model: 'active-model',
  };
  const followController = createTestController(makeState({
    dictConfig: normalizeDictConfig({ engineType: 'follow' }),
    aiProfiles: [activeProfile],
    defaultModelId: 'missing-default',
  }), {
    getActiveAIProfile: () => activeProfile,
  });
  const followed = followController.getEffectiveDictModel();
  assert(
    followed.engineType === 'ai'
    && followed.channel === 'follow'
    && followed.modelId === 'active-profile'
    && followed.modelConfig?.model === 'active-model',
    '跟随伴读通道必须复用当前激活会话模型，而非固定默认模型',
  );

  const freeState = makeState();
  const freeController = createTestController(freeState);
  const free = freeController.getEffectiveDictModel();
  assert(
    free.engineType === 'free'
    && free.channel === 'free'
    && free.fallbackReason === ''
    && free.modelConfig === null,
    '免费通道不得携带模型配置或降级提示',
  );

  const note = new Proxy({
    createdAt: undefined,
    updatedAt: undefined,
    comment: 'AI 见解',
  }, {});
  const book = new Proxy({
    id: 'bk_test',
    updatedAt: undefined,
    notes: [note],
  }, {});
  const insightState = makeState({ currentBook: book });
  let persistedBook = null;
  let syncCalls = 0;
  let noteCalls = 0;
  const insightController = createTestController(insightState, {
    createNote: async () => {
      noteCalls += 1;
      return note;
    },
    isPdfBook: () => true,
    saveBookNow: async (snapshot) => {
      persistedBook = snapshot;
    },
    scheduleSync: () => {
      syncCalls += 1;
    },
  });
  const savedNote = await insightController.collectAiInsightToNote('AI 见解', {
    anchor: { bookId: 'bk_test', text: '原文引文' },
  });
  assert(savedNote === note && noteCalls === 1, 'AI 见解应通过 createNote 沉淀');
  assert(persistedBook && persistedBook !== book, '落盘前必须生成脱离 Proxy 的书籍快照');
  assert(persistedBook.notes !== book.notes, '嵌套笔记数组必须递归脱敏');
  assert(
    Number.isFinite(persistedBook.notes[0].createdAt)
    && persistedBook.notes[0].createdAt > 0
    && Number.isFinite(savedNote.updatedAt),
    'AI 见解沉淀必须生成数字毫秒时间戳',
  );
  assert(syncCalls === 1, 'AI 见解沉淀后必须触发增量云同步');

  let firstSignal = null;
  let secondSignal = null;
  let releaseFirst;
  let releaseSecond;
  const firstPending = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const secondPending = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  const raceState = makeState();
  const raceController = createTestController(raceState, {
    dictService: {
      lookup: (query, options) => {
        if (query === 'first') {
          firstSignal = options.signal;
          return firstPending;
        }
        secondSignal = options.signal;
        return secondPending;
      },
    },
    openDictPane: () => {},
  });
  const firstLookup = raceController.runLookup('first');
  const secondLookup = raceController.runLookup('second');
  assert(
    firstSignal.aborted === true && secondSignal.aborted === false,
    '连续查词必须中止旧请求并保留最新 AbortSignal',
  );
  const secondResult = {
    query: 'second',
    type: 'word-en',
    definitions: [],
    source: 'second',
  };
  releaseSecond(secondResult);
  await secondLookup;
  releaseFirst({
    query: 'first',
    type: 'word-en',
    definitions: [],
    source: 'first',
  });
  await firstLookup;
  assert(raceState.dict.result === secondResult, '旧回包不得覆盖最新查词结果');

  let lookupSignal = null;
  let releaseLookup;
  const pendingLookup = new Promise((resolve) => {
    releaseLookup = resolve;
  });
  const cleanupState = makeState();
  const cleanupController = createTestController(cleanupState, {
    dictService: {
      lookup: (query, options) => {
        lookupSignal = options.signal;
        return pendingLookup;
      },
    },
    openDictPane: () => {},
  });
  const lookupPromise = cleanupController.runLookup('hello');
  assert(lookupSignal && lookupSignal.aborted === false, '查词必须创建独立 AbortSignal');
  cleanupController.cleanup();
  assert(lookupSignal.aborted === true, 'cleanup 必须中止未决查词请求');
  releaseLookup({
    query: 'hello',
    type: 'word-en',
    definitions: [],
    source: 'test',
  });
  await lookupPromise;
  assert(cleanupState.dict.result === null, '中止后的回包不得写回查词面板');
  assert(cleanupState.dict.loading === false, 'cleanup 必须释放查词加载态');

  // 并列释义/对等词结构化拆解：分号、斜杠、换行三分流与复合单位保护。
  const formatController = createTestController(makeState());
  const splitEntries = formatController.splitDictionaryEntries;
  const meaningRows = formatController.dictMeaningRows;
  assert(
    JSON.stringify(splitEntries('cause; reason; grounds; wherefore'))
      === JSON.stringify(['cause', 'reason', 'grounds', 'wherefore']),
    '分号对等词群必须拆为独立条目',
  );
  assert(
    JSON.stringify(splitEntries('原因；理由；缘故'))
      === JSON.stringify(['原因', '理由', '缘故']),
    '全角分号对等词群必须同样拆分',
  );
  assert(
    splitEntries(
      'a very long english definition sentence that runs on; he supported the cause',
    ).length === 1,
    '含长句段的行必须整行保留，不得切碎释义句',
  );
  assert(
    splitEntries('英里/小时').length === 1
      && JSON.stringify(splitEntries('happy/glad/cheerful'))
        === JSON.stringify(['happy', 'glad', 'cheerful']),
    '斜杠仅在 ≥3 段短词群时拆分，复合单位不得误拆',
  );
  assert(
    splitEntries('and/or/vs').length === 1,
    '斜杠词群含短促连接词时必须放弃拆分',
  );
  const rowsForCluster = meaningRows(
    'if; provided that; in the event that\nused to introduce a conditional clause',
  );
  assert(
    rowsForCluster[0]?.kind === 'entries'
      && rowsForCluster[0]?.primary === true
      && rowsForCluster[0]?.entries.length === 3
      && rowsForCluster[1]?.kind === 'line'
      && rowsForCluster[1]?.primary === false
      && rowsForCluster[1]?.text === 'used to introduce a conditional clause',
    'meaning 行模型必须区分对等词群行与整句行并保留首行强调',
  );
  assert(
    meaningRows('问候语。\n用于见面时表示礼貌。')
      .every(row => row.kind === 'line'),
    '无并列结构的中文释义必须保持整句行',
  );

  let previewArgs = null;
  const previewState = makeState({ currentBook: { id: 'bk_preview', title: '双击查词' } });
  previewState.dict.query = 'unchanged';
  const previewController = createTestController(previewState, {
    dictService: {
      async lookup(query, options) {
        previewArgs = { query, options };
        return {
          query,
          type: 'word-en',
          phonetic: '/həˈloʊ/',
          definitions: [{ pos: 'int.', meaning: '你好' }, { meaning: '问候' }],
          source: 'test-preview',
        };
      },
    },
    openDictPane: () => { throw new Error('双击微卡片不得打开右侧查词栏'); },
  });
  const previewSelection = {
    text: 'hello',
    paragraphText: 'She said hello to the room. Next sentence.',
  };
  const preview = await previewController.lookupWordPreview('hello', previewSelection);
  assert(
    preview?.result?.phonetic === '/həˈloʊ/',
    '双击预览必须复用查词服务并返回结果',
  );
  assert(
    previewArgs?.query === 'hello'
      && previewArgs?.options?.mode === 'definition'
      && previewArgs?.options?.signal
      && previewArgs.options.signal.aborted === false
      && previewState.dict.query === 'unchanged',
    '双击预览必须使用定义态与独立 AbortSignal，且不得污染右侧查词状态',
  );
  let previewSignal = null;
  let releasePreview;
  const pendingPreview = new Promise(resolve => { releasePreview = resolve; });
  const pendingPreviewController = createTestController(makeState(), {
    dictService: {
      lookup(query, options) {
        previewSignal = options.signal;
        return pendingPreview;
      },
    },
  });
  const pendingPreviewPromise = pendingPreviewController.lookupWordPreview('hello', null);
  assert(previewSignal && previewSignal.aborted === false, '双击预览必须创建 AbortSignal');
  pendingPreviewController.cancelWordPreview();
  assert(previewSignal.aborted === true, '关闭微卡片必须中止未决预览请求');
  releasePreview({ definitions: [] });
  assert(await pendingPreviewPromise === null, '中止后的预览回包不得返回内容');
  pendingPreviewController.cleanup();

  let paragraphArgs = null;
  const paragraphState = makeState({
    dictConfig: normalizeDictConfig({ engineType: 'follow' }),
    aiProfiles: [activeProfile],
  });
  paragraphState.dict.query = 'unchanged';
  const paragraphController = createTestController(paragraphState, {
    getActiveAIProfile: () => activeProfile,
    dictService: {
      async lookup(query, options) {
        paragraphArgs = { query, options };
        return {
          query,
          type: 'sentence',
          definitions: [],
          pairs: [{ en: 'This is a sufficiently long English paragraph.', zh: '这是一段足够长的英文段落。' }],
          translatedText: '这是一段足够长的英文段落。',
          source: 'test-bilingual',
        };
      },
    },
  });
  const paragraphAbort = new AbortController();
  const paragraphResult = await paragraphController.translateParagraph(
    'This is a sufficiently long English paragraph for bilingual translation.',
    { signal: paragraphAbort.signal },
  );
  assert(
    paragraphResult?.pairs?.[0]?.zh === '这是一段足够长的英文段落。'
      && paragraphArgs?.options?.mode === DICT_VIEW_MODES.SENTENCE
      && paragraphArgs?.options?.direction === DICT_TRANSLATE_DIRECTIONS.TARGET_TO_ZH
      && paragraphArgs?.options?.engineType === 'ai'
      && paragraphArgs?.options?.dictChannel === 'follow'
      && paragraphArgs?.options?.modelId === 'active-profile'
      && paragraphArgs?.options?.targetLang === 'zh-CN'
      && paragraphArgs?.options?.contextText === ''
      && paragraphArgs?.options?.signal === paragraphAbort.signal,
    '段落句级对照必须复用查词通道、强制 target-to-zh 句对态并透传中止信号',
  );
  assert(paragraphState.dict.query === 'unchanged', '段落句级对照不得污染右侧划词状态');
  paragraphController.cleanup();
  previewController.cleanup();

  return true;
}
