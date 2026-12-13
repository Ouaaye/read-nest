/**
 * @module desktop/main/vault/vault-schema
 * @description 金库指针、不可变清单、书记录与对象引用的结构校验器，以及 Main 边界的 JSON 快照。
 *
 * 输入：已解析的 JSON 值或待快照化的值。
 * 输出：`{ ok: true, value }` 或 `{ ok: false, reason }`；`toJsonSnapshot()` 返回 `{ text, bytes }`。
 * 副作用：无；本模块不读写磁盘、不修改传入对象。
 * 边界：校验只判定结构与类型，不判定引用是否落盘（引用完整性由 `vault-store.cjs` 在启动时核验）；
 * 未知 `schemaVersion` 一律拒绝，不做兼容猜测；`toJsonSnapshot()` 以 JSON 往返生成普通对象，
 * 等价于在 Main 边界做一次递归脱敏（AGENTS §3.4），跨 IPC 的响应式代理不会进入金库真源。
 */

'use strict';

const { VAULT_SCHEMA_VERSION, SUPPORTED_FORMATS, isSha256Hex } = require('./vault-paths.cjs');

/** 书记录状态：`wish` 想读未打开；`imported` 已提交导入但引擎尚未确认打开；`active` 已进入阅读工作流。 */
const RECORD_STATUSES = Object.freeze(['wish', 'imported', 'active']);

/** 归档原因。 */
const ARCHIVE_REASONS = Object.freeze(['version-replaced', 'user-removed']);

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非数组普通对象。
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为 ISO-8601 UTC 毫秒时间戳字符串。
 */
function isIsoTimestamp(value) {
    return typeof value === 'string' && ISO_TIMESTAMP_PATTERN.test(value);
}

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非负安全整数。
 */
