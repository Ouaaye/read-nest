/**
 * @module desktop/tests/bridge/bridge-wish-e2e
 * @description R029 隔离回归。真实信箱、导入流和临时金库，注入解析器、ACL 和窗口桩。
 * 在 VM 中执行 Main 的窗口入口和真实注入串；不启动 Electron、不访问真实金库或信箱。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { createBridgeWishHost } from '../../src/renderer/bridge-wish-host.mjs';
import { buildBoundBridgeParse } from '../../src/renderer/bridge-open-host.mjs';
import { deepToRaw } from '../../../js/utils/raw.js';

const require = createRequire(import.meta.url);
const { BRIDGE_ERROR_CODES, createBridgeError } = require('../../src/main/bridge/bridge-errors.cjs');
const { validateResultEnvelope } = require('../../src/main/bridge/bridge-envelope.cjs');
const { createBridgeMailbox } = require('../../src/main/bridge/bridge-mailbox.cjs');
const {
    hasBridgeWakeFlag, createBridgeOpenAction, createBridgeWishAction, createBridgeDispatchAction,
    createBridgeRunner, createBridgeWakeController,
} = require('../../src/main/bridge/bridge-runner.cjs');
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createVaultStore } = require('../../src/main/vault/vault-store.cjs');
const { COMMAND_TYPES } = require('../../src/main/vault/vault-reducer.cjs');
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');
const { createImportFlow } = require('../../src/main/import/import-flow.cjs');

const NOW = Date.parse('2026-12-14T00:00:00.000Z');
const nowIso = () => new Date(NOW).toISOString();
const logger = { error() {} };
const mainSource = fs.readFileSync(new URL('../../src/main/main.cjs', import.meta.url), 'utf8');

/** @param {string} name Main 顶层函数名。 @returns {string} 完整函数源码。 */
function mainFunction(name) {
    const source = new RegExp(`^(?:async )?function ${name}\\([^\\r\\n]*\\) \\{[\\s\\S]*?^\\}`, 'm').exec(mainSource);
    assert.ok(source, `未找到 Main 函数 ${name}`);
    return source[0];
}

/**
 * @param {Object} options 窗口调用记录、渲染宿主、启动参数及唤醒函数。
 * @returns {Object} VM 上下文与窗口。窗口桩执行 Main 实际发送的脚本。
 */
function makeMain({ calls, wishHandle, openHandle, coldWake, wakeBridge }) {
    const renderer = vm.createContext({ __READNEST_BRIDGE_WISH__: wishHandle, __READNEST_BRIDGE_OPEN__: openHandle });
    class BrowserWindow {
        constructor(options) { this.visible = options.show; }
        minimized = false;
        isDestroyed() { return false; }
        isMinimized() { return this.minimized; }
        isVisible() { return this.visible; }
        once(_event, callback) { this.readyToShow = callback; }
        show() { calls.push('show'); this.visible = true; }
        restore() { calls.push('restore'); this.minimized = false; }
        focus() { calls.push('focus'); }
        webContents = { executeJavaScript: async (source) => vm.runInContext(source, renderer, { timeout: 1000 }) };
    }
    const context = vm.createContext({
        BrowserWindow, hasBridgeWakeFlag, createBridgeError, BRIDGE_ERROR_CODES, wakeBridge,
        process: { argv: coldWake ? ['readnest', '--bridge-wake'] : ['readnest'] },
        PRELOAD_PATH: 'fixture-preload.cjs', setTimeout, console: logger,
    });
    vm.runInContext([
        'delay', 'serializeBridgeTicket', 'waitForBridgeHost', 'bringMainWindowToFront',
        'openBridgeInRenderer', 'openBridgeWishInRenderer', 'createMainWindow', 'handleSecondInstance',
    ].map(mainFunction).join('\n'), context);
    const window = context.createMainWindow();
    context.mainWindow = window;
    window.readyToShow?.();
    return { context, window };
}

/** @param {string} dir 临时金库目录。 @returns {Object} 按相对路径保存的文件字节快照。 */
function vaultBytes(dir) {
    const files = fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((entry) => entry.isFile());
    return Object.fromEntries(files.map((entry) => {
        const file = path.join(entry.parentPath ?? entry.path, entry.name);
        return [path.relative(dir, file), fs.readFileSync(file)];
    }));
}

