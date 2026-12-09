/**
 * @module desktop/tests/export/export-flow.test
 * @description 单书导出流程静态验收：只导出当前书、版本绑定、无可导出内容、同名三分支、计划失效、阅读伙伴未配置仍可导出。
 *
 * 运行：`node --test desktop/tests/export/export-flow.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：金库用纯内存桩，导出目录用系统临时目录仿真；不写真实金库、不写真实 07-Highlights。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createExportFlow } = require('../../src/main/export/export-flow.cjs');
const { createExportDestinations } = require('../../src/main/export/export-destination.cjs');
const { createExportWriter } = require('../../src/main/export/export-writer.cjs');
const model = require('../../src/main/notes/note-model.cjs');

const SOURCE_SHA = 'a'.repeat(64);
const RECORD_ID = `bk_st_0123456789abcdef:epub:${SOURCE_SHA}`;
const VERSION_ID = `${SOURCE_SHA}:epub`;
const NOW = () => new Date('2026-12-08T09:00:00+08:00');

/**
 * @param {Object} overrides 覆盖字段。
 * @returns {Object} 记录桩。
 */
function record(overrides = {}) {
    return {
        recordId: RECORD_ID,
        bookId: 'bk_st_0123456789abcdef',
        title: '潮汐,手记',
        author: '',
        format: 'epub',
        versionId: VERSION_ID,
        status: 'active',
        source: { sha256: SOURCE_SHA, bytes: 10, format: 'epub' },
        notes: [],
        ...overrides,
    };
}

/**
 * @param {Object} theRecord 要返回的记录。
 * @returns {Object} 金库桩。
 */
function storeStub(theRecord) {
    let revision = 7;
    return {
        readRecord: () => theRecord,
        currentRevision: () => revision,
        bump: () => { revision += 1; },
    };
}

/**
 * @param {string} chapter 章节。
 * @param {string} quote 原文。
 * @param {Object} [extra] 额外字段。
 * @returns {Object} 金库笔记记录。
 */
function vaultNote(chapter, quote, extra = {}) {
    const built = model.createNote(
        { anchor: { engine: 'epub', chapterIndex: 0 }, chapter, quote, ...extra },
        { noteId: extra.noteId || 'nt_0001', recordId: RECORD_ID, versionId: VERSION_ID, sourceSha256: SOURCE_SHA, now: NOW },
    );
    assert.equal(built.ok, true);
    return model.toVaultNote(built.value);
}

/**
 * @returns {string} 临时导出目录。
 */
function makeDirectory() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-flow-'));
}

/**
 * @param {Object} store 金库桩。
 * @returns {{flow: Object, destinations: Object}} 流程与令牌表。
 */
function build(store) {
    const destinations = createExportDestinations();
    const flow = createExportFlow({ store, destinations, writer: createExportWriter(), now: NOW });
    return { flow, destinations };
}

test('普通导出：无阅读伙伴目的地也能生成预览并写盘', async () => {
    const store = storeStub(record({ notes: [vaultNote('第一章', '海面渐亮。')] }));
    const { flow, destinations } = build(store);
    const directory = makeDirectory();
    const token = destinations.register({ target: directory, kind: 'user' });
    const plan = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    assert.equal(plan.outcome, 'ready');
    assert.equal(plan.fileName, '潮汐、手记_原始划线笔记.md');
    assert.equal(plan.conflict, false);
    // 计划视图不得携带绝对路径或正文。
    assert.equal(Object.prototype.hasOwnProperty.call(plan, 'directory'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(plan, 'text'), false);
    const result = await flow.confirmExport({ planId: plan.planId, decision: 'save-as' });
    assert.equal(result.outcome, 'renamed');
    assert.equal(fs.existsSync(path.join(directory, result.fileName)), true);
    assert.equal(Object.prototype.hasOwnProperty.call(result, 'path'), false);
});

test('版本不符拒绝导出', () => {
    const store = storeStub(record({ notes: [vaultNote('第一章', '一句')] }));
    const { flow, destinations } = build(store);
    const token = destinations.register({ target: makeDirectory(), kind: 'user' });
    assert.throws(
        () => flow.prepareExport({ recordId: RECORD_ID, versionId: `${'b'.repeat(64)}:epub`, destinationToken: token }),
        { code: 'version-mismatch' },
    );
});

test('未进入阅读工作流的记录拒绝导出', () => {
    const store = storeStub(record({ status: 'imported', notes: [vaultNote('第一章', '一句')] }));
    const { flow, destinations } = build(store);
    const token = destinations.register({ target: makeDirectory(), kind: 'user' });
    assert.throws(
        () => flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token }),
        { code: 'status-not-active' },
    );
});

