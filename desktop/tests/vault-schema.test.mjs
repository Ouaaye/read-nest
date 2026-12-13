/**
 * @module desktop/tests/vault-schema
 * @description 指针/清单/记录结构校验与快照契约；重点覆盖「未知 schema 拒绝」「版本与摘要必须一致」。
 *
 * 运行：`node --test desktop/tests/vault-schema.test.mjs`（真机轮执行，本轮只交付脚本）。
 * 边界：纯内存，不写盘。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const schema = require('../src/main/vault/vault-schema.cjs');
const { validateSnapshotConsistency } = require('../src/main/backup/backup-manifest.cjs');

const SHA = 'c'.repeat(64);
const NOW = '2026-12-09T01:00:00.000Z';

/**
 * @param {Object} [overrides] 覆盖字段。
 * @returns {Object} 合法活动记录。
 */
function record(overrides = {}) {
    return {
        recordId: `bk_st_0123456789abcdef:epub:${SHA}`,
        bookId: 'bk_st_0123456789abcdef',
        title: '潮汐，手记',
        author: '',
        format: 'epub',
        versionId: `${SHA}:epub`,
        source: { sha256: SHA, bytes: 10, format: 'epub' },
        status: 'wish',
        conflictSlot: '潮汐，手记|epub',
        position: null,
        notes: [],
        createdAt: NOW,
        updatedAt: NOW,
        ...overrides,
    };
}

/**
 * @param {Object} [overrides] 覆盖字段。
 * @returns {Object} 合法指针。
 */
function pointer(overrides = {}) {
    return {
        schemaVersion: 1,
        vaultId: 'vlt_0123456789abcdef0123456789abcdef',
        revision: 1,
        manifestSha256: SHA,
        manifestBytes: 100,
        lastOperationId: 'op_0123456789abcdef',
        committedAt: NOW,
        ...overrides,
    };
}

/**
 * @param {Object} [overrides] 覆盖字段。
 * @returns {Object} 合法清单。
 */
function manifest(overrides = {}) {
    return {
        schemaVersion: 1,
        vaultId: 'vlt_0123456789abcdef0123456789abcdef',
        revision: 1,
        parentManifestSha256: null,
        operationId: 'op_0123456789abcdef',
        createdAt: NOW,
        books: [record()],
        archives: [],
        logs: [],
        settings: null,
        dedupe: [],
        sources: [{ sha256: SHA, bytes: 10, format: 'epub' }],
        ...overrides,
    };
}

test('合法指针/清单通过校验', () => {
    assert.equal(schema.validatePointer(pointer()).ok, true);
    assert.equal(schema.validateManifest(manifest()).ok, true);
});

const archivedRecord = record();
const archiveEntry = {
    recordId: archivedRecord.recordId,
    versionId: archivedRecord.versionId,
    reason: 'version-replaced',
    archivedAt: NOW,
    record: { sha256: 'd'.repeat(64), bytes: 100 },
};

test('归档清单接受 version-replaced 和 user-removed，新删除条目以 reason 标识', () => {
    assert.deepEqual(schema.ARCHIVE_REASONS, ['version-replaced', 'user-removed']);
    assert.equal(schema.validateManifest(manifest({ archives: [archiveEntry] })).ok, true);
    const removed = { ...archiveEntry, reason: 'user-removed', removedAt: NOW };
    assert.equal(schema.validateManifest(manifest({ books: [], archives: [removed] })).ok, true);
});

test('归档清单拒绝未知 reason', () => {
    const unknown = { ...archiveEntry, reason: 'unknown' };
    assert.equal(schema.validateManifest(manifest({ archives: [unknown] })).reason, 'manifest-archive-bad-reason');
});

test('历史用户删除以归档 JSON 的 removal=user-removed 或清单的 removedAt 识别，旧 reason 仍通过校验', () => {
    const legacyEntry = { ...archiveEntry, removedAt: NOW };
    const legacyArchive = {
        schemaVersion: 1,
        kind: 'book-archive',
        recordId: legacyEntry.recordId,
        versionId: legacyEntry.versionId,
        reason: legacyEntry.reason,
        archivedAt: NOW,
        removedAt: NOW,
        removal: 'user-removed',
        record: archivedRecord,
        logs: [],
    };
    const snapshot = manifest({ books: [], archives: [legacyEntry] });
    assert.equal(schema.validateManifest(snapshot).ok, true);
    assert.equal(validateSnapshotConsistency(snapshot, () => legacyArchive).ok, true);
});

test('未知 schemaVersion 一律拒绝，不做兼容猜测', () => {
    assert.equal(schema.validatePointer(pointer({ schemaVersion: 2 })).reason, 'unsupported-schema-version');
    assert.equal(schema.validateManifest(manifest({ schemaVersion: 2 })).reason, 'unsupported-schema-version');
});

test('指针 revision 必须 ≥ 1 且为安全整数', () => {
    assert.equal(schema.validatePointer(pointer({ revision: 0 })).ok, false);
    assert.equal(schema.validatePointer(pointer({ revision: 1.5 })).ok, false);
});

test('记录版本 ID 必须与当前摘要和格式一致', () => {
    const bad = record({ versionId: `${'d'.repeat(64)}:epub` });
    assert.equal(schema.validateManifest(manifest({ books: [bad] })).reason, 'manifest-record-version-source-mismatch');
});

test('同格式不同内容不得冒充同一版本', () => {
    const bad = record({ source: { sha256: 'd'.repeat(64), bytes: 10, format: 'epub' } });
    assert.equal(schema.validateManifest(manifest({ books: [bad], sources: [bad.source] })).ok, false);
});

test('时间戳必须是 ISO-8601 UTC 毫秒格式', () => {
    assert.equal(schema.validatePointer(pointer({ committedAt: '2026-12-09 01:00' })).ok, false);
    assert.equal(schema.validatePointer(pointer({ committedAt: '2026-12-09T01:00:00Z' })).ok, false);
});

test('清单书籍记录键不得重复', () => {
    const dup = manifest({ books: [record(), record()] });
    assert.equal(schema.validateManifest(dup).reason, 'manifest-duplicate-record-id');
});

test('笔记必须有 id、版本锚与墓碑位', () => {
    assert.equal(schema.validateNote({ id: 'n1', versionId: `${SHA}:epub`, isDeleted: false }).ok, true);
    assert.equal(schema.validateNote({ id: 'n1', versionId: `${SHA}:epub` }).ok, false);
    assert.equal(schema.validateNote({ id: 'n1', versionId: `${SHA}:epub`, isDeleted: 'no' }).ok, false);
});

test('快照拒绝不可序列化值，并返回 UTF-8 字节数', () => {
    assert.throws(() => schema.toJsonSnapshot(1n), (error) => error.code === 'invalid-json-value');
    assert.deepEqual(schema.toJsonSnapshot({ a: '中' }), { text: '{"a":"中"}', bytes: 11 });
});
