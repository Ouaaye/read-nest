/**
 * @module desktop/tests/progress/desktop-progress-write
 * @description 桌面阅读进度与时长写路径回归（R024 段3a）：验证渲染层门面
 * `saveVaultProgress` / `flushVaultProgress` / `appendVaultLog` 与 `handleRelocate` /
 * `closeReader` / `persistence-coordinator.flushSaves` / `settleReadingSession` 的接入，
 * 覆盖 Main `vault-ipc` 载荷契约对齐、关书前合并缓冲排空时序、错误边界观察点、
 * 非桌面路径零调用以及段3a 双写暂留语义。
 *
 * 运行：`node --test desktop/tests/progress/desktop-progress-write.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部纯内存桩；不启动 Electron、不读写真实金库、不触碰 notes 面用例。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    loadVaultBooks,
    normalizeVaultPosition,
    saveVaultProgress,
    flushVaultProgress,
    appendVaultLog,
} from '../../src/renderer/vault-bookshelf.mjs';
import { createReaderActions } from '../../../js/ui/reader-actions.js';
import { createPersistenceCoordinator } from '../../../js/services/persistence-coordinator.js';
import { createReaderSessionController } from '../../../js/ui/reader-session-controller.js';

const SOURCE_SHA = 'b'.repeat(64);
const EPUB_VERSION_ID = `${SOURCE_SHA}:epub`;
const EPUB_RECORD_ID = `bk_st_fedcba9876543210:epub:${SOURCE_SHA}`;
const PDF_SHA = 'c'.repeat(64);
const PDF_VERSION_ID = `${PDF_SHA}:pdf`;
const PDF_RECORD_ID = `bk_st_1122334455667788:pdf:${PDF_SHA}`;
const FIXED_NOW = Date.UTC(2026, 11, 13, 9, 30, 0);
const ok = value => ({ ok: true, value });

/** 等待控制器内部异步微任务链落定。 */
async function flushMicrotasks(turns = 6) {
    for (let index = 0; index < turns; index += 1) {
        await Promise.resolve();
    }
}

/**
 * 跨过一个宏任务边界，把此前排队的整条纯微任务链一次性排空。
 * `reportVaultCommit` 观察点在 `await task()` 之后才兑现，而 `vault.saveProgress`
 * 在 task 内同步落桩；固定轮数的 `flushMicrotasks` 会停在「已提交、未观察」之间。
 * 链路本身无定时器，宏任务边界足以保证观察点回调先于断言执行。
 */
async function drainAsyncChain() {
    await new Promise(resolve => setTimeout(resolve, 0));
}

/**
 * 构造带有可观测合并缓冲的纯内存桌面金库桩，模拟 Main `SAVE_PROGRESS` coalescer、
 * `FLUSH_PROGRESS` 与 `APPEND_LOG` 通道行为。
 * @param {Object} [options] 覆盖配置。
 * @returns {{vault: Object, submitted: Array, committed: Array, logs: Array, flushCount: () => number, pendingCount: () => number}}
 */
function createMemoryVaultStub(options = {}) {
    const submitted = [];
    const committed = [];
    const logs = [];
    let pending = [];
    let flushCount = 0;

    const vault = {
        status: async () => ok({ state: 'ready', bound: true, revision: 1 }),
        saveProgress: async (payload) => {
            if (options.failSave) return { ok: false, code: 'vault-readonly', message: '金库只读' };
            submitted.push(payload);
            pending.push(payload);
            return ok({ revision: 2, result: { updated: [payload.recordId] } });
        },
        flushProgress: async () => {
            flushCount += 1;
            if (options.failFlush) return { ok: false, code: 'vault-io-error', message: '冲刷落盘失败' };
            if (pending.length > 0) {
                committed.push(...pending);
                pending = [];
            }
            return ok({ flushed: true });
        },
        appendLog: async (payload) => {
            if (options.failAppend) return { ok: false, code: 'vault-readonly', message: '日志追加被拒' };
            logs.push(payload);
            return ok({
                revision: 3,
                result: { segment: { sha256: 'd'.repeat(64), bytes: 128 }, entries: payload.entries.length },
            });
        },
    };

    return {
        vault,
        submitted,
        committed,
        logs,
        flushCount: () => flushCount,
        pendingCount: () => pending.length,
    };
}

