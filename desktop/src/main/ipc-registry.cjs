/**
 * @module desktop/main/ipc-registry
 * @description Main 侧窄 IPC 通道注册：固定通道表、调用来源校验、参数校验与失败信封。
 *
 * 输入：`registerIpcHandlers({ ipcMain, getMainWindow, memoryStore, getRuntimeInfo })`；
 * `createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix })` 供本文件与备份通道共用同一来源校验与信封。
 * 输出：三个 `handle` 处理器，各自返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`。
 * 副作用：注册 IPC 处理器；拒绝与失败都写一条可观测日志。
 * 边界：没有通用通道、没有文件路径参数、没有命令执行；来源不是主窗口主框架或不是 `app://readnest/` 时直接拒绝。
 */

'use strict';

const { IPC_ERRORS, failure, assertTrustedSender } = require('./ipc-sender.cjs');
const { isVaultError } = require('./vault/vault-errors.cjs');

/** 通道表；preload 内联同一份常量，沙箱化 preload 不能 require 本地模块。 */
const CHANNELS = Object.freeze({
    RUNTIME_INFO: 'readnest:runtime:info',
    STORAGE_READ: 'readnest:storage:read',
    STORAGE_WRITE: 'readnest:storage:write',
});

/** 书架快捷入口通道表；`src/preload/preload.cjs` 内联同一份常量。 */
const LAUNCHER_CHANNELS = Object.freeze({
    STATUS: 'readnest:launcher:status',
    BIND: 'readnest:launcher:bind',
    UNBIND: 'readnest:launcher:unbind',
    OPEN: 'readnest:launcher:open',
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
 * 生成一个「来源校验 → 参数/业务校验 → 成功信封 / 稳定失败信封」的通道注册器。
 * 四个校验层次：①主窗口存在；②调用帧是主框架；③发送方是主窗口 webContents；④帧 URL 在桌面壳 origin 内
 * （四层均由 `assertTrustedSender()` 一次判定，本函数只负责接上信封与日志，不重复实现判定）。
 * @param {{ipcMain: Object, getMainWindow: Function, logPrefix?: string}} options 依赖。
 * @returns {{handle: Function}} 注册器。
 */
function createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix = '[ipc]' }) {
    /**
     * @param {string} channel 固定通道名（来自常量表，不接受调用方自选）。
     * @param {(payload: unknown) => (Promise<unknown>|unknown)} handler 业务处理。
     * @returns {void}
     */
    function handle(channel, handler) {
        ipcMain.handle(channel, async (event, payload) => {
            const sender = assertTrustedSender(event, getMainWindow);
            if (!sender.ok) {
                console.error(`${logPrefix} 拒绝 ${channel}：${sender.message}`);
                return sender;
            }
            try {
                return { ok: true, value: await handler(payload) };
            } catch (error) {
                const code = isVaultError(error) ? error.code : (error?.code || 'internal-error');
                const message = error?.message || '未知错误。';
                console.error(`${logPrefix} ${channel} 失败：${code} ${message}`);
                return failure(code, message);
            }
        });
    }

    return { handle };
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

/**
 * 书架快捷入口通道一律零载荷：路径与阈值只留在 Main，渲染进程不得传参。
 * @param {unknown} payload 调用载荷。
 * @returns {void}
 * @throws {Error} 任何非 `undefined` 载荷都抛 `invalid-payload`。
 */
function rejectLauncherPayload(payload) {
    if (payload === undefined) return;
    const error = new Error('书架快捷入口通道不接受任何载荷。');
    error.code = IPC_ERRORS.INVALID_PAYLOAD;
    throw error;
}

/**
 * 注册书架快捷入口的四个窄通道；来源校验与失败信封沿用 `createTrustedChannelRegistrar()`。
 * @param {{ipcMain: Object, getMainWindow: Function, services: Object}} options 依赖。
 * @returns {void}
 */
function registerLauncherIpcHandlers({ ipcMain, getMainWindow, services }) {
    const { launcher } = services || {};
    if (!launcher) {
        throw new Error('[ipc:launcher] 缺少书架快捷入口实例，拒绝注册书架快捷入口通道。');
    }
    const { handle } = createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix: '[ipc:launcher]' });

    handle(LAUNCHER_CHANNELS.STATUS, (payload) => {
        rejectLauncherPayload(payload);
        return launcher.status();
    });
    handle(LAUNCHER_CHANNELS.BIND, async (payload) => {
        rejectLauncherPayload(payload);
        return launcher.bind();
    });
    handle(LAUNCHER_CHANNELS.UNBIND, (payload) => {
        rejectLauncherPayload(payload);
        return launcher.unbind();
    });
    handle(LAUNCHER_CHANNELS.OPEN, async (payload) => {
        rejectLauncherPayload(payload);
        return launcher.open();
    });
}

module.exports = {
    CHANNELS,
    LAUNCHER_CHANNELS,
    IPC_ERRORS,
    assertTrustedSender,
    createTrustedChannelRegistrar,
    registerIpcHandlers,
    registerLauncherIpcHandlers,
};
