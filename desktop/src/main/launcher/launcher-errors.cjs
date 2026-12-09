/**
 * @module desktop/main/launcher/launcher-errors
 * @description 外部书架快捷入口（阶段 5B）子系统的稳定错误码与错误工厂；错误码跨 IPC 不改名、不丢失。
 *
 * 输入：模块内常量与 `createLauncherError(code, message, detail)`。
 * 输出：冻结的 `LAUNCHER_ERROR_CODES`、`DesktopLauncherError` 实例与 `isLauncherError()` 判定。
 * 副作用：无；本模块不触碰磁盘、不注册任何句柄、不发起网络请求。
 * 边界：错误码只表达可观测失败；「端口上不是约定服务」与「约定服务但版本/就绪不符」必须分开，
 * 前者是错误占用（不启动第二服务、不换端口、不杀进程），后者是对端契约状态（同样不打开浏览器）。
 * `detail` 只留在 Main 日志，不跨 IPC 外泄，也不回显机器绝对路径。
 */

'use strict';

/** 稳定错误码；新增只追加，不改既有语义。 */
const LAUNCHER_ERROR_CODES = Object.freeze({
    NOT_BOUND: 'launcher-not-bound',
    BINDING_REJECTED: 'launcher-binding-rejected',
    BINDING_INVALID: 'launcher-binding-invalid',
    BINDING_STORE_UNAVAILABLE: 'launcher-binding-store-unavailable',
    HEALTH_TIMEOUT: 'launcher-health-timeout',
    HEALTH_MALFORMED: 'launcher-health-malformed',
    HEALTH_REDIRECT_REJECTED: 'launcher-health-redirect-rejected',
    HEALTH_UNEXPECTED_STATUS: 'launcher-health-unexpected-status',
    HEALTH_IDENTITY_MISMATCH: 'launcher-health-identity-mismatch',
    HEALTH_VERSION_MISMATCH: 'launcher-health-version-mismatch',
    HEALTH_ORIGIN_MISMATCH: 'launcher-health-origin-mismatch',
    HEALTH_NOT_READY: 'launcher-health-not-ready',
    HEALTH_UNREACHABLE: 'launcher-health-unreachable',
    PORT_OCCUPIED: 'launcher-port-occupied',
    START_FAILED: 'launcher-start-failed',
    START_TIMEOUT: 'launcher-start-timeout',
    OPEN_FAILED: 'launcher-open-failed',
});

/**
 * @param {string} code `LAUNCHER_ERROR_CODES` 中的稳定码。
 * @param {string} message 可展示文案。
 * @param {Object} [detail] 供审计与日志使用的结构化补充，不进 UI。
 * @returns {Error} 带 `code` 与可选 `detail` 的 `DesktopLauncherError`。
 */
function createLauncherError(code, message, detail) {
    const error = new Error(message);
    error.name = 'DesktopLauncherError';
    error.code = code;
    if (detail !== undefined) error.detail = detail;
    return error;
}

/**
 * @param {unknown} error 待判定值。
 * @returns {boolean} 是否为本子系统产生的错误。
 */
function isLauncherError(error) {
    return Boolean(error) && error.name === 'DesktopLauncherError' && typeof error.code === 'string';
}

module.exports = {
    LAUNCHER_ERROR_CODES,
    createLauncherError,
    isLauncherError,
};