test('无可导出内容提示而不生成空文件', () => {
    const store = storeStub(record({ notes: [] }));
    const { flow, destinations } = build(store);
    const token = destinations.register({ target: makeDirectory(), kind: 'user' });
    const plan = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    assert.equal(plan.outcome, 'no-exportable-notes');
});

test('书名不合规要求用户给合规短名', () => {
    const store = storeStub(record({ title: '我的_书', notes: [vaultNote('第一章', '一句')] }));
    const { flow, destinations } = build(store);
    const token = destinations.register({ target: makeDirectory(), kind: 'user' });
    const plan = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    assert.equal(plan.outcome, 'needs-short-name');
    assert.deepEqual(plan.problems, ['underscore-separator']);
    const withShortName = flow.prepareExport({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        destinationToken: token,
        shortName: '合规短名',
    });
    assert.equal(withShortName.fileName, '合规短名_原始划线笔记.md');
});

test('同名三分支：cancel 不写；overwrite 覆盖；save-as 另存', async () => {
    const store = storeStub(record({ notes: [vaultNote('第一章', '一句')] }));
    const { flow, destinations } = build(store);
    const directory = makeDirectory();
    const token = destinations.register({ target: directory, kind: 'user' });

    const first = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    assert.equal((await flow.confirmExport({ planId: first.planId, decision: 'cancel' })).outcome, 'canceled');
    assert.equal(fs.readdirSync(directory).length, 0);

    const second = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    assert.equal((await flow.confirmExport({ planId: second.planId, decision: 'overwrite' })).outcome, 'written');

    const third = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    assert.equal(third.conflict, true);
    const overwritten = await flow.confirmExport({ planId: third.planId, decision: 'overwrite' });
    assert.equal(overwritten.outcome, 'written');

    const fourth = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    const savedAs = await flow.confirmExport({ planId: fourth.planId, decision: 'save-as' });
    assert.equal(savedAs.outcome, 'renamed');
    assert.equal(savedAs.fileName, '潮汐、手记 (2)_原始划线笔记.md');
    assert.equal(fs.existsSync(path.join(directory, savedAs.fileName)), true);
});

test('计划生成后金库 revision 变化即拒绝', async () => {
    const store = storeStub(record({ notes: [vaultNote('第一章', '一句')] }));
    const { flow, destinations } = build(store);
    const token = destinations.register({ target: makeDirectory(), kind: 'user' });
    const plan = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    store.bump();
    await assert.rejects(flow.confirmExport({ planId: plan.planId, decision: 'overwrite' }), { code: 'revision-conflict' });
});

test('导出只读源笔记：导出后记录里的笔记字节不变', async () => {
    const notes = [vaultNote('第一章', '一句', { comment: '一个想法' })];
    const snapshot = JSON.stringify(notes);
    const store = storeStub(record({ notes }));
    const { flow, destinations } = build(store);
    const token = destinations.register({ target: makeDirectory(), kind: 'user' });
    const plan = flow.prepareExport({ recordId: RECORD_ID, versionId: VERSION_ID, destinationToken: token });
    await flow.confirmExport({ planId: plan.planId, decision: 'save-as' });
    assert.equal(JSON.stringify(store.readRecord().notes), snapshot);
});
