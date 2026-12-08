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

const { IPC_ERRORS, failure, assertTrustedSender } = require('./ipc-sender.cjs');

/** 通道表；preload 内联同一份常量，沙箱化 preload 不能 require 本地模块。 */
const CHANNELS = Object.freeze({
    RUNTIME_INFO: 'readnest:runtime:info',
    STORAGE_READ: 'readnest:storage:read',
    STORAGE_WRITE: 'readnest:storage:write',
});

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
