/**
 * @module desktop/tests/finished/desktop-finished-write
 * @description R024 段3b 读完写路径回归：金库 record 附加字段 `isFinished/finishedAt`、
 * `SET_FINISHED` reducer 双校验与时间语义、preload/门面契约、SHELF 投影透传、
 * 桌面态 `saveBookNow` 三字段剥离，以及网页态零改动。
 *
 * 运行：`node --test desktop/tests/finished/desktop-finished-write.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部纯内存桩；不启动 Electron、不读写真实金库；Main reducer/schema 用 node 直测，
 * IPC/preload 只做静态接线断言（`vault-ipc.cjs` 顶层依赖 electron，纯 node 无法加载）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { loadVaultBooks, setVaultFinished } from '../../src/renderer/vault-bookshelf.mjs';
import { createReaderActions } from '../../../js/ui/reader-actions.js';
import { createPersistenceCoordinator } from '../../../js/services/persistence-coordinator.js';

const require = createRequire(import.meta.url);
const { COMMAND_TYPES, applyCommand } = require('../../src/main/vault/vault-reducer.cjs');
const { RECORD_STATUSES, validateManifest } = require('../../src/main/vault/vault-schema.cjs');
const { VAULT_ERROR_CODES } = require('../../src/main/vault/vault-errors.cjs');

const SOURCE_SHA = 'e'.repeat(64);
const VERSION_ID = `${SOURCE_SHA}:epub`;
const RECORD_ID = `bk_st_0123456789abcdef:epub:${SOURCE_SHA}`;
const OTHER_SHA = 'd'.repeat(64);
const OTHER_VERSION_ID = `${OTHER_SHA}:epub`;
const OTHER_RECORD_ID = `bk_st_fedcba9876543210:epub:${OTHER_SHA}`;
const CREATED_AT = '2026-12-13T09:30:00.000Z';
const COMMITTED_AT = '2026-12-13T10:00:00.000Z';
const FIXED_NOW = Date.UTC(2026, 11, 13, 10, 0, 0);
const ok = value => ({ ok: true, value });

/** @returns {Object} 合法活动记录（缺省不带读完附加字段）。 */
function makeRecord(overrides = {}) {
    return {
        recordId: RECORD_ID,
        bookId: 'bk_st_0123456789abcdef',
        title: '读完测试',
        author: '',
        format: 'epub',
        versionId: VERSION_ID,
        source: { sha256: SOURCE_SHA, bytes: 10, format: 'epub' },
        status: 'active',
        conflictSlot: '读完测试|epub',
        position: null,
        notes: [],
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        ...overrides,
    };
}

/** @returns {Object} 合法清单。 */
function makeManifest(overrides = {}) {
    return {
        schemaVersion: 1,
        vaultId: 'vlt_0123456789abcdef0123456789abcdef',
        revision: 3,
        parentManifestSha256: 'a'.repeat(64),
        operationId: 'op_manifest_1',
        createdAt: CREATED_AT,
        books: [makeRecord()],
        archives: [],
        logs: [],
        settings: null,
        dedupe: [],
        sources: [{ sha256: SOURCE_SHA, bytes: 10, format: 'epub' }],
        ...overrides,
    };
}

/** @returns {Object} reducer 当前状态。 */
function makeState(recordOverrides = {}) {
    return {
        vaultId: 'vlt_0123456789abcdef0123456789abcdef',
        revision: 3,
        manifestSha256: 'b'.repeat(64),
        manifest: makeManifest({ books: [makeRecord(recordOverrides)] }),
    };
}

/** 推演一条 SET_FINISHED 命令。 */
function applyFinished(state, payload) {
    return applyCommand(
        state,
        { type: COMMAND_TYPES.SET_FINISHED, operationId: 'op_finish_test_1', payload },
        { now: () => COMMITTED_AT },
    );
}

/** 断言错误带指定稳定观测码。 */
function assertCode(fn, code) {
    assert.throws(fn, error => error && error.code === code);
}

