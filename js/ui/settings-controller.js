/**
 * @module ui/settings-controller
 * @description 设置、配置持久化、备份设置与弹窗交互的独立控制器。
 *
 * 本模块只处理可迁移配置和设置编排，不拥有书籍、阅读进度、选区或阅读器
 * 内核。AI 的唯一数据源仍是 `aiProfiles + defaultModelId`，查词配置的唯一
 * 新契约仍是 `weread:dict-config`。
 */

import {
  STORAGE_KEYS,
  DEFAULT_CONFIG,
  DEFAULT_TRANSLATE_TARGET_LANGS,
} from '../config/constants.js';
import { READER_THEMES, FONT_FAMILY_OPTIONS } from '../config/themes.js';
import { exportAllBackup } from '../services/export-service.js';
import { AIService } from '../services/ai-service.js';
import {
  normalizeAIProfiles,
  normalizeAISkills,
  createAIProfile,
  makeId,
  normalizeReasoningEffort,
  formatAIModelLabel,
} from '../services/ai-workspace.js';
import { deepToRaw } from '../utils/raw.js';
import { rehydratePendingBooksFromVault } from '../services/vault-rehydrate.js';
import { downloadLocationValidationReport } from '../core/location-validation-bridge.js';
import {
  createWebDavSyncDriver,
  normalizeWebDavConfig,
} from '../storage/webdav-sync-driver.js';
import {
  createR2SyncDriver,
  normalizeR2SyncConfig,
} from '../storage/r2-sync-driver.js';
import {
  SETTINGS_MODAL_TEMPLATE,
  DICT_SETTINGS_PANEL_TEMPLATE,
  AI_SKILLS_MODAL_TEMPLATE,
  LAUNCHER_SETTINGS_SECTION,
} from '../templates/settings-templates.js';
import { BOOKSHELF_LAUNCHER_SECTION } from '../templates/bookshelf-template.js';

/** 模板字符串已迁至 templates/settings-templates.js；此处保留同值门面导出。 */
export {
  SETTINGS_MODAL_TEMPLATE,
  DICT_SETTINGS_PANEL_TEMPLATE,
  AI_SKILLS_MODAL_TEMPLATE,
};

/**
 * 按桌面桥装配设置卡片，网页模板保留原有字节及 Vue 节点结构。
 * @param {string} template 包含设置弹窗的应用模板。
 * @returns {string} 交给 Vue 编译的模板。
 */
export function resolveLauncherSettingsTemplate(template) {
  if (globalThis.readnestDesktop?.launcher) return template;
  return template.replace(LAUNCHER_SETTINGS_SECTION, '').replace(BOOKSHELF_LAUNCHER_SECTION, '');
}

/** 保留既有导出路径；统一实现位于 utils/raw.js。 */
export { deepToRaw };

export const READER_LAYOUT_VERSION = 2;
export const DEVICE_ID_KEY = 'weread:device:id';
export const AUTO_SYNC_INTERVAL_KEY = 'weread:sync:auto-interval';
export const DICT_ENGINE_TYPES = Object.freeze({
  FREE: 'free',
  FOLLOW: 'follow',
  CUSTOM: 'custom',
});
export const DICT_CUSTOM_PROVIDERS = Object.freeze({
  OPENAI: 'openai',
  DEEPL: 'deepl',
});
export const DICT_FALLBACK_TARGETS = Object.freeze({
  FOLLOW: 'follow',
  FREE: 'free',
  NONE: 'none',
});
export const DEFAULT_DICT_CONFIG = Object.freeze({
  engineType: DICT_ENGINE_TYPES.FREE,
  boundModelId: 'default',
  sendContextToAI: false,
  targetLang: 'en',
  provider: DICT_CUSTOM_PROVIDERS.OPENAI,
  customBaseUrl: '',
  customApiKey: '',
  customModel: '',
  deeplApiKey: '',
  corsProxyEnabled: true,
  corsProxyUrl: '',
  fallbackTarget: DICT_FALLBACK_TARGETS.FOLLOW,
});
export const CLOUD_SYNC_PROVIDERS = Object.freeze({
  GIST: 'gist',
  WEBDAV: 'webdav',
  R2: 'r2',
});
export const DEFAULT_CLOUD_SYNC_CONFIG = Object.freeze({
  provider: CLOUD_SYNC_PROVIDERS.GIST,
  webdav: Object.freeze({ url: '', username: '', password: '' }),
  r2: Object.freeze({
    endpoint: '',
    bucket: '',
    accessKeyId: '',
    secretAccessKey: '',
    region: 'auto',
    objectKey: 'weread/sync-v1.json',
  }),
});
/** 需在 IndexedDB 中额外保留快照的敏感配置键。 */
export const SENSITIVE_SETTING_KEYS = Object.freeze([
  STORAGE_KEYS.AI_CONFIG,
  STORAGE_KEYS.AI_PROFILES,
  STORAGE_KEYS.AI_DEFAULT_MODEL_ID,
  STORAGE_KEYS.DICT_CONFIG,
  STORAGE_KEYS.GIST_TOKEN,
  STORAGE_KEYS.GIST_ID,
  STORAGE_KEYS.CLOUD_SYNC_CONFIG,
  STORAGE_KEYS.SYNC_PASSPHRASE,
]);

/** 冷备排除本机身份、同步谱系及凭据所在的配置组。 */
export const BACKUP_EXCLUDED_SETTINGS = Object.freeze(new Set([
  DEVICE_ID_KEY,
  STORAGE_KEYS.SYNC_LINEAGE,
  ...SENSITIVE_SETTING_KEYS,
]));

