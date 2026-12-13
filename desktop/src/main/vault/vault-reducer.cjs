/**
 * @module desktop/main/vault/vault-reducer
 * @description 命令到下一份不可变清单的纯函数推演：不读写磁盘，只产出待发布对象与结果摘要。
 *
 * 输入：`applyCommand(state, command, { now })`；`state` 为 `{ vaultId, revision, manifestSha256, manifest }`。
 * 输出：`{ manifest, objects, sources, result }`；`objects` 是待发布的不可变 JSON 对象，`sources` 是本次新增的阅读副本引用。
 * 副作用：无；`manifest` 是当前清单的深拷贝，改动不污染调用方状态。
 * 边界：命令只描述「读到的清单 → 下一份清单」的差异，序列化、暂存、发布与指针替换全部由提交引擎负责；
 * 记录级写入一律校验 `recordId` 存在、`versionId` 与当前版本一致；进度/日志/笔记/读完标记只接受 `active` 记录，
 * 防止导入被当成成功打开或写入虚假进度。
 */

'use strict';

const { VAULT_ERROR_CODES, createVaultError } = require('./vault-errors.cjs');
const { VAULT_SCHEMA_VERSION, jsonObjectSegments, assertFormat, assertSha256Hex } = require('./vault-paths.cjs');
const { toJsonSnapshot, validateManifest } = require('./vault-schema.cjs');
const { sha256Hex } = require('./vault-fs.cjs');

/** 归档原因常量；与 `vault-schema.cjs` 的 `ARCHIVE_REASONS` 对应。 */
const ARCHIVE_REASON_VERSION_REPLACED = 'version-replaced';
const ARCHIVE_REASON_USER_REMOVED = 'user-removed';

/** 命令类型。 */
const COMMAND_TYPES = Object.freeze({
    INIT: 'init',
    IMPORT_RECORD: 'importRecord',
    REPLACE_VERSION: 'replaceVersion',
    REMOVE_BOOK: 'removeBook',
    SAVE_PROGRESS: 'saveProgress',
    APPEND_LOG: 'appendLog',
    WRITE_NOTE: 'writeNote',
    SET_FINISHED: 'setFinished',
    CONFIRM_OPEN: 'confirmOpen',
    RESTORE_SNAPSHOT: 'restoreSnapshot',
});

/**
 * @param {Object} value 待复制值。
 * @returns {Object} JSON 深拷贝。
 */
function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

/**
 * @param {{vaultId: string, revision: number, parentManifestSha256: string|null, createdAt: string, operationId: string}} options 清单头要素。
 * @returns {Object} 空清单骨架。
 */
function createEmptyManifest({ vaultId, revision, parentManifestSha256, createdAt, operationId }) {
    return {
        schemaVersion: VAULT_SCHEMA_VERSION,
        vaultId,
        revision,
        parentManifestSha256,
        createdAt,
        operationId,
        books: [],
        archives: [],
        logs: [],
        settings: null,
        dedupe: [],
        sources: [],
    };
}

/**
 * @param {Object} manifest 清单。
 * @param {string} recordId 记录键。
 * @returns {Object} 命中的活动记录。
 * @throws {Error} 未命中时抛 `record-not-found`。
 */
function requireRecord(manifest, recordId) {
    const record = manifest.books.find((book) => book.recordId === recordId);
    if (!record) {
        throw createVaultError(VAULT_ERROR_CODES.RECORD_NOT_FOUND, '活动书架中没有该记录。', { recordId });
    }
    return record;
}

/**
 * @param {Object} record 活动记录。
 * @param {unknown} versionId 命令携带的版本 ID。
 * @returns {void}
 * @throws {Error} 与当前版本不一致时抛 `version-mismatch`。
 */
function assertVersion(record, versionId) {
    if (record.versionId !== versionId) {
        throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '命令绑定的版本与记录当前版本不一致。', {
            recordId: record.recordId,
            expected: record.versionId,
            actual: versionId,
        });
    }
}

/**
 * @param {Object} record 活动记录。
 * @returns {void}
 * @throws {Error} 记录不是 `active` 时抛 `status-not-active`。
 */
function assertActive(record) {
    if (record.status !== 'active') {
        throw createVaultError(VAULT_ERROR_CODES.STATUS_NOT_ACTIVE, '记录尚未进入阅读工作流，拒绝写入进度、日志或笔记。', {
            recordId: record.recordId,
            status: record.status,
        });
    }
}

/**
 * @param {Object} manifest 清单。
 * @param {{sha256: string, bytes: number, format: string}} source 阅读副本引用。
 * @returns {void}
 */
