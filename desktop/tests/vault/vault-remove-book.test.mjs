/**
 * @module desktop/tests/vault/vault-remove-book
 * @description R018 F1 回归：REMOVE_BOOK 必须从活动书架摘除记录、把完整记录与日志写入归档对象、
 * 保留源对象、revision 递增，并在重启回读后仍不出现。
 *
 * 运行：`node --test desktop/tests/vault/vault-remove-book.test.mjs`
 * 边界：只使用临时金库与合成书源，不启动 Electron；真实金库只读。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createVaultStore } = require('../../src/main/vault/vault-store.cjs');
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');
const { createImportFlow } = require('../../src/main/import/import-flow.cjs');

/** 只桩掉 `electron.dialog` 以加载真实 vault-ipc；不启动 Electron。 */
function loadVaultIpc() {
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') return { dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } };
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require('../../src/main/vault/vault-ipc.cjs');
    } finally {
        Module._load = originalLoad;
    }
}

const { VAULT_CHANNELS, registerVaultIpcHandlers } = loadVaultIpc();
const NOW = () => '2026-12-12T00:00:00.000Z';

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function createIpcHarness() {
    const handlers = new Map();
    const frame = { url: 'app://readnest/index.html' };
    const webContents = { id: 7, mainFrame: frame };
    const window = { isDestroyed: () => false, webContents };
    const event = { sender: { id: 7, mainFrame: frame }, senderFrame: frame };
    return {
        register(services) {
            registerVaultIpcHandlers({
                ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
                getMainWindow: () => window,
                services,
            });
        },
        invoke(channel, payload) {
            const handler = handlers.get(channel);
            assert.equal(typeof handler, 'function', `通道未注册：${channel}`);
            return handler(event, payload);
        },
    };
}

async function importSample(store, sourcePath) {
    const registry = createSourceRegistry({ now: NOW });
    const registered = registry.register({ filePath: sourcePath });
    assert.equal(registered.ok, true, registered.message);
    const flow = createImportFlow({
        store,
        vaultFs: createVaultFs(),
        sourceRegistry: registry,
        now: NOW,
    });
    const imported = await flow.startImport({
        sourceToken: registered.value.sourceToken,
        intent: 'open',
        parse: {
            title: '移除回归样本',
            author: '测试',
            format: 'epub',
            chapters: [{ title: '第一章', href: 'OPS/ch1.xhtml' }],
            // R050 夹具随动：保留原合成书源供归档核验，解析桩另给净化字节并绑定原书。
            readerFile: Buffer.from('R050 remove fixture reader copy'),
            sourceSha256: sha256Hex(fs.readFileSync(sourcePath)),
        },
    });
    assert.equal(imported.result, 'imported');
    return { registry, flow, imported };
}

