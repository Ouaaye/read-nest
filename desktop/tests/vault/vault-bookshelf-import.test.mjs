/**
 * @module desktop/tests/vault/vault-bookshelf-import
 * @description 书架导入桥回归。以 IPC 桩和临时书源覆盖真实处理器，无需启动 Electron 或绑定金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { importVaultBook } from '../../src/renderer/vault-bookshelf.mjs';
import { createBookshelfActions } from '../../../js/ui/bookshelf-actions.js';
import { deepToRaw } from '../../../js/utils/raw.js';

const require = createRequire(import.meta.url);
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');

/** 只桩掉 `electron.dialog` 以加载真实 vault-ipc；不启动 Electron（同 vault-remove-book 先例）。 */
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

const { VAULT_CHANNELS: channels, registerVaultIpcHandlers } = loadVaultIpc();
const SOURCE_CONTENT = '第一章\n潮声。';
const SOURCE_BYTES = Buffer.from(SOURCE_CONTENT);
const SOURCE_SHA256 = 'a'.repeat(64);
const RECORD = {
    recordId: 'rec_test', bookId: 'bk_st_0123456789abcdef', versionId: `${SOURCE_SHA256}:txt`,
    title: '潮声', format: 'txt', status: 'imported',
};
const ok = (value) => ({ ok: true, value });

function makeHarness(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-r014-'));
    const filePath = path.join(dir, '潮声.txt');
    fs.writeFileSync(filePath, SOURCE_BYTES);
    t.after(() => {
        fs.unlinkSync(filePath);
        fs.rmdirSync(dir);
    });

    const registry = createSourceRegistry();
    const selection = registry.register({ filePath });
    assert.equal(selection.ok, true);
    const { sourceToken } = selection.value;
    const frame = { url: 'app://readnest/index.html' };
    const event = { senderFrame: frame, sender: { id: 7, mainFrame: frame } };
    const handlers = new Map();
    let revision = 1;
    const books = [];
    const calls = [];
    const sha256 = SOURCE_SHA256;
    registerVaultIpcHandlers({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }),
        services: {
            appDataRoot: dir,
            sourceRegistry: registry,
            store: {
                status: () => ({ state: 'ready', revision }),
                readManifest: () => ({ books }),
                readSourceRange: ({ recordId, versionId, offset, length }) => {
                    assert.deepEqual({ recordId, versionId, offset, length }, {
                        recordId: RECORD.recordId, versionId: RECORD.versionId, offset: 1, length: 3,
                    });
                    return { bytes: SOURCE_BYTES.subarray(1, 4), offset, length, totalBytes: SOURCE_BYTES.length, sha256, format: 'txt' };
                },
            },
            importFlow: {
                startImport: ({ sourceToken: token, intent, parse }) => {
                    assert.equal(token, sourceToken);
                    assert.equal(intent, 'open');
                    assert.deepEqual(parse, { title: RECORD.title, author: '', format: 'txt', chapters: [{ content: SOURCE_CONTENT }] });
                    books.push(RECORD);
                    revision += 1;
                    return { result: 'imported', recordId: RECORD.recordId, versionId: RECORD.versionId, revision };
                },
            },
        },
    });
    const invoke = (channel, payload) => {
        calls.push(channel);
        return handlers.get(channel)(event, payload);
    };
    const vault = {
        selectSource: async () => {
            calls.push(channels.SELECT_SOURCE);
            return ok({ canceled: false, ...selection });
        },
        readSource: (request) => invoke(channels.READ_SOURCE, request),
        import: (request) => invoke(channels.IMPORT, request),
        shelf: () => invoke(channels.SHELF),
    };
    const parseBookFile = async (file) => {
        assert.equal(file.name, '潮声.txt');
        const content = await file.text();
        assert.equal(content, SOURCE_CONTENT);
        return { title: RECORD.title, author: '', format: 'txt', chapters: [{ content }] };
    };
    return { vault, registry, sourceToken, calls, parseBookFile, sha256, dir, filePath };
}

test('待导入书源沿用读源信封，拒绝未登记、失效和混用令牌，原路径仍委托 store', async (t) => {
    const { vault, registry, sourceToken, sha256, dir, filePath } = makeHarness(t);
    assert.deepEqual(await vault.readSource({ sourceToken }), ok({
        offset: 0, length: SOURCE_BYTES.length, totalBytes: SOURCE_BYTES.length, sha256: null,
        format: 'txt', base64: SOURCE_BYTES.toString('base64'),
    }));
    assert.equal((await vault.readSource({ sourceToken: 'unregistered', filePath })).code, 'source-not-found');
    assert.equal((await vault.readSource({ sourceToken: null })).code, 'source-not-found');
    assert.equal((await vault.readSource({ sourceToken, recordId: RECORD.recordId })).code, 'invalid-argument');
    assert.equal((await vault.readSource({ sourceToken, offset: 1, length: SOURCE_BYTES.length })).code, 'read-range-invalid');
    fs.truncateSync(filePath, 0);
    assert.equal((await vault.readSource({ sourceToken })).code, 'source-not-found');
    registry.forget(sourceToken);
    assert.equal((await vault.readSource({ sourceToken })).code, 'source-not-found');
    assert.deepEqual(fs.readdirSync(dir), ['潮声.txt']);
    assert.deepEqual(await vault.readSource({ recordId: RECORD.recordId, versionId: RECORD.versionId, offset: 1, length: 3 }), ok({
        offset: 1, length: 3, totalBytes: SOURCE_BYTES.length, sha256, format: 'txt',
        base64: SOURCE_BYTES.subarray(1, 4).toString('base64'),
    }));
});

