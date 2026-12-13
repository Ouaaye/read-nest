/**
 * @module desktop/main/backup/backup-manifest
 * @description `backup.json` 契约：格式标记、版本、产生时间、源金库标识/revision、快照摘要与逐项路径/字节/摘要；
 * 以及由备份清单派生「可恢复内容」时的结构自洽性核验。
 *
 * 输入：`buildBackupManifest({ manifest, manifestData, sourceVaultId, sourceRevision, createdAt })`、
 * `validateBackupManifest(value)`、`validateSnapshotConsistency(manifest, objects)`。
 * 输出：契约对象与 `{ ok: true, value } | { ok: false, reason }`。
 * 副作用：无；本模块不读写磁盘。
 * 边界：备份清单**派生时去掉去重回执**（`dedupe` 置空），只登记清单、JSON 对象、阅读副本和活动书封面；
 * 机器绑定、凭据、导出目录、暂存与恢复区文件不在闭包内，故不可能被登记；未知版本一律拒绝，不做兼容猜测。
 */

'use strict';

const { sha256Hex } = require('../vault/vault-fs.cjs');
const { isSha256Hex, VAULT_SCHEMA_VERSION } = require('../vault/vault-paths.cjs');
const { isPlainObject, isIsoTimestamp, validateManifest, validateBookRecord } = require('../vault/vault-schema.cjs');
const { collectClosure, toPosixPath, classifyClosedPath } = require('../vault/vault-closure.cjs');

/** 备份格式标记（技术方案 §4）。 */
const BACKUP_FORMAT = 'readnest-backup';

/** 备份契约版本；未知版本拒绝恢复。 */
const BACKUP_VERSION = 2;
const LEGACY_BACKUP_VERSION = 1;

/**
 * 把金库清单派生为备份清单：去掉机器性去重回执引用，其余字段原样保留。
 * @param {Object} manifest 已通过结构校验的金库清单。
 * @returns {Object} 备份用清单深拷贝。
 */
function deriveBackupManifest(manifest) {
    const copy = JSON.parse(JSON.stringify(manifest));
    // §4：备份清单派生时去除机器性回执引用。去重回执只服务本机导入去重，不属于阅读数据。
    copy.dedupe = [];
    return copy;
}

/**
 * 生成 `backup.json` 契约对象。
 * @param {{manifest: Object, manifestData: Buffer, sourceVaultId: string, sourceRevision: number, createdAt: string}} options 输入。
 * @returns {Object} 契约对象（entries 与 totals 由调用方在复制完成后补入）。
 */
function buildBackupHeader({ manifest, manifestData, sourceVaultId, sourceRevision, createdAt }) {
    const derived = deriveBackupManifest(manifest);
    const manifestSha256 = sha256Hex(manifestData);
    const { entries } = collectClosure(derived, { manifestSha256 });
    return {
        format: BACKUP_FORMAT,
        backupVersion: BACKUP_VERSION,
        createdAt,
        source: {
            vaultId: sourceVaultId,
            revision: sourceRevision,
            manifestSha256: manifestSha256,
        },
        snapshot: {
            manifestSha256,
            manifestBytes: manifestData.length,
            schemaVersion: VAULT_SCHEMA_VERSION,
            books: derived.books.length,
            archives: derived.archives.length,
            logs: derived.logs.length,
            sources: derived.sources.length,
        },
        entries: entries.map((entry) => ({
            path: toPosixPath(entry.segments),
            bytes: entry.kind === 'manifest' ? manifestData.length : entry.bytes,
            sha256: entry.sha256,
        })),
        excluded: {
            machineReceipts: manifest.dedupe.length,
            staging: true,
            recovery: true,
            credentials: true,
            exportDirectories: true,
        },
        totals: { files: 0, bytes: 0 },
    };
}

/**
 * 用实际落盘结果补齐 totals；entries 顺序保持稳定。
 * @param {Object} header 契约对象。
 * @returns {Object} 补入 totals 的契约对象。
 */
function finalizeBackupHeader(header) {
    const files = header.entries.length;
    const bytes = header.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    return { ...header, totals: { files, bytes } };
}

