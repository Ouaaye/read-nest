/**
 * @fileoverview Cloudflare R2 / AWS S3 兼容冷备份服务与 SigV4 驱动
 * @module services/r2-backup-service
 *
 * 设计约束（第十八刀「零实现纯挂载中枢」宪章）：
 *   - 零构建、零外部依赖：AWS SigV4 四级派生密钥（kDate -> kRegion -> kService -> kSigning）
 *     全程使用浏览器原生 Web Crypto（crypto.subtle.digest / importKey / sign），
 *     严禁引入 AWS SDK 或任何需构建的 npm 包；
 *   - 宿主零实现：js/app.js 只注入依赖并转发调用，本文件承载全部算法与事务；
 *   - 快照复用 export-service 的 v2 payload 编解码（buildBackupPayload / importAllBackup），
 *     书籍先经共享白名单投影，大正文、原书文件与封面二进制不进入快照；
 *   - 恢复严格走 db.replaceBackupData 原子事务；restoringBackup 哨兵锁由宿主钩子持有，
 *     本服务只通过 isRestoringBackup() 读取，不跨模块改写宿主状态。
 */

import { buildBackupPayload, importAllBackup } from './export-service.js';

/** AWS SigV4 算法标识。 */
export const AWS4_ALGORITHM = 'AWS4-HMAC-SHA256';

/** SigV4 派生密钥与 Credential Scope 的终止符。 */
export const AWS4_TERMINATOR = 'aws4_request';

/** SHA-256("") 的十六进制摘要；GET / HEAD 等空载荷请求直接复用。 */
export const AWS_EMPTY_PAYLOAD_SHA256 =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** Cloudflare R2 的规范区域标识。 */
export const DEFAULT_R2_REGION = 'auto';

/** Cloudflare R2 使用的 SigV4 服务名。 */
export const DEFAULT_R2_SERVICE = 's3';

/** 默认冷备对象键，与 Gist 漫游通道完全解耦。 */
export const DEFAULT_R2_OBJECT_KEY = 'weread/cold-backup.json';

/** 单次 R2 请求默认超时（毫秒）。 */
export const DEFAULT_R2_TIMEOUT_MS = 30000;

/** ListObjectsV2 探测查询串：只取 1 条即可验证 Bucket 可达性与凭据正确性。 */
export const R2_PROBE_QUERY = '?list-type=2&max-keys=1';

/** 规范化请求各段之间的换行符。 */
const LF = '\n';

/** RFC 3986 unreserved 字符集合；集合之外的字符一律百分号大写编码。 */
const RFC3986_UNRESERVED = new Set(
  ('ABCDEFGHIJKLMNOPQRSTUVWXYZ'
    + 'abcdefghijklmnopqrstuvwxyz'
    + '0123456789'
    + '-._~').split(''),
);

const TEXT_ENCODER = typeof TextEncoder === 'function' ? new TextEncoder() : null;

/* ───────────────────────── Web Crypto 基元 ───────────────────────── */

/**
 * 判断是否为普通对象。
 *
 * @param {*} value 待判定值
 * @returns {boolean} 仅 Object.prototype 或 null 原型对象为 true
 */
function isPlainObject(value) {
  return Object.prototype.toString.call(value) === '[object Object]';
}

/**
 * 取得 Web Crypto 子模块。
 *
 * @returns {SubtleCrypto} 可用的 subtle 实例
 * @throws {Error} 环境不支持 crypto.subtle
 */
function requireSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new Error('当前环境缺少 Web Crypto (crypto.subtle)，无法完成 AWS SigV4 签名。');
  }
  return subtle;
}

/**
 * 把签名输入统一转换为字节视图。
 *
 * @param {string|Uint8Array|ArrayBuffer|ArrayBufferView|null|undefined} value 原始输入
 * @returns {Uint8Array} 字节视图
 * @throws {TypeError|Error} 输入类型不受支持或缺少 TextEncoder
 */
function toBytes(value) {
  if (typeof value === 'string') {
    if (!TEXT_ENCODER) throw new Error('当前环境缺少 TextEncoder，无法签名文本内容。');
    return TEXT_ENCODER.encode(value);
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value === undefined || value === null) return new Uint8Array(0);
  throw new TypeError('签名载荷必须是字符串或二进制视图。');
}

/**
 * 字节转小写十六进制。
 *
 * @param {ArrayBuffer|ArrayBufferView} buffer 摘要或签名结果
 * @returns {string} 十六进制字符串
 */