/**
 * @param {Object} t 测试上下文。
 * @param {{coldWake?: boolean, cancelReplyFails?: boolean}} [options] 启动方式与取消回包故障注入。
 * @returns {Promise<Object>} 临时金库、信箱及可观测调用轨迹。
 */
async function makeFixture(t, { coldWake = true, cancelReplyFails = false } = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-r029-'));
    const root = path.join(base, 'vault');
    const appDataRoot = path.join(base, 'app');
    const sourceRoot = path.join(base, 'source');
    for (const directory of [root, appDataRoot, sourceRoot]) fs.mkdirSync(directory);
    const vaultFs = createVaultFs();
    const store = createVaultStore({ now: nowIso, inspectCandidate: (candidate) => ({ ok: true, state: 'empty', root: candidate }) });
    t.after(() => {
        store.close();
        fs.rmSync(base, { recursive: true, force: true });
    });
    const bound = store.bind({ root, appDataRoot });
    assert.equal(bound.ok, true, bound.message);
    await store.initialize();
    const sourceRegistry = createSourceRegistry({ now: nowIso });
    const importFlow = createImportFlow({ store, vaultFs, sourceRegistry, now: nowIso });
    const calls = { window: [], open: [], reportOpenOutcome: [], parse: [], wishTickets: [], cancel: [] };
    const unexpected = (name) => () => assert.fail(`想读宿主调用了 ${name}`);
    const parseBook = (name, text) => {
        calls.parse.push({ name, text });
        const [format, content] = text.split(':');
        const parsed = { title: '潮汐', format, chapters: [{ title: '第一章', content }] };
        // R050 夹具随动：合成书源仍用于回执，解析桩为 EPUB 提供独立净化字节。
        if (format === 'epub') parsed.readerFile = new Blob([`R050 wish fixture reader copy: ${content}`]);
        return parsed;
    };
    const host = createBridgeWishHost({
        deepToRaw,
        parseBookFile: async (file) => parseBook(file.name, await file.text()),
        vault: {
            readSource({ sourceToken, offset, length }) {
                const entry = sourceRegistry.resolve(sourceToken);
                const bytes = fs.readFileSync(entry.realPath);
                const part = bytes.subarray(offset, offset + length);
                return { ok: true, value: { offset, length: part.length, totalBytes: bytes.length, base64: part.toString('base64') } };
            },
            import: async (payload) => ({ ok: true, value: await importFlow.startImport(payload) }),
            confirmOverwrite: async (payload) => {
                calls.cancel.push({ ...payload, pendingBeforeCancel: importFlow.pendingConfirmations() });
                const value = await importFlow.confirmOverwrite(payload);
                if (cancelReplyFails) throw new Error('注入取消回包失败');
                return { ok: true, value };
            },
            reportOpenOutcome: unexpected('reportOpenOutcome'),
            shelf: unexpected('shelf'),
        },
        openBook: unexpected('openBook'),
        setShelf: unexpected('setShelf'),
        confirm: unexpected('confirm'),
        showToast: unexpected('showToast'),
    });
    const mailbox = createBridgeMailbox({
        root: path.join(base, 'bridge-v1'), vaultFs, now: () => NOW, currentUser: 'chen',
        readAcl: (dir) => [
            `${dir} BUILTIN\\Administrators:(OI)(CI)(F)`,
            'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)', 'DESKTOP\\chen:(OI)(CI)(F)',
        ].join('\r\n'),
    });
    let wake;
    const { context, window } = makeMain({
        calls: calls.window,
        coldWake,
        wakeBridge: (origin) => wake(origin),
        wishHandle: (ticket) => {
            calls.wishTickets.push(ticket);
            return host.handle(ticket);
        },
        openHandle: async (ticket) => {
            calls.open.push(ticket);
            let receipt;
            if (ticket.mode === 'importAndOpen') {
                const source = sourceRegistry.resolve(ticket.sourceToken);
                const file = new File([fs.readFileSync(source.realPath)], ticket.displayName);
                const parsed = parseBook(file.name, await file.text());
                receipt = await importFlow.startImport({
                    sourceToken: ticket.sourceToken,
                    intent: 'open',
                    // R051 契约随动：开书桩沿用 Renderer 解析字节摘要载荷。
                    parse: await buildBoundBridgeParse(parsed, file, ticket.expectedSha256, deepToRaw),
                });
            } else {
                receipt = { result: 'already-exists', recordId: ticket.recordId, versionId: ticket.versionId };
            }
            const { recordId, versionId } = receipt;
            calls.reportOpenOutcome.push(recordId);
            const openResult = await importFlow.reportOpenOutcome({ recordId, versionId, opened: true });
            return { receipt, openResult };
        },
    });
    const dependencies = { store, vaultFs, sourceRegistry, importFlow, forbiddenRoots: [root, appDataRoot] };
    const openAction = createBridgeOpenAction({ ...dependencies, openInRenderer: context.openBridgeInRenderer });
    const wishAction = createBridgeWishAction({ ...dependencies, wishInRenderer: context.openBridgeWishInRenderer });
    const dispatchAction = createBridgeDispatchAction({ openAction, wishAction });
    const runner = createBridgeRunner({ mailbox, dispatchAction, logger });
    ({ wake } = createBridgeWakeController({ mailbox, runner, logger }));
    mailbox.ensureLayout();
    const paths = mailbox.paths();

    function request(id, relativePath, text, { action = 'addWish', format = 'epub', overrides = {} } = {}) {
        const requestId = `req_20261214_${id}`;
        const bytes = Buffer.from(text);
        fs.writeFileSync(path.join(sourceRoot, relativePath), bytes);
        const envelope = {
            requestId, protocolVersion: 1, issuedAt: nowIso(), expiresAt: new Date(NOW + 600000).toISOString(), action,
            source: { catalogEntryId: 'entry_001', root: sourceRoot, relativePath, format, expectedSha256: sha256Hex(bytes) },
            ...overrides,
        };
        fs.writeFileSync(path.join(paths.requestsDir, `${requestId}.json`), JSON.stringify(envelope));
        return requestId;
    }

    const receiptPath = (requestId) => path.join(paths.resultsDir, `${requestId}.json`);
    function receipt(requestId) {
        const result = JSON.parse(fs.readFileSync(receiptPath(requestId), 'utf8'));
        const checked = validateResultEnvelope(result);
        assert.equal(checked.ok, true, checked.message);
        return result;
    }

    return { root, store, importFlow, calls, context, window, wake, request, receipt, receiptPath };
}