test('schema：接受读完附加字段且缺省合法，类型非法拒绝，status 枚举一字未动', () => {
    assert.deepEqual([...RECORD_STATUSES], ['wish', 'imported', 'active']);
    assert.equal(COMMAND_TYPES.SET_FINISHED, 'setFinished');

    // 缺省：旧记录与旧备份无需迁移。
    assert.equal(validateManifest(makeManifest()).ok, true);
    assert.equal(validateManifest(makeManifest({ books: [makeRecord({ isFinished: false })] })).ok, true);
    assert.equal(validateManifest(makeManifest({ books: [makeRecord({ finishedAt: null })] })).ok, true);
    assert.equal(
        validateManifest(makeManifest({ books: [makeRecord({ isFinished: true, finishedAt: CREATED_AT })] })).ok,
        true,
    );

    // 类型非法：布尔位与 ISO 时间都只在字段出现时校验。
    assert.equal(
        validateManifest(makeManifest({ books: [makeRecord({ isFinished: 'yes' })] })).reason,
        'manifest-record-bad-finished',
    );
    assert.equal(
        validateManifest(makeManifest({ books: [makeRecord({ finishedAt: '2026-12-13 10:00' })] })).reason,
        'manifest-record-bad-finished-at',
    );
    // 枚举未扩：status=finished 仍按未知状态拒绝。
    assert.equal(
        validateManifest(makeManifest({ books: [makeRecord({ status: 'finished' })] })).reason,
        'manifest-record-bad-status',
    );
});

test('reducer SET_FINISHED：置真盖提交时间，revision 与 WRITE_NOTE 同口径递增且原状态不被污染', () => {
    const state = makeState();
    const applied = applyFinished(state, { recordId: RECORD_ID, versionId: VERSION_ID, isFinished: true });

    assert.equal(applied.manifest.revision, 4);
    assert.equal(applied.manifest.parentManifestSha256, state.manifestSha256);
    assert.equal(applied.manifest.operationId, 'op_finish_test_1');
    const record = applied.manifest.books[0];
    assert.equal(record.isFinished, true);
    assert.equal(record.finishedAt, COMMITTED_AT);
    assert.equal(record.updatedAt, COMMITTED_AT);
    assert.deepEqual(applied.result, {
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        isFinished: true,
        finishedAt: COMMITTED_AT,
    });
    assert.equal(state.manifest.books[0].isFinished, undefined, '推演不得污染调用方状态');

    // 与 WRITE_NOTE 的 revision 递增口径对照：同一状态推演均只 +1。
    const noteApplied = applyCommand(
        state,
        {
            type: COMMAND_TYPES.WRITE_NOTE,
            operationId: 'op_note_test_1',
            payload: { recordId: RECORD_ID, versionId: VERSION_ID, note: { id: 'n1', versionId: VERSION_ID, isDeleted: false } },
        },
        { now: () => COMMITTED_AT },
    );
    assert.equal(noteApplied.manifest.revision, applied.manifest.revision);
});

test('reducer SET_FINISHED：取消读完复位 isFinished=false 且 finishedAt 清空为 null', () => {
    const state = makeState({ isFinished: true, finishedAt: CREATED_AT });
    const cancelled = applyFinished(state, { recordId: RECORD_ID, versionId: VERSION_ID, isFinished: false });
    const record = cancelled.manifest.books[0];
    assert.equal(record.isFinished, false);
    assert.equal(record.finishedAt, null);
    assert.equal(record.updatedAt, COMMITTED_AT);
    assert.deepEqual(cancelled.result, {
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        isFinished: false,
        finishedAt: null,
    });
});

