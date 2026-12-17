/**
 * @module desktop/tests/vault/vault-bookshelf-cover
 * @description 书架封面回归：导入只消费渲染侧解析出的内嵌封面字节并写内容寻址对象，
 * 透出带 mimeType 的 coverObject；READ_COVER 只按记录键回读，无封面或读失败降级不影响导入。
 * `.ts` sidecar 探测已按 2026-12-12 User 定案退役，存在也不再读取。
 *
 * 运行：`node --test desktop/tests/vault/vault-bookshelf-cover.test.mjs`
 * 边界：临时金库 + 桩 IPC，不启动 Electron；真实书库只读不触碰。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { loadVaultBooks } from '../../src/renderer/vault-bookshelf.mjs';

const require = createRequire(import.meta.url);
const { createVaultStore } = require('../../src/main/vault/vault-store.cjs');
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');
const { createImportFlow } = require('../../src/main/import/import-flow.cjs');
/**
 * 只桩掉 `electron.dialog` 以加载真实 vault-ipc；不启动 Electron。
 * @returns {Object} vault-ipc 导出。
 */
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

const { VAULT_CHANNELS, projectShelfEntry, registerVaultIpcHandlers } = loadVaultIpc();
const NOW = () => '2026-12-11T00:00:00.000Z';
const COVER_BYTES = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
const ok = (value) => ({ ok: true, value });

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

async function makeHarness(t, { withCover, withSidecar = false }) {
    const root = makeTempDir(t, 'readnest-r016-cover-vault-');
    const appDataRoot = makeTempDir(t, 'readnest-r016-cover-app-');
    const sourceDir = makeTempDir(t, 'readnest-r016-cover-src-');
    const sourcePath = path.join(sourceDir, '潮声.txt');
    fs.writeFileSync(sourcePath, '第一章\n潮声。', 'utf8');
    if (withSidecar) {
        fs.mkdirSync(path.join(sourceDir, '.ts'));
        fs.writeFileSync(path.join(sourceDir, '.ts', '潮声.txt.jpg'), COVER_BYTES);
    }

    // 卷准入属部署真机前置；测试注入 empty 准入，只覆盖导入/提交/读取路径。
    const store = createVaultStore({
        now: NOW,
        inspectCandidate: (root) => ({ ok: true, state: 'empty', root }),
    });
    const bound = store.bind({ root, appDataRoot });
    if (!bound.ok && bound.code === 'layout-rejected-unsupported-volume') {
        t.diagnostic(`bind 被卷准入拒绝：code=${bound.code}`);
        t.skip(`环境无卷准入查询能力（${bound.code}）`);
        return null;
    }
    assert.equal(bound.ok, true);
    await store.runCommand({ type: 'init', operationId: 'op_init', expectedRevision: 0 });

    const registry = createSourceRegistry({ now: NOW });
    const registered = registry.register({ filePath: sourcePath });
    assert.equal(registered.ok, true);
    const flow = createImportFlow({ store, vaultFs: createVaultFs(), sourceRegistry: registry, now: NOW });
    const imported = await flow.startImport({
        sourceToken: registered.value.sourceToken,
        intent: 'open',
        parse: {
            title: '潮声',
            author: '',
            format: 'txt',
            chapters: [{ title: '第一章', href: '0' }],
            cover: withCover ? { mimeType: 'image/jpeg', bytes: Uint8Array.from(COVER_BYTES) } : undefined,
        },
    });
    assert.equal(imported.result, 'imported');
    return { store, appDataRoot, imported };
}

function createIpcHarness(store, appDataRoot) {
    const handlers = new Map();
    const frame = { url: 'app://readnest/index.html' };
    const event = { senderFrame: frame, sender: { id: 7, mainFrame: frame } };
    registerVaultIpcHandlers({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }),
        services: {
            appDataRoot,
            store,
            sourceRegistry: { resolve: () => null, register: () => ({ ok: false }) },
            importFlow: {},
        },
    });
    return (channel, payload) => handlers.get(channel)(event, payload);
}

