/**
 * @module desktop/main/export/export-ipc
 * @description 单书导出的窄 IPC 通道：选择目的地、准备导出、确认落盘。
 *
 * 输入：`registerExportIpcHandlers({ ipcMain, getMainWindow, services })`；`services` 提供 `store`、`exportFlow`
 * 与 `destinationRegistry`。
 * 输出：每个通道返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`。
 * 副作用：注册 IPC 处理器；`choose` 打开系统目录选择器；拒绝与失败写一条不含绝对路径的可观测日志。
 * 边界：
 *  - 没有自动镜像入口，也没有任何「默认 07-Highlights 路径」；阅读伙伴目录只能由用户在系统选择器里显式指定，
 *    渲染进程无法传入任意路径，Main 只回令牌。
 *  - 目录绝对路径留在 Main，渲染进程只拿令牌；确认动作必须携带计划 ID 与三分支决定。
 *  - 本通道不运行任何 skill，不读回导出物，不遍历目录。
 */

'use strict';

const { dialog } = require('electron');

const { createTrustedChannelRegistrar } = require('../ipc-registry.cjs');
const { createVaultError, VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');
const { EXPORT_DECISIONS } = require('./export-flow.cjs');

/** 导出通道表；`src/preload/preload.cjs` 内联同一份常量。 */
const EXPORT_CHANNELS = Object.freeze({
    CHOOSE_DESTINATION: 'readnest:export:choose-destination',
    PREPARE: 'readnest:export:prepare',
    CONFIRM: 'readnest:export:confirm',
});

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为普通对象。
 */
function isPlainPayload(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} message 可展示文案。
 * @returns {Error} `invalid-argument` 错误。
 */
function invalid(message) {
    return createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, message);
}

/**
 * @param {unknown} value 记录键。
 * @returns {string} 合法记录键。
 */
function requireRecordId(value) {
    if (typeof value !== 'string' || !value) throw invalid('缺少记录键。');
    return value;
}

/**
 * @param {unknown} value 版本 ID。
 * @returns {string} 合法版本 ID。
 */
function requireVersionId(value) {
    if (typeof value !== 'string' || value.lastIndexOf(':') <= 0) throw invalid('版本 ID 形态非法。');
    return value;
}

/**
 * @param {unknown} value 令牌。
 * @returns {string} 合法令牌。
 */
function requireToken(value) {
    if (typeof value !== 'string' || !value) throw invalid('缺少导出目的地令牌。');
    return value;
}

/**
 * 注册导出通道。
 * @param {{ipcMain: Object, getMainWindow: Function, services: Object}} options 依赖。
 * @returns {void}
 */
function registerExportIpcHandlers({ ipcMain, getMainWindow, services }) {
    const { store, exportFlow, destinationRegistry } = services || {};
    if (!store || !exportFlow || !destinationRegistry) {
        throw new Error('[ipc:export] 缺少金库、导出流程或目的地表，拒绝注册导出通道。');
    }
    const { handle } = createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix: '[ipc:export]' });

    // 目录只能由用户在系统选择器里指定，渲染进程不传路径；`kind` 只决定标题与令牌种类。
    handle(EXPORT_CHANNELS.CHOOSE_DESTINATION, async (payload) => {
        const request = isPlainPayload(payload) ? payload : {};
        const kind = request.kind === 'reading-partner' ? 'reading-partner' : 'user';
        const window = getMainWindow();
        if (!window || window.isDestroyed()) throw invalid('主窗口不可用。');
        const picked = await dialog.showOpenDialog(window, {
            title: kind === 'reading-partner' ? '选择阅读伙伴笔记目录' : '选择导出目录',
            properties: ['openDirectory'],
            buttonLabel: '选择此文件夹',
        });
        if (picked.canceled || picked.filePaths.length !== 1) return { canceled: true };
        const token = destinationRegistry.register({ target: picked.filePaths[0], kind });
        return { canceled: false, destinationToken: token, kind };
    });

    handle(EXPORT_CHANNELS.PREPARE, (payload) => {
        if (!isPlainPayload(payload)) throw invalid('导出预览载荷必须是对象。');
        return exportFlow.prepareExport({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            destinationToken: requireToken(payload.destinationToken),
            shortName: payload.shortName === undefined ? undefined : String(payload.shortName),
        });
    });

    handle(EXPORT_CHANNELS.CONFIRM, (payload) => {
        if (!isPlainPayload(payload)) throw invalid('导出确认载荷必须是对象。');
        if (typeof payload.planId !== 'string' || !payload.planId) throw invalid('缺少导出计划 ID。');
        if (!EXPORT_DECISIONS.includes(payload.decision)) {
            throw invalid('导出决定必须是 overwrite / save-as / cancel。');
        }
        return exportFlow.confirmExport({ planId: payload.planId, decision: payload.decision });
    });
}

module.exports = {
    EXPORT_CHANNELS,
    registerExportIpcHandlers,
};