/** 构造最小 `createReaderActions` 内存测试宿主。 */
function makeReaderActionsHarness({ usesDesktopVault, reportVaultCommit, loadVaultProgressFacade, logger } = {}) {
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
    const actions = createReaderActions({
        state,
        lifecycleManager: {
            goTo: async () => {},
            loadBook: async () => ({ adapter: {}, route: { engineType: 'foliate' }, meta: { toc: [] } }),
            destroyCurrentEngine: async () => { events.push('destroy-engine'); },
            applyTheme: () => {},
            setFinished: async () => {},
        },
        sessionController: {
            startReadingSession() {},
            stopReadingSession() { events.push('stop-session'); },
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
            isPdf: book => book?.engineType === 'pdf' || book?.format === 'pdf',
            flattenToc: toc => toc,
            refreshHighlights: () => {},
            flushHighlights: () => { events.push('flush-highlights'); },
        },
        callbacks: {
            nextTick: async () => {},
            showToast: () => {},
            clearDeepLink: () => {},
            onReaderClose: () => { events.push('after-close'); },
            onBeforeClose: () => {},
            exitFullscreen: async () => {},
            flushAIPersistence: () => {},
        },
        persistence: {
            // R052 契约随动
            scheduleSave: (book, { flush = false } = {}) => {
                events.push(`${flush ? 'flush-reading-save' : 'schedule-save'}:${book.id}`);
            },
            scheduleSync: () => {},
            saveBookNow: async book => { events.push(`save-book-now:${book.id}`); },
            persistLayout: () => {},
            isRestoringBackup: () => false,
            usesDesktopVault,
            reportVaultCommit,
            loadVaultProgressFacade,
        },
        config: {
            themes: { ivory: {} },
            engineTypes: { PDF: 'pdf' },
            now: () => FIXED_NOW,
            logger: logger || { warn() {}, error() {} },
        },
    });
    return { state, actions, events };
}

test('门面契约：saveVaultProgress / flushVaultProgress / appendVaultLog 对齐 Main payload 且拒绝非法入参', async () => {
    const stub = createMemoryVaultStub();
    const epubBook = { recordId: EPUB_RECORD_ID, versionId: EPUB_VERSION_ID };

    const saved = await saveVaultProgress(stub.vault, epubBook, {
        cfi: '  epubcfi(/6/4!/4)  ',
        index: 2,
        percent: 42.56,
        title: '第二章',
    });
    assert.equal(saved.revision, 2);
    assert.deepEqual(stub.submitted, [{
        recordId: EPUB_RECORD_ID,
        versionId: EPUB_VERSION_ID,
        position: {
            cfi: 'epubcfi(/6/4!/4)',
            index: 2,
            percent: 42.6,
            title: '第二章',
        },
    }]);

    const flushed = await flushVaultProgress(stub.vault);
    assert.deepEqual(flushed, { flushed: true });
    assert.equal(stub.pendingCount(), 0);
    assert.equal(stub.committed.length, 1);

    const logReceipt = await appendVaultLog(stub.vault, epubBook, {
        seconds: 90.5,
        endedAt: FIXED_NOW,
    });
    assert.equal(logReceipt.revision, 3);
    assert.equal(stub.logs.length, 1);
    const logPayload = stub.logs[0];
    assert.equal(logPayload.recordId, EPUB_RECORD_ID);
    assert.equal(logPayload.versionId, EPUB_VERSION_ID);
    assert.match(logPayload.operationId, /^op_log_/);
    assert.equal(logPayload.entries.length, 1);
    assert.equal(logPayload.entries[0].seconds, 90.5);
    assert.equal(logPayload.entries[0].endedAt, new Date(FIXED_NOW).toISOString());
    assert.equal(logPayload.entries[0].startedAt, new Date(FIXED_NOW - 90_500).toISOString());

    assert.equal(normalizeVaultPosition(null), null);
    await assert.rejects(
        () => saveVaultProgress(stub.vault, { recordId: '', versionId: EPUB_VERSION_ID }, { cfi: 'x' }),
        /记录键或版本 ID/,
    );
    await assert.rejects(
        () => appendVaultLog(stub.vault, epubBook, { seconds: 0, endedAt: FIXED_NOW }),
        /正有限秒数/,
    );

    const badStub = createMemoryVaultStub({ failFlush: true });
    await assert.rejects(() => flushVaultProgress(badStub.vault), /冲刷落盘失败/);
});