function getStorage() {
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

function safeParseJSON(raw, fallback) {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function readLocalSetting(key, fallback = null, options = {}) {
  try {
    const raw = getStorage()?.getItem?.(key);
    if (raw == null) return fallback;
    return options.raw === true ? raw : safeParseJSON(raw, fallback);
  } catch {
    return fallback;
  }
}

export function readLocalRaw(key, fallback = '') {
  try {
    const raw = getStorage()?.getItem?.(key);
    return raw == null ? fallback : raw;
  } catch {
    return fallback;
  }
}

function rawSnapshot(value) {
  return deepToRaw(value);
}

export function writeLocalRaw(key, value) {
  const storage = getStorage();
  if (!storage?.setItem) return false;
  try {
    storage.setItem(key, String(deepToRaw(value) ?? ''));
    return true;
  } catch {
    return false;
  }
}

export function writeLocalJSON(key, value) {
  const storage = getStorage();
  if (!storage?.setItem) return false;
  try {
    const serialized = JSON.stringify(rawSnapshot(value));
    storage.setItem(key, serialized);
    return true;
  } catch {
    return false;
  }
}

export function removeLocalSetting(key) {
  try {
    getStorage()?.removeItem?.(key);
  } catch {
    // 隐私模式或配额失败时保持内存态可用。
  }
}

/**
 * 将 AI 与 Gist 敏感配置镜像到 IndexedDB settings 仓库。
 *
 * @param {Object} db StorageDB 或兼容门面
 * @returns {Promise<boolean>} 快照是否写入；缺少驱动时返回 false
 */
export async function mirrorSensitiveSettingsToIndexedDb(db) {
  if (!db || typeof db.saveSettings !== 'function') return false;
  const entries = SENSITIVE_SETTING_KEYS.map(key => [key, readLocalRaw(key, '')]);
  await db.saveSettings(entries);
  return true;
}

const SETTINGS_INDEXED_DB_DEBOUNCE_MS = 300;
const SETTING_KEY_PREFIX = 'weread:';
/** A-15 已确认参数：失败后最多自动重试 4 次，单批次总尝试 5 次，等待固定不抖动。 */
const SETTINGS_INDEXED_DB_RETRY_DELAYS_MS = Object.freeze([300, 600, 1200, 2400]);
const SETTINGS_INDEXED_DB_MAX_ATTEMPTS = SETTINGS_INDEXED_DB_RETRY_DELAYS_MS.length + 1;
const pendingIndexedSettings = new Map();
const defaultSettingsTimers = {
  setTimeout: (fn, delay) => globalThis.setTimeout(fn, delay),
  clearTimeout: id => globalThis.clearTimeout(id),
};
let indexedSettingsDb = null;
let indexedSettingsTimer = null;
let indexedSettingsRetryTimer = null;
let indexedSettingsAttempt = 0;
let indexedSettingsFlushInFlight = null;
let indexedSettingsFlushPromise = Promise.resolve();
let settingsTimers = defaultSettingsTimers;

/** 取消防抖与重试定时器；解绑、重绑定与手动冲刷都先走这里。 */
function cancelIndexedSettingsTimers() {
  if (indexedSettingsTimer !== null) {
    settingsTimers.clearTimeout(indexedSettingsTimer);
    indexedSettingsTimer = null;
  }
  if (indexedSettingsRetryTimer !== null) {
    settingsTimers.clearTimeout(indexedSettingsRetryTimer);
    indexedSettingsRetryTimer = null;
  }
}

/**
 * 注册 IndexedDB 设置门面；设置变更统一进入 300ms 合并队列。
 *
 * A-16：解绑（db 为空或缺少 saveSettings）不再直接丢弃待决值，而是先用解绑前的 db
 * 尝试冲刷一次；成功才清空队列，失败保留待决值，等下一次有效 db 接管。
 *
 * @param {Object|null} db StorageDB 或兼容门面
 * @param {{setTimeout?:Function, clearTimeout?:Function}} [options] 定时器注入（测试用）
 * @returns {boolean} 是否绑定到可用 db
 */
export function configureSettingsPersistence(db, options = {}) {
  cancelIndexedSettingsTimers();
  settingsTimers = {
    setTimeout: typeof options.setTimeout === 'function' ? options.setTimeout : defaultSettingsTimers.setTimeout,
    clearTimeout: typeof options.clearTimeout === 'function' ? options.clearTimeout : defaultSettingsTimers.clearTimeout,
  };
  const usableDb = db && typeof db.saveSettings === 'function' ? db : null;
  const previousDb = indexedSettingsDb;
  if (!usableDb) {
    indexedSettingsDb = null;
    indexedSettingsAttempt = 0;
    if (previousDb && pendingIndexedSettings.size > 0) {
      // 解绑前的一次性冲刷：失败时队列保留，供后续有效 db 接管。
      void runIndexedSettingsFlush(previousDb);
    }
    return false;
  }
  if (usableDb !== previousDb) indexedSettingsAttempt = 0;
  indexedSettingsDb = usableDb;
  return true;
}

function scheduleIndexedSettingsFlush() {
  cancelIndexedSettingsTimers();
  indexedSettingsTimer = settingsTimers.setTimeout(() => {
    indexedSettingsTimer = null;
    void flushSettingsPersistence();
  }, SETTINGS_INDEXED_DB_DEBOUNCE_MS);
}

/**
 * 排定下一次自动重试；解绑或换成别的 db 后旧定时器一律不再触发写入。
 *
 * @param {Object} db 发起该批次的 db
 * @param {number} attempt 已完成的尝试次数（1 起）
 */
function scheduleIndexedSettingsRetry(db, attempt) {
  const delay = SETTINGS_INDEXED_DB_RETRY_DELAYS_MS[attempt - 1];
  if (typeof delay !== 'number') return;
  if (indexedSettingsRetryTimer !== null) settingsTimers.clearTimeout(indexedSettingsRetryTimer);
  indexedSettingsRetryTimer = settingsTimers.setTimeout(() => {
    indexedSettingsRetryTimer = null;
    if (indexedSettingsDb !== db || pendingIndexedSettings.size === 0) return;
    void runIndexedSettingsFlush(db);
  }, delay);
}

/**
 * 校验设置快照键名：必须是 `weread:` 命名空间下的非空字符串。
 * 非法键在入队前直接拦截，避免单颗毒丸导致整批 IndexedDB 写入被拒。
 *
 * @param {unknown} key 待校验键名。
 * @returns {boolean} 合法时为 true。
 */
export function validateSettingKey(key) {
  return typeof key === 'string'
    && key.length > SETTING_KEY_PREFIX.length
    && key.startsWith(SETTING_KEY_PREFIX);
}

function queueIndexedSettingSnapshots(keys) {
  if (!indexedSettingsDb) return false;
  const storage = getStorage();
  if (!storage?.getItem) return false;
  let queued = false;
  for (const key of Array.isArray(keys) ? keys : []) {
    if (!validateSettingKey(key)) {
      console.warn('[settings] 非法设置键已拦截，未入队', String(key));
      continue;
    }
    const value = storage.getItem(key);
    if (typeof value !== 'string') continue;
    pendingIndexedSettings.set(key, value);
    queued = true;
  }
  if (queued) {
    // 用户产生了新值：视为新批次，重试额度重新计算，旧重试定时器作废。
    indexedSettingsAttempt = 0;
    scheduleIndexedSettingsFlush();
  }
  return queued;
}

/**
 * 立即冲刷待决设置队列；生命周期关闭与页面卸载均调用此入口。
 *
 * A-15：单批次最多 5 次尝试，失败后按 300/600/1200/2400ms 固定退避重试；第 5 次
 * 仍失败则停止自动重试但保留队列，下一次显式 flush 可重新开始尝试。
 *
 * @returns {Promise<boolean>} 最近一次批次的落盘结果
 */
export function flushSettingsPersistence() {
  cancelIndexedSettingsTimers();
  const db = indexedSettingsDb;
  if (!db || pendingIndexedSettings.size === 0) return indexedSettingsFlushPromise;
  return runIndexedSettingsFlush(db);
}

/**
 * 执行一个写批次：快照 → 清队列 → 落盘 → 失败回填缺失键。
 *
 * 同一时刻最多一个批次在途；在途期间重复调用直接复用当前 Promise，
 * 因此重试定时器、手动 flush 与生命周期冲刷不会重复写同一批。
 *
 * @param {Object} db 目标 db
 * @returns {Promise<boolean>} 本次批次是否成功
 */
function runIndexedSettingsFlush(db) {
  if (indexedSettingsFlushInFlight) return indexedSettingsFlushInFlight;
  if (!db || pendingIndexedSettings.size === 0) return indexedSettingsFlushPromise;
  const attempt = indexedSettingsAttempt + 1;
  indexedSettingsAttempt = attempt;
  const entries = [...pendingIndexedSettings.entries()];
  pendingIndexedSettings.clear();
  const promise = indexedSettingsFlushPromise
    .catch(() => false)
    .then(() => db.saveSettings(deepToRaw(entries)))
    .then(() => true, (error) => {
      console.warn('[settings] IndexedDB 设置落盘失败（第 %d/%d 次）', attempt, SETTINGS_INDEXED_DB_MAX_ATTEMPTS, error);
      for (const [key, value] of entries) {
        if (!pendingIndexedSettings.has(key)) pendingIndexedSettings.set(key, value);
      }
      return false;
    })
    .then((ok) => {
      indexedSettingsFlushInFlight = null;
      if (ok) {
        indexedSettingsAttempt = 0;
        if (pendingIndexedSettings.size > 0) scheduleIndexedSettingsFlush();
        return true;
      }
      if (attempt < SETTINGS_INDEXED_DB_MAX_ATTEMPTS && indexedSettingsDb === db) {
        scheduleIndexedSettingsRetry(db, attempt);
      }
      return false;
    });
  indexedSettingsFlushInFlight = promise;
  indexedSettingsFlushPromise = promise;
  return promise;
}

/**
 * 当 localStorage 键缺失时，用 IndexedDB 快照回填敏感配置。
 *
 * @param {Array<{key:string,value:string}>} records settings 仓库记录
 * @returns {number} 实际回填键数
 */
export function hydrateSensitiveSettingsFromIndexedDb(records) {
  if (!Array.isArray(records)) return 0;
  const allowed = new Set(SENSITIVE_SETTING_KEYS);
  const storage = getStorage();
  if (!storage?.getItem || !storage?.setItem) return 0;
  let restored = 0;
  for (const record of records) {
    if (!allowed.has(record?.key) || typeof record.value !== 'string') continue;
    try {
      if (storage.getItem(record.key) != null) continue;
      storage.setItem(record.key, record.value);
      restored += 1;
    } catch {
      // 浏览器拒绝写入时保持原存储状态。
    }
  }
  return restored;
}

export function normalizeDictConfig(saved = {}) {
  const requestedEngine = String(saved?.engineType ?? '').trim();
  const engineType = requestedEngine === DICT_ENGINE_TYPES.CUSTOM
    ? DICT_ENGINE_TYPES.CUSTOM
    : (
      requestedEngine === DICT_ENGINE_TYPES.FOLLOW || requestedEngine === 'ai'
        ? DICT_ENGINE_TYPES.FOLLOW
        : DICT_ENGINE_TYPES.FREE
    );
  const legacyCustom = saved?.customApi && typeof saved.customApi === 'object'
    ? saved.customApi
    : {};
  const requestedProvider = String(
    saved?.provider || legacyCustom.provider || '',
  ).trim().toLowerCase();
  const provider = requestedProvider === DICT_CUSTOM_PROVIDERS.DEEPL
    ? DICT_CUSTOM_PROVIDERS.DEEPL
    : DICT_CUSTOM_PROVIDERS.OPENAI;
  const requestedFallback = String(
    saved?.fallbackTarget || legacyCustom.fallbackTarget || '',
  ).trim().toLowerCase();
  const fallbackTarget = Object.values(DICT_FALLBACK_TARGETS).includes(requestedFallback)
    ? requestedFallback
    : DEFAULT_DICT_CONFIG.fallbackTarget;
  const legacyProxyValue = legacyCustom.corsProxy;
  const requestedProxyEnabled = saved?.corsProxyEnabled
    ?? legacyCustom.corsProxyEnabled
    ?? (typeof legacyProxyValue === 'boolean' ? legacyProxyValue : undefined);
  const normalizedProxyEnabled = String(requestedProxyEnabled ?? '').trim().toLowerCase();
  const corsProxyEnabled = requestedProxyEnabled == null || requestedProxyEnabled === ''
    ? DEFAULT_DICT_CONFIG.corsProxyEnabled
    : normalizedProxyEnabled !== 'false' && normalizedProxyEnabled !== '0';
  return {
    engineType,
    boundModelId: String(saved?.boundModelId || DEFAULT_DICT_CONFIG.boundModelId),
    sendContextToAI: saved?.sendContextToAI === true,
    targetLang: String(saved?.targetLang || DEFAULT_DICT_CONFIG.targetLang).trim()
      || DEFAULT_DICT_CONFIG.targetLang,
    provider,
    customBaseUrl: String(
      saved?.customBaseUrl ?? legacyCustom.baseUrl ?? '',
    ).trim(),
    customApiKey: String(
      saved?.customApiKey ?? legacyCustom.apiKey ?? '',
    ).trim(),
    customModel: String(
      saved?.customModel ?? legacyCustom.model ?? '',
    ).trim(),
    deeplApiKey: String(
      saved?.deeplApiKey
      ?? legacyCustom.deeplApiKey
      ?? (provider === DICT_CUSTOM_PROVIDERS.DEEPL ? legacyCustom.apiKey : '')
      ?? '',
    ).trim(),
    corsProxyEnabled,
    corsProxyUrl: String(
      saved?.corsProxyUrl
      ?? legacyCustom.corsProxyUrl
      ?? (typeof saved?.corsProxy === 'string' ? saved.corsProxy : undefined)
      ?? (typeof legacyProxyValue === 'string' ? legacyProxyValue : undefined)
      ?? '',
    ).trim(),
    fallbackTarget,
  };
}

export function mergeTranslateTargetLangs(
  defaults = DEFAULT_TRANSLATE_TARGET_LANGS,
  saved = [],
) {
  const merged = [];
  const seen = new Set();
  const candidates = [
    ...(Array.isArray(defaults) ? defaults : []),
    ...(Array.isArray(saved) ? saved : []),
  ];
  for (const item of candidates) {
    const code = String(item?.code ?? '').trim();
    const label = String(item?.label ?? '').trim();
    const promptName = String(item?.promptName ?? '').trim();
    if (!code || !label || !promptName || seen.has(code)) continue;
    seen.add(code);
    merged.push({ code, label, promptName });
  }
  return merged;
}

function readerLayoutFromStorage() {
  const value = readLocalSetting(STORAGE_KEYS.READER_LAYOUT, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeAutoSyncInterval(value) {
  const interval = Number(value);
  return Number.isFinite(interval) && interval >= 0
    ? Math.floor(interval)
    : DEFAULT_CONFIG.DEBOUNCE_MS * 2;
}

/**
 * 从既有 localStorage 契约建立分组设置快照。
 * 返回对象中的 profile 数组与默认模型仍映射到既有 AI 真源。
 */
export function createSettingsState() {
  const layoutPrefs = readerLayoutFromStorage();
  const savedFontSize = Number(readLocalRaw(STORAGE_KEYS.READER_FONT_SIZE));
  const legacyAIConfig = readLocalSetting(STORAGE_KEYS.AI_CONFIG, {});
  const storedAIProfiles = readLocalSetting(STORAGE_KEYS.AI_PROFILES, null);
  const storedAIDefaultId = readLocalRaw(STORAGE_KEYS.AI_DEFAULT_MODEL_ID);
  const normalizedAI = normalizeAIProfiles(
    storedAIProfiles,
    legacyAIConfig,
    storedAIDefaultId,
  );
  const profiles = normalizedAI.profiles;
  const defaultModelId = normalizedAI.defaultModelId;
  const hasLegacyAIConfig = legacyAIConfig
    && typeof legacyAIConfig === 'object'
    && ['baseUrl', 'apiKey', 'model'].some(
      key => String(legacyAIConfig[key] ?? '').trim(),
    );
  if (!Array.isArray(storedAIProfiles) && hasLegacyAIConfig) {
    writeLocalJSON(STORAGE_KEYS.AI_PROFILES, profiles);
    writeLocalRaw(STORAGE_KEYS.AI_DEFAULT_MODEL_ID, defaultModelId);
    removeLocalSetting(STORAGE_KEYS.AI_CONFIG);
  }
  const currentProfile = profiles.find(profile => profile.id === defaultModelId)
    || profiles[0]
    || null;
  const customAiSkills = normalizeAISkills(
    readLocalSetting(STORAGE_KEYS.AI_SKILLS, null),
  );
  const storedDict = readLocalSetting(STORAGE_KEYS.DICT_CONFIG, null);
  const legacyDict = storedDict == null
    ? readLocalSetting(STORAGE_KEYS.DICT_CONFIG_LEGACY, null)
    : null;
  const dict = normalizeDictConfig(storedDict ?? legacyDict ?? {});
  const savedCustomLangs = readLocalSetting(STORAGE_KEYS.DICT_CUSTOM_LANGS, []);
  const translateTargetLangs = mergeTranslateTargetLangs(
    DEFAULT_TRANSLATE_TARGET_LANGS,
    savedCustomLangs,
  );
  if (!translateTargetLangs.some(lang => lang.code === dict.targetLang)) {
    dict.targetLang = DEFAULT_DICT_CONFIG.targetLang;
  }
  if (storedDict == null && legacyDict != null) {
    writeLocalJSON(STORAGE_KEYS.DICT_CONFIG, dict);
    removeLocalSetting(STORAGE_KEYS.DICT_CONFIG_LEGACY);
  }
  const maxColumnCount = Number(layoutPrefs.layoutVersion) === READER_LAYOUT_VERSION
    && Number(layoutPrefs.maxColumnCount) === 2
    ? 2
    : 1;
  return {
    reader: {
      fontSize: Number.isFinite(savedFontSize) && savedFontSize > 0
        ? savedFontSize
        : DEFAULT_CONFIG.FONT_SIZE,
      fontFamily: layoutPrefs.fontFamily || FONT_FAMILY_OPTIONS[0].id,
      readerTheme: READER_THEMES[layoutPrefs.theme]
        ? layoutPrefs.theme
        : DEFAULT_CONFIG.THEME,
      layoutMode: maxColumnCount === 2 ? 'double' : 'single',
      lineHeight: Number(layoutPrefs.lineHeight) || 1.8,
      maxColumnCount,
      layoutPrefs: { ...layoutPrefs },
    },
    ai: {
      name: currentProfile?.name || '',
      baseUrl: currentProfile?.baseUrl || '',
      apiKey: currentProfile?.apiKey || '',
      model: currentProfile?.model || '',
      reasoningEffort: currentProfile?.reasoningEffort || 'medium',
      profiles,
      defaultModelId,
      customAiSkills,
      // 兼容旧 UI 读取，但不作为存储契约，也不参与任何写回。
      aiKeyHistory: [],
    },
    sync: {
      gistToken: readLocalRaw(STORAGE_KEYS.GIST_TOKEN),
      gistId: readLocalRaw(STORAGE_KEYS.GIST_ID),
      autoSyncInterval: normalizeAutoSyncInterval(
        readLocalSetting(AUTO_SYNC_INTERVAL_KEY, DEFAULT_CONFIG.DEBOUNCE_MS * 2),
      ),
    },
    dict: {
      weread_dict_config: dict,
      translateTargetLangs,
    },
  };
}

function patchReaderLayout(patch) {
  const current = readerLayoutFromStorage();
  const saved = writeLocalJSON(STORAGE_KEYS.READER_LAYOUT, {
    ...current,
    ...patch,
    layoutVersion: READER_LAYOUT_VERSION,
  });
  if (saved) queueIndexedSettingSnapshots([STORAGE_KEYS.READER_LAYOUT]);
  return saved;
}

function persistAndQueue(storageKey, saved) {
  if (saved) queueIndexedSettingSnapshots(Array.isArray(storageKey) ? storageKey : [storageKey]);
  return saved;
}

export function persistSetting(key, value) {
  const logicalKey = String(key || '').trim();
  if (!logicalKey) return false;
  if (logicalKey === 'reader.fontSize') {
    const fontSize = Number(value);
    if (!Number.isFinite(fontSize) || fontSize <= 0) return false;
    return persistAndQueue(STORAGE_KEYS.READER_FONT_SIZE, writeLocalRaw(STORAGE_KEYS.READER_FONT_SIZE, fontSize));
  }
  if (logicalKey === 'reader.readerTheme' || logicalKey === 'reader.theme') {
    const theme = READER_THEMES[value] ? String(value) : DEFAULT_CONFIG.THEME;
    return patchReaderLayout({ theme });
  }
  if (logicalKey === 'reader.fontFamily') {
    const fontFamily = String(value ?? '').trim();
    const isKnownFont = FONT_FAMILY_OPTIONS.some(option => option.id === fontFamily)
      || Boolean(CLOUD_FONTS[fontFamily])
      || fontFamily.startsWith('local_');
    if (!isKnownFont) return false;
    return patchReaderLayout({ fontFamily });
  }
  if (logicalKey === 'reader.layoutMode') {
    const doubleColumn = value === 'double' || Number(value) === 2;
    return patchReaderLayout({ maxColumnCount: doubleColumn ? 2 : 1 });
  }
  if (logicalKey === 'sync.gistToken') {
    return persistAndQueue(STORAGE_KEYS.GIST_TOKEN, writeLocalRaw(STORAGE_KEYS.GIST_TOKEN, String(value ?? '').trim()));
  }
  if (logicalKey === 'sync.gistId') {
    return persistAndQueue(STORAGE_KEYS.GIST_ID, writeLocalRaw(STORAGE_KEYS.GIST_ID, String(value ?? '').trim()));
  }
  if (logicalKey === 'sync.autoSyncInterval') {
    return persistAndQueue(AUTO_SYNC_INTERVAL_KEY, writeLocalRaw(AUTO_SYNC_INTERVAL_KEY, normalizeAutoSyncInterval(value)));
  }
  if (
    logicalKey === 'dict.weread_dict_config'
    || logicalKey === 'dict'
    || logicalKey === 'dictConfig'
  ) {
    return persistAndQueue(STORAGE_KEYS.DICT_CONFIG, writeLocalJSON(STORAGE_KEYS.DICT_CONFIG, normalizeDictConfig(value)));
  }
  if (logicalKey === 'ai.profiles' || logicalKey === 'aiProfiles') {
    return persistAndQueue(STORAGE_KEYS.AI_PROFILES, writeLocalJSON(STORAGE_KEYS.AI_PROFILES, value));
  }
  if (logicalKey === 'ai.defaultModelId' || logicalKey === 'defaultModelId') {
    return persistAndQueue(STORAGE_KEYS.AI_DEFAULT_MODEL_ID, writeLocalRaw(STORAGE_KEYS.AI_DEFAULT_MODEL_ID, value));
  }
  if (logicalKey === 'ai.customAiSkills' || logicalKey === 'aiSkills') {
    return persistAndQueue(STORAGE_KEYS.AI_SKILLS, writeLocalJSON(STORAGE_KEYS.AI_SKILLS, value));
  }
  if (Object.values(STORAGE_KEYS).includes(logicalKey)) {
    return persistAndQueue(logicalKey, typeof value === 'string'
      ? writeLocalRaw(logicalKey, value)
      : writeLocalJSON(logicalKey, value));
  }
  return persistAndQueue(logicalKey, writeLocalJSON(logicalKey, value));
}

export function persistReaderSettings(settingsState) {
  const reader = settingsState?.reader || settingsState || {};
  const layoutSaved = writeLocalJSON(STORAGE_KEYS.READER_LAYOUT, {
    theme: reader.readerTheme || DEFAULT_CONFIG.THEME,
    fontFamily: reader.fontFamily || FONT_FAMILY_OPTIONS[0].id,
    lineHeight: Number(reader.lineHeight) || 1.8,
    maxColumnCount: Number(reader.maxColumnCount) === 2 ? 2 : 1,
    layoutVersion: READER_LAYOUT_VERSION,
  });
  const fontSaved = writeLocalRaw(
    STORAGE_KEYS.READER_FONT_SIZE,
    Number(reader.fontSize) || DEFAULT_CONFIG.FONT_SIZE,
  );
  if (layoutSaved || fontSaved) {
    queueIndexedSettingSnapshots([STORAGE_KEYS.READER_LAYOUT, STORAGE_KEYS.READER_FONT_SIZE]);
  }
}

function aiProfilesOf(settingsState) {
  if (Array.isArray(settingsState?.aiProfiles)) return settingsState.aiProfiles;
  if (Array.isArray(settingsState?.ai?.profiles)) return settingsState.ai.profiles;
  if (settingsState?.ai && !Array.isArray(settingsState.ai.profiles)) {
    settingsState.ai.profiles = [];
  }
  return settingsState?.ai?.profiles || [];
}

/** 合并已保存 Profile 与本次界面发现过的模型，供标准下拉与手动输入使用。 */
export function collectAIModelOptions(profiles = [], extraModels = []) {
  const options = [];
  const seen = new Set();
  const candidates = [
    ...(Array.isArray(profiles) ? profiles : []).map(profile => profile?.model),
    ...(Array.isArray(extraModels) ? extraModels : []),
  ];
  for (const candidate of candidates) {
    const model = String(candidate ?? '').trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    options.push(model);
  }
  return options;
}

function syncAIModelOptions(settingsState) {
  if (!settingsState?.settings || typeof settingsState.settings !== 'object') return;
  settingsState.settings.modelOptions = collectAIModelOptions(
    aiProfilesOf(settingsState),
    settingsState.settings.modelOptions,
  );
}

function getDefaultModelId(settingsState) {
  return String(
    settingsState?.defaultModelId
    ?? settingsState?.ai?.defaultModelId
    ?? '',
  );
}

function setDefaultModelId(settingsState, id) {
  const value = String(id || '');
  if (settingsState?.ai && 'defaultModelId' in settingsState.ai) {
    settingsState.ai.defaultModelId = value;
  }
  if (settingsState && 'defaultModelId' in settingsState) {
    settingsState.defaultModelId = value;
  }
}

function syncGroupedAICurrent(settingsState, profile) {
  if (!settingsState?.ai || !profile) return;
  Object.assign(settingsState.ai, {
    name: profile.name,
    baseUrl: profile.baseUrl,
    apiKey: profile.apiKey,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort,
  });
}

export function persistAiProfiles(settingsState) {
  const profiles = aiProfilesOf(settingsState);
  const validIds = new Set(profiles.map(profile => profile.id));
  if (
    settingsState?.dictConfig?.boundModelId
    && settingsState.dictConfig.boundModelId !== 'default'
    && !validIds.has(settingsState.dictConfig.boundModelId)
  ) {
    settingsState.dictConfig.boundModelId = 'default';
  }
  const fallbackId = validIds.has(getDefaultModelId(settingsState))
    ? getDefaultModelId(settingsState)
    : profiles[0]?.id || '';
  setDefaultModelId(settingsState, fallbackId);
  for (const profile of profiles) profile.isDefault = profile.id === fallbackId;
  writeLocalJSON(STORAGE_KEYS.AI_PROFILES, profiles);
  writeLocalRaw(STORAGE_KEYS.AI_DEFAULT_MODEL_ID, fallbackId);
  return fallbackId;
}

export function persistAiSkills(settingsState) {
  const skills = settingsState?.aiSkills || settingsState?.ai?.customAiSkills || [];
  writeLocalJSON(STORAGE_KEYS.AI_SKILLS, skills);
}

export function normalizeAIEndpoint(baseUrl, endpoint = 'models') {
  const url = new URL(String(baseUrl || '').trim());
  if (
    !['https:', 'http:'].includes(url.protocol)
    || url.username
    || url.password
  ) {
    throw new Error('请填写有效的 HTTP(S) API 地址');
  }
  url.search = '';
  url.hash = '';
  url.pathname = url
    .pathname
    .replace(/\/+$/u, '')
    .replace(/\/(chat\/completions|models)$/u, '') + '/' + endpoint;
  return url.href;
}

export const CLOUD_FONTS = Object.freeze({
  'lxgw-wenkai': {
    label: '霞鹜文楷 (在线下载)',
    stack: '"LXGW WenKai", "STKaiti", serif',
    cssUrl: 'https://cdn.jsdelivr.net/npm/lxgw-wenkai-webfont@1.7.0/style.css',
  },
  'noto-serif-sc': {
    label: '思源宋体 (在线下载)',
    stack: '"Noto Serif SC", "Songti SC", serif',
    cssUrl: 'https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@400;600;700&display=swap',
  },
  zkkh: {
    label: '站酷快乐体 (在线下载)',
    stack: '"ZCOOL KuaiLe", cursive, sans-serif',
    cssUrl: 'https://fonts.googleapis.com/css2?family=ZCOOL+KuaiLe&display=swap',
  },
});

/**
 * 管理阅读器字体与版式配置。DOM 注入由宿主传入的 readerHost 提供，
 * 渲染适配器本身仍留在 app.js。
 */
export function createCustomFontController(options) {
  const {
    reactive,
    computed,
    readerHost,
    state,
    safe,
    showToast,
    getAdapter,
    getLayout,
  } = options;
  const storedCustomFonts = readLocalSetting('weread:custom:fonts', []);
  const customFonts = reactive(Array.isArray(storedCustomFonts) ? storedCustomFonts : []);
  const allFontOptions = computed(() => [
    ...FONT_FAMILY_OPTIONS,
    ...Object.entries(CLOUD_FONTS).map(([id, config]) => ({
      id,
      label: config.label,
      stack: config.stack,
      cssUrl: config.cssUrl,
    })),
    ...customFonts,
  ]);

  function injectFontToReader(id, cssText, cssUrl) {
    const applyToDocument = doc => {
      if (!doc) return;
      if (cssUrl && !doc.getElementById(`wf-${id}`)) {
        const link = doc.createElement('link');
        link.id = `wf-${id}`;
        link.rel = 'stylesheet';
        link.href = cssUrl;
        doc.head.appendChild(link);
      }
      if (cssText && !doc.getElementById(`cf-${id}`)) {
        const style = doc.createElement('style');
        style.id = `cf-${id}`;
        style.textContent = cssText;
        doc.head.appendChild(style);
      }
    };
    applyToDocument(globalThis.document);
    const iframes = readerHost.value?.querySelectorAll('iframe') || [];
    iframes.forEach(frame => applyToDocument(frame.contentDocument));
    const view = readerHost.value?.querySelector('foliate-view');
    view?.shadowRoot?.querySelectorAll('iframe')
      .forEach(frame => applyToDocument(frame.contentDocument));
  }

  const onPickCustomFont = safe(async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const fontName = file.name.replace(/\.[^.]+$/u, '');
    const id = `local_${fontName}`;
    showToast(`正在加载字体「${fontName}」…`);
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const cssText = `@font-face { font-family: "${fontName}"; src: url("${dataUrl}"); font-display: swap; }`;
    injectFontToReader(id, cssText, null);
    if (!customFonts.some(font => font.id === id)) {
      customFonts.push({
        id,
        label: fontName,
        stack: `"${fontName}", serif`,
        cssText,
      });
      if (dataUrl.length < 2_500_000) {
        persistSetting('weread:custom:fonts', customFonts);
      }
    }
    state.fontFamily = id;
    showToast(`已切换为本地字体「${fontName}」`);
  });

  return {
    customFonts,
    allFontOptions,
    injectFontToReader,
    onPickCustomFont,
    changeFontSize(delta) {
      const step = Number(delta);
      state.fontSize = Math.min(48, Math.max(12, Number(state.fontSize) + (Number.isFinite(step) ? step : 0)));
    },
    setMaxColumnCount(count) {
      const layout = getLayout(count);
      state.maxColumnCount = layout.maxColumnCount;
      getAdapter()?.setLayout?.(layout);
    },
  };
}

/**
 * 新增或更新一个 AI Profile。输入对象有 id 时更新，否则创建。
 * 返回值携带最终 id，便于 UI 将草稿无缝切换到已保存模型。
 */
export function saveAiProfile(settingsState, profile = {}) {
  const model = String(profile.model ?? '').trim();
  if (!model) throw new Error('请选择或输入模型名称');
  const baseUrl = normalizeAIEndpoint(
    String(profile.baseUrl ?? 'https://api.openai.com/v1'),
    'models',
  ).replace(/\/models$/u, '');
  const profiles = aiProfilesOf(settingsState);
  const requestedId = String(profile.id ?? '').trim();
  let saved = requestedId
    ? profiles.find(item => item.id === requestedId)
    : null;
  if (!saved) {
    saved = createAIProfile({
      id: requestedId || makeId('profile'),
      name: profile.name,
      baseUrl,
      apiKey: profile.apiKey,
      model,
      reasoningEffort: profile.reasoningEffort,
    });
    profiles.push(saved);
  } else {
    // 显示名留空时回退底层模型名，禁止向存储层写入 “名称 · 模型” 的重复文本。
    Object.assign(saved, {
      name: String(profile.name ?? '').trim() || model,
      baseUrl,
      apiKey: String(profile.apiKey ?? '').trim(),
      model,
      reasoningEffort: normalizeReasoningEffort(profile.reasoningEffort),
    });
  }
  let defaultModelId = getDefaultModelId(settingsState);
  if (!profiles.some(item => item.id === defaultModelId)) {
    defaultModelId = saved.id;
    setDefaultModelId(settingsState, defaultModelId);
  }
  for (const item of profiles) item.isDefault = item.id === defaultModelId;
  syncGroupedAICurrent(settingsState, saved);
  writeLocalJSON(STORAGE_KEYS.AI_PROFILES, profiles);
  writeLocalRaw(STORAGE_KEYS.AI_DEFAULT_MODEL_ID, defaultModelId);
  syncAIModelOptions(settingsState);
  return deepToRaw(saved);
}

export function deleteAiProfile(settingsState, id) {
  const profiles = aiProfilesOf(settingsState);
  const index = profiles.findIndex(profile => profile.id === id);
  if (index < 0) return null;
  const wasDefault = getDefaultModelId(settingsState) === id;
  profiles.splice(index, 1);
  if (
    wasDefault
    || !profiles.some(profile => profile.id === getDefaultModelId(settingsState))
  ) {
    setDefaultModelId(settingsState, profiles[0]?.id || '');
  }
  for (const profile of profiles) {
    profile.isDefault = profile.id === getDefaultModelId(settingsState);
  }
  const next = profiles[Math.min(index, profiles.length - 1)] || null;
  syncGroupedAICurrent(settingsState, next);
  persistAiProfiles(settingsState);
  syncAIModelOptions(settingsState);
  return next;
}

export function setDefaultAiProfile(settingsState, id) {
  const profiles = aiProfilesOf(settingsState);
  const profile = profiles.find(item => item.id === id);
  if (!profile) return false;
  setDefaultModelId(settingsState, id);
  for (const item of profiles) item.isDefault = item.id === id;
  syncGroupedAICurrent(settingsState, profile);
  persistAiProfiles(settingsState);
  return true;
}

export function isValidGistId(value) {
  return /^[a-f\d]+$/iu.test(String(value || '').trim());
}

/** Gist 凭据只写两个独立键，绝不触碰 AI Profile 存储。 */
export async function saveGistConfig(settingsState, token, gistId) {
  const safeToken = String(token ?? '').trim();
  const safeGistId = String(gistId ?? '').trim();
  if (safeGistId && !isValidGistId(safeGistId)) {
    throw new Error('请填写 Gist ID，而非完整网址');
  }
  const tokenSaved = writeLocalRaw(STORAGE_KEYS.GIST_TOKEN, safeToken);
  const idSaved = writeLocalRaw(STORAGE_KEYS.GIST_ID, safeGistId);
  if (settingsState?.sync) {
    settingsState.sync.gistToken = safeToken;
    settingsState.sync.gistId = safeGistId;
  }
  if (settingsState?.settings) {
    settingsState.settings.gistToken = safeToken;
    settingsState.settings.gistId = safeGistId;
  }
  return tokenSaved && idSaved;
}

/**
 * 规范化云端同步配置；只在字符串层面清洗，不把口令写入配置对象。
 *
 * @param {*} value 原始配置。
 * @returns {{provider: string, webdav: Object, r2: Object}} 安全配置。
 */
export function normalizeCloudSyncConfig(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const provider = Object.values(CLOUD_SYNC_PROVIDERS).includes(source.provider)
    ? source.provider
    : CLOUD_SYNC_PROVIDERS.GIST;
  const webdav = source.webdav && typeof source.webdav === 'object' ? source.webdav : {};
  const r2 = source.r2 && typeof source.r2 === 'object' ? source.r2 : {};
  return {
    provider,
    webdav: {
      url: String(webdav.url ?? '').trim(),
      username: String(webdav.username ?? '').trim(),
      password: String(webdav.password ?? ''),
    },
    r2: {
      endpoint: String(r2.endpoint ?? '').trim(),
      bucket: String(r2.bucket ?? '').trim(),
      accessKeyId: String(r2.accessKeyId ?? '').trim(),
      secretAccessKey: String(r2.secretAccessKey ?? ''),
      region: String(r2.region ?? '').trim() || 'auto',
      objectKey: String(r2.objectKey ?? '').trim() || 'weread/sync-v1.json',
    },
  };
}

/**
 * 读取本机云端同步配置。
 *
 * @returns {{provider: string, webdav: Object, r2: Object}} 云端同步配置。
 */
export function readCloudSyncConfig() {
  return normalizeCloudSyncConfig(readLocalSetting(STORAGE_KEYS.CLOUD_SYNC_CONFIG, {}));
}

/**
 * 读取本机同步口令；只返回当前标签页可见值，不进入同步载荷。
 *
 * @returns {string} 同步口令。
 */
export function readSyncPassphrase() {
  return String(readLocalRaw(STORAGE_KEYS.SYNC_PASSPHRASE, '') || '');
}

/**
 * 保存云端同步配置与口令；两者均只写本机 localStorage。
 *
 * @param {Object} config 云端同步配置。
 * @param {string} passphrase 同步口令。
 * @returns {boolean} 两项均写入成功时为 true。
 */
export function saveCloudSyncConfig(config, passphrase) {
  const savedConfig = writeLocalJSON(
    STORAGE_KEYS.CLOUD_SYNC_CONFIG,
    normalizeCloudSyncConfig(config),
  );
  const savedPassphrase = writeLocalRaw(
    STORAGE_KEYS.SYNC_PASSPHRASE,
    String(passphrase ?? ''),
  );
  return Boolean(savedConfig && savedPassphrase);
}

/** 新增模型时必须使用全新草稿，避免沿用上一条模型的输入。 */
const AI_PROFILE_DRAFT_DEFAULTS = Object.freeze({
  name: '',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  reasoningEffort: 'medium',
});

export function createSettingsUiState(settingsState, initialProfile = null) {
  const profile = initialProfile
    || settingsState?.ai?.profiles?.find(
      item => item.id === settingsState?.ai?.defaultModelId,
    )
    || settingsState?.ai?.profiles?.[0]
    || null;
  const draftModel = profile
    ? String(profile.model || '')
    : AI_PROFILE_DRAFT_DEFAULTS.model;
  return {
    open: false,
    gistToken: settingsState?.sync?.gistToken || '',
    gistId: settingsState?.sync?.gistId || '',
    cloudSync: readCloudSyncConfig(),
    syncPassphrase: readSyncPassphrase(),
    cloudTesting: false,
    aiEditingProfileId: profile?.id || '',
    aiProfileDraft: {
      ...AI_PROFILE_DRAFT_DEFAULTS,
      ...(profile ? {
        name: profile.name || '',
        baseUrl: profile.baseUrl || AI_PROFILE_DRAFT_DEFAULTS.baseUrl,
        apiKey: profile.apiKey || '',
        model: draftModel,
        reasoningEffort: profile.reasoningEffort || AI_PROFILE_DRAFT_DEFAULTS.reasoningEffort,
      } : {}),
    },
    aiModelMode: 'preset',
    modelOptions: collectAIModelOptions(
      settingsState?.ai?.profiles || [],
      [draftModel],
    ),
    modelsLoading: false,
    aiTesting: false,
    gistTesting: false,
    vaultSupported: false,
    vaultBound: false,
    vaultName: '',
    vaultBusy: '',
    launcherSupported: false,
    launcherStatus: 'unbound',
    launcherBusy: '',
    launcherError: '',
  };
}

export function createSyncUserSettings(settingsState, defaultProfile) {
  const profile = defaultProfile || null;
  const reader = settingsState?.reader || {};
  return {
    theme: reader.readerTheme,
    fontFamily: reader.fontFamily,
    fontSize: reader.fontSize,
    aiConfig: profile
      ? { model: profile.model, baseUrl: profile.baseUrl }
      : { model: '', baseUrl: '' },
  };
}

/**
 * 设置弹窗 Outside-Click 守卫。
 * 表单控件与下拉菜单不触发关闭；卡片自身的事件始终截断。
 */
export function createSettingsDialogGuard(modalRef, onClose) {
  const modal = modalRef?.value || modalRef;
  if (!modal || typeof modal.addEventListener !== 'function') {
    return { cleanup() {} };
  }
  const exemptSelector = [
    'input',
    'select',
    'textarea',
    'option',
    'datalist',
    '[role="menu"]',
    '[role="listbox"]',
    '[data-settings-dropdown]',
    '[aria-haspopup]',
    '.ai-skill-menu',
  ].join(',');
  const stopPropagation = event => event.stopPropagation();
  const onDocumentClick = event => {
    const target = event.target;
    if (modal.contains(target)) return;
    if (target?.closest?.(exemptSelector)) return;
    if (typeof onClose === 'function') onClose(event);
  };
  modal.addEventListener('click', stopPropagation);
  const ownerDocument = modal.ownerDocument || globalThis.document;
  ownerDocument?.addEventListener?.('click', onDocumentClick, true);
  return {
    cleanup() {
      modal.removeEventListener('click', stopPropagation);
      ownerDocument?.removeEventListener?.('click', onDocumentClick, true);
    },
  };
}

/**
 * 收集可迁移的 weread 设置。设备身份始终保留在本机。
 */
export function collectBackupSettings() {
  const storage = getStorage();
  if (!storage) throw new Error('localStorage 不可用，无法生成完整冷备份。');
  const settings = {};
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith('weread:') || BACKUP_EXCLUDED_SETTINGS.has(key)) continue;
    const value = storage.getItem(key);
    if (typeof value === 'string') {
      Object.defineProperty(settings, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return settings;
}

/**
 * 汇总一次手工备份的全部文件写入结果。
 *
 * 适配器契约以 false/null 表示写入失败；undefined 视为旧调用方未返回结果，
 * 不据此判失败，但绝不允许显式失败被当成成功。
 *
 * @param {Array<*>} results 每个写入 Promise 的返回值。
 * @returns {{ok: boolean, failed: number, total: number}} 汇总结果。
 * @throws {TypeError} 输入不是数组。
 */
export function summarizeVaultWriteResults(results) {
  if (!Array.isArray(results)) throw new TypeError('results 必须是数组。');
  const failed = results.filter(result => result === false || result === null).length;
  return { ok: failed === 0, failed, total: results.length };
}

/**
 * 判断书籍记录是否仍持有可写入金库的原书二进制。
 *
 * 只认可 `book.file` 本身；`readerFile` 是 TXT 转 EPUB 等生成物，
 * 不得作为原书缺件补齐来源。
 *
 * @param {Object} book 书籍记录。
 * @returns {boolean} 存在类 Blob 原书文件时返回 true。
 */
function hasUsableOriginalBookFile(book) {
  const file = book?.file;
  if (!file || typeof file !== 'object') return false;
  if (typeof file.size !== 'number' || file.size < 0) return false;
  return typeof file.slice === 'function' || typeof file.arrayBuffer === 'function';
}

/** 校验冷备设置并跳过旧备份携带的本机专属键，返回可恢复的条目。 */
export function validateBackupSettings(settings) {
  if (settings === undefined) return null;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new TypeError('冷备份 settings 必须是对象。');
  }
  const entries = [];
  for (const [key, value] of Object.entries(settings)) {
    if (!key.startsWith('weread:')) {
      throw new TypeError(`冷备份包含非 weread 设置键：${key}`);
    }
    if (BACKUP_EXCLUDED_SETTINGS.has(key)) continue;
    if (typeof value !== 'string') {
      throw new TypeError(`冷备份设置 ${key} 必须是原始字符串。`);
    }
    entries.push([key, value]);
  }
  return entries;
}

/**
 * 应用备份设置，同时保留本机专属键。
 *
 * @param {Array<[string, string]>} settingEntries 待恢复的 weread 设置。
 * @param {{preservedKeys?: string[]}} [options] 额外保留的本机设置键。
 * @returns {void}
 */
export function applyBackupSettings(settingEntries, { preservedKeys = [] } = {}) {
  if (settingEntries == null) return;
  const storage = getStorage();
  if (!storage) throw new Error('localStorage 不可用，本机设置未恢复。');
  const preserved = new Set([...BACKUP_EXCLUDED_SETTINGS, ...preservedKeys]);
  const staleKeys = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (key?.startsWith('weread:') && !preserved.has(key)) {
      staleKeys.push(key);
    }
  }
  for (const key of staleKeys) storage.removeItem(key);
  for (const [key, value] of settingEntries) {
    if (!preserved.has(key)) storage.setItem(key, value);
  }
}

/**
 * 创建设置弹窗动作集合。宿主只注入业务回调，不把 IndexedDB 核心移入 UI。
 */
export function createSettingsActions(options) {
  const {
    state,
    safe,
    showToast,
    db,
    getDefaultProfile,
    getBooks,
    setBooks,
    getReadingLogs,
    onGistSaved,
    onAIConfigChanged,
    vaultAdapter,
    openDictPane,
    closeSettings,
    getBackupStatus,
  } = options;

  function notifyAIConfigChanged() {
    if (typeof onAIConfigChanged !== 'function') return;
    try {
      onAIConfigChanged();
    } catch (error) {
      console.error('[settings-controller] AI 配置变更通知失败', error);
    }
  }

  async function mirrorSensitiveSnapshot() {
    if (!db) return false;
    try {
      return await mirrorSensitiveSettingsToIndexedDb(db);
    } catch (error) {
      console.error('[settings-controller] IndexedDB 配置快照失败', error);
      showToast('配置已写入 localStorage，但 IndexedDB 快照失败', 4500);
      return false;
    }
  }

  function fillAIProfileDraft(profile = null) {
    state.settings.aiEditingProfileId = profile?.id || '';
    const draftModel = profile
      ? String(profile.model || '')
      : AI_PROFILE_DRAFT_DEFAULTS.model;
    state.settings.aiProfileDraft = profile
      ? {
          name: profile.name || '',
          baseUrl: profile.baseUrl || AI_PROFILE_DRAFT_DEFAULTS.baseUrl,
          apiKey: profile.apiKey || '',
          model: draftModel,
          reasoningEffort: profile.reasoningEffort || AI_PROFILE_DRAFT_DEFAULTS.reasoningEffort,
        }
      : { ...AI_PROFILE_DRAFT_DEFAULTS };
    state.settings.aiModelMode = 'preset';
    state.settings.modelOptions = collectAIModelOptions(
      state.aiProfiles,
      [...(state.settings.modelOptions || []), draftModel],
    );
  }

  /** 标准下拉框的显式入口；自定义模式不自动回填任何历史模型。 */
  function onAIModelSelect(value) {
    const selected = String(value ?? '').trim();
    if (selected === '__custom__') {
      state.settings.aiModelMode = 'custom';
      state.settings.aiProfileDraft.model = '';
      return;
    }
    state.settings.aiModelMode = 'preset';
    state.settings.aiProfileDraft.model = selected;
  }

  function openAISettings(profileId = '') {
    const profile = state.aiProfiles.find(item => item.id === profileId)
      || state.aiProfiles.find(item => item.id === state.settings.aiEditingProfileId)
      || getDefaultProfile?.()
      || state.aiProfiles[0]
      || null;
    fillAIProfileDraft(profile);
    state.settings.open = true;
  }

  /**
   * 设置弹窗内的查词配置入口：配置表单已收敛到阅读器右侧词典抽屉。
   * 阅读器内直接关闭设置并打开词典配置；书架态仅提示先打开书籍，避免空视口跳转。
   */
  function openDictSettingsFromModal() {
    const hasReaderView = state.view === 'reader' && Boolean(state.currentBook);
    if (!hasReaderView) {
      showToast('请在打开任意书籍后，于右侧词典面板进行实时配置');
      return false;
    }
    if (typeof closeSettings === 'function') closeSettings();
    else if (state.settings) state.settings.open = false;
    state.dictSettingsOpen = true;
    if (typeof openDictPane === 'function') openDictPane();
    return true;
  }

  function editAIProfile(id) {
    const profile = state.aiProfiles.find(item => item.id === id);
    if (profile) fillAIProfileDraft(profile);
    else newAIProfileDraft();
  }

  function newAIProfileDraft() {
    fillAIProfileDraft(null);
  }

  const saveAIProfileDraft = safe(async () => {
    const draft = state.settings.aiProfileDraft;
    const saved = saveAiProfile(state, {
      ...draft,
      id: state.settings.aiEditingProfileId,
    });
    state.settings.aiEditingProfileId = saved.id;
    fillAIProfileDraft(saved);
    state.settings.aiEditingProfileId = saved.id;
    await mirrorSensitiveSnapshot();
    notifyAIConfigChanged();
    showToast('模型配置已保存');
  });

  const deleteAIProfileById = safe(async (id) => {
    const next = deleteAiProfile(state, id);
    for (const session of state.chatSessions || []) {
      if (session.modelId === id) session.modelId = state.defaultModelId;
    }
    fillAIProfileDraft(next);
    await mirrorSensitiveSnapshot();
    notifyAIConfigChanged();
    showToast('模型配置已删除');
  });

  const setDefaultAIProfileById = safe(async (id) => {
    if (!setDefaultAiProfile(state, id)) return;
    await mirrorSensitiveSnapshot();
    notifyAIConfigChanged();
    showToast('已设为默认模型');
  });

  const saveGistSettings = safe(async () => {
    const { gistToken, gistId } = state.settings;
    const saved = await saveGistConfig(state, gistToken, gistId);
    if (!saved) throw new Error('浏览器拒绝写入 Gist 配置');
    await mirrorSensitiveSnapshot();
    onGistSaved?.(state.settings.gistToken, state.settings.gistId);
    showToast('Gist 设置已保存');
  });

  async function requestSettingsJSON(url, requestOptions = {}) {
    const response = await fetch(url, {
      ...requestOptions,
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      throw new Error(`服务返回 HTTP ${response.status}，请检查地址、权限或网络`);
    }
    return response.json();
  }

  const fetchModels = safe(async () => {
    const settings = state.settings;
    if (settings.modelsLoading) return;
    const draft = settings.aiProfileDraft;
    const baseUrl = draft.baseUrl;
    const apiKey = draft.apiKey;
    const endpoint = normalizeAIEndpoint(baseUrl, 'models');
    settings.modelsLoading = true;
    try {
      const result = await requestSettingsJSON(endpoint, {
        headers: apiKey.trim()
          ? { Authorization: `Bearer ${apiKey.trim()}` }
          : {},
      });
      if (draft.baseUrl !== baseUrl || draft.apiKey !== apiKey) return;
      const fetchedModels = [
        ...new Set(
          (Array.isArray(result.data) ? result.data : [])
            .map(item => item.id)
            .filter(id => typeof id === 'string' && id),
        ),
      ].sort();
      if (!fetchedModels.length) {
        throw new Error('服务未返回可用模型，可手动输入模型名称');
      }
      settings.modelOptions = fetchedModels;
      const currentModel = String(draft.model ?? '').trim();
      draft.model = currentModel && fetchedModels.includes(currentModel)
        ? currentModel
        : fetchedModels[0];
      settings.aiModelMode = 'preset';
      showToast(`已拉取 ${fetchedModels.length} 个模型`);
    } finally {
      settings.modelsLoading = false;
    }
  });

  const testAISettings = safe(async () => {
    const settings = state.settings;
    if (settings.aiTesting) return;
    const draft = settings.aiProfileDraft;
    if (!draft.model.trim()) throw new Error('请先选择模型');
    normalizeAIEndpoint(draft.baseUrl, 'chat/completions');
    settings.aiTesting = true;
    try {
      const client = new AIService({
        baseUrl: draft.baseUrl,
        apiKey: draft.apiKey,
        model: draft.model,
        reasoningEffort: draft.reasoningEffort,
      });
      await new Promise((resolve, reject) => {
        let timer = 0;
        const controller = client.chatStream(
          [{ role: 'user', content: '请只回复 OK。' }],
          {
            onComplete: result => {
              clearTimeout(timer);
              result.answer.trim()
                ? resolve()
                : reject(new Error('模型未返回正文'));
            },
            onError: error => {
              clearTimeout(timer);
              reject(error);
            },
          },
        );
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error('AI 测试超时'));
        }, 20000);
      });
      showToast('AI 流式连接测试成功');
    } finally {
      settings.aiTesting = false;
    }
  });

  const testGistSettings = safe(async () => {
    const settings = state.settings;
    if (settings.gistTesting) return;
    const token = settings.gistToken.trim();
    const gistId = settings.gistId.trim();
    if (!token || !isValidGistId(gistId)) {
      throw new Error('请填写 Token 和有效的 Gist ID');
    }
    settings.gistTesting = true;
    try {
      const result = await requestSettingsJSON(
        `https://api.github.com/gists/${encodeURIComponent(gistId)}`,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
          },
        },
      );
      if (!result.id || !result.files) throw new Error('返回内容不是有效 Gist');
      showToast('Gist 读取测试成功（未写入云端）');
    } finally {
      settings.gistTesting = false;
    }
  });

  /** 保存多云驱动选择、云端凭据与同步口令；全部只写本机。 */
  const saveCloudSyncSettings = safe(async () => {
    const settings = state.settings;
    const config = normalizeCloudSyncConfig(settings.cloudSync);
    if (config.provider === CLOUD_SYNC_PROVIDERS.WEBDAV) {
      normalizeWebDavConfig(config.webdav);
    } else if (config.provider === CLOUD_SYNC_PROVIDERS.R2) {
      normalizeR2SyncConfig(config.r2);
    }
    if (
      config.provider !== CLOUD_SYNC_PROVIDERS.GIST
      && !String(settings.syncPassphrase || '').trim()
    ) {
      throw new Error('请设置用于端到端加密的同步口令');
    }
    if (!saveCloudSyncConfig(config, settings.syncPassphrase)) {
      throw new Error('浏览器拒绝写入云端同步配置');
    }
    settings.cloudSync = config;
    await mirrorSensitiveSnapshot();
    showToast(config.provider === CLOUD_SYNC_PROVIDERS.GIST
      ? '已选择 GitHub Gist 同步'
      : '云端同步配置已保存（仅存本机，不进入同步载荷）');
  });

  /** 只读取远端对象验证连接，不写入、不创建对象。 */
  const testCloudSyncSettings = safe(async () => {
    const settings = state.settings;
    if (settings.cloudTesting) return;
    const config = normalizeCloudSyncConfig(settings.cloudSync);
    if (config.provider === CLOUD_SYNC_PROVIDERS.GIST) {
      await testGistSettings();
      return;
    }
    settings.cloudTesting = true;
    try {
      const driver = config.provider === CLOUD_SYNC_PROVIDERS.WEBDAV
        ? createWebDavSyncDriver()
        : createR2SyncDriver();
      const target = config.provider === CLOUD_SYNC_PROVIDERS.WEBDAV
        ? normalizeWebDavConfig(config.webdav)
        : normalizeR2SyncConfig(config.r2);
      const result = await driver.testConnection(target);
      if (result && result.ok === false) {
        throw new Error(result.message || '云端连接测试失败');
      }
      showToast('云端读取测试成功（未写入云端）');
    } finally {
      settings.cloudTesting = false;
    }
  });

  /**
   * 返回桌面预加载桥的金库面；只在桥完整暴露 `choose` 时启用，网页线返回 null。
   * @returns {{choose: Function, close?: Function, status?: Function}|null} 桌面金库桥。
   */
  function resolveDesktopVaultBridge() {
    return typeof globalThis.readnestDesktop?.vault?.choose === 'function'
      ? globalThis.readnestDesktop.vault
      : null;
  }

  /**
   * 返回桌面预加载桥的备份面；只在五个方法齐全时启用，网页线返回 null。
   * @returns {Object|null} 桌面备份桥。
   */
  function resolveDesktopBackupBridge() {
    const backup = globalThis.readnestDesktop?.backup;
    const complete = backup
      && typeof backup.chooseDestination === 'function'
      && typeof backup.create === 'function'
      && typeof backup.choosePackage === 'function'
      && typeof backup.previewRestore === 'function'
      && typeof backup.restore === 'function';
    return complete ? backup : null;
  }

  /**
   * 解包 Main 侧 `{ok,value}` 信封；兼容桥直接返回 CHOOSE 载荷的测试夹具。
   * @param {unknown} result IPC 返回值。
   * @returns {{ok: boolean, value?: any, code?: string, message?: string}} 解包结果。
   */
  function unwrapDesktopVaultEnvelope(result) {
    if (!result || typeof result !== 'object') {
      return { ok: false, code: 'invalid-response', message: '桌面桥未返回有效结果' };
    }
    if (result.ok === true) return { ok: true, value: result.value };
    if (result.ok === false) {
      return {
        ok: false,
        code: result.code || 'unknown',
        message: result.message || '桌面桥调用失败',
      };
    }
    return { ok: true, value: result };
  }

  /**
   * 从主进程状态里取可展示的金库名；状态按隐私约定不含绝对路径，缺失时回退固定文案。
   * @param {Object|null} status `vault.status()` 值。
   * @returns {string} 展示名。
   */
  function resolveDesktopVaultName(status) {
    const candidates = [
      status?.displayName,
      status?.name,
      status?.vaultName,
      status?.label,
      status?.directoryName,
    ];
    const name = candidates.find(value => typeof value === 'string' && value.trim());
    return name ? name.trim() : '本地金库';
  }

  /**
   * 把主进程状态写回 UI；绑定成功时直接采用 CHOOSE 返回的 `status`，不额外查询。
   * @param {Object|null} status 主进程状态载荷。
   * @returns {boolean} 是否处于已绑定可用态。
   */
  function applyDesktopVaultStatus(status) {
    const normalized = status && typeof status === 'object' ? status : {};
    const bound = normalized.bound === true || normalized.state === 'ready' || normalized.state === 'uninitialized';
    state.settings.vaultBound = bound;
    state.settings.vaultName = bound ? resolveDesktopVaultName(normalized) : '';
    return bound;
  }

  /**
   * 桌面桥状态刷新：绑定状态完全取自主进程，不读取 File System Access 句柄。
   * @param {Object} bridge 桌面金库桥。
   * @returns {Promise<void>} 状态写回 `state.settings` 后兑现。
   */
  async function refreshDesktopVaultStatus(bridge) {
    state.settings.vaultSupported = true;
    try {
      if (typeof bridge.status !== 'function') throw new Error('桌面金库桥缺少 status 方法');
      const envelope = unwrapDesktopVaultEnvelope(await bridge.status());
      if (!envelope.ok) throw new Error(`${envelope.code}：${envelope.message}`);
      applyDesktopVaultStatus(envelope.value);
    } catch (error) {
      console.warn('[settings-controller] 桌面金库状态读取失败', error);
      state.settings.vaultBound = false;
      state.settings.vaultName = '';
    }
  }

  /** 读取已持久化目录句柄，只展示状态，不在设置面板打开时申请额外权限。 */
  async function refreshWorkspaceStatus() {
    state.settings.launcherSupported = Boolean(globalThis.readnestDesktop?.launcher);
    if (state.settings.launcherSupported) {
      try {
        await runLauncherAction('status');
      } catch (error) {
        console.warn('[settings-controller] 书架联动状态读取失败', error);
      }
    }
    const desktopVault = resolveDesktopVaultBridge();
    if (desktopVault) {
      await refreshDesktopVaultStatus(desktopVault);
      return;
    }
    if (!vaultAdapter) {
      state.settings.vaultSupported = false;
      state.settings.vaultBound = false;
      state.settings.vaultName = '';
      return;
    }
    state.settings.vaultSupported = Boolean(vaultAdapter.isSupported?.());
    try {
      const handle = await vaultAdapter.getStoredHandle?.();
      state.settings.vaultBound = Boolean(handle);
      state.settings.vaultName = handle?.name || '';
    } catch (error) {
      console.warn('[settings-controller] 本地工作区状态读取失败', error);
      state.settings.vaultBound = false;
      state.settings.vaultName = '';
    }
  }

  /**
   * 本地工作区卡片状态徽标：与顶栏本地保存胶囊共用同一状态源与 tone 语义。
   * 绑定但从未提交时为中性「已绑定」；提交失败如实呈现；提交成功才显示 ready 绿。
   *
   * @returns {{ tone: string, label: string }} 供模板绑定的安全徽标。
   */
  function vaultStatusBadge() {
    const status = typeof getBackupStatus === 'function' ? getBackupStatus() : null;
    if (status?.state === 'writing') return { tone: status.tone, label: '保存中' };
    if (status?.state === 'error') return { tone: status.tone, label: '保存失败' };
    if (status?.state === 'ok') return { tone: status.tone, label: '已绑定' };
    const bound = status ? status.state === 'idle' : state.settings.vaultBound;
    return { tone: status?.tone || (bound ? 'idle' : 'neutral'), label: bound ? '已绑定' : '未绑定' };
  }

  /** @returns {{tone: string, label: string}} 书架联动状态徽标。 */
  function launcherStatusBadge() {
    if (state.settings.launcherStatus === 'unavailable') return { tone: 'error', label: '不可用' };
    if (state.settings.launcherStatus === 'invalid') return { tone: 'error', label: '绑定已失效' };
    if (state.settings.launcherError) return { tone: 'error', label: '操作失败' };
    if (state.settings.launcherStatus === 'bound') return { tone: 'ready', label: '已绑定' };
    if (state.settings.launcherStatus === 'canceled') return { tone: 'neutral', label: '已取消' };
    return { tone: 'neutral', label: '未绑定' };
  }

  /**
   * 执行互斥的启动器桥调用，按 IPC 信封更新面板并向调用方报告失败。
   * @param {'status'|'bind'|'open'|'unbind'} action 桌面桥方法。
   * @returns {Promise<Object|undefined>} 桥回执，忙时跳过重复操作。
   */
  async function runLauncherAction(action) {
    const { settings } = state;
    if (settings.launcherBusy) return;
    settings.launcherBusy = action;
    settings.launcherError = '';
    try {
      const launcher = globalThis.readnestDesktop?.launcher;
      if (typeof launcher?.[action] !== 'function') throw new Error('桌面书架联动桥未就绪');
      const response = await launcher[action]();
      if (response?.ok === false) throw new Error(`${response.code}：${response.message}`);
      const receipt = response?.value;
      if (response?.ok !== true || typeof receipt?.state !== 'string') {
        throw new Error('invalid-response：书架联动桥未返回有效回执');
      }
      if (action === 'open') {
        if (receipt.opened !== true) throw new Error('launcher-open-failed：系统浏览器未能打开书架。');
        showToast('已打开书架');
      } else if (action !== 'bind' || receipt.state !== 'canceled') {
        settings.launcherStatus = receipt.state;
        if (receipt.code && receipt.message) settings.launcherError = `${receipt.code}：${receipt.message}`;
      }
      return receipt;
    } catch (error) {
      if (action === 'status') settings.launcherStatus = 'unavailable';
      settings.launcherError = error?.code ? `${error.code}：${error.message}` : error?.message || String(error);
      throw error;
    } finally {
      settings.launcherBusy = '';
    }
  }

  /**
   * 目录授权成功后的冷源自愈：把 database/files 下的原书反灌给待挂载占位书。
   * 非阻塞派发，解析器按需懒加载，自愈数 > 0 时轻量提示用户。
   */
  function rehydrateVaultPlaceholders() {
    rehydratePendingBooksFromVault({
      books: getBooks(),
      db,
      adapter: vaultAdapter,
      deepToRaw,
      resolveParseFn: async () => (await import('../core/file-importer.js')).parseBookFile,
    })
      .then((healed) => {
        if (healed > 0) showToast(`已自动从本地金库恢复 ${healed} 本图书正文`, 4500);
      })
      .catch((error) => console.warn('[settings-controller] 金库冷源自愈失败', error));
  }

  const bindWorkspaceDirectory = safe(async () => {
    const desktopVault = resolveDesktopVaultBridge();
    if (desktopVault) {
      state.settings.vaultBusy = 'bind';
      try {
        const envelope = unwrapDesktopVaultEnvelope(await desktopVault.choose());
        if (!envelope.ok) {
          showToast(`本地目录绑定失败：${envelope.code}｜${envelope.message}`, 5200);
          return;
        }
        const payload = envelope.value && typeof envelope.value === 'object' ? envelope.value : {};
        switch (payload.state) {
          case 'canceled':
            showToast('已取消本地目录授权');
            return;
          case 'rejected':
            showToast(`本地目录被拒绝：${payload.code || 'unknown'}｜${payload.message || '未提供原因'}`, 5200);
            return;
          case 'fault':
            applyDesktopVaultStatus(payload.status);
            showToast(`本地金库进入故障态${payload.status?.fault?.code ? `（${payload.status.fault.code}）` : ''}，请检查后重试`, 6000);
            return;
          default:
            break;
        }
        if (payload.bound !== true) {
          showToast('本地金库绑定未完成，请检查目录后重试', 5200);
          return;
        }
        const bound = applyDesktopVaultStatus(payload.status);
        if (!bound) {
          state.settings.vaultBound = true;
          state.settings.vaultName = resolveDesktopVaultName(payload.status);
        }
        if (setBooks) setBooks((await (await import('/vault-bookshelf.mjs')).loadVaultBooks(desktopVault)).books);
        showToast(`已绑定本地目录「${state.settings.vaultName || '本地金库'}」`);
      } finally {
        state.settings.vaultBusy = '';
      }
      return;
    }
    if (!vaultAdapter || typeof vaultAdapter.bindDirectory !== 'function') {
      throw new Error('本地工作区适配器未就绪');
    }
    if (!vaultAdapter.isSupported?.()) {
      showToast('当前浏览器不支持 File System Access API，请使用 Chromium 系浏览器');
      return;
    }
    state.settings.vaultBusy = 'bind';
    try {
      const bound = await vaultAdapter.bindDirectory();
      await refreshWorkspaceStatus();
      if (bound) rehydrateVaultPlaceholders();
      showToast(bound
        ? `已绑定本地目录「${state.settings.vaultName || '未命名目录'}」`
        : '已取消本地目录授权');
    } finally {
      state.settings.vaultBusy = '';
    }
  });

  const unbindWorkspaceDirectory = safe(async () => {
    const desktopVault = resolveDesktopVaultBridge();
    if (desktopVault) {
      state.settings.vaultBusy = 'unbind';
      try {
        if (typeof desktopVault.close !== 'function') throw new Error('桌面金库桥缺少 close 方法');
        const envelope = unwrapDesktopVaultEnvelope(await desktopVault.close());
        if (!envelope.ok) {
          showToast(`解除本地目录绑定失败：${envelope.code}｜${envelope.message}`, 5200);
          return;
        }
        await refreshDesktopVaultStatus(desktopVault);
        if (setBooks) setBooks((await (await import('/vault-bookshelf.mjs')).loadVaultBooks(desktopVault)).books);
        showToast('已解除本地工作区绑定');
      } finally {
        state.settings.vaultBusy = '';
      }
      return;
    }
    if (!vaultAdapter || typeof vaultAdapter.unbindDirectory !== 'function') {
      throw new Error('本地工作区适配器未就绪');
    }
    state.settings.vaultBusy = 'unbind';
    try {
      await vaultAdapter.unbindDirectory();
      await refreshWorkspaceStatus();
      showToast('已解除本地工作区绑定');
    } finally {
      state.settings.vaultBusy = '';
    }
  });

  const backupWorkspaceNow = safe(async () => {
    const desktopBackup = resolveDesktopBackupBridge();
    if (desktopBackup) {
      state.settings.vaultBusy = 'backup';
      try {
        const chosen = unwrapDesktopVaultEnvelope(await desktopBackup.chooseDestination());
        if (!chosen.ok) {
          showToast(`备份目的地不可用：${chosen.code}｜${chosen.message}`, 5200);
          return;
        }
        if (chosen.value?.canceled) {
          showToast('已取消备份');
          return;
        }
        const created = unwrapDesktopVaultEnvelope(await desktopBackup.create({
          destinationToken: chosen.value?.destinationToken,
        }));
        if (!created.ok) {
          showToast(`备份未完成：${created.code}｜${created.message}`, 6000);
          return;
        }
        const value = created.value || {};
        showToast(`备份完成：${value.packageName || '备份包'}（revision ${value.sourceRevision ?? '未知'}，${value.files ?? 0} 个文件）`);
      } finally {
        state.settings.vaultBusy = '';
      }
      return;
    }
    if (!vaultAdapter || typeof vaultAdapter.saveShelfIndex !== 'function') {
      throw new Error('本地工作区适配器未就绪');
    }
    const handle = await vaultAdapter.getStoredHandle?.();
    if (!handle) {
      showToast('请先绑定本地工作区目录');
      return;
    }
    state.settings.vaultBusy = 'backup';
    try {
      const books = deepToRaw(getBooks() || []);
      const backupSettings = collectBackupSettings();
      const regular = {};
      for (const [key, value] of Object.entries(backupSettings)) {
        if (typeof value !== 'string' || SENSITIVE_SETTING_KEYS.includes(key)) continue;
        Object.defineProperty(regular, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }

      const writes = [
        vaultAdapter.saveShelfIndex(books),
        vaultAdapter.saveConfig('settings', regular),
      ];
      for (const book of books) {
        if (typeof book?.id === 'string' && book.id && typeof book.title === 'string') {
          writes.push(vaultAdapter.saveBookMeta(book.id, book));
        }
      }
      const results = await Promise.all(writes);
      const summary = summarizeVaultWriteResults(results);

      let mirrorScanFailed = false;
      let mirrorFailed = 0;
      let mirrored = 0;
      let missingOriginal = 0;
      const canMirrorOriginals = typeof vaultAdapter.listOriginalBookFiles === 'function'
        && typeof vaultAdapter.saveOriginalBookFile === 'function';

      if (canMirrorOriginals) {
        let existingMirrors = null;
        try {
          existingMirrors = await vaultAdapter.listOriginalBookFiles();
          if (!(existingMirrors instanceof Map)) {
            throw new TypeError('原书镜像索引必须是 Map。');
          }
        } catch (error) {
          mirrorScanFailed = true;
          console.warn('[settings-controller] 原书镜像扫描失败，已跳过补件', error);
        }

        if (!mirrorScanFailed) {
          for (const book of books) {
            if (!book || book.isDeleted === true || book.isPlaceholder === true) continue;
            if (typeof book.id !== 'string' || !book.id) continue;
            if (existingMirrors.has(book.id)) continue;
            if (!hasUsableOriginalBookFile(book)) {
              missingOriginal += 1;
              continue;
            }
            try {
              const result = await vaultAdapter.saveOriginalBookFile(book.id, book.file);
              if (result === false || result === null) mirrorFailed += 1;
              else mirrored += 1;
            } catch (error) {
              mirrorFailed += 1;
              console.warn(`[settings-controller] 原书镜像补件失败：${book.id}`, error);
            }
          }
        }
      }

      await refreshWorkspaceStatus();
      const failures = [];
      if (!summary.ok) failures.push(`${summary.failed} 个元数据文件写入失败`);
      if (mirrorScanFailed) failures.push('原书镜像扫描失败');
      if (mirrorFailed > 0) failures.push(`${mirrorFailed} 本原书镜像写入失败`);
      if (missingOriginal > 0) failures.push(`${missingOriginal} 本缺少原书文件`);
      if (failures.length) {
        const repairHint = missingOriginal > 0 ? '；缺失原书的图书请重新导入原书' : '';
        showToast(`本地工作区备份未完成：${failures.join('、')}${repairHint}`, 6000);
        return;
      }
      const mirrorNote = mirrored > 0 ? `，补齐 ${mirrored} 本原书镜像` : '';
      showToast(`本地工作区备份完成（${books.length} 本${mirrorNote}）`);
    } finally {
      state.settings.vaultBusy = '';
    }
  });

  const restoreWorkspaceData = safe(async () => {
    const desktopBackup = resolveDesktopBackupBridge();
    if (desktopBackup) {
      const desktopVault = resolveDesktopVaultBridge();
      state.settings.vaultBusy = 'restore';
      try {
        const chosen = unwrapDesktopVaultEnvelope(await desktopBackup.choosePackage());
        if (!chosen.ok) {
          showToast(`备份包不可用：${chosen.code}｜${chosen.message}`, 5200);
          return;
        }
        if (chosen.value?.canceled) {
          showToast('已取消恢复');
          return;
        }
        const overwrite = globalThis.confirm('恢复方式：点「确定」＝全量覆盖（以备份快照为准，当前书籍、笔记与设置会被替换）；点「取消」＝保留现有、只补缺失。') === true;
        const mode = overwrite ? 'overwrite' : 'merge-missing';
        const preview = unwrapDesktopVaultEnvelope(await desktopBackup.previewRestore({
          mode,
          packageToken: chosen.value?.packageToken,
        }));
        if (!preview.ok) {
          showToast(`恢复预览失败：${preview.code}｜${preview.message}`, 6000);
          return;
        }
        const plan = preview.value || {};
        const summary = `备份包「${plan.packageName || '未知'}」：新增 ${plan.willAdd ?? 0} 本、覆盖 ${plan.willReplace ?? 0} 本、保留 ${plan.willKeep ?? 0} 本。`;
        if (globalThis.confirm(`${summary}\n${plan.notes || ''}\n确认执行恢复？`) !== true) {
          showToast('已取消恢复');
          return;
        }
        const restored = unwrapDesktopVaultEnvelope(await desktopBackup.restore({
          planId: plan.planId,
          expectedRevision: plan.vaultRevision,
        }));
        if (!restored.ok) {
          showToast(`恢复未完成：${restored.code}｜${restored.message}`, 6000);
          return;
        }
        if (desktopVault) {
          await refreshDesktopVaultStatus(desktopVault);
          if (setBooks) setBooks((await (await import('/vault-bookshelf.mjs')).loadVaultBooks(desktopVault)).books);
        }
        showToast(`恢复完成（revision ${restored.value?.revision ?? '未知'}）`);
      } finally {
        state.settings.vaultBusy = '';
      }
      return;
    }
    if (!vaultAdapter || typeof vaultAdapter.restoreFromVault !== 'function') {
      throw new Error('本地工作区适配器未就绪');
    }
    const handle = await vaultAdapter.getStoredHandle?.();
    if (!handle) {
      showToast('请先绑定本地工作区目录');
      return;
    }

    state.settings.vaultBusy = 'restore';
    try {
      const restored = await vaultAdapter.restoreFromVault();
      const settingEntries = [];
      for (const payload of [restored?.settings]) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
        for (const [key, value] of Object.entries(payload)) {
          if (key.startsWith('weread:') && typeof value === 'string'
            && !BACKUP_EXCLUDED_SETTINGS.has(key) && !SENSITIVE_SETTING_KEYS.includes(key)) {
            settingEntries.push([key, value]);
          }
        }
      }
      if (settingEntries.length) {
        applyBackupSettings(settingEntries, { preservedKeys: SENSITIVE_SETTING_KEYS });
        try {
          await mirrorSensitiveSettingsToIndexedDb(db);
        } catch (error) {
          console.warn('[settings-controller] 本地工作区敏感配置镜像失败', error);
        }
      }

      const metadata = new Map();
      for (const item of restored?.shelfIndex?.books || []) {
        if (typeof item?.id === 'string' && item.id) metadata.set(item.id, item);
      }
      for (const [id, book] of restored?.books || []) {
        if (typeof id === 'string' && id && book && typeof book === 'object') metadata.set(id, book);
      }

      const existingBooks = typeof db?.getAllBooks === 'function'
        ? await db.getAllBooks()
        : deepToRaw(getBooks() || []);
      const existingById = new Map(existingBooks.map(book => [book.id, book]));
      const liveBooks = getBooks() || [];
      let restoredBooks = 0;

      for (const [id, rawMeta] of metadata) {
        const meta = deepToRaw(rawMeta);
        if (!meta || typeof meta.title !== 'string' || !meta.title.trim()) continue;
        const existing = existingById.get(id);
        const merged = existing
          ? {
              ...deepToRaw(existing),
              ...meta,
              id,
              chapters: existing.chapters,
              coverImage: existing.coverImage,
            }
          : { ...meta, id, isPlaceholder: true };
        try {
          await db.saveBook(merged);
          const live = liveBooks.find(book => book.id === id);
          if (live) Object.assign(live, deepToRaw(merged));
          else liveBooks.push(deepToRaw(merged));
          existingById.set(id, merged);
          restoredBooks += 1;
        } catch (error) {
          console.warn(`[settings-controller] 跳过本地工作区中的无效书籍：${id}`, error);
        }
      }

      if (!settingEntries.length && !restoredBooks) {
        showToast('本地工作区没有可恢复的数据');
        return;
      }

      let indexFailed = false;
      if (restoredBooks > 0) {
        const indexBooks = deepToRaw(liveBooks.filter(
          book => typeof book?.id === 'string' && book.id,
        ));
        try {
          const indexResult = typeof vaultAdapter.saveShelfIndex === 'function'
            ? await vaultAdapter.saveShelfIndex(indexBooks)
            : false;
          indexFailed = indexResult === false || indexResult === null;
        } catch (error) {
          indexFailed = true;
          console.warn('[settings-controller] 恢复后书架索引重建失败', error);
        }
      }

      if (indexFailed) {
        showToast(`已从本地工作区恢复 ${settingEntries.length} 项设置、${restoredBooks} 本元数据，但书架索引重建失败；请重新绑定目录后重试`, 6000);
        return;
      }

      const indexNote = restoredBooks > 0 ? '，书架索引已重建' : '';
      showToast(`已从本地工作区恢复 ${settingEntries.length} 项设置、${restoredBooks} 本元数据${indexNote}；刷新页面以完全应用设置`, 5200);
    } finally {
      state.settings.vaultBusy = '';
    }
  });

  const downloadAllBackup = safe(async () => {
    const logs = await getReadingLogs();
    const result = await exportAllBackup({
      books: getBooks(),
      settings: collectBackupSettings(),
      logs: deepToRaw(logs),
    });
    showToast(
      result.success
        ? `已导出 ${result.filename}`
        : '导出失败：浏览器拒绝了冷备份下载',
      4200,
    );
  });

  const FULL_DIAGNOSTIC_CONFIRM_TEXT = '完整诊断可能包含本机路径或诊断文本，仅在自己确认后导出。确定继续吗？';

  /**
   * 完整诊断导出前的二次确认；confirm 缺失、取消或抛错时一律 fail closed。
   * @returns {boolean} 仅在用户明确确认时返回 true。
   */
  function confirmFullDiagnosticExport() {
    if (typeof globalThis.confirm !== 'function') return false;
    try {
      return globalThis.confirm(FULL_DIAGNOSTIC_CONFIRM_TEXT) === true;
    } catch {
      return false;
    }
  }

  /**
   * 诊断导出失败的 UI 收口：READER_NOT_OPEN 给出明确指引，其他错误只显示通用提示。
   * @param {*} error 底层错误；原文不得进入 UI。
   */
  function showDiagnosticExportFailure(error) {
    if (error?.code === 'READER_NOT_OPEN') {
      showToast('请先打开一本书，再导出当前阅读会话的诊断报告', 4500);
      return;
    }
    console.error('[settings-controller] 诊断报告导出失败', error);
    showToast('诊断报告导出失败，请稍后重试', 4500);
  }

  /** 导出默认安全诊断；旧调用兼容且不包含自由文本。 */
  function downloadSafeDiagnosticReport() {
    try {
      const result = downloadLocationValidationReport({ safe: true });
      showToast(`已导出 ${result.filename}`, 3600);
      return result;
    } catch (error) {
      showDiagnosticExportFailure(error);
      return null;
    }
  }

  /** 显式完整诊断导出；确认通过后才触发生成与下载。 */
  function downloadFullDiagnosticReport() {
    if (!confirmFullDiagnosticExport()) return null;
    try {
      const result = downloadLocationValidationReport({ safe: false });
      showToast(`已导出完整诊断 ${result.filename}`, 3600);
      return result;
    } catch (error) {
      showDiagnosticExportFailure(error);
      return null;
    }
  }

  return {
    fillAIProfileDraft,
    formatAIModelLabel,
    openAISettings,
    openDictSettingsFromModal,
    editAIProfile,
    newAIProfileDraft,
    onAIModelSelect,
    saveAIProfileDraft,
    deleteAIProfile: deleteAIProfileById,
    setDefaultAIProfile: setDefaultAIProfileById,
    saveGistSettings,
    requestSettingsJSON,
    fetchModels,
    testAISettings,
    testGistSettings,
    saveCloudSyncSettings,
    testCloudSyncSettings,
    refreshWorkspaceStatus,
    vaultStatusBadge,
    launcherStatusBadge,
    bindLauncher: safe(() => runLauncherAction('bind')),
    openLauncher: safe(() => runLauncherAction('open')),
    unbindLauncher: safe(() => runLauncherAction('unbind')),
    bindWorkspaceDirectory,
    backupWorkspaceNow,
    unbindWorkspaceDirectory,
    restoreWorkspaceData,
    downloadAllBackup,
    downloadSafeDiagnosticReport,
    downloadFullDiagnosticReport,
  };
}