function addSourceRef(manifest, source) {
    const exists = manifest.sources.some((ref) => ref.sha256 === source.sha256 && ref.format === source.format);
    if (!exists) manifest.sources.push({ sha256: source.sha256, bytes: source.bytes, format: source.format });
}

/**
 * 生成一个待发布的不可变 JSON 对象描述。
 * @param {Object} value 对象内容。
 * @returns {{sha256: string, bytes: number, segments: string[], data: Buffer}} 对象描述。
 */
function createJsonObject(value) {
    const snapshot = toJsonSnapshot(value);
    const data = Buffer.from(snapshot.text, 'utf8');
    const sha256 = sha256Hex(data);
    return { sha256, bytes: data.length, segments: jsonObjectSegments(sha256), data };
}

/**
 * 推演一条命令。
 * @param {{vaultId: string, revision: number, manifestSha256: string|null, manifest: Object|null}} state 当前已提交状态。
 * @param {{type: string, operationId: string, payload: Object}} command 命令。
 * @param {{now: Function}} deps 时钟依赖。
 * @returns {{manifest: Object, objects: Array<Object>, sources: Array<Object>, result: Object}} 推演结果。
 * @throws {Error} 命令非法或与当前状态冲突时抛稳定码错误。
 */
function applyCommand(state, command, { now }) {
    const createdAt = now();
    const objects = [];
    const sources = [];
    let manifest;
    let result;

    if (command.type === COMMAND_TYPES.INIT) {
        if (state.manifest) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '金库已初始化，不能重复初始化。');
        }
        manifest = createEmptyManifest({
            vaultId: state.vaultId,
            revision: 1,
            parentManifestSha256: null,
            createdAt,
            operationId: command.operationId,
        });
        return { manifest, objects, sources, result: { revision: 1 } };
    }

    if (!state.manifest) {
        throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '金库尚未初始化。');
    }
    manifest = clone(state.manifest);
    manifest.revision = state.revision + 1;
    manifest.parentManifestSha256 = state.manifestSha256;
    manifest.createdAt = createdAt;
    manifest.operationId = command.operationId;

    const payload = command.payload || {};

    if (command.type === COMMAND_TYPES.IMPORT_RECORD) {
        const record = payload.record;
        if (!record || typeof record !== 'object') {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导入命令缺少记录。');
        }
        // 新记录必须自洽：版本 ID 由当前摘要与格式派生，同格式不同内容才不会冒充同一版本。
        if (record.versionId !== `${record.source?.sha256}:${record.format}`) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '新记录的版本 ID 与摘要或格式不一致。', {
                recordId: record.recordId,
            });
        }
        if (record.recordId !== `${record.bookId}:${record.format}:${record.source?.sha256}`) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '记录键必须由 bookId、格式与初次原书摘要确定性派生。', {
                recordId: record.recordId,
            });
        }
        if (manifest.books.some((book) => book.recordId === record.recordId)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '记录键已存在，拒绝重复导入。', { recordId: record.recordId });
        }
        if (manifest.books.some((book) => book.conflictSlot === record.conflictSlot)) {
            throw createVaultError(VAULT_ERROR_CODES.SLOT_CONFLICT, '同名同格式记录已存在，必须走覆盖确认。', { slot: record.conflictSlot });
        }
        const source = {
            sha256: assertSha256Hex(record.source.sha256, 'record.source.sha256'),
            bytes: record.source.bytes,
            format: assertFormat(record.source.format),
        };
        manifest.books.push(clone(record));
        addSourceRef(manifest, source);
        sources.push(source);
        result = { recordId: record.recordId, versionId: record.versionId, status: record.status };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.REPLACE_VERSION) {
        const target = requireRecord(manifest, payload.recordId);
        assertVersion(target, payload.expectedVersionId);
        const nextRecord = payload.newRecord;
        if (!nextRecord || nextRecord.recordId !== target.recordId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '换版命令的新记录必须沿用同一记录键。', {
                recordId: payload.recordId,
            });
        }
        if (nextRecord.versionId !== `${nextRecord.source?.sha256}:${nextRecord.format}`) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '换版新记录的版本 ID 与摘要或格式不一致。', {
                recordId: nextRecord.recordId,
            });
        }
        if (nextRecord.conflictSlot !== target.conflictSlot) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '换版不得改变冲突槽；槽变化属另一条记录。', {
                recordId: nextRecord.recordId,
            });
        }
        const source = {
            sha256: assertSha256Hex(nextRecord.source.sha256, 'newRecord.source.sha256'),
            bytes: nextRecord.source.bytes,
            format: assertFormat(nextRecord.source.format),
        };
        const archiveObject = createJsonObject({
            schemaVersion: VAULT_SCHEMA_VERSION,
            kind: 'book-archive',
            recordId: target.recordId,
            versionId: target.versionId,
            reason: ARCHIVE_REASON_VERSION_REPLACED,
            archivedAt: createdAt,
            record: clone(target),
            logs: clone(payload.archivedLogs || []),
        });
        // 旧副本被归档记录引用后不再出现在活动书架；它必须仍能被引用完整性核验与备份导出看到。
        addSourceRef(manifest, {
            sha256: target.source.sha256,
            bytes: target.source.bytes,
            format: target.source.format,
        });
        objects.push(archiveObject);
        manifest.archives.push({
            recordId: target.recordId,
            versionId: target.versionId,
            reason: ARCHIVE_REASON_VERSION_REPLACED,
            archivedAt: createdAt,
            record: { sha256: archiveObject.sha256, bytes: archiveObject.bytes },
        });
        manifest.books = manifest.books.map((book) => (book.recordId === target.recordId ? clone(nextRecord) : book));
        addSourceRef(manifest, source);
        sources.push(source);
        result = {
            recordId: nextRecord.recordId,
            versionId: nextRecord.versionId,
            archivedVersionId: target.versionId,
            archive: { sha256: archiveObject.sha256, bytes: archiveObject.bytes },
        };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.REMOVE_BOOK) {
        const target = requireRecord(manifest, payload.recordId);
        assertVersion(target, payload.expectedVersionId);
        // 归档对象沿用换版归档的不可变形态：完整书记录（含笔记与进度）留在 JSON 对象里，
        // 源副本引用继续登记在 sources，物理对象不删除，日后可从 archive 手工找回。
        const archiveObject = createJsonObject({
            schemaVersion: VAULT_SCHEMA_VERSION,
            kind: 'book-archive',
            recordId: target.recordId,
            versionId: target.versionId,
            reason: ARCHIVE_REASON_USER_REMOVED,
            archivedAt: createdAt,
            removedAt: createdAt,
            record: clone(target),
            logs: clone(payload.archivedLogs || []),
        });
        addSourceRef(manifest, {
            sha256: target.source.sha256,
            bytes: target.source.bytes,
            format: target.source.format,
        });
        objects.push(archiveObject);
        manifest.archives.push({
            recordId: target.recordId,
            versionId: target.versionId,
            reason: ARCHIVE_REASON_USER_REMOVED,
            archivedAt: createdAt,
            removedAt: createdAt,
            record: { sha256: archiveObject.sha256, bytes: archiveObject.bytes },
        });
        manifest.books = manifest.books.filter((book) => book.recordId !== target.recordId);
        result = {
            recordId: target.recordId,
            versionId: target.versionId,
            archivedVersionId: target.versionId,
            removed: true,
            archive: { sha256: archiveObject.sha256, bytes: archiveObject.bytes },
        };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.SAVE_PROGRESS) {
        const updates = payload.updates;
        if (!Array.isArray(updates) || updates.length === 0) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '进度命令缺少更新项。');
        }
        for (const update of updates) {
            const record = requireRecord(manifest, update.recordId);
            assertVersion(record, update.versionId);
            assertActive(record);
            if (update.position !== null && (typeof update.position !== 'object' || Array.isArray(update.position))) {
                throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '位置必须为对象或 null。', { recordId: update.recordId });
            }
        }
        for (const update of updates) {
            const record = requireRecord(manifest, update.recordId);
            record.position = update.position === null ? null : clone(update.position);
            record.updatedAt = createdAt;
        }
        result = { updated: updates.map((update) => update.recordId) };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.APPEND_LOG) {
        const record = requireRecord(manifest, payload.recordId);
        assertVersion(record, payload.versionId);
        assertActive(record);
        if (!Array.isArray(payload.entries) || payload.entries.length === 0) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '日志命令缺少条目。');
        }
        const entries = payload.entries.map((entry) => ({
            ...clone(entry),
            recordId: record.recordId,
            versionId: record.versionId,
        }));
        const segment = createJsonObject({
            schemaVersion: VAULT_SCHEMA_VERSION,
            kind: 'reading-log-segment',
            createdAt,
            entries,
        });
        manifest.logs.push({ sha256: segment.sha256, bytes: segment.bytes });
        objects.push(segment);
        result = { segment: { sha256: segment.sha256, bytes: segment.bytes }, entries: entries.length };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.WRITE_NOTE) {
        const record = requireRecord(manifest, payload.recordId);
        assertVersion(record, payload.versionId);
        assertActive(record);
        const note = payload.note;
        if (!note || typeof note !== 'object' || typeof note.id !== 'string' || !note.id) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '笔记命令缺少合法笔记。');
        }
        if (note.versionId !== record.versionId) {
            throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '笔记绑定的版本与记录当前版本不一致。', {
                recordId: record.recordId,
                expected: record.versionId,
                actual: note.versionId,
            });
        }
        // 补齐清单契约要求的墓碑位与版本锚，避免缺字段的笔记落盘后让整库启动校验失败。
        const normalizedNote = {
            ...clone(note),
            versionId: record.versionId,
            isDeleted: Boolean(note.isDeleted),
        };
        const index = record.notes.findIndex((existing) => existing.id === note.id);
        if (index >= 0) record.notes[index] = normalizedNote;
        else record.notes.push(normalizedNote);
        record.updatedAt = createdAt;
        result = { noteId: note.id, isDeleted: normalizedNote.isDeleted, created: index < 0 };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.SET_FINISHED) {
        // 读完是 record 附加字段（SPEC §28），与 status 生命周期正交：双版本校验与 assertActive
        // 口径对齐 WRITE_NOTE，wish 记录拒绝写入；revision 递增由上方通用清单头统一处理。
        const record = requireRecord(manifest, payload.recordId);
        assertVersion(record, payload.versionId);
        assertActive(record);
        if (typeof payload.isFinished !== 'boolean') {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '读完标记必须是布尔值。', {
                recordId: record.recordId,
            });
        }
        record.isFinished = payload.isFinished;
        // 完成时间不信任调用方时钟：置真盖本次提交时间，取消读完清空为 null。
        record.finishedAt = payload.isFinished ? createdAt : null;
        record.updatedAt = createdAt;
        result = {
            recordId: record.recordId,
            versionId: record.versionId,
            isFinished: record.isFinished,
            finishedAt: record.finishedAt,
        };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.CONFIRM_OPEN) {
        const record = requireRecord(manifest, payload.recordId);
        assertVersion(record, payload.versionId);
        if (record.status === 'wish') {
            throw createVaultError(VAULT_ERROR_CODES.STATUS_NOT_ACTIVE, '想读记录不能直接确认打开。', { recordId: record.recordId });
        }
        if (record.status === 'active') {
            // 幂等：同一版本重复确认打开不产生新 revision，避免读者重开一次就写一次清单。
            throw createVaultError(VAULT_ERROR_CODES.STATUS_NOT_ACTIVE, '记录已是 active，无需重复确认打开。', {
                recordId: record.recordId,
                status: record.status,
            });
        }
        record.status = 'active';
        record.updatedAt = createdAt;
        result = { recordId: record.recordId, versionId: record.versionId, status: 'active' };
        return { manifest, objects, sources, result };
    }

    if (command.type === COMMAND_TYPES.RESTORE_SNAPSHOT) {
        // 恢复只复用本事务时序：清单整份替换为新提交纪元（revision 递增、parent 指向当前），
        // 旧写会话凭旧 revision 自然失效；绝不回拨 revision，也不引入源金库的 vaultId。
        const payloadManifest = payload.manifest;
        if (!payloadManifest || typeof payloadManifest !== 'object' || Array.isArray(payloadManifest)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '恢复命令缺少备份清单。');
        }
        const nextManifest = createEmptyManifest({
            vaultId: state.vaultId,
            revision: state.revision + 1,
            parentManifestSha256: state.manifestSha256,
            createdAt,
            operationId: command.operationId,
        });
        nextManifest.books = clone(payloadManifest.books || []);
        nextManifest.archives = clone(payloadManifest.archives || []);
        nextManifest.logs = clone(payloadManifest.logs || []);
        nextManifest.settings = payloadManifest.settings === null || payloadManifest.settings === undefined
            ? null
            : clone(payloadManifest.settings);
        // 去重回执只服务本机导入，不随备份迁移；恢复后从空开始。
        nextManifest.dedupe = [];
        nextManifest.sources = clone(payloadManifest.sources || []);

        const validated = validateManifest(nextManifest);
        if (!validated.ok) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '恢复清单结构不合法。', { reason: validated.reason });
        }
        for (const object of payload.objects || []) objects.push(object);
        for (const source of payload.sources || []) {
            addSourceRef(nextManifest, source);
            sources.push(source);
        }
        result = {
            mode: payload.mode,
            revision: nextManifest.revision,
            books: nextManifest.books.length,
            archives: nextManifest.archives.length,
            logs: nextManifest.logs.length,
            sources: nextManifest.sources.length,
            skipped: clone(payload.skipped || []),
        };
        return { manifest: nextManifest, objects, sources, result };
    }

    throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, `未登记的命令类型：${String(command.type)}`, { type: command.type });
}

module.exports = {
    COMMAND_TYPES,
    ARCHIVE_REASON_VERSION_REPLACED,
    createEmptyManifest,
    applyCommand,
};
