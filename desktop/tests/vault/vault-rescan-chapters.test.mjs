/**
 * @module desktop/tests/vault/vault-rescan-chapters
 * @description R018 F2a 回归：0-chapters 老记录可经窄通道重扫目录，只提交章节骨架；
 * 已有目录或非法载荷必须如实拒绝，不得伪装成功。
 *
 * 运行：`node --test desktop/tests/vault/vault-rescan-chapters.test.mjs`
 * 边界：临时金库与合成书源；重扫通道不接受任何路径参数。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { rescanVaultChapters } from '../../src/renderer/vault-bookshelf.mjs';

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
const CHAPTERS = [
    { title: '第一章 世界', href: 'OPS/ch1.xhtml' },
    { title: '第二章 学习的本质', href: 'OPS/ch2.xhtml' },
];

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

async function importZeroChapterBook(store, sourcePath) {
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
            title: '老记录样本', author: '测试', format: 'epub', chapters: [],
            // R050 夹具随动：目录重扫仍用原合成书源，导入时注入净化桩字节和原书摘要。
            readerFile: Buffer.from('R050 rescan fixture reader copy'),
            sourceSha256: sha256Hex(fs.readFileSync(sourcePath)),
        },
    });
    assert.equal(imported.result, 'imported');
    return { registry, flow, imported };
}

test('0-chapters 老记录重扫目录：chapters 补全、revision 递增、失败如实回显', async (t) => {
    const root = makeTempDir(t, 'readnest-r018-rescan-vault-');
    const appDataRoot = makeTempDir(t, 'readnest-r018-rescan-app-');
    const sourceDir = makeTempDir(t, 'readnest-r018-rescan-src-');
    const sourcePath = path.join(sourceDir, 'r018-rescan.epub');
    fs.writeFileSync(sourcePath, Buffer.from('R018 zero chapter epub bytes', 'utf8'));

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

    const { registry, flow, imported } = await importZeroChapterBook(store, sourcePath);
    const recordId = imported.recordId;
    const versionId = imported.versionId;
    assert.equal(store.readRecord(recordId).chapters, undefined, '夹具必须保持无 chapters 字段');

    const ipc = createIpcHarness();
    ipc.register({ store, sourceRegistry: registry, importFlow: flow, coalescer: {}, appDataRoot });

    const revisionBefore = store.currentRevision();
    const rescanned = await ipc.invoke(VAULT_CHANNELS.RESCAN_CHAPTERS, {
        recordId,
        expectedVersionId: versionId,
        chapters: CHAPTERS,
        operationId: 'op_rescan',
    });
    assert.equal(rescanned.ok, true, rescanned.message);
    assert.equal(rescanned.value.revision, revisionBefore + 1, '重扫必须提交一个新 revision');

    const record = store.readRecord(recordId);
    assert.deepEqual(record.chapters, CHAPTERS, '章节骨架必须写回活动记录');
    assert.equal(record.versionId, versionId, '源摘要与格式未变时版本 ID 必须保持不变');
    const manifest = store.readManifest();
    assert.equal(manifest.archives.length, 1, '旧 0-chapters 快照必须进入归档');
    const archivePath = path.join(root, 'objects', 'json', `${manifest.archives[0].record.sha256}.json`);
    const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8'));
    assert.equal(archived.record.chapters, undefined, '归档必须保留重扫前的原记录');

    const revisionAfter = store.currentRevision();
    const rejected = await ipc.invoke(VAULT_CHANNELS.RESCAN_CHAPTERS, {
        recordId,
        expectedVersionId: versionId,
        chapters: CHAPTERS,
        operationId: 'op_rescan_again',
    });
    assert.equal(rejected.ok, false, '已有目录的记录必须拒绝重复重扫');
    assert.equal(rejected.code, 'invalid-argument');
    assert.match(rejected.message, /已有目录/u);
    assert.equal(store.currentRevision(), revisionAfter, '拒绝路径不得改动 revision');
    assert.deepEqual(store.readRecord(recordId).chapters, CHAPTERS);

    const invalid = await ipc.invoke(VAULT_CHANNELS.RESCAN_CHAPTERS, {
        recordId,
        expectedVersionId: versionId,
        chapters: [],
        operationId: 'op_rescan_invalid',
    });
    assert.equal(invalid.ok, false, '空章节列表必须拒绝');
    assert.match(invalid.message, /缺少章节/u);

    await assert.rejects(
        () => rescanVaultChapters({
            rescanChapters: async () => ({ ok: false, code: 'parse-failed', message: '源对象损坏，无法重扫' }),
        }, { recordId, versionId, chapters: CHAPTERS }),
        /源对象损坏/u,
        '渲染侧必须把 Main 失败原样抛出，不得伪装成功',
    );
});