test('reducer SET_FINISHED：版本不符、wish 记录、非法布尔与非空观测码逐项拒绝', () => {
    const payload = { recordId: RECORD_ID, versionId: VERSION_ID, isFinished: true };
    assertCode(
        () => applyFinished(makeState(), { ...payload, versionId: `${'f'.repeat(64)}:epub` }),
        VAULT_ERROR_CODES.VERSION_MISMATCH,
    );
    assertCode(() => applyFinished(makeState({ status: 'wish' }), payload), VAULT_ERROR_CODES.STATUS_NOT_ACTIVE);
    assertCode(() => applyFinished(makeState(), { ...payload, isFinished: 'true' }), VAULT_ERROR_CODES.INVALID_ARGUMENT);
    assertCode(
        () => applyFinished(makeState(), { ...payload, recordId: `bk_st_0000000000000000:epub:${SOURCE_SHA}` }),
        VAULT_ERROR_CODES.RECORD_NOT_FOUND,
    );
});

test('门面 setVaultFinished：payload 对齐 Main 且 operationId 为 op_finish_*，非法入参拒绝', async () => {
    const requests = [];
    const bridge = {
        setFinished: async request => {
            requests.push(request);
            return ok({ revision: 4, result: { isFinished: request.isFinished, finishedAt: COMMITTED_AT } });
        },
    };
    const book = { recordId: RECORD_ID, versionId: VERSION_ID };

    const receipt = await setVaultFinished(bridge, book, true);
    assert.equal(receipt.revision, 4);
    await setVaultFinished(bridge, book, false);

    assert.equal(requests.length, 2);
    assert.deepEqual(
        { recordId: requests[0].recordId, versionId: requests[0].versionId, isFinished: requests[0].isFinished },
        { recordId: RECORD_ID, versionId: VERSION_ID, isFinished: true },
    );
    assert.match(requests[0].operationId, /^op_finish_[A-Za-z0-9_-]+$/);
    assert.equal(requests[1].isFinished, false);

    await assert.rejects(() => setVaultFinished({}, book, true), /不支持桌面金库读完标记写入/);
    await assert.rejects(() => setVaultFinished(bridge, { recordId: '', versionId: VERSION_ID }, true), /记录键或版本 ID/);
    await assert.rejects(() => setVaultFinished(bridge, book, 'yes'), /布尔值/);
    await assert.rejects(
        () => setVaultFinished(
            { setFinished: async () => ({ ok: false, code: 'status-not-active', message: '记录尚未进入阅读工作流。' }) },
            book,
            true,
        ),
        /记录尚未进入阅读工作流/,
    );
});

test('SHELF：Main 投影含两字段，渲染回读映射 finished 与毫秒完成时间', async () => {
    const ipcSource = readFileSync(new URL('../../src/main/vault/vault-ipc.cjs', import.meta.url), 'utf8');
    const shelfBlock = /const SHELF_FIELDS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(ipcSource);
    assert.ok(shelfBlock, '应能在 vault-ipc.cjs 定位 SHELF_FIELDS');
    assert.match(shelfBlock[1], /'isFinished'/);
    assert.match(shelfBlock[1], /'finishedAt'/);
    assert.match(ipcSource, /COMMAND_TYPES\.SET_FINISHED/);

    const preloadSource = readFileSync(new URL('../../src/preload/preload.cjs', import.meta.url), 'utf8');
    assert.match(preloadSource, /SET_FINISHED: 'readnest:vault:set-finished'/);
    assert.match(preloadSource, /setFinished: \(request\) => ipcRenderer\.invoke\(VAULT_CHANNELS\.SET_FINISHED, request\)/);

    const shelf = await loadVaultBooks({
        shelf: async () => ok({
            status: { revision: 5 },
            books: [
                {
                    recordId: RECORD_ID,
                    versionId: VERSION_ID,
                    status: 'active',
                    format: 'epub',
                    isFinished: true,
                    finishedAt: CREATED_AT,
                },
                {
                    recordId: OTHER_RECORD_ID,
                    versionId: OTHER_VERSION_ID,
                    status: 'active',
                    format: 'epub',
                    isFinished: null,
                    finishedAt: null,
                },
            ],
        }),
    });
    assert.equal(shelf.books[0].isFinished, true);
    assert.equal(shelf.books[0].readingStatus, 'finished');
    assert.equal(shelf.books[0].finishedAt, Date.parse(CREATED_AT));
    assert.equal(shelf.books[1].readingStatus, 'reading');
    assert.equal(shelf.books[1].finishedAt, null);
});