/**
 * 校验 `backup.json` 的字段与路径封闭性（不做哈希比对）。
 * @param {unknown} value 已解析的 `backup.json`。
 * @returns {{ok: true, value: Object}|{ok: false, code: string, reason: string}} 校验结果。
 */
function validateBackupManifest(value) {
    if (!isPlainObject(value)) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-not-object' };
    if (value.format !== BACKUP_FORMAT) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-format' };
    if (value.backupVersion !== BACKUP_VERSION && value.backupVersion !== LEGACY_BACKUP_VERSION) {
        return { ok: false, code: 'backup-version-unsupported', reason: 'backup-version-unsupported' };
    }
    if (!isIsoTimestamp(value.createdAt)) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-created-at' };
    if (!isPlainObject(value.source)) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-source' };
    if (typeof value.source.vaultId !== 'string' || !value.source.vaultId) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-source-vault-id' };
    }
    if (!Number.isSafeInteger(value.source.revision) || value.source.revision < 1) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-source-revision' };
    }
    if (!isSha256Hex(value.source.manifestSha256)) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-source-manifest-sha256' };
    }
    if (!isPlainObject(value.snapshot)) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-snapshot' };
    if (!isSha256Hex(value.snapshot.manifestSha256)) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-snapshot-sha256' };
    }
    if (!Number.isSafeInteger(value.snapshot.manifestBytes) || value.snapshot.manifestBytes < 0) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-snapshot-bytes' };
    }
    if (value.snapshot.schemaVersion !== VAULT_SCHEMA_VERSION) {
        return { ok: false, code: 'backup-version-unsupported', reason: 'backup-schema-version-unsupported' };
    }
    if (!Array.isArray(value.entries) || value.entries.length === 0) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-bad-entries' };
    }

    const seen = new Set();
    for (const entry of value.entries) {
        if (!isPlainObject(entry)) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-entry-not-object' };
        const classified = classifyClosedPath(entry.path);
        if (!classified.ok) {
            return { ok: false, code: 'backup-path-invalid', reason: `backup-entry-${classified.reason}` };
        }
        if (!isSha256Hex(entry.sha256)) return { ok: false, code: 'backup-package-corrupt', reason: 'backup-entry-bad-sha256' };
        if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
            return { ok: false, code: 'backup-package-corrupt', reason: 'backup-entry-bad-bytes' };
        }
        if (seen.has(entry.path)) return { ok: false, code: 'backup-duplicate-entry', reason: 'backup-entry-duplicate' };
        seen.add(entry.path);
    }
    if (!seen.has(toPosixPath(['snapshots', `${value.snapshot.manifestSha256}.json`]))) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-manifest-entry-missing' };
    }
    if (!isPlainObject(value.totals)
        || value.totals.files !== value.entries.length
        || value.totals.bytes !== value.entries.reduce((sum, entry) => sum + entry.bytes, 0)) {
        return { ok: false, code: 'backup-package-corrupt', reason: 'backup-totals-mismatch' };
    }
    return { ok: true, value };
}

/**
 * 核验闭包集合与清单完全一致：不缺项（缺文件）、不多项（无引用对象）。
 * @param {Object} manifest 已通过结构校验的清单。
 * @param {string} manifestSha256 清单摘要。
 * @param {Array<Object>} entries 契约中的条目。
 * @param {number} [backupVersion] 已校验的包版本，v1 允许未登记的封面。
 * @returns {{ok: true, missingLegacyCovers: string[]}|{ok: false, code: string, reason: string, detail?: Object}} 结果。
 */
