/**
 * @module desktop/main/notes/notes-ipc
 * @description 笔记的窄 IPC 通道：保存、删除、读取；复用共享来源校验与失败信封。
 *
 * 输入：`registerNotesIpcHandlers({ ipcMain, getMainWindow, services })`；`services` 提供 `noteFlow`。
 * 输出：每个通道返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`。
 * 副作用：注册 IPC 处理器；拒绝与失败写一条不含绝对路径的可观测日志。
 * 边界：没有通用通道、没有文件路径参数；笔记载荷只含记录键、版本、笔记内容；
 * 落盘前由流程层做 JSON 快照，跨进程的响应式代理不会进入金库真源。
 */

'use strict';

const { createTrustedChannelRegistrar } = require('../ipc-registry.cjs');
const { createVaultError, VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');

/** 笔记通道表；`src/preload/preload.cjs` 内联同一份常量。 */
const NOTES_CHANNELS = Object.freeze({
    SAVE: 'readnest:notes:save',
    DELETE: 'readnest:notes:delete',
    LIST: 'readnest:notes:list',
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
 * 注册笔记通道。
 * @param {{ipcMain: Object, getMainWindow: Function, services: {noteFlow: Object}}} options 依赖。
 * @returns {void}
 */
function registerNotesIpcHandlers({ ipcMain, getMainWindow, services }) {
    const { noteFlow } = services || {};
    if (!noteFlow) throw new Error('[ipc:notes] 缺少笔记流程，拒绝注册笔记通道。');
    const { handle } = createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix: '[ipc:notes]' });

    handle(NOTES_CHANNELS.SAVE, (payload) => {
        if (!isPlainPayload(payload)) throw invalid('笔记载荷必须是对象。');
        if (!isPlainPayload(payload.draft)) throw invalid('笔记草稿必须是对象。');
        return noteFlow.saveNote({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            noteId: payload.noteId === undefined ? undefined : requireRecordId(payload.noteId),
            draft: payload.draft,
        });
    });

    handle(NOTES_CHANNELS.DELETE, (payload) => {
        if (!isPlainPayload(payload)) throw invalid('删除载荷必须是对象。');
        return noteFlow.deleteNote({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            noteId: requireRecordId(payload.noteId),
        });
    });

    handle(NOTES_CHANNELS.LIST, (payload) => {
        if (!isPlainPayload(payload)) throw invalid('笔记查询载荷必须是对象。');
        return noteFlow.listNotes({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            includeDeleted: payload.includeDeleted === true,
        });
    });
}

module.exports = {
    NOTES_CHANNELS,
    registerNotesIpcHandlers,
};