test('saveBookNow：桌面态剥离 position/readingStatus/isFinished（notes 继续剥离），网页态原样落盘', async () => {
    const desktopWrites = [];
    const desktop = createPersistenceCoordinator({
        state: { settings: { vaultBound: true } },
        db: { saveBook: async snapshot => { desktopWrites.push(snapshot); } },
        fsAdapter: {},
        usesDesktopVault: () => true,
        getBooks: () => [],
    });
    await desktop.saveBookNow({
        id: RECORD_ID,
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        updatedAt: FIXED_NOW,
        position: { cfi: 'epubcfi(/6/8)' },
        readingStatus: 'finished',
        isFinished: true,
        finishedAt: FIXED_NOW,
        progress: 66,
        notes: [{ id: 'n1', quote: '原文' }],
    });
    assert.equal(desktopWrites.length, 1);
    assert.equal('notes' in desktopWrites[0], false, '段2 约定：notes 继续剥离');
    assert.equal('position' in desktopWrites[0], false, '段3b：position 剥离');
    assert.equal('readingStatus' in desktopWrites[0], false, '段3b：readingStatus 剥离');
    assert.equal('isFinished' in desktopWrites[0], false, '段3b：isFinished 剥离');
    assert.equal(desktopWrites[0].progress, 66, '未列入剥离清单的字段保持原行为');

    const webWrites = [];
    const web = createPersistenceCoordinator({
        state: { settings: { vaultBound: false } },
        db: { saveBook: async snapshot => { webWrites.push(snapshot); } },
        fsAdapter: {},
        usesDesktopVault: () => false,
        getBooks: () => [],
    });
    await web.saveBookNow({
        id: 'web-1',
        updatedAt: FIXED_NOW,
        position: { cfi: 'epubcfi(/6/2)' },
        readingStatus: 'finished',
        isFinished: true,
        progress: 66,
        notes: [{ id: 'n1' }],
    });
    assert.equal(webWrites.length, 1);
    assert.equal(webWrites[0].isFinished, true);
    assert.equal(webWrites[0].readingStatus, 'finished');
    assert.equal(webWrites[0].position.cfi, 'epubcfi(/6/2)');
    assert.equal(webWrites[0].notes.length, 1, '网页态必须保持整书落盘');
});

/** 构造最小 `createReaderActions` 内存测试宿主。 */
function makeReaderActionsHarness({ usesDesktopVault, facade, facadeLoader }) {
    const state = {
        view: 'reader',
        loadingReader: false,
        currentBook: null,
        readerTheme: 'ivory',
        fontSize: 18,
        fontFamily: 'serif',
        lineHeight: 1.8,
        maxColumnCount: 1,
        readSessionSeconds: 0,
        readSessionFinished: false,
        toc: [],
        activeTocIndex: null,
        dict: { result: null },
        dictViewMode: 'definition',
        collapsed: { left: false, right: false },
    };
    const events = [];
    const toasts = [];
    const actions = createReaderActions({
        state,
        lifecycleManager: {
            goTo: async () => {},
            loadBook: async () => ({ adapter: {}, route: { engineType: 'foliate' }, meta: { toc: [] } }),
            destroyCurrentEngine: async () => {},
            applyTheme: () => {},
            setFinished: async value => { events.push(`engine-finished:${value}`); },
        },
        sessionController: {
            startReadingSession() {},
            stopReadingSession() {},
            flushReadingSessionTime() { return 0; },
            cleanup() {},
        },
        layoutController: { syncActiveToc: () => {} },
        readerUi: {
            getAdapter: () => null,
            setAdapter: () => {},
            getHost: () => null,
            getLeftPane: () => null,
            getToolbar: () => null,
            setToolbar: () => {},
            getResizer: () => null,
            setResizer: () => {},
        },
        bookTools: {
            isPdf: () => false,
            flattenToc: toc => toc,
            refreshHighlights: () => {},
            resolveFontStack: () => 'Georgia, serif',
        },
        callbacks: {
            nextTick: async () => {},
            showToast: message => toasts.push(message),
            clearDeepLink: () => {},
            onReaderClose: () => {},
            onBeforeClose: () => {},
            exitFullscreen: async () => {},
            flushAIPersistence: () => {},
        },
        persistence: {
            scheduleSave: () => {},
            scheduleSync: () => {},
            saveBookNow: async book => { events.push(`save-book-now:${book.id}`); },
            persistLayout: () => {},
            isRestoringBackup: () => false,
            usesDesktopVault,
            loadVaultFinishedFacade: facadeLoader || (async () => ({ setVaultFinished: facade })),
        },
        config: {
            themes: { ivory: {} },
            engineTypes: { PDF: 'pdf' },
            now: () => FIXED_NOW,
            logger: { warn() {}, error() {} },
        },
    });
    return { state, actions, events, toasts };
}