function isNonNegativeInteger(value) {
    return Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非空字符串。
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

/**
 * 校验对象引用（摘要 + 字节数）。
 * @param {unknown} value 待校验引用。
 * @param {{format?: boolean}} [options] 是否要求 `format` 字段。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function validateObjectRef(value, { format = false } = {}) {
    if (!isPlainObject(value)) return { ok: false, reason: 'ref-not-object' };
    if (!isSha256Hex(value.sha256)) return { ok: false, reason: 'ref-bad-sha256' };
    if (!isNonNegativeInteger(value.bytes)) return { ok: false, reason: 'ref-bad-bytes' };
    if (format) {
        if (!SUPPORTED_FORMATS.includes(value.format)) return { ok: false, reason: 'ref-bad-format' };
    } else if (value.format !== undefined) {
        return { ok: false, reason: 'ref-unexpected-format' };
    }
    return { ok: true, value };
}

/**
 * 校验一条笔记；`versionId` 必须存在，其余字段按不透明 JSON 保留。
 * @param {unknown} value 待校验笔记。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function validateNote(value) {
    if (!isPlainObject(value)) return { ok: false, reason: 'note-not-object' };
    if (!isNonEmptyString(value.id)) return { ok: false, reason: 'note-bad-id' };
    if (!isNonEmptyString(value.versionId)) return { ok: false, reason: 'note-bad-version' };
    if (typeof value.isDeleted !== 'boolean') return { ok: false, reason: 'note-bad-tombstone' };
    return { ok: true, value };
}

/**
 * 校验活动书记录。
 * @param {unknown} value 待校验记录。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function validateBookRecord(value) {
    if (!isPlainObject(value)) return { ok: false, reason: 'record-not-object' };
    if (!isNonEmptyString(value.recordId)) return { ok: false, reason: 'record-bad-id' };
    if (!isNonEmptyString(value.bookId)) return { ok: false, reason: 'record-bad-book-id' };
    // 桌面固定走 SHA 路径；FNV 降级的 8 位十六进制不是合法桌面书标识。
    if (!/^bk_st_[0-9a-f]{16}$/.test(value.bookId)) return { ok: false, reason: 'record-book-id-not-sha' };
    if (!isNonEmptyString(value.title)) return { ok: false, reason: 'record-bad-title' };
    if (typeof value.author !== 'string') return { ok: false, reason: 'record-bad-author' };
    if (!SUPPORTED_FORMATS.includes(value.format)) return { ok: false, reason: 'record-bad-format' };
    if (!isNonEmptyString(value.versionId)) return { ok: false, reason: 'record-bad-version' };
    if (!RECORD_STATUSES.includes(value.status)) return { ok: false, reason: 'record-bad-status' };
    // 读完是 record 的附加字段（SPEC §28）：缺省等价 `false` / `null`，旧记录与旧备份无需迁移。
    // 只在字段出现时校验类型，缺失不视为非法；status 枚举保持 wish|imported|active 不变。
    if (value.isFinished !== undefined && typeof value.isFinished !== 'boolean') {
        return { ok: false, reason: 'record-bad-finished' };
    }
    if (value.finishedAt !== undefined && value.finishedAt !== null && !isIsoTimestamp(value.finishedAt)) {
        return { ok: false, reason: 'record-bad-finished-at' };
    }
    if (!isNonEmptyString(value.conflictSlot)) return { ok: false, reason: 'record-bad-slot' };
    if (!isIsoTimestamp(value.createdAt)) return { ok: false, reason: 'record-bad-created-at' };
    if (!isIsoTimestamp(value.updatedAt)) return { ok: false, reason: 'record-bad-updated-at' };

    const source = validateObjectRef(value.source, { format: true });
    if (!source.ok) return { ok: false, reason: `record-source-${source.reason}` };
    if (source.value.format !== value.format) return { ok: false, reason: 'record-source-format-mismatch' };
    // 版本 ID 是当前 `sourceSha256 + format` 的确定性派生；三者不一致说明清单已被篡改或换了半套数据。
    if (value.versionId !== `${source.value.sha256}:${value.format}`) {
        return { ok: false, reason: 'record-version-source-mismatch' };
    }

    if (value.position !== null && !isPlainObject(value.position)) return { ok: false, reason: 'record-bad-position' };
    if (!Array.isArray(value.notes)) return { ok: false, reason: 'record-bad-notes' };
    for (const note of value.notes) {
        const checked = validateNote(note);
        if (!checked.ok) return { ok: false, reason: `record-${checked.reason}` };
    }
    return { ok: true, value };
}

/**
 * 校验 `vault.json` 活动指针。
 * @param {unknown} value 待校验指针。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function validatePointer(value) {
    if (!isPlainObject(value)) return { ok: false, reason: 'pointer-not-object' };
    if (value.schemaVersion !== VAULT_SCHEMA_VERSION) return { ok: false, reason: 'unsupported-schema-version' };
    if (!isNonEmptyString(value.vaultId)) return { ok: false, reason: 'pointer-bad-vault-id' };
    if (!isNonNegativeInteger(value.revision) || value.revision < 1) return { ok: false, reason: 'pointer-bad-revision' };
    if (!isSha256Hex(value.manifestSha256)) return { ok: false, reason: 'pointer-bad-manifest-sha256' };
    if (!isNonNegativeInteger(value.manifestBytes)) return { ok: false, reason: 'pointer-bad-manifest-bytes' };
    if (!isNonEmptyString(value.lastOperationId)) return { ok: false, reason: 'pointer-bad-operation-id' };
    if (!isIsoTimestamp(value.committedAt)) return { ok: false, reason: 'pointer-bad-committed-at' };
    return { ok: true, value };
}

/**
 * 校验归档引用条目。
 * @param {unknown} value 待校验归档条目。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function validateArchiveEntry(value) {
    if (!isPlainObject(value)) return { ok: false, reason: 'archive-not-object' };
    if (!isNonEmptyString(value.recordId)) return { ok: false, reason: 'archive-bad-record-id' };
    if (!isNonEmptyString(value.versionId)) return { ok: false, reason: 'archive-bad-version' };
    if (!ARCHIVE_REASONS.includes(value.reason)) return { ok: false, reason: 'archive-bad-reason' };
    if (!isIsoTimestamp(value.archivedAt)) return { ok: false, reason: 'archive-bad-archived-at' };
    const record = validateObjectRef(value.record);
    if (!record.ok) return { ok: false, reason: `archive-${record.reason}` };
    return { ok: true, value };
}

/**
 * 校验不可变清单。
 * @param {unknown} value 待校验清单。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function validateManifest(value) {
    if (!isPlainObject(value)) return { ok: false, reason: 'manifest-not-object' };
    if (value.schemaVersion !== VAULT_SCHEMA_VERSION) return { ok: false, reason: 'unsupported-schema-version' };
    if (!isNonEmptyString(value.vaultId)) return { ok: false, reason: 'manifest-bad-vault-id' };
    if (!isNonNegativeInteger(value.revision) || value.revision < 1) return { ok: false, reason: 'manifest-bad-revision' };
    if (value.parentManifestSha256 !== null && !isSha256Hex(value.parentManifestSha256)) {
        return { ok: false, reason: 'manifest-bad-parent' };
    }
    if (!isNonEmptyString(value.operationId)) return { ok: false, reason: 'manifest-bad-operation-id' };
    if (!isIsoTimestamp(value.createdAt)) return { ok: false, reason: 'manifest-bad-created-at' };

    if (!Array.isArray(value.books)) return { ok: false, reason: 'manifest-bad-books' };
    const seenRecordIds = new Set();
    for (const record of value.books) {
        const checked = validateBookRecord(record);
        if (!checked.ok) return { ok: false, reason: `manifest-${checked.reason}` };
        if (seenRecordIds.has(record.recordId)) return { ok: false, reason: 'manifest-duplicate-record-id' };
        seenRecordIds.add(record.recordId);
    }

    if (!Array.isArray(value.archives)) return { ok: false, reason: 'manifest-bad-archives' };
    for (const entry of value.archives) {
        const checked = validateArchiveEntry(entry);
        if (!checked.ok) return { ok: false, reason: `manifest-${checked.reason}` };
    }

    for (const key of ['logs', 'dedupe']) {
        if (!Array.isArray(value[key])) return { ok: false, reason: `manifest-bad-${key}` };
        for (const ref of value[key]) {
            const checked = validateObjectRef(ref);
            if (!checked.ok) return { ok: false, reason: `manifest-${key}-${checked.reason}` };
        }
    }

    if (value.settings !== null) {
        const checked = validateObjectRef(value.settings);
        if (!checked.ok) return { ok: false, reason: `manifest-settings-${checked.reason}` };
    }

    if (!Array.isArray(value.sources)) return { ok: false, reason: 'manifest-bad-sources' };
    for (const ref of value.sources) {
        const checked = validateObjectRef(ref, { format: true });
        if (!checked.ok) return { ok: false, reason: `manifest-sources-${checked.reason}` };
    }
    return { ok: true, value };
}

/**
 * 以 JSON 往返生成普通对象快照。
 * @param {unknown} value 待快照化的值。
 * @returns {{text: string, bytes: number}} 快照文本与 UTF-8 字节数。
 * @throws {Error} 值不可 JSON 序列化时抛 `invalid-json-value`。
 */
function toJsonSnapshot(value) {
    let text;
    try {
        text = JSON.stringify(value);
    } catch (error) {
        const failure = new Error(`值无法序列化为 JSON：${error?.message || error}`);
        failure.name = 'DesktopVaultError';
        failure.code = 'invalid-json-value';
        throw failure;
    }
    if (typeof text !== 'string') {
        const failure = new Error('值无法序列化为 JSON。');
        failure.name = 'DesktopVaultError';
        failure.code = 'invalid-json-value';
        throw failure;
    }
    return { text, bytes: Buffer.byteLength(text, 'utf8') };
}

module.exports = {
    RECORD_STATUSES,
    ARCHIVE_REASONS,
    isPlainObject,
    isIsoTimestamp,
    validateObjectRef,
    validateNote,
    validateBookRecord,
    validatePointer,
    validateArchiveEntry,
    validateManifest,
    toJsonSnapshot,
};
