/**
 * @module desktop/main/notes/note-flow
 * @description 笔记编辑流程：新建、编辑、删除、读取，全部经金库唯一提交点 `WRITE_NOTE` 落盘，不旁路第二套写路径。
 *
 * 输入：`createNoteFlow({ store, now, newId })`；`saveNote()`、`deleteNote()`、`listNotes()`。
 * 输出：已提交的 `{ revision, noteId, created, isDeleted }`，或笔记列表。
 * 副作用：写路径只调用 `store.runCommand({ type: 'writeNote' })`；本模块不直接读写文件。
 * 边界：
 *  - 只接受 `active` 记录；与 `vault-reducer.cjs` 的 `assertActive()` 同口径，这里先做一次可读拒绝。
 *  - 新笔记必须携带合法的锚点与至少一段原文或想法；纯划线不会被搬进 `thought`。
 *  - 编辑必须沿用同一 `noteId` 且绑定同一版本，换版后旧笔记不参与活动列表。
 *  - 删除是墓碑位（`isDeleted: true`），不物理移除，导出时过滤。
 *  - 提交前做一次 JSON 快照，保证跨 IPC 的 Vue 代理不会进入金库真源。
 */

'use strict';

const { randomBytes } = require('node:crypto');

const { createVaultError, VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');
const { COMMAND_TYPES } = require('../vault/vault-reducer.cjs');
const {
    createNote,
    toVaultNote,
    readNoteRecord,
    isUsableNote,
} = require('./note-model.cjs');

/**
 * 生成一个形态合法的 `operationId`；与 `vault-ipc.cjs` 的校验正则一致。
 * @returns {string} `op_` 前缀的随机操作 ID。
 */
function defaultOperationId() {
    return `op_${randomBytes(24).toString('hex')}`;
}

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非数组普通对象。
 */
function isPlainPayload(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 创建笔记流程。
 * @param {{store: Object, now?: Function, newNoteId?: Function}} options 依赖。
 * @returns {Readonly<{saveNote: Function, deleteNote: Function, listNotes: Function}>} 流程实例。
 */
function createNoteFlow({ store, now = () => new Date(), newNoteId = () => `nt_${randomBytes(12).toString('hex')}` }) {
    if (!store) throw new Error('[notes] 缺少金库会话，拒绝注册笔记流程。');

    /**
     * 读取并校验记录与版本。
     * @param {string} recordId 记录键。
     * @param {string} versionId 版本 ID。
     * @returns {Object} 活动记录。
     */
    function requireActiveRecord(recordId, versionId) {
        if (typeof recordId !== 'string' || !recordId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少记录键。');
        }
        if (typeof versionId !== 'string' || !versionId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少版本 ID。');
        }
        const record = store.readRecord(recordId);
        if (record.versionId !== versionId) {
            throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '笔记绑定的版本与记录当前版本不一致。', {
                expected: record.versionId,
                actual: versionId,
            });
        }
        if (record.status !== 'active') {
            throw createVaultError(VAULT_ERROR_CODES.STATUS_NOT_ACTIVE, '记录尚未进入阅读工作流，拒绝写入笔记。', {
                status: record.status,
            });
        }
        return record;
    }

    /**
     * 提交一条笔记记录；新建与编辑共用，靠 `noteId` 是否已存在区分。
     * @param {Object} record 活动记录。
     * @param {Object} note 笔记对象。
     * @param {string[]} [existing] 已有笔记 ID 列表，用于判定 `created`。
     * @returns {Promise<Object>} 已提交结果。
     */
    async function commit(record, note, existing) {
        const result = await store.runCommand({
            type: COMMAND_TYPES.WRITE_NOTE,
            operationId: defaultOperationId(),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId: record.recordId,
                versionId: record.versionId,
                note: toVaultNote(note),
            },
        });
        return {
            revision: result.revision,
            noteId: note.noteId,
            created: Array.isArray(existing) ? !existing.includes(note.noteId) : Boolean(result.result?.created),
            isDeleted: Boolean(note.isDeleted),
            operationId: result.operationId,
        };
    }

    /**
     * 新建或编辑一条笔记。
     * @param {{recordId: string, versionId: string, noteId?: string, draft: Object}} request 请求。
     * @returns {Promise<Object>} 已提交结果。
     */
    async function saveNote({ recordId, versionId, noteId, draft }) {
        if (!isPlainPayload(draft)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '笔记草稿必须是对象。');
        }
        const record = requireActiveRecord(recordId, versionId);
        const existingIds = (Array.isArray(record.notes) ? record.notes : [])
            .filter((note) => note && note.versionId === record.versionId)
            .map((note) => note.id);

        if (noteId !== undefined && noteId !== null && noteId !== '') {
            if (typeof noteId !== 'string' || !existingIds.includes(noteId)) {
                throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '编辑的笔记不在当前书当前版本内。', { noteId });
            }
        }
        const targetId = noteId || newNoteId();
        const editing = Boolean(noteId);
        const previous = editing
            ? readNoteRecord((Array.isArray(record.notes) ? record.notes : []).find((note) => note && note.id === noteId))
            : null;

        const built = createNote(
            { ...draft, isDeleted: false },
            {
                noteId: targetId,
                recordId: record.recordId,
                versionId: record.versionId,
                sourceSha256: record.source.sha256,
                now,
                // 编辑保留首次创建时间原值；`updatedAt` 显式刷新为本次提交时刻。
                existingCreatedAt: previous ? previous.createdAt : undefined,
                refreshUpdatedAt: editing,
            },
        );
        if (!built.ok) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, `笔记草稿不合法：${built.reason}`, { reason: built.reason });
        }
        // 编辑不能把纯划线改成空想法，也不能丢失原锚点之外的引擎约束；这里以新草稿为准但要求内容非空。
        if (!isUsableNote(built.value)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '笔记没有任何原文或想法，拒绝落盘。');
        }
        return commit(record, built.value, existingIds);
    }

    /**
     * 删除一条笔记（写墓碑位，不物理移除）。
     * @param {{recordId: string, versionId: string, noteId: string}} request 请求。
     * @returns {Promise<Object>} 已提交结果。
     */
    async function deleteNote({ recordId, versionId, noteId }) {
        const record = requireActiveRecord(recordId, versionId);
        if (typeof noteId !== 'string' || !noteId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少笔记 ID。');
        }
        const existing = (Array.isArray(record.notes) ? record.notes : [])
            .map((note) => readNoteRecord(note))
            .find((note) => note && note.noteId === noteId && note.versionId === record.versionId);
        if (!existing) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '要删除的笔记不在当前书当前版本内。', { noteId });
        }
        const tombstone = {
            ...existing,
            isDeleted: true,
            updatedAt: existing.updatedAt,
        };
        return commit(record, tombstone);
    }

    /**
     * 读取当前书当前版本的笔记（含墓碑，供界面展示「已删除」与撤销）。
     * @param {{recordId: string, versionId: string, includeDeleted?: boolean}} request 请求。
     * @returns {{recordId: string, versionId: string, notes: Object[]}} 笔记列表。
     */
    function listNotes({ recordId, versionId, includeDeleted = false }) {
        if (typeof recordId !== 'string' || !recordId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少记录键。');
        }
        if (typeof versionId !== 'string' || !versionId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少版本 ID。');
        }
        const record = store.readRecord(recordId);
        const notes = (Array.isArray(record.notes) ? record.notes : [])
            .map((note) => readNoteRecord(note))
            .filter((note) => note && note.versionId === versionId)
            .filter((note) => includeDeleted || !note.isDeleted);
        return { recordId, versionId, notes };
    }

    return Object.freeze({ saveNote, deleteNote, listNotes });
}

module.exports = {
    defaultOperationId,
    createNoteFlow,
};