test('普通导入以真实字节调用解析，随后从桥回读记录与递增的 revision', async (t) => {
    const { vault, calls, parseBookFile } = makeHarness(t);
    const previous = await vault.shelf();
    const result = await importVaultBook({ vault, parseBookFile, deepToRaw });
    assert.equal(result.status.revision, previous.value.status.revision + 1);
    assert.equal(result.books[0], result.book);
    assert.equal(result.book.id, RECORD.recordId);
    assert.equal(result.book.bookId, RECORD.bookId);
    assert.deepEqual(calls, [channels.SHELF, channels.SELECT_SOURCE, channels.READ_SOURCE, channels.IMPORT, channels.SHELF]);
});

test('选择取消、读源或解析失败、金库拒绝均不会返回成功书架', async (t) => {
    const harness = makeHarness(t);
    const { vault, parseBookFile, calls } = harness;
    assert.equal(await importVaultBook({ vault: { selectSource: async () => ok({ canceled: true }) } }), null);
    await assert.rejects(importVaultBook({ vault: { ...vault, readSource: async () => ({ ok: false, code: 'source-not-found' }) } }), /source-not-found/);
    await assert.rejects(importVaultBook({
        vault, parseBookFile: async () => { throw new Error('解析失败'); }, deepToRaw,
    }), /解析失败/);
    await assert.rejects(importVaultBook({
        vault: { ...vault, import: async () => ({ ok: false, code: 'vault-rejected' }) }, parseBookFile, deepToRaw,
    }), /vault-rejected/);
    assert.equal(calls.includes(channels.IMPORT), false);
    assert.equal(calls.includes(channels.SHELF), false);
});

test('覆盖双方沿用金库确认参数，取消不回读且不匹配的书架不确认成功', async (t) => {
    const { vault, parseBookFile } = makeHarness(t);
    const conflict = {
        result: 'conflict', confirmationId: 'cfm_test', targetVersionId: 'ver_previous',
        targetTitle: RECORD.title, newSourceSha256: 'b'.repeat(64),
    };
    const receipt = { result: 'replaced', recordId: RECORD.recordId, versionId: RECORD.versionId, revision: 2 };
    const decisions = [];
    const conflictVault = {
        ...vault,
        import: async () => ok(conflict),
        confirmOverwrite: async (request) => {
            const { decision, ...expected } = request;
            assert.deepEqual(expected, {
                confirmationId: 'cfm_test', expectedTargetVersionId: 'ver_previous', expectedNewSourceSha256: 'b'.repeat(64),
            });
            decisions.push(decision);
            return ok(decision === 'cancel' ? { result: 'cancelled' } : receipt);
        },
    };
    assert.equal(await importVaultBook({
        vault: { ...conflictVault, shelf: () => assert.fail('取消不回读') },
        parseBookFile, deepToRaw, confirm: async () => false,
    }), null);
    const confirm = async () => true;
    await assert.rejects(importVaultBook({ vault: conflictVault, parseBookFile, deepToRaw, confirm }), /书架未读到对应记录/);
    const result = await importVaultBook({
        vault: { ...conflictVault, shelf: async () => ok({ status: { revision: 2 }, books: [RECORD] }) },
        parseBookFile, deepToRaw, confirm,
    });
    assert.equal(result.result, 'replaced');
    assert.deepEqual(decisions, ['cancel', 'confirm', 'confirm']);
});

test('网页按钮仍点文件选择器，桌面真实文件拖入只提示且不触发网页解析', async (t) => {
    const previous = globalThis.readnestDesktop;
    t.after(() => {
        if (previous === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previous;
    });
    delete globalThis.readnestDesktop;
    const context = { state: { dragOver: true }, parseBookFile: () => assert.fail('不应调用网页解析') };
    let clicks = 0;
    await createBookshelfActions(context).onImportClick({ click: () => { clicks += 1; } });
    assert.equal(clicks, 1);

    globalThis.readnestDesktop = { vault: {} };
    const messages = [];
    const desktop = createBookshelfActions({ ...context, showToast: (message) => messages.push(message) });
    desktop.onDrop({ dataTransfer: { files: [new File(['data'], 'book.txt')] } });
    assert.equal(context.state.dragOver, false);
    assert.deepEqual(messages, ['桌面版请用导入按钮选择文件']);
});