/** AI 伴读自定义 Skill 的配置编排。 */
export function createSkillSettingsActions({ state, showToast }) {
  function startNewSkill() {
    state.skillDraft = { id: '', name: '', prompt: '' };
  }

  function openSkillManager() {
    state.skillManagerOpen = true;
    if (!state.aiSkills.length) startNewSkill();
  }

  function editSkill(skill) {
    state.skillDraft = { id: skill.id, name: skill.name, prompt: skill.prompt };
  }

  function saveSkillDraft() {
    const name = state.skillDraft.name.trim();
    const prompt = state.skillDraft.prompt.trim();
    if (!name || !prompt) {
      showToast('技能名称与 Prompt 都不能为空');
      return;
    }
    const existing = state.aiSkills.find(skill => skill.id === state.skillDraft.id);
    if (existing) {
      existing.name = name;
      existing.prompt = prompt;
    } else {
      state.aiSkills.push({ id: makeId('skill'), name, prompt, usageCount: 0 });
    }
    startNewSkill();
    showToast('Skill 已保存');
  }

  function deleteSkill(id) {
    const index = state.aiSkills.findIndex(skill => skill.id === id);
    if (index < 0) return;
    state.aiSkills.splice(index, 1);
    for (const session of state.chatSessions || []) {
      if (session.selectedSkillId === id) session.selectedSkillId = '';
    }
    if (state.skillDraft.id === id) startNewSkill();
  }

  return {
    openSkillManager,
    startNewSkill,
    editSkill,
    saveSkillDraft,
    deleteSkill,
  };
}

