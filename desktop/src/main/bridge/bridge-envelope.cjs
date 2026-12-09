/**
 * @module desktop/main/bridge/bridge-envelope
 * @description bridge-v1 请求与回执信封的 schema 校验与规范化摘要。
 *
 * 输入：`validateRequestEnvelope(value)` / `validateResultEnvelope(value)` 接收已解析的 JSON 值；
 * `canonicalDigest(value)` 接收任意可序列化值。
 * 输出：`{ ok: true, value }` 或 `{ ok: false, code, message }`；摘要为 64 位小写十六进制。
 * 副作用：无；本模块不触碰磁盘、不注册任何句柄。
 * 边界：v1 字段集闭合——未知字段一律按畸形拒绝，新增字段必须升 `protocolVersion`；
 * 协议版本不匹配与形态畸形分开报错，前者供对端识别「不兼容」而非「写坏了」。
 * 请求信封的 `source.root` 只用于 Main 侧后续接线，本模块只做形态校验，不读盘、不访问该路径。
 */

'use strict';

const { sha256Hex } = require('../vault/vault-fs.cjs');
const { SUPPORTED_FORMATS, isSha256Hex } = require('../vault/vault-paths.cjs');
const { BRIDGE_ERROR_CODES } = require('./bridge-errors.cjs');
const { isRequestId } = require('./bridge-paths.cjs');

/** 协议版本；v1 字段集闭合，改字段必须升版本。 */
const BRIDGE_PROTOCOL_VERSION = 1;

/** 请求动作。 */
const REQUEST_ACTIONS = Object.freeze(['addWish', 'open']);

/** 回执状态；`awaitingConfirmation` 是唯一非终态。 */
const RESULT_STATUSES = Object.freeze([
    'completed',
    'awaitingConfirmation',
    'rejected',
    'cancelled',
    'failed',
    'timeout',
    'incompatible',
    'storage-failed',
]);

/** 终态集合；供调用方判断是否还需要继续等待。 */
const TERMINAL_STATUSES = Object.freeze(RESULT_STATUSES.filter((status) => status !== 'awaitingConfirmation'));

/** 数据副作用结果。 */
const OUTCOMES = Object.freeze(['imported', 'alreadyPresent', 'replaced', 'opened']);

/** 提交状态：未提交、已提交、待核对。 */
const COMMITTED_STATES = Object.freeze(['uncommitted', 'committed', 'pending-verification']);

/** 闭合字段集。 */
const REQUEST_FIELDS = Object.freeze(['protocolVersion', 'requestId', 'issuedAt', 'expiresAt', 'action', 'source']);
const SOURCE_FIELDS = Object.freeze(['catalogEntryId', 'root', 'relativePath', 'format', 'expectedSha256']);
const RESULT_FIELDS = Object.freeze(['protocolVersion', 'requestId', 'status', 'code', 'committed', 'result', 'requestSha256']);
const RESULT_BODY_FIELDS = Object.freeze(['vaultId', 'revision', 'recordId', 'bookId', 'sourceSha256', 'format', 'outcome']);

/** 书目标标识形态；与内容指纹 `bk_st_` 约定一致。 */
const BOOK_ID_PATTERN = /^bk_st_[0-9a-f]{16}$/;

/** 相对路径长度上限；信封本身另有字节上限。 */
const MAX_RELATIVE_PATH_LENGTH = 1024;

/** 书架条目 ID 与回执码长度上限。 */
const MAX_LABEL_LENGTH = 256;

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为普通对象。
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} code 稳定失败码。
 * @param {string} message 可展示文案。
 * @returns {{ok: false, code: string, message: string}} 失败结果。
 */
function fail(code, message) {
    return { ok: false, code, message };
}

/**
 * @param {Object} value 普通对象。
 * @param {readonly string[]} allowed 闭合字段集。
 * @returns {string|null} 首个未知字段名；全部已知时返回 `null`。
 */
function firstUnknownField(value, allowed) {
    return Object.keys(value).find((key) => !allowed.includes(key)) || null;
}

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否形如绝对路径（盘符、UNC 或 POSIX 根）。
 */
function isAbsoluteLike(value) {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\');
}

/**
 * @param {unknown} value 待校验字符串。
 * @param {number} maxLength 长度上限。
 * @returns {boolean} 是否为非空且不超长的字符串。
 */
function isBoundedString(value, maxLength) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

/**
 * @param {unknown} value 待校验时间串。
 * @returns {number} 毫秒时间戳；不可解析时返回 `NaN`。
 */
function parseInstant(value) {
    return typeof value === 'string' ? Date.parse(value) : NaN;
}

/**
 * @param {unknown} value 请求信封（已解析 JSON）。
 * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string}} 校验结果。
 */