function toHex(buffer) {
  const bytes = buffer instanceof Uint8Array
    ? buffer
    : new Uint8Array(buffer.buffer ?? buffer, buffer.byteOffset ?? 0, buffer.byteLength);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * 计算 SHA-256 十六进制摘要。
 *
 * @param {string|Uint8Array|ArrayBuffer} data 待摘要数据
 * @returns {Promise<string>} 64 位小写十六进制摘要
 */
export async function sha256Hex(data) {
  return toHex(await requireSubtle().digest('SHA-256', toBytes(data)));
}

/**
 * 计算 HMAC-SHA256 原始字节。
 *
 * @param {string|Uint8Array} key 密钥
 * @param {string|Uint8Array} data 待签数据
 * @returns {Promise<Uint8Array>} 32 字节结果
 */
async function hmacSha256Bytes(key, data) {
  const subtle = requireSubtle();
  const cryptoKey = await subtle.importKey(
    'raw',
    toBytes(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await subtle.sign('HMAC', cryptoKey, toBytes(data)));
}

/**
 * 派生 SigV4 签名密钥：kDate -> kRegion -> kService -> kSigning。
 *
 * @param {string} secretAccessKey AWS Secret Access Key
 * @param {string} dateStamp YYYYMMDD 日期戳
 * @param {string} region 区域，R2 固定为 auto
 * @param {string} service 服务名，R2 固定为 s3
 * @returns {Promise<Uint8Array>} 最终签名密钥 kSigning
 * @throws {TypeError} 缺少 Secret Access Key
 */
export async function deriveSigningKey(secretAccessKey, dateStamp, region, service) {
  if (typeof secretAccessKey !== 'string' || secretAccessKey === '') {
    throw new TypeError('缺少 Secret Access Key。');
  }
  const kDate = await hmacSha256Bytes('AWS4' + secretAccessKey, dateStamp);
  const kRegion = await hmacSha256Bytes(kDate, region);
  const kService = await hmacSha256Bytes(kRegion, service);
  return hmacSha256Bytes(kService, AWS4_TERMINATOR);
}

/* ───────────────────────── 规范化与编码 ───────────────────────── */

/**
 * 构造精确到秒的 x-amz-date（ISO 8601 基本格式）与日期戳。
 *
 * @param {number|Date} [now=Date.now()] 签名时刻
 * @returns {{amzDate: string, dateStamp: string}} amzDate 形如 20261027T010203Z
 * @throws {TypeError} 时间无效
 */
export function buildAmzDate(now = Date.now()) {
  const date = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(date.getTime())) throw new TypeError('签名时间无效。');
  const iso = date.toISOString();
  const amzDate = iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10)
    + 'T' + iso.slice(11, 13) + iso.slice(14, 16) + iso.slice(17, 19) + 'Z';
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

/**
 * 按 RFC 3986 对单个 URI 片段做百分号编码（不含分隔符 /）。
 *
 * @param {*} value 原始片段
 * @returns {string} 编码后的片段
 * @throws {Error} 缺少 TextEncoder
 */
export function encodeRfc3986(value) {
  if (!TEXT_ENCODER) throw new Error('当前环境缺少 TextEncoder，无法完成 URI 规范化。');
  let encoded = '';
  for (const char of String(value)) {
    if (RFC3986_UNRESERVED.has(char)) {
      encoded += char;
      continue;
    }
    for (const byte of TEXT_ENCODER.encode(char)) {
      encoded += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    }
  }
  return encoded;
}

/**
 * 宽容解码：非法百分号序列保持原样。
 *
 * @param {string} value 待解码片段
 * @returns {string} 解码结果
 */
function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 折叠头值中的连续空白，符合 SigV4 CanonicalHeaders 规范。
 *
 * @param {*} value 原始头值
 * @returns {string} 规整后的头值
 */
function collapseSpaces(value) {
  return String(value)
    .trim()
    .split(' ')
    .filter((chunk) => chunk.length > 0)
    .join(' ');
}

/**
 * 构造 Canonical URI：逐段解码后再单次编码，保证对已编码路径幂等。
 *
 * @param {string} [pathname] URL.pathname
 * @returns {string} 以 / 开头的规范化路径
 */
export function buildCanonicalPath(pathname) {
  const raw = typeof pathname === 'string' && pathname.length > 0 ? pathname : '/';
  return raw.split('/').map((segment) => encodeRfc3986(safeDecode(segment))).join('/');
}

/**
 * 构造 Canonical Query String：键值分别编码后按键、再按值升序排序。
 *
 * @param {string} [search] URL.search，可带前导 ?
 * @returns {string} 规范化查询串，无参数时为空串
 */
export function buildCanonicalQueryString(search) {
  const raw = String(search ?? '');
  const body = raw.startsWith('?') ? raw.slice(1) : raw;
  if (body === '') return '';
  const pairs = [];
  for (const chunk of body.split('&')) {
    if (chunk === '') continue;
    const eq = chunk.indexOf('=');
    const key = eq === -1 ? chunk : chunk.slice(0, eq);
    const value = eq === -1 ? '' : chunk.slice(eq + 1);
    pairs.push([encodeRfc3986(safeDecode(key)), encodeRfc3986(safeDecode(value))]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] === b[1]) return 0;
    return a[1] < b[1] ? -1 : 1;
  });
  return pairs.map((pair) => pair[0] + '=' + pair[1]).join('&');
}

/* ───────────────────────── SigV4 签名 ───────────────────────── */

/**
 * @typedef {Object} AwsSignOptions
 * @property {string} [method='GET'] HTTP 方法
 * @property {string|URL} url 完整请求地址
 * @property {Record<string,string>} [headers] 参与签名的额外头；host 与 x-amz-date 由内部接管
 * @property {string|Uint8Array} [body] 请求体，空体使用 SHA-256("") 常量
 * @property {string} region Credential Scope 区域
 * @property {string} service Credential Scope 服务名
 * @property {string} accessKeyId 访问密钥 ID
 * @property {string} secretAccessKey 访问密钥
 * @property {number|Date} [now] 签名时刻，默认当前时间
 * @property {boolean} [addContentSha256Header=false] S3 协议需显式携带 x-amz-content-sha256
 */

/**
 * 计算标准 AWS SigV4 请求头。
 *
 * 本函数不发起任何网络请求，只产出 Authorization 与 x-amz-date 等头，
 * 因此可在纯内存自测中以 AWS 官方 get-vanilla 样例做已知答案校验。
 *
 * @param {AwsSignOptions} options 签名入参
 * @returns {Promise<{authorization: string, signedHeaders: string, canonicalRequest: string,
 *   stringToSign: string, signature: string, amzDate: string, dateStamp: string,
 *   payloadHash: string, scope: string, headers: Record<string,string>}>} 签名结果
 * @throws {TypeError} 凭据、区域、服务名或时间无效
 */
