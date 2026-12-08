/**
 * @module desktop/main/ipc-registry
 * @description Main 侧窄 IPC 通道注册：固定通道表、调用来源校验、参数校验与失败信封。
 *
 * 输入：`registerIpcHandlers({ ipcMain, getMainWindow, memoryStore, getRuntimeInfo })`。
 * 输出：三个 `handle` 处理器，各自返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`。
 * 副作用：注册 IPC 处理器；拒绝与失败都写一条可观测日志。
 * 边界：没有通用通道、没有文件路径参数、没有命令执行；来源不是主窗口主框架或不是 `app://readnest/` 时直接拒绝。
 */

'use strict';

const { APP_ORIGIN } = require('./app-scheme.cjs');

/** 通道表；preload 内联同一份常量，沙箱化 preload 不能 require 本地模块。 */
const CHANNELS = Object.freeze({
    RUNTIME_INFO: 'readnest:runtime:info',
    STORAGE_READ: 'readnest:storage:read',
    STORAGE_WRITE: 'readnest:storage:write',
});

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

/**
 * @param {unknown} payload 调用载荷。
 * @returns {{ok: true, key: string}|{ok: false, code: string, message: string}} 校验结果。
 */
function readKeyPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return failure(IPC_ERRORS.INVALID_PAYLOAD, '载荷必须是对象。');
    }
    if (typeof payload.key !== 'string' || !payload.key) {
        return failure(IPC_ERRORS.INVALID_PAYLOAD, '缺少 key。');
    }
    return { ok: true, key: payload.key };
}

/**
 * 注册三个通道处理器。
 * @param {{ipcMain: Object, getMainWindow: Function, memoryStore: Object, getRuntimeInfo: Function}} options 依赖。
 * @returns {void}
 */
function registerIpcHandlers({ ipcMain, getMainWindow, memoryStore, getRuntimeInfo }) {
    ipcMain.handle(CHANNELS.RUNTIME_INFO, (event) => {
        const sender = assertTrustedSender(event, getMainWindow);
        if (!sender.ok) {
            console.error(`[ipc] 拒绝 ${CHANNELS.RUNTIME_INFO}：${sender.message}`);
            return sender;
        }
        return { ok: true, value: getRuntimeInfo() };
    });

    ipcMain.handle(CHANNELS.STORAGE_READ, (event, payload) => {
        const sender = assertTrustedSender(event, getMainWindow);
        if (!sender.ok) {
            console.error(`[ipc] 拒绝 ${CHANNELS.STORAGE_READ}：${sender.message}`);
            return sender;
        }
        const key = readKeyPayload(payload);
        if (!key.ok) return key;
        try {
            return { ok: true, value: memoryStore.read(key.key) };
        } catch (error) {
            console.error(`[ipc] ${CHANNELS.STORAGE_READ} 失败：${error?.code || error?.message || error}`);
            return failure(error?.code || IPC_ERRORS.STORAGE_FAILED, error?.message || '读取失败。');
        }
    });

    ipcMain.handle(CHANNELS.STORAGE_WRITE, async (event, payload) => {
        const sender = assertTrustedSender(event, getMainWindow);
        if (!sender.ok) {
            console.error(`[ipc] 拒绝 ${CHANNELS.STORAGE_WRITE}：${sender.message}`);
            return sender;
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return failure(IPC_ERRORS.INVALID_PAYLOAD, '载荷必须是对象。');
        }
        if (typeof payload.key !== 'string' || !payload.key) {
            return failure(IPC_ERRORS.INVALID_PAYLOAD, '缺少 key。');
        }
        try {
            const result = await memoryStore.write(payload.key, payload.value);
            return { ok: true, value: result };
        } catch (error) {
            console.error(`[ipc] ${CHANNELS.STORAGE_WRITE} 失败：${error?.code || error?.message || error}`);
            return failure(error?.code || IPC_ERRORS.STORAGE_FAILED, error?.message || '写入失败。');
        }
    });
}

module.exports = {
    CHANNELS,
    IPC_ERRORS,
    assertTrustedSender,
    registerIpcHandlers,
};