test('冷启动首次入想读，无开书、进度、日志或窗口动作；同 requestId 原样回执', async (t) => {
    const f = await makeFixture(t);
    const id = f.request('first', '潮汐.epub', 'epub:潮声');
    const { report } = await f.wake('cold-start');
    assert.equal(report.completed, 1);
    const receipt = f.receipt(id);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.code, 'ok');
    assert.equal(receipt.committed, 'committed');
    assert.equal(receipt.result.outcome, 'imported');
    const record = f.store.readRecord(receipt.result.recordId);
    assert.equal(record.status, 'wish');
    assert.equal(record.position, null);
    assert.deepEqual(f.store.readManifest().logs, []);
    assert.deepEqual(f.calls.open, []);
    assert.deepEqual(f.calls.reportOpenOutcome, []);
    assert.deepEqual(f.calls.window, []);
    assert.equal(f.window.isVisible(), false);
    assert.equal(Object.hasOwn(f.calls.wishTickets[0], 'root'), false);
    // R051 契约随动：addWish 票据也携带绑定的原书摘要。
    assert.equal(f.calls.wishTickets[0].expectedSha256, sha256Hex(Buffer.from('epub:潮声')));

    const bytes = fs.readFileSync(f.receiptPath(id));
    const revision = f.store.currentRevision();
    const replay = await f.wake('cold-start');
    assert.equal(replay.report.duplicates, 1);
    assert.deepEqual(fs.readFileSync(f.receiptPath(id)), bytes);
    assert.equal(f.store.currentRevision(), revision);
    assert.equal(f.calls.wishTickets.length, 1);
});