export async function signAwsRequest(options) {
  const {
    method = 'GET',
    url,
    headers = {},
    body = '',
    region,
    service,
    accessKeyId,
    secretAccessKey,
    now = Date.now(),
    addContentSha256Header = false,
  } = options ?? {};

  if (typeof accessKeyId !== 'string' || accessKeyId === '') {
    throw new TypeError('缺少 Access Key ID。');
  }
  if (!region || !service) throw new TypeError('缺少签名 region 或 service。');

  const target = new URL(String(url));
  const upperMethod = String(method).toUpperCase();
  const { amzDate, dateStamp } = buildAmzDate(now);
  const hasBody = body !== '' && body !== undefined && body !== null;
  const payloadHash = hasBody ? await sha256Hex(body) : AWS_EMPTY_PAYLOAD_SHA256;

  const signed = {};
  for (const [rawKey, rawValue] of Object.entries(headers ?? {})) {
    const key = String(rawKey).toLowerCase();
    if (key === 'host' || key === 'x-amz-date') continue;
    signed[key] = collapseSpaces(rawValue);
  }
  signed.host = target.host;
  signed['x-amz-date'] = amzDate;
  if (addContentSha256Header) signed['x-amz-content-sha256'] = payloadHash;

  const sortedKeys = Object.keys(signed).sort();
  const canonicalHeaders = sortedKeys.map((key) => key + ':' + signed[key] + LF).join('');
  const signedHeaders = sortedKeys.join(';');
  const canonicalRequest = [
    upperMethod,
    buildCanonicalPath(target.pathname),
    buildCanonicalQueryString(target.search),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join(LF);

  const scope = [dateStamp, region, service, AWS4_TERMINATOR].join('/');
  const stringToSign = [
    AWS4_ALGORITHM,
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join(LF);

  const signingKey = await deriveSigningKey(secretAccessKey, dateStamp, region, service);
  const signature = toHex(await hmacSha256Bytes(signingKey, stringToSign));
  const authorization = AWS4_ALGORITHM
    + ' Credential=' + accessKeyId + '/' + scope
    + ', SignedHeaders=' + signedHeaders
    + ', Signature=' + signature;

  return {
    authorization,
    signedHeaders,
    canonicalRequest,
    stringToSign,
    signature,
    amzDate,
    dateStamp,
    payloadHash,
    scope,
    headers: { ...signed, authorization },
  };
}

/* ───────────────────────── R2 配置与寻址 ───────────────────────── */

/**
 * @typedef {Object} R2Config
 * @property {string} endpoint 形如 https://<accountid>.r2.cloudflarestorage.com
 * @property {string} bucket Bucket 名称
 * @property {string} accessKeyId Access Key ID
 * @property {string} secretAccessKey Secret Access Key
 * @property {string} [region] 区域，缺省 auto
 * @property {string} [service] 服务名，缺省 s3
 * @property {string} [objectKey] 冷备对象键，缺省 weread/cold-backup.json
 * @property {number} [timeoutMs] 单请求超时，缺省 30000
 */

/**
 * 校验并补全 R2 连接配置。
 *
 * @param {*} config 原始配置
 * @returns {Readonly<R2Config>} 冻结后的安全配置
 * @throws {TypeError} 端点非 https、必填字段缺失或网址非法
 */
export function normalizeR2Config(config) {
  if (!isPlainObject(config)) throw new TypeError('R2 配置必须是对象。');

  const endpoint = String(config.endpoint ?? '').trim().replace(/[/]+$/, '');
  const bucket = String(config.bucket ?? '').trim();
  const accessKeyId = String(config.accessKeyId ?? '').trim();
  const secretAccessKey = String(config.secretAccessKey ?? '').trim();

  if (!endpoint.toLowerCase().startsWith('https://')) {
    throw new TypeError('R2 端点必须是以 https:// 开头的完整网址。');
  }
  try {
    new URL(endpoint);
  } catch {
    throw new TypeError('R2 端点不是合法网址。');
  }
  if (bucket === '') throw new TypeError('请填写 R2 Bucket 名称。');
  if (accessKeyId === '') throw new TypeError('请填写 R2 Access Key ID。');
  if (secretAccessKey === '') throw new TypeError('请填写 R2 Secret Access Key。');

  const region = String(config.region ?? '').trim() || DEFAULT_R2_REGION;
  const service = String(config.service ?? '').trim() || DEFAULT_R2_SERVICE;
  let objectKey = String(config.objectKey ?? '').trim();
  while (objectKey.startsWith('/')) objectKey = objectKey.slice(1);
  if (objectKey === '') objectKey = DEFAULT_R2_OBJECT_KEY;

  const rawTimeout = Number(config.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? rawTimeout
    : DEFAULT_R2_TIMEOUT_MS;

  return Object.freeze({
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    region,
    service,
    objectKey,
    timeoutMs,
  });
}

/**
 * 拼装 path-style 对象地址。
 *
 * @param {R2Config} config 已规范化配置
 * @param {string} [key] 对象键；空串表示 Bucket 根，用于 ListObjectsV2 探测
 * @returns {string} 完整请求 URL
 */
export function buildR2ObjectUrl(config, key = '') {
  let safeKey = String(key ?? '');
  while (safeKey.startsWith('/')) safeKey = safeKey.slice(1);
  return config.endpoint + '/' + config.bucket + (safeKey === '' ? '' : '/' + safeKey);
}

/**
 * 把 HTTP 状态码翻译成可展示的诊断文案。
 *
 * @param {number} status 响应状态码
 * @param {string} action 动作名称，用于提示语
 * @returns {string} 诊断文案
 */
export function describeR2HttpFailure(status, action) {
  if (status === 401 || status === 403) {
    return action + '失败（HTTP ' + status
      + '）：Access Key / Secret 或签名不被接受，请核对凭据与本机系统时间。';
  }
  if (status === 404) {
    return action + '失败（HTTP 404）：Bucket 或对象不存在，请检查 Bucket 名称与对象键。';
  }
  if (status === 405) {
    return action + '失败（HTTP 405）：端点不接受该方法，请确认使用的是 S3 兼容域名。';
  }
  return action + '失败（HTTP ' + status + '）。';
}

/* ───────────────────────── 传输层 ───────────────────────── */

/**
 * 执行一次已签名的 S3 REST 请求。
 *
 * @param {Object} options 请求参数
 * @param {R2Config} options.config 已规范化配置
 * @param {string} options.method HTTP 方法
 * @param {string} [options.key] 对象键，省略时使用配置默认键
 * @param {string} [options.query] 附加查询串，需自带前导 ?
 * @param {string} [options.body] 请求体
 * @param {string} [options.contentType] 内容类型头
 * @param {Function} options.fetchImpl fetch 实现
 * @param {number} options.timestamp 签名时刻
 * @returns {Promise<Response>} 原始响应，由调用方判定 ok
 */
async function sendSignedRequest(options) {
  const {
    config, method, key, query = '', body = '', contentType = '', fetchImpl, timestamp,
  } = options;
  const url = buildR2ObjectUrl(config, key === undefined ? config.objectKey : key) + query;

  const extraHeaders = {};
  if (contentType !== '') extraHeaders['content-type'] = contentType;

  const signed = await signAwsRequest({
    method,
    url,
    headers: extraHeaders,
    body,
    region: config.region,
    service: config.service,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    now: timestamp,
    addContentSha256Header: true,
  });

  const requestHeaders = {};
  for (const [name, value] of Object.entries(signed.headers)) {
    // Host 属于浏览器禁止手工设置的头，交由 fetch 自行填充；它仍然参与签名。
    if (name === 'host') continue;
    requestHeaders[name] = value;
  }

  const init = { method, headers: requestHeaders };
  if (method !== 'GET' && method !== 'HEAD') init.body = body;

  const timeoutMs = config.timeoutMs;
  if (timeoutMs > 0 && typeof AbortController === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    init.signal = controller.signal;
    try {
      return await fetchImpl(url, init);
    } finally {
      clearTimeout(timer);
    }
  }
  return fetchImpl(url, init);
}

/**
 * 安全读取响应文本。
 *
 * @param {Response} response 响应对象
 * @returns {Promise<string>} 文本内容，读取失败时返回空串
 */
async function readResponseText(response) {
  try {
    return typeof response?.text === 'function' ? await response.text() : '';
  } catch {
    return '';
  }
}

/* ───────────────────────── 服务门面 ───────────────────────── */

/**
 * 创建 R2 冷备份服务接口门面。
 *
 * @param {Object} context 依赖注入项
 * @param {Object} context.db IndexedDB 驱动门面（getAllBooks / getReadingLogs / replaceBackupData）
 * @param {Function} context.deepToRaw 响应式对象递归脱敏函数
 * @param {Function} [context.showToast] 轻量通知回调
 * @param {Function} [context.getBooks] 书架快照来源，缺省回落到 db.getAllBooks()
 * @param {Function} [context.getReadingLogs] 阅读日志来源，缺省回落到 db.getReadingLogs()
 * @param {Function} [context.getSettings] 设置快照来源（宿主 collectBackupSettings）
 * @param {Function} [context.validateSettings] 恢复前设置校验器；由宿主注入，缺省跳过详细校验
 * @param {Function} [context.isRestoringBackup] 读取宿主 restoringBackup 哨兵锁
 * @param {Function} [context.onBeforeRestore] 恢复前阻断与清理钩子，宿主在此置哨兵锁
 * @param {Function} [context.onRestored] 恢复成功后全量重载钩子
 * @param {Function} [context.onRestoreError] 恢复失败后的宿主回滚钩子（清锁、复位控制器）
 * @param {Function} [context.decodeSnapshot] 快照文本解码器，缺省走 importAllBackup 严格校验
 * @param {Function} [context.fetch] fetch 实现，缺省使用 globalThis.fetch
 * @param {Function} [context.now] 毫秒时钟，缺省 Date.now
 * @param {Object} [context.logger] 日志器，缺省 console
 * @returns {{testR2Connection: Function, uploadFullBackupToR2: Function,
 *   restoreBackupFromR2: Function, buildSnapshot: Function, isBusy: Function}} R2 服务门面
 * @throws {TypeError} 关键依赖缺失
 */
export function createR2BackupService(context) {
  const {
    db,
    deepToRaw,
    showToast,
    getBooks,
    getReadingLogs,
    getSettings,
    validateSettings,
    isRestoringBackup,
    onBeforeRestore,
    onRestored,
    onRestoreError,
    decodeSnapshot,
    fetch: fetchImpl = globalThis.fetch,
    now = Date.now,
    logger = console,
  } = context ?? {};

  if (!db || typeof db.replaceBackupData !== 'function') {
    throw new TypeError('R2 冷备服务需要注入带 replaceBackupData 的 db 门面。');
  }
  if (typeof deepToRaw !== 'function') {
    throw new TypeError('R2 冷备服务需要注入 deepToRaw 脱敏函数。');
  }
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('当前环境缺少 fetch，无法访问 Cloudflare R2。');
  }

  /** 服务内互斥锁；宿主哨兵锁 restoringBackup 由 onBeforeRestore 持有。 */
  let busy = false;

  /**
   * 生成 v2 冷备快照；二进制与 Date 由 export-service 显式编码。
   *
   * @returns {Promise<Object>} 可直接 JSON.stringify 的 payload
   */
  async function buildSnapshot() {
    const booksSource = typeof getBooks === 'function' ? getBooks() : await db.getAllBooks();
    const logsSource = typeof getReadingLogs === 'function'
      ? await getReadingLogs()
      : await db.getReadingLogs();
    const backupData = {
      books: Array.isArray(booksSource) ? booksSource : [],
      logs: deepToRaw(Array.isArray(logsSource) ? logsSource : []),
    };
    if (typeof getSettings === 'function') {
      const settings = getSettings();
      if (settings !== undefined) backupData.settings = settings;
    }
    return buildBackupPayload(backupData, now());
  }

  /**
   * 解码并严格校验远端快照文本。
   *
   * @param {string} text 远端 JSON 文本
   * @returns {Promise<Object>} 已复活二进制与 Date 的备份对象
   * @throws {TypeError|Error} Schema 不合规或环境不支持 FileReader
   */
  async function decodeSnapshotText(text) {
    if (typeof decodeSnapshot === 'function') return decodeSnapshot(text);
    if (typeof Blob !== 'function') {
      throw new Error('当前环境不支持 Blob，无法校验 R2 冷备份。');
    }
    if (typeof FileReader !== 'function') {
      throw new Error('当前环境不支持 FileReader，无法安全校验 R2 冷备份。');
    }
    return importAllBackup(new Blob([text], { type: 'application/json' }));
  }

  /**
   * 探测端点连通性与凭据有效性（ListObjectsV2，max-keys=1）。
   *
   * @param {R2Config|Object} config R2 连接配置
   * @returns {Promise<{ok: boolean, status?: number, error?: string}>} 结构化探测结果
   */
  async function testR2Connection(config) {
    let normalized;
    try {
      normalized = normalizeR2Config(config);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    try {
      const response = await sendSignedRequest({
        config: normalized,
        method: 'GET',
        key: '',
        query: R2_PROBE_QUERY,
        fetchImpl,
        timestamp: now(),
      });
      if (response?.ok) return { ok: true, status: response.status };
      const status = Number(response?.status) || 0;
      const detail = (await readResponseText(response)).slice(0, 200);
      const message = describeR2HttpFailure(status, 'R2 连接探测')
        + (detail === '' ? '' : ' 响应：' + detail);
      showToast?.(message, 5200);
      return { ok: false, status, error: message };
    } catch (error) {
      const message = '无法连接 R2 端点：' + (error?.message || String(error));
      showToast?.(message, 5000);
      return { ok: false, error: message };
    }
  }

  /**
   * 生成全库快照并通过 S3 PUT 上传至 R2。
   *
   * @param {R2Config|Object} config R2 连接配置
   * @returns {Promise<{ok: boolean, status?: number, key?: string, bytes?: number,
   *   books?: number, logs?: number, etag?: string, exportedAt?: string, error?: string}>}
   *   结构化上传结果
   */
  async function uploadFullBackupToR2(config) {
    let normalized;
    try {
      normalized = normalizeR2Config(config);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    if (busy) return { ok: false, error: '已有 R2 冷备任务进行中，请稍候。' };
    busy = true;
    try {
      const snapshot = await buildSnapshot();
      const body = JSON.stringify(snapshot);
      const response = await sendSignedRequest({
        config: normalized,
        method: 'PUT',
        body,
        contentType: 'application/json; charset=utf-8',
        fetchImpl,
        timestamp: now(),
      });
      if (!response?.ok) {
        const status = Number(response?.status) || 0;
        const message = describeR2HttpFailure(status, 'R2 冷备上传');
        showToast?.(message, 5200);
        return { ok: false, status, error: message };
      }
      const etag = typeof response.headers?.get === 'function'
        ? response.headers.get('etag') || ''
        : '';
      const summary = {
        ok: true,
        status: response.status,
        key: normalized.objectKey,
        bytes: toBytes(body).length,
        books: snapshot.books.length,
        logs: snapshot.logs.length,
        etag,
        exportedAt: snapshot.exportedAt,
      };
      showToast?.(
        'R2 冷备上传完成：' + summary.books + ' 本书，' + summary.logs
          + ' 条日志',
        4200,
      );
      return summary;
    } catch (error) {
      const message = 'R2 冷备上传失败：' + (error?.message || String(error));
      logger?.error?.('[r2-backup] 上传失败', error);
      showToast?.(message, 5000);
      return { ok: false, error: message };
    } finally {
      busy = false;
    }
  }

  /**
   * 拉取远端最新快照并原子覆盖本机全库。
   *
   * @param {R2Config|Object} config R2 连接配置
   * @returns {Promise<{ok: boolean, status?: number, books?: number, logs?: number,
   *   databaseReplaced?: boolean, exportedAt?: string, error?: string}>} 结构化恢复结果
   */
  async function restoreBackupFromR2(config) {
    let normalized;
    try {
      normalized = normalizeR2Config(config);
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
    if (busy || (typeof isRestoringBackup === 'function' && isRestoringBackup())) {
      return { ok: false, error: '已有恢复任务进行中，请稍候再试。' };
    }
    busy = true;
    let databaseReplaced = false;
    let restoreToken;
    try {
      const response = await sendSignedRequest({
        config: normalized,
        method: 'GET',
        fetchImpl,
        timestamp: now(),
      });
      if (!response?.ok) {
        const status = Number(response?.status) || 0;
        const message = describeR2HttpFailure(status, 'R2 冷备拉取');
        showToast?.(message, 5200);
        return { ok: false, status, error: message };
      }

      const backup = await decodeSnapshotText(await readResponseText(response));
      const settingEntries = typeof validateSettings === 'function'
        ? validateSettings(backup?.settings)
        : undefined;

      const books = deepToRaw(backup?.books ?? []);
      const logs = deepToRaw(backup?.logs ?? []);

      // 宿主在钩子内停止未决写入链路并置 restoringBackup 哨兵锁。
      if (typeof onBeforeRestore === 'function') {
        restoreToken = await onBeforeRestore({ backup, settingEntries });
      }

      const replaced = await db.replaceBackupData(books, logs);
      const updatedAt = replaced?.updatedAt;
      if (updatedAt !== undefined) {
        for (const book of books) book.updatedAt = updatedAt;
      }
      databaseReplaced = true;

      if (typeof onRestored === 'function') {
        await onRestored({
          books,
          logs,
          settings: backup?.settings,
          settingEntries,
          databaseReplaced,
          restoreToken,
        });
      }
      showToast?.(
        'R2 冷备恢复完成：' + books.length + ' 本书，' + logs.length
          + ' 条日志',
        4200,
      );
      return {
        ok: true,
        status: response.status,
        books: books.length,
        logs: logs.length,
        exportedAt: backup?.exportedAt,
        databaseReplaced,
      };
    } catch (error) {
      const message = error?.message || String(error);
      logger?.error?.('[r2-backup] 冷备恢复失败', error);
      if (typeof onRestoreError === 'function') {
        try {
          await onRestoreError({ databaseReplaced, error, restoreToken });
        } catch (hookError) {
          logger?.error?.('[r2-backup] 恢复回滚钩子失败', hookError);
        }
      }
      showToast?.(
        error?.restoreStage === 'settings'
          ? '书籍与日志已从 R2 恢复，设置未完成。请重新打开设置检查本机偏好。'
          : databaseReplaced
            ? '书籍与日志已从 R2 恢复，但宿主状态未完成重载。请查看控制台诊断。'
          : 'R2 冷备恢复失败：' + message,
        databaseReplaced ? 6500 : 5000,
      );
      return { ok: false, databaseReplaced, error: message };
    } finally {
      busy = false;
    }
  }

  return {
    testR2Connection,
    uploadFullBackupToR2,
    restoreBackupFromR2,
    buildSnapshot,
    isBusy: () => busy,
  };
}

/* ───────────────────────── 纯内存自测套件 ───────────────────────── */

/**
 * 纯内存自测：不创建 DOM，不发起任何真实网络请求。
 *
 * 覆盖三类断言：
 *   1. SigV4 标头计算的已知答案校验（AWS 官方 get-vanilla 样例）；
 *   2. 模拟 S3 握手时序（探测、上传、恢复、失败分支、互斥锁）；
 *   3. 数据脱敏落盘校验（deepToRaw 调用链、Date 显式编码、原子事务入参）。
 *
 * 模块导入时不会自动执行。
 *
 * @param {Function} [deepToRawImpl] 宿主注入的递归脱敏函数；缺省退化为 structuredClone
 * @returns {Promise<boolean>} 所有断言通过时为 true
 * @throws {Error} 任一断言失败
 * @example
 * const passed = await __testR2BackupServiceSuite(deepToRaw);
 */
export async function __testR2BackupServiceSuite(deepToRawImpl) {
  const assert = (condition, message) => {
    if (!condition) throw new Error('[r2-backup-service] ' + message);
  };

  const usingHostDeepToRaw = typeof deepToRawImpl === 'function';

  /**
   * 退化脱敏桩：structuredClone 无法克隆 Proxy，故使用等价的递归普通对象快照。
   *
   * @param {*} value 待快照值
   * @returns {*} 脱离响应式代理的普通副本
   */
  const plainClone = (value) => {
    if (value instanceof Date) return new Date(value.getTime());
    if (Array.isArray(value)) return value.map((item) => plainClone(item));
    if (value !== null && typeof value === 'object') {
      const result = {};
      for (const [key, item] of Object.entries(value)) result[key] = plainClone(item);
      return result;
    }
    return value;
  };
  const deepToRaw = usingHostDeepToRaw ? deepToRawImpl : plainClone;

  const FIXED_NOW = Date.parse('2026-10-27T01:02:03Z');
  const UPDATED_AT = 1700000000000;
  const ENDPOINT = 'https://acct.r2.cloudflarestorage.com';
  const rawConfig = {
    endpoint: ENDPOINT + '/',
    bucket: 'weread-cold',
    accessKeyId: 'AKTEST',
    secretAccessKey: 'SKTEST',
  };

  /** 构造最小可用响应桩。 */
  const okResponse = (text = '', status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Map([['etag', '"deadbeef"']]),
    text: async () => text,
  });

  /* ── 1. SigV4 已知答案校验 ── */

  assert(
    typeof globalThis.crypto?.subtle?.digest === 'function',
    'Web Crypto (crypto.subtle) 必须可用',
  );

  const vector = await signAwsRequest({
    method: 'GET',
    url: 'https://example.amazonaws.com/',
    region: 'us-east-1',
    service: 'service',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    now: Date.parse('2015-08-30T12:36:00Z'),
  });
  assert(vector.amzDate === '20150830T123600Z', 'x-amz-date 必须是 ISO 8601 基本格式');
  assert(vector.dateStamp === '20150830', '日期戳必须截取 x-amz-date 前 8 位');
  assert(vector.payloadHash === AWS_EMPTY_PAYLOAD_SHA256, '空载荷哈希必须等于 SHA-256 空串摘要');
  assert(vector.signedHeaders === 'host;x-amz-date', 'SignedHeaders 必须按字典序拼接');
  assert(
    await sha256Hex(vector.canonicalRequest)
      === 'bb579772317eb040ac9ed261061d46c1f17a8133879d6129b6e1c25292927e63',
    '规范化请求摘要必须匹配 AWS 官方 get-vanilla 样例',
  );
  assert(
    vector.canonicalRequest === [
      'GET',
      '/',
      '',
      'host:example.amazonaws.com\nx-amz-date:20150830T123600Z\n',
      'host;x-amz-date',
      AWS_EMPTY_PAYLOAD_SHA256,
    ].join('\n'),
    '规范化请求必须逐行匹配 AWS 官方 get-vanilla 样例',
  );
  assert(
    vector.authorization
      === 'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, '
        + 'SignedHeaders=host;x-amz-date, '
        + 'Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31',
    'Authorization 必须复现 AWS 官方 get-vanilla 已知答案签名',
  );
  assert(
    buildAmzDate(Date.parse('2026-01-02T03:04:05.678Z')).amzDate === '20260102T030405Z',
    '毫秒必须被截断而不是四舍五入',
  );
  assert(
    buildCanonicalPath('/weread-cold/weread/cold-backup.json')
      === '/weread-cold/weread/cold-backup.json',
    'ASCII 对象键的规范化必须幂等',
  );
  assert(
    buildCanonicalPath('/a b/中文.json') === '/a%20b/%E4%B8%AD%E6%96%87.json',
    '空格与非 ASCII 必须百分号大写编码',
  );
  assert(buildCanonicalQueryString('?b=2&a=1&a=0') === 'a=0&a=1&b=2', '查询串必须按键值升序排序');
  assert(buildCanonicalQueryString('') === '', '空查询串必须为空');
  assert(encodeRfc3986('a-b_c.d~e/f') === 'a-b_c.d~e%2Ff', 'unreserved 字符保留而斜杠必须编码');
  assert((await deriveSigningKey('SKTEST', '20261027', 'auto', 's3')).length === 32,
    'kSigning 必须是 32 字节');

  /* ── 2. 配置规范化与寻址 ── */

  const config = normalizeR2Config(rawConfig);
  assert(config.endpoint === ENDPOINT, '端点尾部斜杠必须被清除');
  assert(config.region === 'auto' && config.service === 's3', 'R2 缺省必须补全 auto / s3');
  assert(config.objectKey === DEFAULT_R2_OBJECT_KEY, '缺省对象键必须与常量一致');
  assert(config.timeoutMs === DEFAULT_R2_TIMEOUT_MS, '缺省超时必须生效');
  assert(Object.isFrozen(config), '配置必须冻结');
  assert(buildR2ObjectUrl(config, config.objectKey) === ENDPOINT + '/weread-cold/weread/cold-backup.json',
    'path-style 对象地址拼装必须正确');
  assert(buildR2ObjectUrl(config, '') === ENDPOINT + '/weread-cold',
    'Bucket 根地址不得带尾部斜杠');
  for (const broken of [
    null,
    { endpoint: 'http://x.com', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' },
    { endpoint: 'https://x.com', bucket: '', accessKeyId: 'a', secretAccessKey: 's' },
    { endpoint: 'https://x.com', bucket: 'b', accessKeyId: '', secretAccessKey: 's' },
    { endpoint: 'https://x.com', bucket: 'b', accessKeyId: 'a', secretAccessKey: '' },
  ]) {
    let rejected = false;
    try {
      normalizeR2Config(broken);
    } catch {
      rejected = true;
    }
    assert(rejected, '非法 R2 配置必须在签名前被拒绝');
  }

  /* ── 3. 模拟 S3 握手时序 ── */

  const proxyBook = new Proxy({
    id: 'bk_st_r2test01',
    title: 'R2 冷备样例',
    chapters: [{ title: '第一章' }],
    notes: [],
    createdAt: new Date(Date.UTC(2026, 9, 1)),
  }, {});

  const calls = [];
  let deepToRawCalls = 0;
  const spyingDeepToRaw = (value) => {
    deepToRawCalls += 1;
    return deepToRaw(value);
  };

  const makeDeps = (overrides = {}) => ({
    db: {
      getAllBooks: async () => [proxyBook],
      getReadingLogs: async () => [{ date: '2026-10-27', readMinutes: 12 }],
      replaceBackupData: async () => ({ updatedAt: UPDATED_AT }),
    },
    deepToRaw: spyingDeepToRaw,
    getBooks: () => [proxyBook],
    getSettings: () => ({ 'weread:shelf-theme': 'dark' }),
    showToast: () => {},
    logger: { error: () => {} },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      return okResponse();
    },
    now: () => FIXED_NOW,
    ...overrides,
  });

  const service = createR2BackupService(makeDeps());
  const probe = await service.testR2Connection(rawConfig);
  assert(probe.ok === true && probe.status === 200, '探测成功必须返回 ok 与状态码');
  assert(calls.length === 1 && calls[0].init.method === 'GET', '探测必须是单次 GET');
  assert(calls[0].url === ENDPOINT + '/weread-cold' + R2_PROBE_QUERY,
    '探测必须走 Bucket 根 + ListObjectsV2');
  assert(calls[0].init.body === undefined, 'GET 探测不得携带请求体');
  const probeHeaders = calls[0].init.headers;
  assert(probeHeaders.host === undefined, 'Host 头不得交给 fetch 设置');
  assert(probeHeaders['x-amz-date'] === '20261027T010203Z', 'x-amz-date 必须来自注入时钟');
  assert(probeHeaders['x-amz-content-sha256'] === AWS_EMPTY_PAYLOAD_SHA256,
    'S3 请求必须携带 x-amz-content-sha256');
  assert(
    probeHeaders.authorization.startsWith(
      'AWS4-HMAC-SHA256 Credential=AKTEST/20261027/auto/s3/aws4_request, '
      + 'SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=',
    ),
    'Authorization 必须使用 R2 Credential Scope 与字典序 SignedHeaders',
  );
  assert(/^[0-9a-f]{64}$/.test(probeHeaders.authorization.slice(-64)),
    'Signature 必须是 64 位小写十六进制');

  const deniedService = createR2BackupService(makeDeps({
    fetch: async () => ({
      ok: false, status: 403, headers: new Map(), text: async () => 'AccessDenied',
    }),
  }));
  const denied = await deniedService.testR2Connection(rawConfig);
  assert(denied.ok === false && denied.status === 403 && denied.error.includes('403'),
    '403 必须映射为凭据或签名诊断');
  const offlineService = createR2BackupService(makeDeps({
    fetch: async () => {
      throw new TypeError('Failed to fetch');
    },
  }));
  const offline = await offlineService.testR2Connection(rawConfig);
  assert(offline.ok === false && offline.error.includes('Failed to fetch'),
    '网络异常必须被收敛为结构化错误');
  const badConfig = await service.testR2Connection({ endpoint: 'ftp://x.com' });
  assert(badConfig.ok === false && badConfig.error.includes('https'),
    '非法配置必须在发起请求前被拒绝');

  /* ── 4. 上传与数据脱敏落盘 ── */

  const beforeUpload = deepToRawCalls;
  const upload = await service.uploadFullBackupToR2(rawConfig);
  const putCall = calls.find((call) => call.init.method === 'PUT');
  assert(upload.ok === true && upload.bytes > 0 && upload.etag === '"deadbeef"',
    '上传必须返回字节数与 ETag');
  assert(putCall.url === ENDPOINT + '/weread-cold/weread/cold-backup.json',
    '上传必须 PUT 到配置的对象键');
  assert(putCall.init.headers['content-type'] === 'application/json; charset=utf-8',
    'PUT 必须声明 JSON 内容类型');
  assert(deepToRawCalls - beforeUpload >= 2, '书籍与日志落盘前必须各自完成递归脱敏');

  const payload = JSON.parse(putCall.init.body);
  assert(payload.schemaVersion === 2, '快照必须是 v2 schema');
  assert(payload.exportedAt === '2026-10-27T01:02:03.000Z', '快照时间必须来自注入时钟');
  assert(payload.books.length === 1 && payload.logs.length === 1, '快照必须包含全库书籍与日志');
  assert(payload.vocabulary === undefined, '快照不得再写出生词段');
  assert(payload.settings['weread:shelf-theme'] === 'dark', '快照必须携带设置段');
  assert(
    typeof payload.books[0].createdAt === 'object'
      && payload.books[0].createdAt.value === Date.UTC(2026, 9, 1),
    'Date 必须被显式编码而不是静默丢失',
  );

  if (usingHostDeepToRaw) {
    const rawSnapshot = deepToRaw(proxyBook);
    assert(rawSnapshot !== proxyBook && rawSnapshot.chapters !== proxyBook.chapters,
      '宿主 deepToRaw 必须递归脱离 Proxy 引用');
    assert(rawSnapshot.createdAt instanceof Date, '脱敏后 Date 类型必须保留');
  }

  let releaseUpload = null;
  const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
  const slowService = createR2BackupService(makeDeps({
    fetch: async (url, init) => {
      if (init.method === 'PUT') await uploadGate;
      return okResponse();
    },
  }));
  const firstUpload = slowService.uploadFullBackupToR2(rawConfig);
  const concurrentUpload = await slowService.uploadFullBackupToR2(rawConfig);
  assert(concurrentUpload.ok === false && concurrentUpload.error.includes('进行中'),
    '并发上传必须被服务互斥锁拒绝');
  releaseUpload();
  assert((await firstUpload).ok === true, '首个上传任务必须正常完成');

  /* ── 5. 覆盖恢复事务 ── */

  const restoreText = JSON.stringify({
    schemaVersion: 2,
    exportedAt: '2026-10-26T00:00:00.000Z',
    books: [{
      id: 'bk_st_restore01', title: '恢复书', chapters: [], notes: [],
    }],
    settings: { 'weread:shelf-theme': 'light' },
    logs: [{ date: '2026-10-26', readMinutes: 7 }],
    vocabulary: [{ id: 'voc_restore_1', word: 'apple', createdAt: 1 }],
  });

  const order = [];
  let restoringFlag = false;
  let replacedBooks = null;
  let replacedLogs = null;
  let restoredPayload = null;
  const restoreDeps = makeDeps({
    db: {
      getAllBooks: async () => [],
      getReadingLogs: async () => [],
      replaceBackupData: async (books, logs) => {
        order.push('replaceBackupData');
        replacedBooks = books;
        replacedLogs = logs;
        return { books, logs, updatedAt: UPDATED_AT };
      },
    },
    fetch: async (url, init) => {
      order.push('fetch:' + init.method);
      return okResponse(restoreText);
    },
    isRestoringBackup: () => restoringFlag,
    onBeforeRestore: async () => {
      order.push('onBeforeRestore');
      restoringFlag = true;
    },
    onRestored: async (result) => {
      order.push('onRestored');
      restoredPayload = result;
    },
    onRestoreError: async () => {
      order.push('onRestoreError');
      restoringFlag = false;
    },
    decodeSnapshot: async (text) => {
      const parsed = JSON.parse(text);
      if (parsed.schemaVersion !== 2) throw new TypeError('仅支持 schemaVersion 2 的冷备份。');
      if (!Array.isArray(parsed.books)) throw new TypeError('备份 books 必须是数组。');
      return parsed;
    },
  });

  const restoreService = createR2BackupService(restoreDeps);
  const restored = await restoreService.restoreBackupFromR2(rawConfig);
  assert(restored.ok === true && restored.books === 1 && restored.logs === 1,
    '恢复必须返回结构化统计');
  assert(
    order.join('>') === 'fetch:GET>onBeforeRestore>replaceBackupData>onRestored',
    '恢复时序必须先阻断、再原子替换、最后通知宿主重载',
  );
  assert(Array.isArray(replacedBooks) && replacedBooks[0].id === 'bk_st_restore01',
    '原子事务必须收到脱敏后的书籍数组');
  assert(replacedBooks[0].updatedAt === UPDATED_AT, '替换结果的时间戳必须回写书籍');
  assert(replacedLogs.length === 1 && replacedLogs[0].readMinutes === 7,
    '阅读日志必须与书籍同事务替换');
  assert(restoredPayload.settings['weread:shelf-theme'] === 'light',
    '宿主重载钩子必须收到设置段');
  assert(restoredPayload.vocabulary === undefined, '宿主重载钩子不得再收到生词段');
  assert(restoreService.isBusy() === false, '恢复结束后服务互斥锁必须释放');

  const locked = await restoreService.restoreBackupFromR2(rawConfig);
  assert(locked.ok === false && locked.error.includes('进行中'),
    '宿主哨兵锁生效期间必须拒绝二次恢复');
  restoringFlag = false;

  const withText = (text) => createR2BackupService({
    ...restoreDeps,
    isRestoringBackup: () => false,
    onBeforeRestore: async () => {
      throw new Error('快照校验失败时不得进入阻断钩子');
    },
    fetch: async () => okResponse(text),
  });
  const mutate = (text, mutator) => {
    const parsed = JSON.parse(text);
    mutator(parsed);
    return JSON.stringify(parsed);
  };
  const staleSchema = await withText(
    mutate(restoreText, (parsed) => { parsed.schemaVersion = 1; }),
  ).restoreBackupFromR2(rawConfig);
  assert(staleSchema.ok === false && staleSchema.databaseReplaced === false,
    '非 v2 快照必须在替换数据库前被拒绝');
  const withVocabulary = await createR2BackupService({
    ...restoreDeps,
    isRestoringBackup: () => false,
    fetch: async () => okResponse(mutate(restoreText, (parsed) => {
      parsed.vocabulary = [{ id: 'voc_accept_1', word: 'apple', createdAt: 2 }];
    })),
  }).restoreBackupFromR2(rawConfig);
  assert(withVocabulary.ok === true && withVocabulary.vocabulary === undefined,
    '包含生词残留字段的旧 v2 快照必须可导入但不写生词');
  const settingsToasts = [];
  const settingsFailure = await createR2BackupService({
    ...restoreDeps,
    isRestoringBackup: () => false,
    showToast: (message) => { settingsToasts.push(String(message)); },
    onRestored: async () => {
      const error = new Error('settings secret must not reach toast');
      error.restoreStage = 'settings';
      throw error;
    },
    fetch: async () => okResponse(restoreText),
  }).restoreBackupFromR2(rawConfig);
  assert(settingsFailure.ok === false && settingsFailure.databaseReplaced === true,
    'R2 设置失败必须明确数据库已替换');
  assert(settingsToasts.some((message) => message.includes('设置未完成')),
    'R2 设置失败必须明确告知设置未完成');
  assert(!settingsToasts.some((message) => message.includes('settings secret')),
    'R2 设置失败原文不得进入 UI 提示');
  const notJson = await withText('not-json').restoreBackupFromR2(rawConfig);
  assert(notJson.ok === false && notJson.databaseReplaced === false,
    '非 JSON 响应必须被拒绝');
  const httpFailure = await createR2BackupService({
    ...restoreDeps,
    isRestoringBackup: () => false,
    fetch: async () => ({
      ok: false, status: 404, headers: new Map(), text: async () => 'NoSuchKey',
    }),
  }).restoreBackupFromR2(rawConfig);
  assert(httpFailure.ok === false && httpFailure.status === 404 && httpFailure.error.includes('404'),
    '对象缺失必须返回结构化 404 诊断');

  if (typeof FileReader !== 'function') {
    const guarded = await createR2BackupService({
      ...restoreDeps,
      decodeSnapshot: undefined,
      isRestoringBackup: () => false,
      fetch: async () => okResponse(restoreText),
    }).restoreBackupFromR2(rawConfig);
    assert(guarded.ok === false && guarded.error.includes('FileReader'),
      '缺少 FileReader 时必须显式拒绝而不是静默恢复');
  }

  /* ── 6. 依赖注入契约 ── */

  for (const broken of [
    { db: {}, deepToRaw, fetch: async () => {} },
    { db: { replaceBackupData: async () => {} }, fetch: async () => {} },
    { db: { replaceBackupData: async () => {} }, deepToRaw, fetch: 'not-a-function' },
  ]) {
    let rejected = false;
    try {
      createR2BackupService(broken);
    } catch {
      rejected = true;
    }
    assert(rejected, '关键依赖缺失时服务工厂必须立即失败');
  }

  return true;
}
