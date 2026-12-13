/**
 * @module desktop/tests/status/desktop-confirm-open
 * @description R025 确认打开与首次划线回归，使用真实 preload、IPC、reducer 和笔记流程。
 * 金库状态、Electron 调用与阅读器宿主均为内存桩。
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import { confirmVaultOpen, saveVaultNote } from '../../src/renderer/vault-bookshelf.mjs';
import { createReaderActions } from '../../../js/ui/reader-actions.js';

const require = createRequire(import.meta.url);
const { applyCommand, COMMAND_TYPES } = require('../../src/main/vault/vault-reducer.cjs');
const { VAULT_ERROR_CODES } = require('../../src/main/vault/vault-errors.cjs');
const { createNoteFlow } = require('../../src/main/notes/note-flow.cjs');
const { registerNotesIpcHandlers } = require('../../src/main/notes/notes-ipc.cjs');

/** 用 Electron 模块桩加载真实 Main 通道注册器。 */
function loadVaultIpc() {
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = (request, ...args) => request === 'electron' ? { dialog: {} } : originalLoad.call(Module, request, ...args);
    try {
        return require('../../src/main/vault/vault-ipc.cjs');
    } finally {
        Module._load = originalLoad;
    }
}

const { registerVaultIpcHandlers, VAULT_CHANNELS } = loadVaultIpc();
const SHA = 'e'.repeat(64);
const IDENTITY = { recordId: `bk_st_0123456789abcdef:epub:${SHA}`, versionId: `${SHA}:epub` };
const NOW = '2026-12-13T10:00:00.000Z';
const PRELOAD = readFileSync(new URL('../../src/preload/preload.cjs', import.meta.url), 'utf8');

/** @returns {Object} 带当前记录与 revision 的 reducer 内存状态。 */
function makeState(status = 'imported') {
    return {
        revision: 3,
        manifestSha256: 'b'.repeat(64),
        manifest: {
            revision: 3,
            books: [{ ...IDENTITY, status, source: { sha256: SHA, format: 'epub' }, notes: [] }],
        },
    };
}

test('CONFIRM_OPEN 将 imported 晋级为 active，revision +1，原记录不变', () => {
    const state = makeState();
    const result = applyCommand(state, {
        type: COMMAND_TYPES.CONFIRM_OPEN, operationId: 'op_open_test', payload: IDENTITY,
    }, { now: () => NOW });
    assert.equal(result.manifest.revision, state.revision + 1);
    assert.equal(result.manifest.books[0].status, 'active');
    assert.equal(result.manifest.books[0].updatedAt, NOW);
    assert.deepEqual(result.result, { ...IDENTITY, status: 'active' });
    assert.equal(state.manifest.books[0].status, 'imported');
});

test('CONFIRM_OPEN 区分 wish、已 active 和错误版本', () => {
    const command = { type: COMMAND_TYPES.CONFIRM_OPEN, operationId: 'op_open_test', payload: IDENTITY };
    const deps = { now: () => NOW };
    assert.throws(() => applyCommand(makeState('wish'), command, deps), error =>
        error.code === VAULT_ERROR_CODES.STATUS_NOT_ACTIVE && error.detail?.status !== 'active');
    assert.throws(() => applyCommand(makeState('active'), command, deps), error =>
        error.code === VAULT_ERROR_CODES.STATUS_NOT_ACTIVE && error.detail?.status === 'active');
    assert.throws(() => applyCommand(makeState('active'), {
        ...command, payload: { ...IDENTITY, versionId: `${'f'.repeat(64)}:epub` },
    }, deps), { code: VAULT_ERROR_CODES.VERSION_MISMATCH });
});

/** @returns {Object} 经真实 preload 信封调用 Main 的内存宿主。 */
function makeVaultHarness(status) {
    const state = makeState(status);
    const committed = [];
    const store = {
        currentRevision: () => state.revision,
        readRecord: () => state.manifest.books[0],
        async runCommand(command) {
            assert.equal(command.expectedRevision, state.revision);
            const { manifest, result } = applyCommand(state, command, { now: () => NOW });
            state.manifest = manifest;
            state.revision = manifest.revision;
            committed.push(command.type);
            return { revision: state.revision, operationId: command.operationId, result };
        },
    };
    const handlers = new Map();
    const frame = { url: 'app://readnest/index.html' };
    const webContents = { id: 7, mainFrame: frame };
    const event = { sender: webContents, senderFrame: frame };
    const ipc = {
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getMainWindow: () => ({ isDestroyed: () => false, webContents }),
    };
    const invoke = (channel, payload) => handlers.get(channel)(event, payload);
    registerVaultIpcHandlers({ ...ipc, services: { store, appDataRoot: 'memory' } });
    registerNotesIpcHandlers({
        ...ipc,
        services: { noteFlow: createNoteFlow({ store, now: () => new Date(NOW), newNoteId: () => 'nt_fixed0001' }) },
    });
    let bridge;
    runInNewContext(PRELOAD, {
        require: () => ({
            contextBridge: { exposeInMainWorld: (_name, api) => { bridge = api; } },
            ipcRenderer: { invoke },
        }),
    });
    return { bridge, invoke, state, store, committed };
}