export async function __testSettingsControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[settings-controller] ${message}`);
  };
  const previousStorage = globalThis.localStorage;
  const previousStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const previousVue = globalThis.Vue;
  const memory = new Map();
  const memoryStorage = {
    get length() { return memory.size; },
    key(index) { return [...memory.keys()][index] ?? null; },
    getItem(key) { return memory.has(key) ? memory.get(key) : null; },
    setItem(key, value) { memory.set(key, String(value)); },
    removeItem(key) { memory.delete(key); },
    clear() { memory.clear(); },
  };
  const setTestStorage = value => Object.defineProperty(globalThis, 'localStorage', {
    value,
    configurable: true,
    writable: true,
  });
  setTestStorage(memoryStorage);
  try {
    const defaults = createSettingsState();
    assert(defaults.reader.fontSize === DEFAULT_CONFIG.FONT_SIZE, '默认字号缺失');
    assert(defaults.reader.fontFamily === FONT_FAMILY_OPTIONS[0].id, '默认字体缺失');
    assert(defaults.reader.readerTheme === DEFAULT_CONFIG.THEME, '默认主题缺失');
    assert(defaults.reader.layoutMode === 'single', '默认布局模式缺失');
    assert(defaults.ai.profiles.length === 1, '默认 AI Profile 缺失');
    assert(defaults.ai.defaultModelId === defaults.ai.profiles[0].id, '默认模型 ID 缺失');
    assert(Array.isArray(defaults.ai.customAiSkills), '默认 Skills 缺失');
    assert('baseUrl' in defaults.ai && 'apiKey' in defaults.ai && 'model' in defaults.ai, 'AI 草稿字段缺失');
    assert(typeof defaults.sync.gistToken === 'string', 'Gist Token 字段缺失');
    assert(typeof defaults.sync.gistId === 'string', 'Gist ID 字段缺失');
    assert(defaults.dict.weread_dict_config.engineType === 'free', '默认查词通道缺失');
    assert('boundModelId' in defaults.dict.weread_dict_config, '查词绑定字段缺失');
    assert('sendContextToAI' in defaults.dict.weread_dict_config, '查词上下文开关缺失');
    assert(
      defaults.dict.weread_dict_config.customBaseUrl === ''
      && defaults.dict.weread_dict_config.customApiKey === ''
      && defaults.dict.weread_dict_config.customModel === ''
      && defaults.dict.weread_dict_config.provider === 'openai'
      && defaults.dict.weread_dict_config.deeplApiKey === ''
      && defaults.dict.weread_dict_config.corsProxyEnabled === true
      && defaults.dict.weread_dict_config.corsProxyUrl === ''
      && defaults.dict.weread_dict_config.fallbackTarget === 'follow',
      '独立查词 API 三字段与 DeepL/回退/代理扩展字段缺失',
    );
    assert(defaults.sync.autoSyncInterval > 0, '自动同步间隔缺失');

    assert(SETTINGS_MODAL_TEMPLATE.includes('dict-settings-shortcut-open'), '设置弹窗缺少查词快捷入口');
    assert(!SETTINGS_MODAL_TEMPLATE.includes('persistDictConfig'), '设置弹窗不应再内嵌查词表单');
    assert(!SETTINGS_MODAL_TEMPLATE.includes('state.dictConfig.engineType'), '设置弹窗不应残留查词三态绑定');
    assert(DICT_SETTINGS_PANEL_TEMPLATE.includes('persistDictConfig'), '侧边词典面板配置表单不得被误删');
    assert(DICT_SETTINGS_PANEL_TEMPLATE.includes('onDictProviderChange'),
      '词典面板缺少 DeepL/OpenAI 子协议切换入口');
    assert(DICT_SETTINGS_PANEL_TEMPLATE.includes('deeplApiKey')
      && DICT_SETTINGS_PANEL_TEMPLATE.includes('DeepL 官方 API'),
    '词典面板缺少 DeepL 专属 Key 与端点提示');
    assert(DICT_SETTINGS_PANEL_TEMPLATE.includes('corsProxyUrl')
      && DICT_SETTINGS_PANEL_TEMPLATE.includes('启用通用 CORS 代理'),
    '词典面板缺少通用 CORS 代理开关与端点输入');
    assert(DICT_SETTINGS_PANEL_TEMPLATE.includes('onDictFallbackTargetChange')
      && DICT_SETTINGS_PANEL_TEMPLATE.includes('fallbackTarget'),
    '词典面板缺少容错回退策略单选胶囊');
    assert(DICT_SETTINGS_PANEL_TEMPLATE.includes('onDictCustomModelChange'),
      '模型下拉切换必须经过 A-13 空值守卫');
    assert(SETTINGS_MODAL_TEMPLATE.includes('wr-settings-modal'), '设置弹窗缺少上下文主题类名');
    assert(SETTINGS_MODAL_TEMPLATE.includes('data-settings-context'), '设置弹窗缺少书架/阅读器上下文标记');
    assert(!SETTINGS_MODAL_TEMPLATE.includes('--reader-'), '设置弹窗不得直接绑定阅读器主题变量');

    setTestStorage({
      getItem() { throw new Error('storage blocked'); },
      setItem() { throw new Error('storage blocked'); },
    });
    const blockedStorage = createSettingsState();
    assert(blockedStorage.reader.readerTheme === DEFAULT_CONFIG.THEME, '存储读取异常未降级主题');
    assert(blockedStorage.ai.profiles.length === 1, '存储读取异常未降级模型池');
    assert(!persistSetting('reader.fontSize', 20), '存储写入异常未返回失败');
    setTestStorage(memoryStorage);

    memory.set(STORAGE_KEYS.READER_LAYOUT, '{broken');
    memory.set(STORAGE_KEYS.AI_PROFILES, '[not-json');
    const tolerant = createSettingsState();
    assert(tolerant.reader.readerTheme === DEFAULT_CONFIG.THEME, '坏 JSON 未降级主题');
    assert(tolerant.ai.profiles.length === 1, '坏 AI JSON 未降级模型池');

    const state = {
      aiProfiles: defaults.ai.profiles,
      defaultModelId: defaults.ai.defaultModelId,
      aiSkills: defaults.ai.customAiSkills,
      settings: { modelOptions: [] },
    };
    const uiState = {
      aiProfiles: defaults.ai.profiles,
      defaultModelId: defaults.ai.defaultModelId,
      chatSessions: [],
      settings: createSettingsUiState(defaults),
    };
    const settingsActions = createSettingsActions({
      state: uiState,
      safe: fn => fn,
      showToast() {},
    });
    uiState.settings.aiProfileDraft = {
      name: '旧草稿', baseUrl: 'https://old.example/v1', apiKey: 'old-key', model: 'old-model', reasoningEffort: 'high',
    };
    settingsActions.newAIProfileDraft();
    assert(
      uiState.settings.aiEditingProfileId === ''
        && uiState.settings.aiProfileDraft.name === ''
        && uiState.settings.aiProfileDraft.apiKey === ''
        && uiState.settings.aiProfileDraft.model === 'gpt-4o-mini',
      '新增模型草稿未彻底重置',
    );
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: [{ id: 'fresh-b' }, { id: 'fresh-a' }],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    try {
      uiState.settings.aiProfileDraft.baseUrl = 'https://api.example.com/v1';
      uiState.settings.aiProfileDraft.apiKey = 'key';
      uiState.settings.aiProfileDraft.model = '';
      uiState.settings.aiModelMode = 'custom';
      uiState.settings.modelOptions = ['old-model'];
      await settingsActions.fetchModels();
      assert(
        uiState.settings.modelOptions.join(',') === 'fresh-a,fresh-b'
        && uiState.settings.aiProfileDraft.model === 'fresh-a'
        && uiState.settings.aiModelMode === 'preset',
        '清空模型名称后拉取不得回填旧值，并应默认选中新列表首项',
      );
      uiState.settings.aiProfileDraft.model = 'old-model';
      await settingsActions.fetchModels();
      assert(uiState.settings.aiProfileDraft.model === 'fresh-a',
        '已删除的旧模型不在新列表时必须替换为新列表首项');
      uiState.settings.aiProfileDraft.model = 'fresh-b';
      await settingsActions.fetchModels();
      assert(uiState.settings.aiProfileDraft.model === 'fresh-b',
        '新列表中的现有模型应保持选中');
      settingsActions.onAIModelSelect('__custom__');
      assert(
        uiState.settings.aiModelMode === 'custom'
        && uiState.settings.aiProfileDraft.model === '',
        '手动输入入口必须切换到空白自定义输入态',
      );
      settingsActions.onAIModelSelect('fresh-a');
      assert(
        uiState.settings.aiModelMode === 'preset'
        && uiState.settings.aiProfileDraft.model === 'fresh-a',
        '标准下拉选项必须回写预设模型',
      );
    } finally {
      globalThis.fetch = previousFetch;
    }
    uiState.settings.aiProfileDraft.name = '再次污染';
    uiState.settings.aiEditingProfileId = 'stale';
    settingsActions.editAIProfile('');
    assert(uiState.settings.aiProfileDraft.name === '' && uiState.settings.aiEditingProfileId === '',
      '切换到新模型配置时应重置编辑态');
    const created = saveAiProfile(state, {
      name: '写作模型',
      baseUrl: 'https://example.com/v1',
      apiKey: 'secret',
      model: 'writer-1',
      reasoningEffort: 'high',
    });
    assert(state.aiProfiles.some(profile => profile.id === created.id), '新增 Profile 失败');
    assert(state.settings.modelOptions.includes('writer-1'), '新增模型未进入历史候选');
    const fallbackNamed = saveAiProfile(state, {
      baseUrl: 'https://example.com/v1',
      model: 'writer-3',
      name: '   ',
    });
    assert(fallbackNamed.name === 'writer-3', '空显示名保存时应回退底层模型名');
    assert(!fallbackNamed.name.includes(' · '), '空显示名不得注入重复拼接文本');
    deleteAiProfile(state, fallbackNamed.id);
    const updated = saveAiProfile(state, {
      ...created,
      name: '写作模型 2',
      model: 'writer-2',
    });
    assert(updated.id === created.id && updated.name === '写作模型 2', '更新 Profile 不稳定');
    assert(
      state.settings.modelOptions.includes('writer-1')
        && state.settings.modelOptions.includes('writer-2'),
      '模型历史候选被覆盖',
    );
    assert(
      collectAIModelOptions(state.aiProfiles, ['manual-model']).includes('manual-model'),
      '手动输入模型未进入可选候选',
    );
    assert(setDefaultAiProfile(state, created.id), '切换默认 Profile 失败');
    assert(state.defaultModelId === created.id, '默认 Profile 未同步');
    const removed = deleteAiProfile(state, created.id);
    assert(!state.aiProfiles.some(profile => profile.id === created.id), '删除 Profile 失败');
    assert(state.defaultModelId === (removed?.id || ''), '删除默认 Profile 未回退');

    const target = { nested: { value: 7 }, date: new Date(0) };
    const proxy = new Proxy(target, {});
    const targetMap = new WeakMap([[proxy, target]]);
    globalThis.Vue = { toRaw: value => targetMap.get(value) || value };
    const stripped = deepToRaw(proxy);
    assert(stripped !== proxy && stripped.nested !== target.nested, 'Proxy 未递归剥离');
    assert(stripped.nested.value === 7, 'Proxy 剥离丢失字段');
    assert(stripped.date instanceof Date, 'Proxy 剥离破坏 Date');

    assert(persistSetting('reader.fontSize', 24), '字号写入失败');
    assert(readLocalRaw(STORAGE_KEYS.READER_FONT_SIZE) === '24', '字号未按单项写入');
    assert(!persistSetting('reader.fontSize', 'not-a-number'), '非法字号未拒绝');
    const alternateTheme = Object.keys(READER_THEMES)
      .find(theme => theme !== DEFAULT_CONFIG.THEME);
    const alternateFont = FONT_FAMILY_OPTIONS.find(
      option => option.id !== FONT_FAMILY_OPTIONS[0].id,
    )?.id;
    assert(persistSetting('reader.readerTheme', alternateTheme), '主题写入失败');
    assert(persistSetting('reader.fontFamily', alternateFont), '字体写入失败');
    assert(!persistSetting('reader.fontFamily', 'unknown-font'), '未知字体未拒绝');
    assert(persistSetting('reader.fontFamily', 'local_custom-font'), '本地字体写入失败');
    assert(persistSetting('reader.fontFamily', 'lxgw-wenkai'), '在线字体写入失败');
    const layoutAfterWrites = readLocalSetting(STORAGE_KEYS.READER_LAYOUT, {});
    assert(layoutAfterWrites.theme === alternateTheme, '主题写入被覆盖');
    assert(layoutAfterWrites.fontFamily === 'lxgw-wenkai', '字体写入丢失');
    assert(persistSetting('sync.gistToken', ' token-2 '), 'Gist Token 单项写入失败');
    assert(persistSetting('sync.gistId', ' def456 '), 'Gist ID 单项写入失败');
    assert(readLocalRaw(STORAGE_KEYS.GIST_TOKEN) === 'token-2', 'Gist Token 未裁剪落盘');
    assert(readLocalRaw(STORAGE_KEYS.GIST_ID) === 'def456', 'Gist ID 未裁剪落盘');
    assert(persistSetting('sync.autoSyncInterval', 0), '自动同步间隔写入失败');
    assert(createSettingsState().sync.autoSyncInterval === 0, '零间隔未按关闭状态恢复');
    assert(persistSetting('dict.weread_dict_config', {
      engineType: 'custom',
      boundModelId: created.id,
      sendContextToAI: true,
      targetLang: 'en',
      provider: ' deepl ',
      customBaseUrl: ' https://dict.example.com/v1 ',
      customApiKey: ' sk-dict ',
      customModel: ' dict-mini ',
      deeplApiKey: ' deepL-key:fx ',
      corsProxyEnabled: false,
      corsProxyUrl: ' https://worker.example/?url= ',
      fallbackTarget: ' none ',
      ignored: 'field',
    }), '词典配置写入失败');
    const storedDict = readLocalSetting(STORAGE_KEYS.DICT_CONFIG, {});
    assert(
      storedDict.engineType === 'custom'
        && storedDict.boundModelId === created.id
        && storedDict.sendContextToAI === true
        && storedDict.provider === 'deepl'
        && storedDict.customBaseUrl === 'https://dict.example.com/v1'
        && storedDict.customApiKey === 'sk-dict'
        && storedDict.customModel === 'dict-mini'
        && storedDict.deeplApiKey === 'deepL-key:fx'
        && storedDict.corsProxyEnabled === false
        && storedDict.corsProxyUrl === 'https://worker.example/?url='
        && storedDict.fallbackTarget === 'none'
        && !('ignored' in storedDict),
      '词典配置未按契约归一化落盘',
    );

    assert(validateBackupSettings(undefined) === null, '旧备份缺设置应保留现状');
    assert(
      validateBackupSettings({ [STORAGE_KEYS.READER_FONT_SIZE]: '21' }).length === 1,
      '合法备份设置校验失败',
    );
    assert(validateBackupSettings({ [DEVICE_ID_KEY]: 'dev' }).length === 0,
      '冷恢复应跳过旧备份里的设备身份');
    assert(
      normalizeAIEndpoint('https://api.example.com/v1/models?token=ignored', 'chat/completions')
        === 'https://api.example.com/v1/chat/completions',
      '完整端点 URL 未正确归一化',
    );
    assert(
      normalizeAIEndpoint('https://api.example.com/v1/', 'models')
        === 'https://api.example.com/v1/models',
      '尾斜杠端点未正确归一化',
    );
    let rejectedGistUrl = false;
    try {
      await saveGistConfig({}, 'token', 'https://gist.github.com/example/abc123');
    } catch {
      rejectedGistUrl = true;
    }
    assert(rejectedGistUrl, '完整 Gist 网址未被拒绝');
    const aiBeforeGistSave = readLocalRaw(STORAGE_KEYS.AI_PROFILES);
    await saveGistConfig({}, ' token ', 'abc123');
    assert(readLocalRaw(STORAGE_KEYS.GIST_TOKEN) === 'token', 'Gist Token 未隔离落盘');
    assert(readLocalRaw(STORAGE_KEYS.GIST_ID) === 'abc123', 'Gist ID 未落盘');
    assert(
      readLocalRaw(STORAGE_KEYS.AI_PROFILES) === aiBeforeGistSave,
      'Gist 保存污染 AI 配置',
    );

    const mirrored = new Map();
    await mirrorSensitiveSettingsToIndexedDb({
      async saveSettings(entries) {
        for (const [key, value] of entries) mirrored.set(key, value);
      },
    });
    assert(
      mirrored.has(STORAGE_KEYS.AI_PROFILES)
      && mirrored.has(STORAGE_KEYS.GIST_TOKEN)
      && mirrored.has(STORAGE_KEYS.DICT_CONFIG),
      '敏感配置未镜像到 IndexedDB 设置表');
    memory.delete(STORAGE_KEYS.AI_PROFILES);
    memory.delete(STORAGE_KEYS.GIST_TOKEN);
    memory.delete(STORAGE_KEYS.DICT_CONFIG);
    const restoredCount = hydrateSensitiveSettingsFromIndexedDb(
      [...mirrored].map(([key, value]) => ({ key, value, updatedAt: Date.now() })),
    );
    assert(
      restoredCount === 3
      && readLocalRaw(STORAGE_KEYS.GIST_TOKEN) === 'token'
      && readLocalSetting(STORAGE_KEYS.DICT_CONFIG, {}).customApiKey === 'sk-dict',
      'localStorage 缺失时未从 IndexedDB 回填敏感配置（含独立查词 API Key）',
    );

    memory.set(DEVICE_ID_KEY, 'dev-local');
    memory.set(STORAGE_KEYS.GIST_TOKEN, 'local-sentinel');
    memory.set('foreign:key', 'keep');
    memory.set(STORAGE_KEYS.AI_SKILLS, 'stale');
    applyBackupSettings([
      [STORAGE_KEYS.READER_FONT_SIZE, '27'],
      [STORAGE_KEYS.GIST_TOKEN, 'restored-token'],
    ]);
    assert(memory.get(DEVICE_ID_KEY) === 'dev-local', '冷恢复覆盖设备标识');
    assert(memory.get('foreign:key') === 'keep', '冷恢复误删外部设置');
    assert(memory.get(STORAGE_KEYS.AI_SKILLS) == null, '冷恢复未移除旧设置');
    assert(memory.get(STORAGE_KEYS.READER_FONT_SIZE) === '27', '冷恢复未应用新设置');
    assert(memory.get(STORAGE_KEYS.GIST_TOKEN) === 'local-sentinel', '冷恢复覆盖本机 Gist 凭据');

    const dictState = {
      view: 'reader',
      currentBook: { id: 'bk_st_test' },
      settings: { open: true },
      dictSettingsOpen: false,
      aiProfiles: [],
    };
    let closeSettingsCalls = 0;
    let openDictPaneCalls = 0;
    const closeDictShortcut = () => {
      closeSettingsCalls += 1;
      dictState.settings.open = false;
    };
    const openDictShortcut = () => { openDictPaneCalls += 1; };
    const dictShortcutActions = createSettingsActions({
      state: dictState,
      safe: fn => fn,
      showToast() {},
      closeSettings: closeDictShortcut,
      openDictPane: openDictShortcut,
    });
    assert(dictShortcutActions.openDictSettingsFromModal() === true, '阅读器内快捷跳转未返回成功');
    assert(closeSettingsCalls === 1 && dictState.settings.open === false, '快捷跳转未关闭设置弹窗');
    assert(dictState.dictSettingsOpen === true && openDictPaneCalls === 1, '快捷跳转未打开词典抽屉配置');

    dictState.view = 'shelf';
    dictState.currentBook = null;
    dictState.settings.open = true;
    dictState.dictSettingsOpen = false;
    let shelfToast = '';
    const shelfShortcutActions = createSettingsActions({
      state: dictState,
      safe: fn => fn,
      showToast(message) { shelfToast = message; },
      closeSettings: closeDictShortcut,
      openDictPane: openDictShortcut,
    });
    assert(shelfShortcutActions.openDictSettingsFromModal() === false, '书架快捷跳转应被拦截');
    assert(shelfToast.includes('打开任意书籍'), '书架快捷跳转未提示先打开书籍');
    assert(dictState.settings.open === true && dictState.dictSettingsOpen === false,
      '书架快捷跳转不得关闭设置或打开空抽屉');
    assert(closeSettingsCalls === 1 && openDictPaneCalls === 1, '书架快捷跳转产生了越界副作用');

    const documentListeners = new Map();
    const modalListeners = new Map();
    const registerListener = listeners => (type, handler, capture = false) => {
      const key = `${type}:${capture === true}`;
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(handler);
    };
    const unregisterListener = listeners => (type, handler, capture = false) => {
      listeners.get(`${type}:${capture === true}`)?.delete(handler);
    };
    const ownerDocument = {
      addEventListener: registerListener(documentListeners),
      removeEventListener: unregisterListener(documentListeners),
    };
    const modal = {
      ownerDocument,
      contains: target => target?.insideModal === true,
      addEventListener: registerListener(modalListeners),
      removeEventListener: unregisterListener(modalListeners),
    };
    const dispatchDocumentClick = target => {
      const event = { target };
      for (const handler of documentListeners.get('click:true') || []) handler(event);
      return event;
    };
    let closeCount = 0;
    const guard = createSettingsDialogGuard(modal, () => { closeCount += 1; });
    dispatchDocumentClick({ insideModal: true });
    assert(closeCount === 0, '卡片内部点击触发了关闭');
    dispatchDocumentClick({
      closest: selector => selector.includes('input') ? { tagName: 'INPUT' } : null,
    });
    assert(closeCount === 0, '输入控件点击未豁免');
    dispatchDocumentClick({
      closest: selector => selector.includes('[role="menu"]') ? { tagName: 'DIV' } : null,
    });
    assert(closeCount === 0, '下拉菜单点击未豁免');
    dispatchDocumentClick({ closest: () => null });
    assert(closeCount === 1, '外部空白点击未关闭设置');
    let stopped = false;
    for (const handler of modalListeners.get('click:false') || []) {
      handler({ stopPropagation() { stopped = true; } });
    }
    assert(stopped, '卡片容器未阻止事件冒泡');
    guard.cleanup();
    assert((documentListeners.get('click:true')?.size || 0) === 0, '守卫清理未解绑 document');
    dispatchDocumentClick({ closest: () => null });
    assert(closeCount === 1, '守卫清理后仍响应外部点击');

    const skillState = {
      aiSkills: [{ id: 'keep', name: '保留', prompt: 'keep', usageCount: 4 }],
      chatSessions: [{ selectedSkillId: 'keep' }, { selectedSkillId: 'other' }],
      skillDraft: { id: '', name: '', prompt: '' },
    };
    const skillActions = createSkillSettingsActions({ state: skillState, showToast: () => {} });
    skillActions.startNewSkill();
    skillState.skillDraft.name = '新技能';
    skillState.skillDraft.prompt = 'prompt';
    skillActions.saveSkillDraft();
    assert(skillState.aiSkills.at(-1).usageCount === 0, '新增技能应初始化 usageCount');
    skillActions.deleteSkill('keep');
    assert(skillState.chatSessions[0].selectedSkillId === '', '删除技能应清理会话绑定');
    assert(skillState.chatSessions[1].selectedSkillId === 'other', '删除技能不得影响其他会话');
    return true;
  } finally {
    if (previousStorageDescriptor) {
      Object.defineProperty(globalThis, 'localStorage', previousStorageDescriptor);
    } else {
      setTestStorage(previousStorage);
    }
    globalThis.Vue = previousVue;
  }
}

/** 纯内存验证设置 IndexedDB 队列：300ms 合并、关闭即冲刷、无重复写入。 */
export async function __testSettingsPersistenceQueueSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error('[settings-persistence] ' + message);
  };
  const previousStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const memory = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      get length() { return memory.size; },
      key(index) { return [...memory.keys()][index] ?? null; },
      getItem(key) { return memory.has(key) ? memory.get(key) : null; },
      setItem(key, value) { memory.set(key, String(value)); },
      removeItem(key) { memory.delete(key); },
    },
    configurable: true,
    writable: true,
  });
  const timers = new Map();
  let timerSeq = 0;
  const writes = [];
  try {
    configureSettingsPersistence({
      async saveSettings(entries) { writes.push(entries); },
    }, {
      setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    });
    assert(persistSetting('reader.fontSize', 20), '首次字号写入失败');
    assert(persistSetting('reader.fontSize', 21), '第二次字号写入失败');
    assert(persistSetting('reader.fontSize', 22), '第三次字号写入失败');
    assert(writes.length === 0 && timers.size === 1,
      '连续设置应合并为单个待决 IndexedDB 定时器');
    const pending = [...timers.values()][0];
    assert(pending.delay === 300, '设置落盘防抖间隔必须为 300ms');
    pending.fn();
    timers.clear();
    await flushSettingsPersistence();
    assert(writes.length === 1, '防抖窗口结束后只应写入一次');
    const fontSizeEntry = writes[0].find(([key]) => key === STORAGE_KEYS.READER_FONT_SIZE);
    assert(fontSizeEntry?.[1] === '22', '合并落盘必须采用最后一次设置值');

    assert(persistSetting('reader.fontSize', 23), '关闭前字号写入失败');
    assert(timers.size === 1 && writes.length === 1, '关闭前应存在未决队列');
    await flushSettingsPersistence();
    assert(timers.size === 0 && writes.length === 2,
      '弹窗关闭/页面卸载冲刷必须立即清空定时器并落盘');
    assert(writes[1].some(([key, value]) => key === STORAGE_KEYS.READER_FONT_SIZE && value === '23'),
      '立即冲刷必须写入最终设置值');

    // 毒丸键前置拦截：非 weread: 命名空间不得进入待决快照队列。
    assert(validateSettingKey(STORAGE_KEYS.READER_LAYOUT), '合法设置键应通过校验');
    assert(!validateSettingKey('invalid_key'), '非法键名应被校验拒绝');
    assert(!validateSettingKey(''), '空键名应被校验拒绝');
    assert(!validateSettingKey(null), '非字符串键应被校验拒绝');
    const writesBeforePoison = writes.length;
    persistSetting('invalid_key', { poison: true });
    persistSetting('weread_dict_config', { legacy: true });
    assert(timers.size === 0, '非法键不得创建待决落盘定时器');
    await flushSettingsPersistence();
    assert(writes.length === writesBeforePoison, '非法键不得触发 IndexedDB 批量写入');

    const retryWrites = [];
    let failuresLeft = 4;
    const retryDb = {
      async saveSettings(entries) {
        retryWrites.push(entries.map(([key, value]) => [key, value]));
        if (failuresLeft > 0) {
          failuresLeft -= 1;
          throw new Error('fake retry failure');
        }
      },
    };
    const takeTimer = () => {
      const entry = [...timers.entries()][0];
      assert(entry, '失败重试应存在待执行定时器');
      timers.delete(entry[0]);
      return entry[1];
    };
    const runTimer = async () => {
      takeTimer().fn();
      await flushSettingsPersistence();
    };
    configureSettingsPersistence(retryDb, {
      setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    });
    assert(persistSetting('reader.fontSize', 30), '重试批次字号写入失败');
    assert(persistSetting('sync.gistId', 'gist-b10'), '重试批次 Gist 写入失败');
    assert(timers.size === 1 && [...timers.values()][0].delay === 300,
      '多键同批应合并为单个 300ms 防抖定时器');
    await runTimer();
    assert(retryWrites.length === 1, '首次失败应只写一次');
    assert(retryWrites[0].length === 2
      && retryWrites[0].some(([key, value]) => key === STORAGE_KEYS.READER_FONT_SIZE && value === '30')
      && retryWrites[0].some(([key, value]) => key === STORAGE_KEYS.GIST_ID && value === 'gist-b10'),
    '多键必须同批落盘，不得拆成多次写入');
    for (const [index, delay] of [300, 600, 1200, 2400].entries()) {
      assert(timers.size === 1 && [...timers.values()][0].delay === delay,
        `第 ${index + 1} 次失败后应按 ${delay}ms 重新入队`);
      await runTimer();
      assert(retryWrites.length === index + 2, '每次自动重试只能写入一次');
    }
    assert(retryWrites.length === 5, '第五次成功应结束自动重试');
    assert(timers.size === 0, '成功落盘后不得残留重试定时器');

    failuresLeft = 1;
    assert(persistSetting('reader.fontSize', 40), '旧批覆盖字号写入失败');
    assert(persistSetting('sync.gistId', 'gist-keep'), '旧批覆盖 Gist 写入失败');
    await runTimer();
    assert(retryWrites.length === 6, '旧批应尝试一次');
    assert(persistSetting('reader.fontSize', 41), '失败期间新值写入失败');
    assert(timers.size === 1 && [...timers.values()][0].delay === 300,
      '新值应取消旧重试并重新防抖');
    await runTimer();
    const latest = new Map(retryWrites.at(-1));
    assert(latest.get(STORAGE_KEYS.READER_FONT_SIZE) === '41',
      '失败期间新值不得被旧批覆盖');
    assert(latest.get(STORAGE_KEYS.GIST_ID) === 'gist-keep',
      '失败批次其它键在新批中不得丢失');

    // A-16：解绑前必须先用旧 db 冲刷一次，成功才清空待决队列。
    assert(persistSetting('reader.fontSize', 50), '解绑冲刷前字号写入失败');
    assert(persistSetting('sync.gistId', 'gist-a16-ok'), '解绑冲刷前 Gist 写入失败');
    assert(timers.size === 1, '解绑冲刷前应存在单个防抖定时器');
    const beforeUnbindOk = retryWrites.length;
    assert(configureSettingsPersistence(null) === false, '无效 db 解绑必须返回 false');
    assert(timers.size === 0, '解绑必须取消未执行的防抖定时器');
    await flushSettingsPersistence();
    assert(retryWrites.length === beforeUnbindOk + 1, '解绑必须用旧 db 冲刷一次');
    const unbindOkBatch = new Map(retryWrites.at(-1));
    assert(unbindOkBatch.get(STORAGE_KEYS.READER_FONT_SIZE) === '50'
      && unbindOkBatch.get(STORAGE_KEYS.GIST_ID) === 'gist-a16-ok',
    '解绑冲刷必须携带全部待决键值');
    await flushSettingsPersistence();
    assert(retryWrites.length === beforeUnbindOk + 1, '解绑冲刷成功后待决队列必须清空');

    // A-16：缺少 saveSettings 的门面等价于解绑，同样先用旧 db 冲刷。
    configureSettingsPersistence(retryDb, {
      setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    });
    assert(persistSetting('reader.fontSize', 51), '门面解绑前字号写入失败');
    const beforeFacadeUnbind = retryWrites.length;
    assert(configureSettingsPersistence({}) === false, '缺少 saveSettings 的门面必须返回 false');
    assert(timers.size === 0, '门面解绑必须取消未执行的防抖定时器');
    await flushSettingsPersistence();
    assert(retryWrites.length === beforeFacadeUnbind + 1, '无 saveSettings 的 db 解绑前也必须冲刷一次');
    assert(new Map(retryWrites.at(-1)).get(STORAGE_KEYS.READER_FONT_SIZE) === '51',
      '门面解绑冲刷必须携带待决值');

    // A-16：解绑冲刷失败必须保留队列，由下一次有效 db 接管落盘。
    let unbindFailuresLeft = 1;
    const failingUnbindWrites = [];
    const failingUnbindDb = {
      async saveSettings(entries) {
        failingUnbindWrites.push(entries.map(([key, value]) => [key, value]));
        if (unbindFailuresLeft > 0) {
          unbindFailuresLeft -= 1;
          throw new Error('fake unbind flush failure');
        }
      },
    };
    configureSettingsPersistence(failingUnbindDb, {
      setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    });
    assert(persistSetting('reader.fontSize', 52), '解绑失败场景字号写入失败');
    assert(timers.size === 1, '解绑失败场景应存在防抖定时器');
    assert(configureSettingsPersistence(null) === false, '解绑失败场景必须返回 false');
    await flushSettingsPersistence();
    assert(failingUnbindWrites.length === 1, '解绑冲刷失败只应尝试一次');
    assert(timers.size === 0, '解绑冲刷失败后不得再排自动重试');
    await flushSettingsPersistence();
    assert(failingUnbindWrites.length === 1, '未绑定 db 时 flush 不得写盘');

    const takeoverWrites = [];
    const takeoverDb = {
      async saveSettings(entries) { takeoverWrites.push(entries.map(([key, value]) => [key, value])); },
    };
    configureSettingsPersistence(takeoverDb, {
      setTimeout(fn, delay) { const id = ++timerSeq; timers.set(id, { fn, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    });
    await flushSettingsPersistence();
    assert(takeoverWrites.length === 1, '下一次有效 db 接管必须落盘保留的待决队列');
    assert(new Map(takeoverWrites[0]).get(STORAGE_KEYS.READER_FONT_SIZE) === '52',
      'A-16 解绑失败后保留的待决值必须由新 db 落盘');
  } finally {
    configureSettingsPersistence(null);
    if (previousStorageDescriptor) Object.defineProperty(globalThis, 'localStorage', previousStorageDescriptor);
    else delete globalThis.localStorage;
  }
  return true;
}