test('读过后再加想读，同版本由 Main 复用，无窗口仍回执且保留进度与金库字节', async (t) => {
    const f = await makeFixture(t);
    // 先通过正常 open 动作入库并开读，建立工单「读过后再点加入」的前置。
    const id = f.request('seed', '潮汐.epub', 'epub:潮声', { action: 'open' });
    await f.wake('cold-start');
    const opened = f.receipt(id);
    assert.equal(opened.status, 'completed');
    assert.equal(opened.result.outcome, 'opened');
    const { recordId } = opened.result;
    const { status, versionId } = f.store.readRecord(recordId);
    assert.equal(status, 'active');
    const position = { cfi: 'epubcfi(/6/4)', index: 1, percent: 42.5 };
    await f.store.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS, operationId: 'op_r029_existing_progress', expectedRevision: f.store.currentRevision(),
        payload: { updates: [{ recordId, versionId, position }] },
    });

    const before = vaultBytes(f.root);
    // SPEC §27.9：同版本 addWish 在 Main 短路，保留活动状态和阅读位置。
    f.calls.window.length = 0;
    f.context.mainWindow = null;
    const repeat = f.request('repeat', '潮汐副本.epub', 'epub:潮声');
    const { report } = await f.context.handleSecondInstance(null, ['readnest', '--bridge-wake']);
    assert.equal(report.completed, 1);
    const receipt = f.receipt(repeat);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.code, 'ok');
    assert.equal(receipt.committed, 'committed');
    assert.equal(receipt.result.outcome, 'alreadyPresent');
    assert.equal(receipt.result.recordId, recordId);
    assert.equal(f.store.readRecord(recordId).status, 'active');
    assert.deepEqual(f.store.readRecord(recordId).position, position);
    assert.deepEqual(vaultBytes(f.root), before);
    assert.equal(f.calls.wishTickets.length, 0);
    assert.equal(f.calls.open.length, 1);
    assert.deepEqual(f.calls.reportOpenOutcome, [recordId]);
    assert.deepEqual(f.calls.window, []);
});

test('同格式冲突自动释放确认；异格式独立入库；未知扩展名解析后复用', async (t) => {
    const f = await makeFixture(t, { coldWake: false });
    assert.deepEqual(f.calls.window.splice(0), ['show'], '普通启动仍按 ready-to-show 显窗');
    f.window.minimized = true;
    const seed = f.request('seed', '潮汐.epub', 'epub:潮声');
    const secondWake = () => f.context.handleSecondInstance(null, ['readnest', '--bridge-wake']);
    await secondWake();
    const { recordId } = f.receipt(seed).result;
    const original = f.store.readRecord(recordId);
    const before = vaultBytes(f.root);
    const conflict = f.request('conflict', '潮汐修订.epub', 'epub:修订');
    await secondWake();
    const rejected = f.receipt(conflict);
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.code, 'wish-version-conflict');
    assert.equal(rejected.committed, 'uncommitted');
    assert.equal(rejected.result, undefined);
    assert.equal(f.calls.cancel.length, 1);
    assert.equal(f.calls.cancel[0].pendingBeforeCancel, 1);
    assert.equal(f.calls.cancel[0].decision, 'cancel');
    assert.equal(f.calls.cancel[0].expectedTargetVersionId, original.versionId);
    assert.equal(f.calls.cancel[0].expectedNewSourceSha256, sha256Hex(Buffer.from('epub:修订')));
    assert.equal(f.importFlow.pendingConfirmations(), 0);
    assert.deepEqual(f.store.readRecord(recordId), original);
    assert.deepEqual(vaultBytes(f.root), before);

    const unknown = f.request('unknown', '潮汐.bin', 'epub:潮声');
    await secondWake();
    assert.equal(f.calls.parse.at(-1).name, '潮汐.bin');
    assert.equal(f.receipt(unknown).result.outcome, 'alreadyPresent');
    assert.equal(f.receipt(unknown).result.recordId, recordId);
    assert.deepEqual(vaultBytes(f.root), before);

    const parallel = f.request('parallel', '潮汐.txt', 'txt:潮声', { format: 'txt' });
    await secondWake();
    const added = f.receipt(parallel);
    assert.equal(added.result.outcome, 'imported');
    assert.equal(added.result.format, 'txt');
    assert.equal(added.result.bookId, original.bookId);
    assert.notEqual(added.result.recordId, recordId);
    assert.equal(f.store.readRecord(added.result.recordId).status, 'wish');
    assert.deepEqual(f.calls.window, [], '二实例纯想读不显窗、不恢复、不聚焦');
    assert.equal(f.window.isMinimized(), true);
});