test('内嵌封面命中：记录与投影含带类型 coverObject，READ_COVER 回读字节一致', async (t) => {
    const harness = await makeHarness(t, { withCover: true });
    if (!harness) return;
    const { store, appDataRoot, imported } = harness;

    const record = store.readRecord(imported.recordId);
    assert.deepEqual(record.coverObject, {
        sha256: sha256Hex(COVER_BYTES),
        bytes: COVER_BYTES.length,
        mimeType: 'image/jpeg',
    });
    const shelfEntry = projectShelfEntry(record);
    assert.deepEqual(shelfEntry.coverObject, record.coverObject);

    const invoke = createIpcHarness(store, appDataRoot);
    const response = await invoke(VAULT_CHANNELS.READ_COVER, {
        recordId: record.recordId,
        versionId: record.versionId,
    });
    assert.equal(response.ok, true);
    assert.equal(response.value.mimeType, 'image/jpeg');
    assert.equal(response.value.totalBytes, COVER_BYTES.length);
    assert.deepEqual(Buffer.from(response.value.base64, 'base64'), COVER_BYTES);

    const originalError = console.error;
    console.error = () => {};
    let rejected;
    try {
        rejected = await invoke(VAULT_CHANNELS.READ_COVER, { filePath: 'C:\\Windows\\win.ini' });
    } finally {
        console.error = originalError;
    }
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'invalid-argument');
    store.close();
});

test('无内嵌封面：记录无 coverObject 字段，投影为 null，导入不红', async (t) => {
    const harness = await makeHarness(t, { withCover: false });
    if (!harness) return;
    const { store, imported } = harness;

    const record = store.readRecord(imported.recordId);
    assert.equal(Object.hasOwn(record, 'coverObject'), false);
    assert.equal(projectShelfEntry(record).coverObject, null);
    store.close();
});

test('.ts sidecar 存在也不再读取：无内嵌封面时记录保持无封面', async (t) => {
    const harness = await makeHarness(t, { withCover: false, withSidecar: true });
    if (!harness) return;
    const { store, imported } = harness;

    const record = store.readRecord(imported.recordId);
    assert.equal(Object.hasOwn(record, 'coverObject'), false);
    assert.equal(projectShelfEntry(record).coverObject, null);
    store.close();
});

// R052 契约随动
test('书架可见节点按投影 coverObject 取封面，单本失败只降级为无封面', async () => {
    const calls = [];
    const vault = {
        shelf: async () => ok({
            status: { revision: 3 },
            books: [
                { recordId: 'rec_a', versionId: 'sha:txt', status: 'imported', coverObject: { sha256: 'a'.repeat(64), bytes: 4 } },
                { recordId: 'rec_b', versionId: 'sha:txt', status: 'imported', coverObject: { sha256: 'b'.repeat(64), bytes: 4 } },
                { recordId: 'rec_c', versionId: 'sha:txt', status: 'imported' },
            ],
        }),
        readCover: async ({ recordId }) => {
            calls.push(recordId);
            if (recordId === 'rec_b') return { ok: false, code: 'source-object-missing', message: '封面对象缺失。' };
            return ok({ base64: COVER_BYTES.toString('base64'), mimeType: 'image/jpeg' });
        },
    };
    const warnings = [];
    const originalWarn = console.warn;
    const originalObserver = globalThis.IntersectionObserver;
    const observed = [];
    let intersect;
    globalThis.IntersectionObserver = class {
        constructor(callback) { intersect = callback; }
        observe(target) { observed.push(target); }
        unobserve() {}
    };
    console.warn = (...args) => warnings.push(args.map(String).join(' '));
    try {
        const shelf = await loadVaultBooks(vault);
        assert.deepEqual(calls, []);
        for (const book of shelf.books) {
            const element = { getClientRects: () => [{}] };
            book.vaultCoverHooks?.(book)?.onVnodeMounted({ el: element });
        }
        assert.equal(observed.length, 2);
        intersect(observed.map(target => ({ target, isIntersecting: true })));
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls.sort(), ['rec_a', 'rec_b']);
        assert.equal(shelf.books[0].coverImage, `data:image/jpeg;base64,${COVER_BYTES.toString('base64')}`);
        assert.equal(shelf.books[1].coverImage, undefined);
        assert.equal(shelf.books[2].coverImage, undefined);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /封面读取失败/);
    } finally {
        console.warn = originalWarn;
        if (originalObserver === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = originalObserver;
    }
});