test('loadVaultBooks 回读投影：PDF position.page 还原为 lastPage，EPUB 保持 lastCfi/currentChapter/progress', async () => {
    const shelf = await loadVaultBooks({
        shelf: async () => ok({
            status: { revision: 5 },
            books: [
                {
                    recordId: PDF_RECORD_ID,
                    versionId: PDF_VERSION_ID,
                    status: 'active',
                    format: 'pdf',
                    position: { page: 9, index: 8, percent: 45 },
                },
                {
                    recordId: EPUB_RECORD_ID,
                    versionId: EPUB_VERSION_ID,
                    status: 'active',
                    format: 'epub',
                    position: { cfi: 'epubcfi(/6/6)', index: 3, percent: 60.5 },
                },
            ],
        }),
    });
    assert.equal(shelf.books[0].lastPage, 9);
    assert.equal(shelf.books[0].currentChapter, 8);
    assert.equal(shelf.books[0].progress, 45);
    assert.equal(shelf.books[1].lastCfi, 'epubcfi(/6/6)');
    assert.equal(shelf.books[1].currentChapter, 3);
    assert.equal(shelf.books[1].progress, 60.5);
});

test('handleRelocate（T2）：桌面态流式与 PDF 均直交 saveVaultProgress 且 payload 对齐 Main；网页态零调用', async () => {
    const stub = createMemoryVaultStub();
    const previousDesktop = globalThis.readnestDesktop;
    globalThis.readnestDesktop = { vault: stub.vault };
    const trackedCommits = [];
    try {
        const harness = makeReaderActionsHarness({
            usesDesktopVault: () => true,
            reportVaultCommit: async task => {
                const value = await task();
                trackedCommits.push(value);
                return value;
            },
            loadVaultProgressFacade: async () => ({ saveVaultProgress, flushVaultProgress }),
        });

        const epubBook = {
            id: EPUB_RECORD_ID,
            recordId: EPUB_RECORD_ID,
            versionId: EPUB_VERSION_ID,
            format: 'epub',
            engineType: 'foliate',
        };
        harness.state.currentBook = epubBook;
        assert.equal(
            harness.actions.handleRelocate({ cfi: 'epubcfi(/6/8!/2)', index: 4, title: '第四章', percent: 33.34 }),
            true,
        );

        const pdfBook = {
            id: PDF_RECORD_ID,
            recordId: PDF_RECORD_ID,
            versionId: PDF_VERSION_ID,
            format: 'pdf',
            engineType: 'pdf',
        };
        harness.state.currentBook = pdfBook;
        assert.equal(
            harness.actions.handleRelocate({ pageNumber: 12, numPages: 40, percent: 30 }),
            true,
        );

        await flushMicrotasks();
        // 观察点在 `await task()` 之后兑现，比 submitted 落桩晚两跳；补一个宏任务边界再断言。
        await drainAsyncChain();

        assert.equal(stub.submitted.length, 2, '两次重定位应立即提交给 Main coalescer，不叠第二层定时器');
        assert.deepEqual(stub.submitted[0], {
            recordId: EPUB_RECORD_ID,
            versionId: EPUB_VERSION_ID,
            position: {
                cfi: 'epubcfi(/6/8!/2)',
                index: 4,
                percent: 33.3,
                title: '第四章',
            },
        });
        assert.deepEqual(stub.submitted[1], {
            recordId: PDF_RECORD_ID,
            versionId: PDF_VERSION_ID,
            position: {
                page: 12,
                index: 11,
                percent: 30,
                title: '第 12 页',
            },
        });
        assert.equal(trackedCommits.length, 2, '每次提交应经 reportVaultCommit 观察点上报');

        let webLoaderCalled = 0;
        const webHarness = makeReaderActionsHarness({
            usesDesktopVault: () => false,
            loadVaultProgressFacade: async () => {
                webLoaderCalled += 1;
                return { saveVaultProgress, flushVaultProgress };
            },
        });
        webHarness.state.currentBook = { id: 'web-1', engineType: 'foliate' };
        assert.equal(
            webHarness.actions.handleRelocate({ cfi: 'epubcfi(/6/2)', index: 1, title: '一', percent: 10 }),
            true,
        );
        await flushMicrotasks();
        assert.equal(webLoaderCalled, 0, '非桌面态不得加载或调用桌面进度门面');
    } finally {
        if (previousDesktop === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previousDesktop;
    }
});

// R052 契约随动
test('closeReader（T3）：关书完成前排空金库缓冲且早于轻量补丁；冲刷失败留告警且不伪装成功', async () => {
    const stub = createMemoryVaultStub();
    const previousDesktop = globalThis.readnestDesktop;
    globalThis.readnestDesktop = { vault: stub.vault };
    try {
        const order = [];
        const harness = makeReaderActionsHarness({
            usesDesktopVault: () => true,
            reportVaultCommit: async task => {
                const value = await task();
                if (value?.flushed) order.push(harness.events.length);
                return value;
            },
            loadVaultProgressFacade: async () => ({ saveVaultProgress, flushVaultProgress }),
        });

        harness.state.currentBook = {
            id: EPUB_RECORD_ID,
            recordId: EPUB_RECORD_ID,
            versionId: EPUB_VERSION_ID,
            format: 'epub',
            engineType: 'foliate',
        };
        harness.actions.handleRelocate({ cfi: 'epubcfi(/6/10)', index: 5, percent: 50 });
        await flushMicrotasks();
        assert.equal(stub.pendingCount(), 1, '关书前应有待排空的合并缓冲');

        await harness.actions.closeReader();
        assert.equal(stub.flushCount(), 1, 'closeReader 必须调一次 flushVaultProgress');
        assert.equal(stub.pendingCount(), 0, 'closeReader 返回前合并缓冲必须已清空');
        assert.equal(stub.committed.length, 1);
        assert.equal(order.length, 1);
        const flushIndex = harness.events.indexOf(`flush-reading-save:${EPUB_RECORD_ID}`);
        assert.ok(flushIndex >= order[0], '先排空金库缓冲，再冲刷阅读字段补丁');
        assert.ok(harness.events.indexOf('after-close') > flushIndex, '关书返回前应完成轻量冲刷');
        assert.ok(!harness.events.includes(`save-book-now:${EPUB_RECORD_ID}`), '纯阅读进度不得触发整书保存');

        // 冲刷失败：reportVaultCommit 收到 rejection，logger 记录告警，不伪装成功。
        const failStub = createMemoryVaultStub({ failFlush: true });
        globalThis.readnestDesktop = { vault: failStub.vault };
        const warnings = [];
        let commitFailed = false;
        const failHarness = makeReaderActionsHarness({
            usesDesktopVault: () => true,
            reportVaultCommit: async task => {
                try {
                    return await task();
                } catch (error) {
                    commitFailed = true;
                    throw error;
                }
            },
            loadVaultProgressFacade: async () => ({ saveVaultProgress, flushVaultProgress }),
            logger: { warn: (...args) => warnings.push(args), error() {} },
        });
        failHarness.state.currentBook = {
            id: EPUB_RECORD_ID,
            recordId: EPUB_RECORD_ID,
            versionId: EPUB_VERSION_ID,
            format: 'epub',
            engineType: 'foliate',
        };
        await failHarness.actions.closeReader();
        assert.equal(commitFailed, true, '失败必须透传给 reportVaultCommit 观察点');
        assert.equal(warnings.length, 1, '失败必须记录可观测告警');
    } finally {
        if (previousDesktop === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previousDesktop;
    }
});

test('persistence-coordinator.flushSaves（T3/T5）：桌面态触发 flushVaultProgress 且段3a 暂留 progress 副本；网页态零调用', async () => {
    const stub = createMemoryVaultStub();
    const previousDesktop = globalThis.readnestDesktop;
    globalThis.readnestDesktop = { vault: stub.vault };
    try {
        const dbWrites = [];
        const coordinator = createPersistenceCoordinator({
            state: { settings: { vaultBound: true } },
            db: { saveBook: async snapshot => { dbWrites.push(snapshot); } },
            fsAdapter: {},
            usesDesktopVault: () => true,
            loadVaultProgressFlusher: async () => flushVaultProgress,
            getBooks: () => [],
        });

        await stub.vault.saveProgress({
            recordId: EPUB_RECORD_ID,
            versionId: EPUB_VERSION_ID,
            position: { cfi: 'epubcfi(/6/12)', index: 6, percent: 66 },
        });
        assert.equal(stub.pendingCount(), 1);

        coordinator.flushSaves();
        await flushMicrotasks();
        assert.equal(stub.flushCount(), 1, 'flushSaves 桌面态必须调 flushVaultProgress');
        assert.equal(stub.pendingCount(), 0, 'flushSaves 后合并缓冲应已排空');

        await coordinator.saveBookNow({
            id: EPUB_RECORD_ID,
            recordId: EPUB_RECORD_ID,
            versionId: EPUB_VERSION_ID,
            updatedAt: FIXED_NOW,
            progress: 66,
            notes: [{ id: 'n1', quote: 'q' }],
        });
        assert.equal(dbWrites.length, 1);
        assert.equal('notes' in dbWrites[0], false, '段2 约定：桌面态 notes 继续剥离');
        assert.equal(dbWrites[0].progress, 66, '段3a 约定：progress 仍暂留 IndexedDB 副本，剥离归段3b');

        let webFlusherCalled = 0;
        const webCoordinator = createPersistenceCoordinator({
            state: { settings: { vaultBound: false } },
            db: { saveBook: async () => {} },
            fsAdapter: {},
            usesDesktopVault: () => false,
            loadVaultProgressFlusher: async () => {
                webFlusherCalled += 1;
                return flushVaultProgress;
            },
        });
        webCoordinator.flushSaves();
        await flushMicrotasks();
        assert.equal(webFlusherCalled, 0, '非桌面态 flushSaves 不得调用桌面冲刷门面');
    } finally {
        if (previousDesktop === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previousDesktop;
    }
});

test('settleReadingSession（T4）：桌面态走 appendVaultLog 且秒数/时间戳精确；网页态保留 recordReadingTime', async () => {
    const stub = createMemoryVaultStub();
    const previousDesktop = globalThis.readnestDesktop;
    globalThis.readnestDesktop = { vault: stub.vault };
    try {
        const webLogs = [];
        const saves = [];
        const tracked = [];
        const state = {
            currentBook: {
                id: EPUB_RECORD_ID,
                recordId: EPUB_RECORD_ID,
                versionId: EPUB_VERSION_ID,
                readMinutes: 1,
            },
            readSessionSeconds: 45,
        };
        const desktopSession = createReaderSessionController({
            state,
            now: () => FIXED_NOW,
            isRestoringBackup: () => false,
            scheduleSave: book => saves.push(book),
            recordReadingTime: minutes => webLogs.push(minutes),
            usesDesktopVault: () => true,
            reportVaultCommit: async task => {
                const value = await task();
                tracked.push(value);
                return value;
            },
            loadVaultLogAppender: async () => appendVaultLog,
            logger: { warn() {} },
        });

        const minutes = desktopSession.settleReadingSession(45.5);
        await flushMicrotasks();

        assert.ok(Math.abs(minutes - (45.5 / 60)) < 1e-9);
        assert.equal(webLogs.length, 0, '桌面态不得再把阅读时长写入网页 reading_logs');
        assert.equal(saves.length, 1, '段3a 双写仍通过 scheduleSave 保留内存与副本更新');
        assert.equal(stub.logs.length, 1, '桌面态必须经 appendVaultLog 提交一次 APPEND_LOG');
        assert.equal(tracked.length, 1, '桌面日志提交应经 reportVaultCommit 观察点');
        assert.equal(stub.logs[0].recordId, EPUB_RECORD_ID);
        assert.equal(stub.logs[0].versionId, EPUB_VERSION_ID);
        assert.match(stub.logs[0].operationId, /^op_log_/);
        assert.equal(stub.logs[0].entries[0].seconds, 45.5);
        assert.equal(stub.logs[0].entries[0].endedAt, new Date(FIXED_NOW).toISOString());
        assert.equal(stub.logs[0].entries[0].startedAt, new Date(FIXED_NOW - 45_500).toISOString());

        // 网页态保持原 reading_logs 路径，零桌面桥调用
        const webState = { currentBook: { id: 'web-book', readMinutes: 0 }, readSessionSeconds: 30 };
        const webRecorded = [];
        let webAppenderCalled = 0;
        const webSession = createReaderSessionController({
            state: webState,
            now: () => FIXED_NOW,
            isRestoringBackup: () => false,
            scheduleSave: () => {},
            recordReadingTime: m => webRecorded.push(m),
            usesDesktopVault: () => false,
            loadVaultLogAppender: async () => {
                webAppenderCalled += 1;
                return appendVaultLog;
            },
            logger: { warn() {} },
        });
        assert.equal(webSession.settleReadingSession(30), 0.5);
        await flushMicrotasks();
        assert.deepEqual(webRecorded, [0.5], '网页态必须保留 recordReadingTime 行为');
        assert.equal(webAppenderCalled, 0, '网页态不得加载或调用 appendVaultLog');
    } finally {
        if (previousDesktop === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previousDesktop;
    }
});