function validateRequestEnvelope(value) {
    if (!isPlainObject(value)) return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, '请求信封必须是对象。');
    if (value.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
        return fail(BRIDGE_ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED, `不支持的协议版本：${String(value.protocolVersion)}`);
    }
    const unknown = firstUnknownField(value, REQUEST_FIELDS);
    if (unknown) return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, `请求信封含未知字段：${unknown}`);
    if (!isRequestId(value.requestId)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_ID_INVALID, '请求 ID 形态非法。');
    }

    const issuedAt = parseInstant(value.issuedAt);
    const expiresAt = parseInstant(value.expiresAt);
    if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'issuedAt / expiresAt 必须可解析且 expiresAt 晚于 issuedAt。');
    }
    if (!REQUEST_ACTIONS.includes(value.action)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, `action 必须是 ${REQUEST_ACTIONS.join(' / ')}。`);
    }

    const source = value.source;
    if (!isPlainObject(source)) return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source 必须是对象。');
    const unknownSource = firstUnknownField(source, SOURCE_FIELDS);
    if (unknownSource) return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, `source 含未知字段：${unknownSource}`);
    if (!isBoundedString(source.catalogEntryId, MAX_LABEL_LENGTH)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source.catalogEntryId 必须是非空字符串。');
    }
    if (typeof source.root !== 'string' || !source.root || !isAbsoluteLike(source.root)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source.root 必须是绝对路径。');
    }
    if (!isBoundedString(source.relativePath, MAX_RELATIVE_PATH_LENGTH) || source.relativePath.includes('\0')) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source.relativePath 必须是不含 NUL 的非空字符串。');
    }
    if (isAbsoluteLike(source.relativePath)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source.relativePath 不得是绝对路径。');
    }
    if (source.relativePath.split(/[\\/]/).some((segment) => segment === '.' || segment === '..')) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source.relativePath 不得含 . 或 .. 段。');
    }
    if (!SUPPORTED_FORMATS.includes(source.format)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, `source.format 不受支持：${String(source.format)}`);
    }
    if (source.expectedSha256 !== undefined && !isSha256Hex(source.expectedSha256)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'source.expectedSha256 必须是 64 位小写十六进制。');
    }
    return { ok: true, value };
}

/**
 * @param {unknown} value 回执信封（已解析 JSON）。
 * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string}} 校验结果。
 */
function validateResultEnvelope(value) {
    if (!isPlainObject(value)) return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, '回执信封必须是对象。');
    if (value.protocolVersion !== BRIDGE_PROTOCOL_VERSION) {
        return fail(BRIDGE_ERROR_CODES.PROTOCOL_VERSION_UNSUPPORTED, `不支持的协议版本：${String(value.protocolVersion)}`);
    }
    const unknown = firstUnknownField(value, RESULT_FIELDS);
    if (unknown) return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, `回执信封含未知字段：${unknown}`);
    if (!isRequestId(value.requestId)) {
        return fail(BRIDGE_ERROR_CODES.REQUEST_ID_INVALID, '请求 ID 形态非法。');
    }
    if (!RESULT_STATUSES.includes(value.status)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, `status 不在取值域内：${String(value.status)}`);
    }
    if (!isBoundedString(value.code, MAX_LABEL_LENGTH)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'code 必须是非空字符串。');
    }
    if (value.committed !== undefined && !COMMITTED_STATES.includes(value.committed)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, `committed 不在取值域内：${String(value.committed)}`);
    }
    if (value.requestSha256 !== undefined && !isSha256Hex(value.requestSha256)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'requestSha256 必须是 64 位小写十六进制。');
    }

    if (value.result === undefined) {
        if (value.status === 'completed') {
            return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'completed 回执必须带 result。');
        }
        return { ok: true, value };
    }
    const body = value.result;
    if (!isPlainObject(body)) return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'result 必须是对象。');
    const unknownBody = firstUnknownField(body, RESULT_BODY_FIELDS);
    if (unknownBody) return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, `result 含未知字段：${unknownBody}`);
    if (!isBoundedString(body.vaultId, MAX_LABEL_LENGTH)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'result.vaultId 必须是非空字符串。');
    }
    if (!Number.isInteger(body.revision) || body.revision < 0) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'result.revision 必须是非负整数。');
    }
    if (!isBoundedString(body.recordId, MAX_LABEL_LENGTH)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'result.recordId 必须是非空字符串。');
    }
    if (typeof body.bookId !== 'string' || !BOOK_ID_PATTERN.test(body.bookId)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'result.bookId 形态非法。');
    }
    if (!isSha256Hex(body.sourceSha256)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, 'result.sourceSha256 必须是 64 位小写十六进制。');
    }
    if (!SUPPORTED_FORMATS.includes(body.format)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, `result.format 不受支持：${String(body.format)}`);
    }
    if (!OUTCOMES.includes(body.outcome)) {
        return fail(BRIDGE_ERROR_CODES.RESULT_MALFORMED, `result.outcome 不在取值域内：${String(body.outcome)}`);
    }
    return { ok: true, value };
}

/**
 * 递归按键名排序，使同一载荷的不同键序得到同一摘要。
 * @param {unknown} value 待规范化值。
 * @returns {unknown} 规范化后的值。
 */
function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (isPlainObject(value)) {
        return Object.keys(value).sort().reduce((accumulator, key) => {
            accumulator[key] = canonicalize(value[key]);
            return accumulator;
        }, {});
    }
    return value;
}

/**
 * @param {unknown} value 待摘要值。
 * @returns {string} 规范化 JSON 的 SHA-256（64 位小写十六进制）；用作请求载荷去重索引。
 */
function canonicalDigest(value) {
    return sha256Hex(Buffer.from(JSON.stringify(canonicalize(value)), 'utf8'));
}

module.exports = {
    BRIDGE_PROTOCOL_VERSION,
    REQUEST_ACTIONS,
    RESULT_STATUSES,
    TERMINAL_STATUSES,
    OUTCOMES,
    COMMITTED_STATES,
    REQUEST_FIELDS,
    SOURCE_FIELDS,
    RESULT_FIELDS,
    RESULT_BODY_FIELDS,
    validateRequestEnvelope,
    validateResultEnvelope,
    canonicalDigest,
};