test('门面将同版本已 active 结算为 no-op，wish 拒绝保留错误码', async () => {
    const active = makeVaultHarness('active');
    const book = { ...IDENTITY, status: 'imported' };
    const receipt = await confirmVaultOpen(book, active.bridge.vault);
    assert.equal(receipt.skipped, true);
    assert.equal(receipt.revision, undefined);
    assert.equal(book.status, 'active');
    assert.equal(active.state.revision, 3);
    assert.deepEqual(active.committed, []);

    const wish = makeVaultHarness('wish');
    const wishBook = { ...IDENTITY, status: 'wish' };
    await assert.rejects(() => confirmVaultOpen(wishBook, wish.bridge.vault), { code: VAULT_ERROR_CODES.STATUS_NOT_ACTIVE });
    assert.equal(wishBook.status, 'wish');
    assert.equal(wish.state.revision, 3);
});

test('门面把成功回执中的状态和版本同步到当前书籍', async () => {
    const book = { ...IDENTITY, status: 'imported' };
    const versionId = `${'f'.repeat(64)}:epub`;
    const value = { revision: 4, result: { ...IDENTITY, status: 'active', versionId } };
    const receipt = await confirmVaultOpen(book, { confirmOpen: async () => ({ ok: true, value }) });
    assert.equal(receipt, value);
    assert.equal(book.status, 'active');
    assert.equal(book.versionId, versionId);
});

test('Main 拒绝缺记录键或版本的确认打开载荷', async () => {
    const { invoke, committed } = makeVaultHarness('imported');
    for (const ids of [{ recordId: IDENTITY.recordId }, { versionId: IDENTITY.versionId }]) {
        const result = await invoke(VAULT_CHANNELS.CONFIRM_OPEN, { ...ids, operationId: 'op_open_test' });
        assert.equal(result.ok, false);
        assert.equal(result.code, VAULT_ERROR_CODES.INVALID_ARGUMENT);
    }
    assert.deepEqual(committed, []);
});

/** @returns {Object} 最小阅读器宿主及可核对的调用顺序。 */
function makeReaderHarness({ desktop, confirm }) {
    const events = [];
    const actions = createReaderActions({
        state: { view: 'shelf', dict: {}, collapsed: {} },
        lifecycleManager: {
            async loadBook() {
                events.push('loaded');
                return { adapter: {}, meta: { toc: [] } };
            },
            setFinished: async () => {},
        },
        readerUi: { setAdapter: adapter => { if (adapter) events.push('installed'); } },
        sessionController: { startReadingSession: () => events.push('reading') },
        persistence: {
            usesDesktopVault: () => desktop,
            loadVaultOpenFacade: async () => {
                events.push('facade');
                return { confirmVaultOpen: confirm };
            },
        },
        config: { logger: { warn: () => events.push('warn') } },
    });
    actions.setVaultOpenCommitReporter(async task => {
        events.push('report');
        return task();
    });
    return { actions, events };
}

test('openBook：adapter 安装后确认一次，确认失败仍开书，网页态零加载', async () => {
    const confirm = async () => { throw new Error('金库拒绝确认'); };
    const book = { ...IDENTITY, file: {} };
    const desktop = makeReaderHarness({ desktop: true, confirm });
    assert.equal(await desktop.actions.openBook(book), true);
    assert.deepEqual(desktop.events, ['loaded', 'installed', 'report', 'facade', 'warn', 'reading']);

    const web = makeReaderHarness({ desktop: false, confirm });
    assert.equal(await web.actions.openBook({ ...book }), true);
    assert.deepEqual(web.events, ['loaded', 'installed', 'reading']);
});

test('生命周期：首次划线先被拒绝，经桌面开书确认后写入成功', async () => {
    const { bridge, state, store, committed } = makeVaultHarness('imported');
    const book = { ...IDENTITY, status: 'imported', file: {} };
    const note = { cfi: 'epubcfi(/6/2)', quote: '第一次划线。' };
    await assert.rejects(() => saveVaultNote(bridge, book, note), /尚未进入阅读工作流/);
    assert.equal(state.revision, 3);

    const reader = makeReaderHarness({ desktop: true, confirm: target => confirmVaultOpen(target, bridge.vault) });
    assert.equal(await reader.actions.openBook(book), true);
    assert.deepEqual(reader.events, ['loaded', 'installed', 'report', 'facade', 'reading']);
    assert.equal(book.status, 'active');
    assert.equal(book.versionId, store.readRecord().versionId);
    const saved = await saveVaultNote(bridge, book, note);
    assert.deepEqual(committed, [COMMAND_TYPES.CONFIRM_OPEN, COMMAND_TYPES.WRITE_NOTE]);
    assert.equal(saved.revision, 5);
    assert.equal(saved.noteId, note.vaultNoteId);
    assert.equal(store.readRecord().notes[0].id, saved.noteId);
});