function assertClosureMatchesManifest(manifest, manifestSha256, entries, backupVersion = BACKUP_VERSION) {
    const { entries: expected, issues } = collectClosure(manifest, { manifestSha256 });
    if (issues.length > 0) {
        return { ok: false, code: 'backup-closure-incomplete', reason: 'closure-inconsistent', detail: { issues } };
    }
    const actual = new Map(entries.map((entry) => [entry.path, entry]));
    const expectedByPath = new Map(expected.map((entry) => [toPosixPath(entry.segments), entry]));
    const missing = [];
    const missingLegacyCovers = [];
    for (const [relativePath, entry] of expectedByPath) {
        const listed = actual.get(relativePath);
        if (!listed) {
            if (entry.kind === 'cover' && backupVersion === LEGACY_BACKUP_VERSION) missingLegacyCovers.push(relativePath);
            else missing.push(relativePath);
        } else if (entry.kind === 'cover' && (listed.sha256 !== entry.sha256 || listed.bytes !== entry.bytes)) {
            return { ok: false, code: 'backup-verify-failed', reason: 'closure-cover-ref-mismatch', detail: { path: relativePath } };
        }
    }
    const extra = [...actual.keys()].filter((relativePath) => !expectedByPath.has(relativePath));
    if (missing.length > 0) {
        return { ok: false, code: 'backup-closure-incomplete', reason: 'closure-missing-entries', detail: { missing } };
    }
    if (extra.length > 0) {
        return { ok: false, code: 'backup-closure-incomplete', reason: 'closure-unreferenced-entries', detail: { extra } };
    }
    return { ok: true, missingLegacyCovers };
}

/**
 * 校验清单内「活动记录笔记 / 归档版本 / 日志归属」的一致性（恢复前必查）。
 * @param {Object} manifest 已通过结构校验的清单。
 * @param {(ref: {sha256: string}) => Object} readJsonObject 读取 JSON 对象的回调。
 * @returns {{ok: true}|{ok: false, code: string, reason: string, detail?: Object}} 结果。
 */
function validateSnapshotConsistency(manifest, readJsonObject) {
    for (const record of manifest.books) {
        for (const note of record.notes) {
            if (note.versionId !== record.versionId) {
                return {
                    ok: false,
                    code: 'backup-package-corrupt',
                    reason: 'record-note-version-mismatch',
                    detail: { recordId: record.recordId, noteId: note.id },
                };
            }
        }
    }
    for (const entry of manifest.archives) {
        let archived;
        try {
            archived = readJsonObject(entry.record);
        } catch (error) {
            return {
                ok: false,
                code: 'backup-closure-incomplete',
                reason: 'archive-object-unreadable',
                detail: { sha256: entry.record.sha256, message: error?.message },
            };
        }
        if (archived.kind !== 'book-archive' || archived.recordId !== entry.recordId || archived.versionId !== entry.versionId) {
            return {
                ok: false,
                code: 'backup-package-corrupt',
                reason: 'archive-version-mismatch',
                detail: { recordId: entry.recordId, versionId: entry.versionId },
            };
        }
        const checked = validateBookRecord(archived.record);
        if (!checked.ok) {
            return { ok: false, code: 'backup-package-corrupt', reason: `archive-${checked.reason}` };
        }
    }
    const activeVersions = new Set(manifest.books.map((record) => record.versionId));
    const archivedVersions = new Set(manifest.archives.map((entry) => entry.versionId));
    for (const ref of manifest.logs) {
        const segment = readJsonObject(ref);
        if (segment.kind !== 'reading-log-segment' || !Array.isArray(segment.entries)) {
            return { ok: false, code: 'backup-package-corrupt', reason: 'log-segment-invalid', detail: { sha256: ref.sha256 } };
        }
        for (const log of segment.entries) {
            if (typeof log.recordId !== 'string' || typeof log.versionId !== 'string') {
                return { ok: false, code: 'backup-package-corrupt', reason: 'log-entry-invalid' };
            }
            if (!activeVersions.has(log.versionId) && !archivedVersions.has(log.versionId)) {
                return {
                    ok: false,
                    code: 'backup-package-corrupt',
                    reason: 'log-entry-orphan',
                    detail: { recordId: log.recordId, versionId: log.versionId },
                };
            }
        }
    }
    return { ok: true };
}

module.exports = {
    BACKUP_FORMAT,
    BACKUP_VERSION,
    deriveBackupManifest,
    buildBackupHeader,
    finalizeBackupHeader,
    validateBackupManifest,
    assertClosureMatchesManifest,
    validateSnapshotConsistency,
};