test('reader-actions：桌面态标记读完/取消两态都经金库门面并同步内存，失败回滚', async () => {
    const facadeCalls = [];
    const facade = async (_vault, book, isFinished) => {
        facadeCalls.push({ recordId: book.recordId, versionId: book.versionId, isFinished });
        return ok({ revision: 4 });
    };
    const harness = makeReaderActionsHarness({ usesDesktopVault: () => true, facade });
    const book = {
        id: RECORD_ID,
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        title: '读完测试',
        readCount: 0,
        notes: [],
        finishHistory: [],
        updatedAt: 1,
    };
    harness.state.currentBook = book;

    assert.equal(await harness.actions.markBookAsFinished(book), true);
    assert.equal(book.isFinished, true);
    assert.equal(book.finishedAt, FIXED_NOW);
    assert.equal(book.readCount, 1);
    assert.deepEqual(facadeCalls[0], { recordId: RECORD_ID, versionId: VERSION_ID, isFinished: true });

    assert.equal(await harness.actions.markBookAsUnfinished(book), true);
    assert.equal(book.isFinished, false);
    assert.equal(book.finishedAt, null);
    assert.equal(book.readingStatus, 'reading');
    assert.deepEqual(facadeCalls[1], { recordId: RECORD_ID, versionId: VERSION_ID, isFinished: false });

    // 门面失败：内存回到标记前，异常如实抛给调用方，不伪装成功。
    const failing = makeReaderActionsHarness({
        usesDesktopVault: () => true,
        facade: async () => { throw new Error('金库只读'); },
    });
    const failBook = {
        id: RECORD_ID,
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        title: '读完测试',
        readCount: 0,
        notes: [],
        finishHistory: [],
        updatedAt: 1,
    };
    failing.state.currentBook = failBook;
    await assert.rejects(() => failing.actions.markBookAsFinished(failBook), /金库只读/);
    assert.notEqual(failBook.isFinished, true);
    assert.equal(failBook.readCount, 0);
    assert.equal(failing.state.readSessionFinished, false);
});

test('reader-actions：网页态读完只走整书保存，零金库门面调用', async () => {
    let loaderCalls = 0;
    const harness = makeReaderActionsHarness({
        usesDesktopVault: () => false,
        facadeLoader: async () => {
            loaderCalls += 1;
            return { setVaultFinished: async () => ok({ revision: 4 }) };
        },
    });
    const book = {
        id: 'web-1',
        title: '网页书',
        readCount: 0,
        notes: [],
        finishHistory: [],
        updatedAt: 1,
    };
    harness.state.currentBook = book;
    assert.equal(await harness.actions.markBookAsFinished(book), true);
    assert.equal(loaderCalls, 0, '网页态不得加载读完门面');
    assert.ok(harness.events.includes('save-book-now:web-1'), '网页态仍走整书保存');
});
