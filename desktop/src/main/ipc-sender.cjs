/**
 * @module desktop/main/ipc-sender
 * @description IPC 调用来源校验的共享实现：必须是本应用主窗口的主框架，且当前文档在桌面壳 origin 内。
 *
 * 输入：Electron IPC 事件与主窗口访问器。
 * 输出：`{ ok: true }` 或 `{ ok: false, code, message }`。
 * 副作用：无；本模块不注册处理器、不读写磁盘。
 * 边界：`ipc-registry.cjs`（运行时/内存存储通道）与 `vault/vault-ipc.cjs`（金库通道）共用同一判定，
 * 只在本文件维护，避免两处漂移后出现「一个通道严、一个通道松」。
 */

'use strict';

const { APP_ORIGIN } = require('./app-scheme.cjs');

/** 稳定失败码。 */
const IPC_ERRORS = Object.freeze({
    DENIED_SENDER: 'denied-sender',
    INVALID_PAYLOAD: 'invalid-payload',
    STORAGE_FAILED: 'storage-failed',
});

/**
 * @param {string} code 稳定失败码。
 * @param {string} message 可展示文案。
 * @returns {{ok: false, code: string, message: string}} 失败信封。
 */
function failure(code, message) {
    return { ok: false, code, message };
}

/**
 * 校验调用来源：必须是本应用主窗口的主框架，且当前文档在桌面壳 origin 内。
 * @param {Object} event Electron IPC 事件。
 * @param {() => Object|null} getMainWindow 主窗口访问器。
 * @returns {{ok: true}|{ok: false, code: string, message: string}} 校验结果。
 */
function assertTrustedSender(event, getMainWindow) {
    const window = getMainWindow();
    const frame = event?.senderFrame;
    if (!window || window.isDestroyed()) return failure(IPC_ERRORS.DENIED_SENDER, '主窗口不可用。');
    if (!frame || frame !== event.sender?.mainFrame) return failure(IPC_ERRORS.DENIED_SENDER, '只接受主框架调用。');
    if (event.sender.id !== window.webContents.id) return failure(IPC_ERRORS.DENIED_SENDER, '调用方不是主窗口。');
    if (typeof frame.url !== 'string' || !frame.url.startsWith(`${APP_ORIGIN}/`)) {
        return failure(IPC_ERRORS.DENIED_SENDER, '调用来源不在桌面壳 origin 内。');
    }
    return { ok: true };
}

module.exports = {
    IPC_ERRORS,
    failure,
    assertTrustedSender,
};