test('REMOVE_BOOK 归档完整记录、保留源对象，重启后不再回弹', async (t) => {
    const root = makeTempDir(t, 'readnest-r018-vault-');
    const appDataRoot = makeTempDir(t, 'readnest-r018-app-');
    const sourceDir = makeTempDir(t, 'readnest-r018-src-');
    const sourcePath = path.join(sourceDir, 'r018-remove.epub');
    fs.writeFileSync(sourcePath, Buffer.from('R018 synthetic epub bytes', 'utf8'));

    const inspectCandidate = (candidate) => ({
        ok: true,
        state: fs.existsSync(path.join(candidate, 'vault.json')) ? 'existing' : 'empty',
        root: candidate,
    });
    const store = createVaultStore({ now: NOW, inspectCandidate });
    const bound = store.bind({ root, appDataRoot });
    if (!bound.ok && bound.code === 'layout-rejected-unsupported-volume') {
        t.diagnostic(`bind 被卷准入拒绝：code=${bound.code}`);
        t.skip(`环境无卷准入查询能力（${bound.code}）`);
        return;
    }
    assert.equal(bound.ok, true, bound.message);
    await store.runCommand({ type: 'init', operationId: 'op_init', expectedRevision: 0 });

    const { registry, flow, imported } = await importSample(store, sourcePath);
    const recordId = imported.recordId;
    const versionId = imported.versionId;
    const opened = await flow.reportOpenOutcome({ recordId, versionId, opened: true });
    assert.equal(opened.result, 'opened');

    await store.runCommand({
        type: 'saveProgress',
        operationId: 'op_progress',
        expectedRevision: store.currentRevision(),
        payload: { updates: [{ recordId, versionId, position: { percent: 0.42, cfi: 'epubcfi(/6/4!/4)' } }] },
    });
    await store.runCommand({
        type: 'writeNote',
        operationId: 'op_note',
        expectedRevision: store.currentRevision(),
        payload: {
            recordId,
            versionId,
            note: { id: 'note-1', versionId, quote: '被移除书里的划线', comment: '保留到归档', createdAt: NOW() },
        },
    });
    await store.runCommand({
        type: 'appendLog',
        operationId: 'op_log',
        expectedRevision: store.currentRevision(),
        payload: { recordId, versionId, entries: [{ startedAt: NOW(), seconds: 120 }] },
    });

    const ipc = createIpcHarness();
    ipc.register({ store, sourceRegistry: registry, importFlow: flow, coalescer: {}, appDataRoot });

    const revisionBefore = store.currentRevision();
    const removed = await ipc.invoke(VAULT_CHANNELS.REMOVE_BOOK, {
        recordId,
        expectedVersionId: versionId,
        operationId: 'op_remove',
    });
    assert.equal(removed.ok, true, removed.message);
    assert.equal(removed.value.revision, revisionBefore + 1, '移除必须提交一个新 revision');
    assert.equal(removed.value.result.removed, true);

    const manifest = store.readManifest();
    assert.equal(manifest.books.length, 0, '活动书架必须不再包含被移除记录');
    assert.equal(manifest.archives.length, 1, '必须新增一条归档引用');
    const archive = manifest.archives[0];
    assert.equal(archive.recordId, recordId);
    assert.equal(archive.versionId, versionId);
    assert.match(archive.archivedAt, /^\d{4}-\d{2}-\d{2}T/u);
    assert.equal(typeof archive.record?.sha256, 'string');
    assert.ok(archive.record.bytes > 0);

    const archivePath = path.join(root, 'objects', 'json', `${archive.record.sha256}.json`);
    assert.equal(fs.existsSync(archivePath), true, '归档 JSON 对象必须落盘');
    const archiveDoc = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal(archiveDoc.kind, 'book-archive');
    assert.equal(archive.reason, 'user-removed');
    assert.equal(archiveDoc.reason, archive.reason);
    assert.equal(Object.hasOwn(archive, 'removal'), false);
    assert.equal(Object.hasOwn(archiveDoc, 'removal'), false);
    assert.equal(archive.removedAt, NOW());
    assert.equal(archiveDoc.removedAt, archive.removedAt);
    assert.equal(archiveDoc.record.recordId, recordId);
    assert.equal(archiveDoc.record.notes.length, 1, '笔记必须随记录进入归档');
    assert.equal(archiveDoc.record.notes[0].quote, '被移除书里的划线');
    assert.equal(archiveDoc.record.position.percent, 0.42, '进度必须随记录进入归档');
    assert.equal(archiveDoc.logs.length, 1, '阅读日志必须随记录进入归档');

    const sourceObject = path.join(
        root,
        'objects',
        'source',
        `${archiveDoc.record.source.sha256}.${archiveDoc.record.source.format}`,
    );
    assert.equal(fs.existsSync(sourceObject), true, '源对象不得物理删除');
    assert.equal(
        manifest.sources.some((ref) => ref.sha256 === archiveDoc.record.source.sha256),
        true,
        '归档记录仍须登记源引用',
    );

    const shelf = await ipc.invoke(VAULT_CHANNELS.SHELF);
    assert.equal(shelf.ok, true, shelf.message);
    assert.equal(shelf.value.books.length, 0, '书架投影必须即时反映移除结果');

    store.close();
    const reopened = createVaultStore({ now: NOW, inspectCandidate });
    const rebound = reopened.bind({ root, appDataRoot });
    assert.equal(rebound.ok, true, rebound.message);
    assert.equal(reopened.status().state, 'ready');
    const reloaded = reopened.readManifest();
    assert.equal(reloaded.books.length, 0, '重启回读后不得回弹');
    assert.equal(reloaded.archives.length, 1);
    assert.throws(() => reopened.readRecord(recordId), /活动书架中没有该记录|record-not-found/u);
    reopened.close();
});
