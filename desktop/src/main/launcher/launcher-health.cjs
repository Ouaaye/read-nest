/**
 * @module desktop/main/launcher/launcher-health
 * @description 书架 health 契约（v1）：固定服务标识、协议版本、就绪字段与来源的结构化校验。
 *
 * 输入：`validateHealthPayload(value, { origin })` 接收已解析的 JSON 值。
 * 输出：`{ ok: true, value }`（只含规范化字段）或 `{ ok: false, code, message }`。
 * 副作用：无；本模块不触碰磁盘、不发起请求、不注册任何句柄。
 * 边界：**HTTP 200 不构成「可打开」的依据**——身份、协议版本、就绪字段与来源必须逐项匹配。
 * 判定顺序固定：形态 → 身份 → 协议版本 → 就绪类型 → 就绪值 → 来源 → 附加字段类型。
 * 缺失或类型不符的 `serviceId` / `protocolVersion` 分别归入身份不符与版本不符（无法认定对方是谁）；
 * `ready` 与可选字段的类型错误归入畸形。对端新增未知字段被容忍，不因扩展字段误判身份。
 * 契约字段本身尚未与真实交付物联测（对端轮），本模块只钉住本侧口径。
 */

'use strict';

const { LAUNCHER_ERROR_CODES } = require('./launcher-errors.cjs');

/** 已协商的固定服务标识；与对端交付物不一致时不得打开浏览器。 */
const SHELF_SERVICE_ID = 'my-bookshelf';

/** 已协商的 health 协议版本；改字段必须升版本。 */
const SHELF_PROTOCOL_VERSION = 1;

/** 只直连本机回环地址，不走代理、不跟随重定向。 */
const SHELF_HOST = '127.0.0.1';

/** 书架本地服务端口；本模块只拼地址，不主动连接。 */
const SHELF_PORT = 8752;

/** health 探测路径。 */
const SHELF_HEALTH_PATH = '/api/health';

/** 书架入口路径；只在契约全符合后交给系统浏览器。 */
const SHELF_OPEN_PATH = '/';

/**
 * @param {number} [port] 端口。
 * @returns {string} 服务来源，形如 `http://127.0.0.1:8752`。
 */
function shelfOrigin(port = SHELF_PORT) {
    return `http://${SHELF_HOST}:${port}`;
}

/**
 * @param {number} [port] 端口。
 * @returns {string} health 探测地址。
 */
function shelfHealthUrl(port = SHELF_PORT) {
    return `${shelfOrigin(port)}${SHELF_HEALTH_PATH}`;
}

/**
 * @param {number} [port] 端口。
 * @returns {string} 书架入口地址。
 */
function shelfOpenUrl(port = SHELF_PORT) {
    return `${shelfOrigin(port)}${SHELF_OPEN_PATH}`;
}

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
 * @param {unknown} value 已解析的 health 载荷。
 * @param {{origin?: string}} [options] 期望来源；缺省时只校验身份、版本与就绪。
 * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string}} 校验结果。
 */
function validateHealthPayload(value, options = {}) {
    if (!isPlainObject(value)) {
        return fail(LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应必须是对象。');
    }

    const serviceId = value.serviceId;
    if (typeof serviceId !== 'string' || !serviceId || serviceId !== SHELF_SERVICE_ID) {
        return fail(LAUNCHER_ERROR_CODES.HEALTH_IDENTITY_MISMATCH, 'health 响应的服务标识不是约定的书架服务。');
    }

    const protocolVersion = value.protocolVersion;
    if (!Number.isInteger(protocolVersion) || protocolVersion !== SHELF_PROTOCOL_VERSION) {
        return fail(LAUNCHER_ERROR_CODES.HEALTH_VERSION_MISMATCH, `health 协议版本不符：${String(protocolVersion)}`);
    }

    if (typeof value.ready !== 'boolean') {
        return fail(LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应缺少布尔就绪字段。');
    }
    if (value.ready !== true) {
        return fail(LAUNCHER_ERROR_CODES.HEALTH_NOT_READY, '书架服务尚未就绪，请稍后重试。');
    }

    if (value.origin !== undefined) {
        if (typeof value.origin !== 'string') {
            return fail(LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应的来源字段类型非法。');
        }
        if (typeof options.origin === 'string' && value.origin !== options.origin) {
            return fail(LAUNCHER_ERROR_CODES.HEALTH_ORIGIN_MISMATCH, 'health 响应声明的来源与探测来源不一致。');
        }
    }

    if (value.appVersion !== undefined && (typeof value.appVersion !== 'string' || !value.appVersion)) {
        return fail(LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应的应用版本字段类型非法。');
    }

    return {
        ok: true,
        value: {
            serviceId: SHELF_SERVICE_ID,
            protocolVersion: SHELF_PROTOCOL_VERSION,
            ready: true,
            appVersion: typeof value.appVersion === 'string' ? value.appVersion : null,
        },
    };
}

module.exports = {
    SHELF_SERVICE_ID,
    SHELF_PROTOCOL_VERSION,
    SHELF_HOST,
    SHELF_PORT,
    SHELF_HEALTH_PATH,
    SHELF_OPEN_PATH,
    shelfOrigin,
    shelfHealthUrl,
    shelfOpenUrl,
    validateHealthPayload,
};
