/**
 * @module desktop/main/bridge/bridge-errors
 * @description 信箱（bridge-v1）子系统的稳定错误码与错误工厂；错误码跨 IPC 不改名、不丢失。
 *
 * 输入：模块内常量与 `createBridgeError(code, message, detail)`。
 * 输出：冻结的 `BRIDGE_ERROR_CODES`、`DesktopBridgeError` 实例与 `isBridgeError()` 判定。
 * 副作用：无；本模块不触碰磁盘、不注册任何句柄。
 * 边界：错误码只表达可观测失败；ACL 读不到或解析不出条目时必须用 `ACL_UNVERIFIABLE` 表达 fail-closed，
 * 不得退化成「先建目录再看」。`detail` 只留在 Main 日志，不跨 IPC 外泄。
 */

'use strict';

/** 稳定错误码；新增只追加，不改既有语义。 */
const BRIDGE_ERROR_CODES = Object.freeze({
    PROTOCOL_VERSION_UNSUPPORTED: 'bridge-protocol-version-unsupported',
    REQUEST_ID_INVALID: 'bridge-request-id-invalid',
    REQUEST_MALFORMED: 'bridge-request-malformed',
    REQUEST_MISSING: 'bridge-request-missing',
    REQUEST_EXPIRED: 'bridge-request-expired',
    REQUEST_CONFLICT: 'bridge-request-conflict',
    ENVELOPE_TOO_LARGE: 'bridge-envelope-too-large',
    ENVELOPE_UNREADABLE: 'bridge-envelope-unreadable',
    ENVELOPE_NOT_FILE: 'bridge-envelope-not-regular-file',
    RESULT_MALFORMED: 'bridge-result-malformed',
    RESULT_PUBLISH_FAILED: 'bridge-result-publish-failed',
    MAILBOX_NOT_READY: 'bridge-mailbox-not-ready',
    MAILBOX_LAYOUT_REJECTED: 'bridge-mailbox-layout-rejected',
    ACL_REJECTED: 'bridge-acl-rejected',
    ACL_UNVERIFIABLE: 'bridge-acl-unverifiable',
    OPEN_AWAITING_CONFIRMATION: 'bridge-open-awaiting-confirmation',
    OPEN_CANCELLED: 'bridge-open-cancelled',
    OPEN_HOST_UNAVAILABLE: 'bridge-open-host-unavailable',
    // R029 工单：同名同格式冲突时拒绝本次想读请求。
    WISH_VERSION_CONFLICT: 'wish-version-conflict',
});

/**
 * @param {string} code `BRIDGE_ERROR_CODES` 中的稳定码。
 * @param {string} message 可展示文案。
 * @param {Object} [detail] 供审计与日志使用的结构化补充，不进 UI。
 * @returns {Error} 带 `code` 与可选 `detail` 的 `DesktopBridgeError`。
 */
function createBridgeError(code, message, detail) {
    const error = new Error(message);
    error.name = 'DesktopBridgeError';
    error.code = code;
    if (detail !== undefined) error.detail = detail;
    return error;
}

/**
 * @param {unknown} error 待判定值。
 * @returns {boolean} 是否为本子系统产生的错误。
 */
function isBridgeError(error) {
    return Boolean(error) && error.name === 'DesktopBridgeError' && typeof error.code === 'string';
}

module.exports = {
    BRIDGE_ERROR_CODES,
    createBridgeError,
    isBridgeError,
};