test('取消回包异常时仍回执同格式冲突', async (t) => {
    const f = await makeFixture(t, { cancelReplyFails: true });
    f.request('seed', '潮汐.epub', 'epub:潮声');
    await f.wake('cold-start');
    const id = f.request('conflict', '潮汐修订.epub', 'epub:修订');
    await f.wake('cold-start');
    assert.equal(f.calls.cancel[0].pendingBeforeCancel, 1);
    assert.equal(f.importFlow.pendingConfirmations(), 0);
    const receipt = f.receipt(id);
    assert.equal(receipt.status, 'rejected');
    assert.equal(receipt.code, 'wish-version-conflict');
    assert.equal(receipt.committed, 'uncommitted');
});

test('畸形与过期请求沿用认领错误；想读直接 open 失败，活动记录复用时恢复、显窗和聚焦各一次', async (t) => {
    const f = await makeFixture(t);
    const invalid = f.request('malformed', '潮汐.epub', 'epub:潮声', { action: 'archive' });
    const expired = f.request('expired', '潮汐.epub', 'epub:潮声', {
        overrides: { issuedAt: new Date(NOW - 120000).toISOString(), expiresAt: new Date(NOW - 60000).toISOString() },
    });
    const seed = f.request('seed', '潮汐.epub', 'epub:潮声');
    const { report } = await f.wake('cold-start');
    const failures = new Map(report.failures.map(({ requestId, stage, code }) => [requestId, { stage, code }]));
    assert.deepEqual(failures.get(invalid), { stage: 'claim', code: BRIDGE_ERROR_CODES.REQUEST_MALFORMED });
    assert.deepEqual(failures.get(expired), { stage: 'claim', code: BRIDGE_ERROR_CODES.REQUEST_EXPIRED });
    assert.equal(fs.existsSync(f.receiptPath(invalid)), false);
    assert.equal(fs.existsSync(f.receiptPath(expired)), false);
    assert.deepEqual(f.calls.window, []);

    const secondWake = () => f.context.handleSecondInstance(null, ['readnest', '--bridge-wake']);
    const wishRecordId = f.receipt(seed).result.recordId;
    // R025 护栏：直接 bridge-open 想读记录会发布失败回执，并保留 wish 状态。
    const openWish = f.request('open_wish', '潮汐.epub', 'epub:潮声', { action: 'open' });
    await secondWake();
    const failed = f.receipt(openWish);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.code, 'status-not-active');
    assert.equal(failed.committed, 'pending-verification');
    assert.equal(failed.result, undefined);
    assert.equal(f.store.readRecord(wishRecordId).status, 'wish');
    assert.equal(f.calls.open.length, 1);
    assert.deepEqual(f.calls.reportOpenOutcome, [wishRecordId]);

    // SPEC §27.9：open 唤醒可以激活窗口。用平行 TXT 版本走首开及活动记录复用。
    const openNew = f.request('open_new', '潮汐.txt', 'txt:潮声', { action: 'open', format: 'txt' });
    await secondWake();
    const opened = f.receipt(openNew);
    assert.equal(opened.status, 'completed');
    assert.equal(opened.result.outcome, 'opened');
    const { recordId } = opened.result;
    assert.equal(f.store.readRecord(recordId).status, 'active');

    f.calls.window.length = 0;
    f.window.minimized = true;
    f.window.visible = false;
    const reopen = f.request('reopen', '潮汐.txt', 'txt:潮声', { action: 'open', format: 'txt' });
    await secondWake();
    const reused = f.receipt(reopen);
    assert.equal(reused.status, 'completed');
    assert.equal(reused.result.outcome, 'alreadyPresent');
    assert.equal(reused.result.recordId, recordId);
    assert.deepEqual(f.calls.window, ['restore', 'show', 'focus']);
    assert.deepEqual(f.calls.open.map(({ mode }) => mode), ['openExisting', 'importAndOpen', 'openExisting']);
    assert.deepEqual(f.calls.reportOpenOutcome, [wishRecordId, recordId, recordId]);
});
