/**
 * @module desktop/main/bridge/bridge-ipc
 * @description 信箱的窄 IPC 通道：状态、认领、回执发布与孤儿治理。
 *
 * 输入：`registerBridgeIpcHandlers({ ipcMain, getMainWindow, services })`；`services.mailbox` 由 Main 装配。
 * 输出：每个通道返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`；错误码不跨 IPC 丢失。
 * 副作用：注册 IPC 处理器；拒绝与失败写一条可观测日志。
 * 边界：没有通用通道、没有任何路径参数；渲染进程只能传 `requestId` 与回执字段，
 * 目录、文件名、源根绝对路径全部留在 Main；来源校验沿用 `ipc-sender` 的四重判定，本文件不重复实现。
 */

'use strict';

const { createTrustedChannelRegistrar } = require('../ipc-registry.cjs');
const { BRIDGE_ERROR_CODES, createBridgeError } = require('./bridge-errors.cjs');

/** 信箱通道表；`src/preload/preload.cjs` 内联同一份常量。 */
const BRIDGE_CHANNELS = Object.freeze({
    STATUS: 'readnest:bridge:status',
    CLAIM: 'readnest:bridge:claim',
    COMPLETE: 'readnest:bridge:complete',
    SWEEP: 'readnest:bridge:sweep',
});

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为普通对象。
 */
function isPlainPayload(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value 待校验请求 ID。
 * @returns {string} 非空请求 ID；形态校验交给信箱层统一拒绝。
 * @throws {Error} 缺失或非字符串时抛 `bridge-request-id-invalid`。
 */
function requireRequestId(value) {
    if (typeof value !== 'string' || !value) {
        throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_ID_INVALID, '缺少请求 ID。');
    }
    return value;
}

/**
 * 注册信箱通道。
 * @param {{ipcMain: Object, getMainWindow: Function, services: Object}} options 依赖。
 * @returns {void}
 */
function registerBridgeIpcHandlers({ ipcMain, getMainWindow, services }) {
    const { mailbox } = services || {};
    if (!mailbox) {
        throw new Error('[ipc:bridge] 缺少信箱实例，拒绝注册信箱通道。');
    }
    const { handle } = createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix: '[ipc:bridge]' });

    handle(BRIDGE_CHANNELS.STATUS, () => mailbox.status());
    handle(BRIDGE_CHANNELS.SWEEP, () => mailbox.sweepOrphans());

    handle(BRIDGE_CHANNELS.CLAIM, (payload) => {
        if (!isPlainPayload(payload)) {
            throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_ID_INVALID, '认领载荷必须是对象。');
        }
        return mailbox.claimRequest({ requestId: requireRequestId(payload.requestId) });
    });

    handle(BRIDGE_CHANNELS.COMPLETE, (payload) => {
        if (!isPlainPayload(payload)) {
            throw createBridgeError(BRIDGE_ERROR_CODES.RESULT_MALFORMED, '回执载荷必须是对象。');
        }
        return mailbox.completeRequest({
            requestId: requireRequestId(payload.requestId),
            status: payload.status,
            code: payload.code,
            committed: payload.committed,
            result: payload.result,
        });
    });
}

module.exports = {
    BRIDGE_CHANNELS,
    registerBridgeIpcHandlers,
};
