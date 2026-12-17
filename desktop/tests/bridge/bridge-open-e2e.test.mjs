/**
 * @module desktop/tests/bridge/bridge-open-e2e
 * @description R022 D2 bridge-v1 `open` 端到端回归：临时书库单本 EPUB + 临时金库，
 * 覆盖首开（imported→opened）、退出后新 requestId 重开同版本、同 requestId 重投、
 * 引擎打开失败 `OPEN_FAILED`，并断言共用样例文档可过同一信封校验器。
 *
 * 运行：`node --test desktop/tests/bridge/bridge-open-e2e.test.mjs`
 * 边界：全部夹具在系统临时目录；不启动 Electron、不触碰真实金库/书库/正式信箱位、不跑 MBS。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createBridgeOpenHost } from '../../src/renderer/bridge-open-host.mjs';
import { parseBookFile } from '../../../js/core/file-importer.js';
import { deepToRaw } from '../../../js/utils/raw.js';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { DOMParser } = require('@xmldom/xmldom');
const { createVaultStore } = require('../../src/main/vault/vault-store.cjs');
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');
const { createImportFlow } = require('../../src/main/import/import-flow.cjs');
const { createBridgeMailbox } = require('../../src/main/bridge/bridge-mailbox.cjs');
const { BRIDGE_ERROR_CODES } = require('../../src/main/bridge/bridge-errors.cjs');
const { validateRequestEnvelope, validateResultEnvelope } = require('../../src/main/bridge/bridge-envelope.cjs');
const {
    createBridgeOpenAction,
    createBridgeDispatchAction,
    createBridgeRunner,
} = require('../../src/main/bridge/bridge-runner.cjs');
const { COMMAND_TYPES } = require('../../src/main/vault/vault-reducer.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const FIXED_NOW = Date.parse('2026-12-13T00:00:00.000Z');
const SILENT_LOGGER = { log() {}, error() {} };
const MAIN_SOURCE_PATH = path.join(REPO_ROOT, 'desktop', 'src', 'main', 'main.cjs');
const TICKET_PLACEHOLDER = '__READNEST_TICKET__';

/** @type {{probeSource: string, invokeSource: string}|null} 从 Main 源码抽取的注入串缓存。 */
let cachedInjectedScripts = null;

/**
 * 读取 Main 实际下发给 `executeJavaScript` 的两段字符串，供测试做真实 JS 解析。
 * 探测串按源码里的字符串字面量取原值；票据模板只把 `${...}` 插值替换成占位标识符，
 * 票据数据永远不进入代码位置。结构缺失时直接失败，避免桩静默空转。
 * @returns {{probeSource: string, invokeSource: string}} 就绪探测表达式与票据调用表达式。
 */
function loadMainBridgeInjectedScripts() {
    if (cachedInjectedScripts) return cachedInjectedScripts;
    const source = fs.readFileSync(MAIN_SOURCE_PATH, 'utf8');
    const probeLiteral = /executeJavaScript\(\s*('(?:[^'\\]|\\.)*')\s*,\s*true,?\s*\)/.exec(source);
    assert.ok(probeLiteral, 'main.cjs 缺少 open 就绪探测注入串');
    const probeSource = vm.runInNewContext(probeLiteral[1]);
    assert.equal(typeof probeSource, 'string', '探测注入串必须是字符串字面量');
    assert.ok(probeSource.includes('__READNEST_BRIDGE_OPEN__'), '探测注入串未指向 open 宿主');
    const invokeLiteral = /executeJavaScript\(\s*(`(?:[^`\\]|\\.)*`)\s*,\s*true\s*\)/.exec(source);
    assert.ok(invokeLiteral, 'main.cjs 缺少 open 票据注入模板');
    const invokeSource = invokeLiteral[1].slice(1, -1).replace(/\$\{[^{}]*\}/g, TICKET_PLACEHOLDER);
    assert.ok(invokeSource.includes(TICKET_PLACEHOLDER), '票据模板未找到插值占位');
    assert.ok(!invokeSource.includes('${'), '票据模板仍有未替换的插值表达式');
    cachedInjectedScripts = { probeSource, invokeSource };
    return cachedInjectedScripts;
}

// file-importer 只在浏览器里跑 DOM 解析；这里补最小查询方法，不引入 jsdom。
const sampleDocument = new DOMParser().parseFromString('<a/>', 'application/xml');
const documentProto = Object.getPrototypeOf(sampleDocument);
documentProto.querySelectorAll = function querySelectorAll(selector) {
    const result = [];
    for (const tag of String(selector).split(',').map(part => part.trim()).filter(Boolean)) {
        result.push(...this.getElementsByTagNameNS('*', tag));
    }
    return result;
};
documentProto.querySelector = function querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
};
Object.getPrototypeOf(sampleDocument.documentElement).remove = function remove() {
    this.parentNode?.removeChild(this);
};
globalThis.DOMParser = DOMParser;
globalThis.JSZip = JSZip;

/**
 * @param {Object} t node:test 上下文。
 * @param {string} prefix 目录前缀。
 * @returns {string} 临时目录。
 */
function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/**
 * @param {string} dir 目录。
 * @returns {string} 私有 ACL 文本（仅注入 mailbox 校验器）。
 */
function privateAcl(dir) {
    return [
        `${dir} BUILTIN\\Administrators:(OI)(CI)(F)`,
        'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
        'DESKTOP\\chen:(OI)(CI)(F)',
    ].join('\r\n');
}

/**
 * @returns {Promise<Buffer>} 可被 file-importer 解析的单章 EPUB。
 */
async function buildEpub() {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    zip.file('OPS/content.opf', '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">r022-open</dc:identifier><dc:title>潮汐</dc:title><dc:creator>测试作者</dc:creator><dc:language>zh</dc:language></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>');
    zip.file('OPS/ch1.xhtml', '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章</h1><p>潮声从远处传来。</p></body></html>');
    return zip.generateAsync({ type: 'nodebuffer' });
}

/**
 * @param {Object} t 测试上下文。
 * @param {string} root 金库根。
 * @param {string} appDataRoot 应用资料根。
 * @returns {Promise<Object>} 已初始化金库；环境不满足时返回 null 并 skip。
 */
async function openVault(t, root, appDataRoot) {
    const inspectCandidate = (candidate) => ({
        ok: true,
        state: fs.existsSync(path.join(candidate, 'vault.json')) ? 'existing' : 'empty',
        root: candidate,
    });
    const store = createVaultStore({ now: () => new Date(FIXED_NOW).toISOString(), inspectCandidate });
    const bound = store.bind({ root, appDataRoot });
    if (!bound.ok && bound.code === 'layout-rejected-unsupported-volume') {
        t.skip(`当前卷不支持金库布局：${bound.code}`);
        return null;
    }
    assert.equal(bound.ok, true, bound.message);
    if (store.status().state === 'uninitialized') await store.initialize();
    return store;
}

/**
 * @param {{store: Object, registry: Object, importFlow: Object, parsedCalls: Object}} options 金库依赖。
 * @returns {Object} 与 preload 形状一致的渲染侧金库桥。
 */
function makeRendererVault({ store, registry, importFlow, parsedCalls }) {
    const fail = (error) => ({ ok: false, code: error?.code || 'vault-error', message: error?.message || String(error) });
    return {
        readSource: async ({ sourceToken, offset = 0, length = 0 }) => {
            const entry = registry.resolve(sourceToken);
            if (!entry) return { ok: false, code: 'source-not-found', message: '书源令牌无效。' };
            const bytes = fs.readFileSync(entry.realPath);
            const end = Math.min(offset + length, bytes.length);
            return {
                ok: true,
                value: {
                    offset,
                    length: end - offset,
                    totalBytes: bytes.length,
                    sha256: null,
                    format: path.extname(entry.fileName).slice(1),
                    base64: bytes.subarray(offset, end).toString('base64'),
                },
            };
        },
        import: async (payload) => {
            try {
                return { ok: true, value: await importFlow.startImport(payload) };
            } catch (error) {
                return fail(error);
            }
        },
        confirmOverwrite: async (payload) => {
            try {
                return { ok: true, value: await importFlow.confirmOverwrite(payload) };
            } catch (error) {
                return fail(error);
            }
        },
        reportOpenOutcome: async (payload) => {
            parsedCalls.reportOpenOutcome.push(payload);
            try {
                return { ok: true, value: await importFlow.reportOpenOutcome(payload) };
            } catch (error) {
                return fail(error);
            }
        },
        shelf: async () => {
            const manifest = store.readManifest();
            return {
                ok: true,
                value: {
                    status: store.status(),
                    books: manifest ? manifest.books.map((book) => ({ ...book })) : [],
                },
            };
        },
    };
}

/**
 * @param {{root: string, requestId: string, relativePath: string, expectedSha256?: string}} options 请求要素。
 * @returns {Object} 合法请求信封。
 */
function makeRequest({ root, requestId, relativePath, expectedSha256 }) {
    const request = {
        protocolVersion: 1,
        requestId,
        issuedAt: new Date(FIXED_NOW).toISOString(),
        expiresAt: new Date(FIXED_NOW + 10 * 60 * 1000).toISOString(),
        action: 'open',
        source: {
            catalogEntryId: 'entry_0001',
            root,
            relativePath,
            format: 'epub',
        },
    };
    if (expectedSha256) request.source.expectedSha256 = expectedSha256;
    return request;
}

/**
 * @param {Object} paths 信箱路径。
 * @param {Object} request 请求信封。
 * @returns {void}
 */
function writeRequest(paths, request) {
    fs.mkdirSync(paths.requestsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.requestsDir, `${request.requestId}.json`), `${JSON.stringify(request, null, 2)}\n`, 'utf8');
}

/**
 * @param {Object} paths 信箱路径。
 * @param {string} requestId 请求 ID。
 * @returns {Object|null} 已解析回执。
 */
function readResult(paths, requestId) {
    const target = path.join(paths.resultsDir, `${requestId}.json`);
    if (!fs.existsSync(target)) return null;
    return JSON.parse(fs.readFileSync(target, 'utf8'));
}

/**
 * @param {{store: Object, sourceDir: string, sourcePath: string, mailboxRoot: string, failOpen?: boolean}} options 运行期依赖。
 * @returns {Promise<Object>} 完整 Main 执行链与观测点。
 */
async function makeRuntime({ store, sourceDir, sourcePath, mailboxRoot, failOpen = false }) {
    const vaultFs = createVaultFs();
    const registry = createSourceRegistry({ now: () => new Date(FIXED_NOW).toISOString() });
    const importFlow = createImportFlow({ store, vaultFs, sourceRegistry: registry, now: () => new Date(FIXED_NOW).toISOString() });
    const parsedCalls = { reportOpenOutcome: [] };
    const opened = [];
    const tickets = [];
    const vault = makeRendererVault({ store, registry, importFlow, parsedCalls });
    const host = createBridgeOpenHost({
        vault,
        parseBookFile,
        deepToRaw,
        openBook: async (book) => {
            opened.push({
                recordId: book.recordId,
                versionId: book.versionId,
                lastCfi: book.lastCfi || null,
                currentChapter: book.currentChapter,
                progress: book.progress,
            });
            if (failOpen) throw new Error('注入的坏引擎路径：打开失败。');
            return true;
        },
        confirm: async () => true,
        setShelf: () => {},
        showToast: () => {},
    });
    const { probeSource, invokeSource } = loadMainBridgeInjectedScripts();
    const openHostContext = vm.createContext({ hostHandle: host.handle });
    vm.runInContext('globalThis.__READNEST_BRIDGE_OPEN__ = globalThis.hostHandle;', openHostContext);
    const probeScript = new vm.Script(probeSource, { filename: 'main.cjs#open-ready-probe' });
    const invokeScript = new vm.Script(invokeSource, { filename: 'main.cjs#open-ticket-invoke' });
    const openAction = createBridgeOpenAction({
        store,
        vaultFs,
        sourceRegistry: registry,
        importFlow,
        openInRenderer: async (ticket) => {
            tickets.push(ticket);
            // 按 Main 的真实字符串通道执行：两段注入串先经 JS 解析，再在渲染侧上下文里求值。
            const ready = probeScript.runInContext(openHostContext, { timeout: 1000 });
            if (ready !== true) throw new Error('渲染侧开书宿主未就绪。');
            openHostContext[TICKET_PLACEHOLDER] = ticket;
            try {
                return await invokeScript.runInContext(openHostContext, { timeout: 1000 });
            } finally {
                delete openHostContext[TICKET_PLACEHOLDER];
            }
        },
        forbiddenRoots: () => [store.vaultRoot()],
        fs,
    });

    const mailbox = createBridgeMailbox({
        vaultFs,
        root: mailboxRoot,
        now: () => FIXED_NOW,
        readAcl: (dir) => privateAcl(dir),
        currentUser: 'chen',
    });
    mailbox.ensureLayout();
    const runner = createBridgeRunner({
        mailbox,
        dispatchAction: createBridgeDispatchAction({ openAction }),
        logger: SILENT_LOGGER,
    });
    return { vaultFs, registry, importFlow, parsedCalls, opened, tickets, mailbox, runner, sourcePath };
}

test('Main open 注入串可通过真实 JS 解析', () => {
    const { probeSource, invokeSource } = loadMainBridgeInjectedScripts();
    assert.doesNotThrow(() => new vm.Script(probeSource), `探测串语法错误：${probeSource}`);
    assert.doesNotThrow(() => new vm.Script(invokeSource), `票据调用串语法错误：${invokeSource}`);
});

test('bridge open 四场景与样例契约', async (t) => {
    const root = makeTempDir(t, 'readnest-r022-open-vault-');
    const appDataRoot = makeTempDir(t, 'readnest-r022-open-app-');
    const sourceDir = makeTempDir(t, 'readnest-r022-open-src-');
    const sourcePath = path.join(sourceDir, '潮汐.epub');
    const mailboxRoot = path.join(makeTempDir(t, 'readnest-r022-open-mail-'), 'bridge-v1');
    const bytes = await buildEpub();
    fs.writeFileSync(sourcePath, bytes);
    const sourceSha256 = sha256Hex(bytes);

    let store = await openVault(t, root, appDataRoot);
    if (!store) return;
    let runtime = await makeRuntime({ store, sourceDir, sourcePath, mailboxRoot });
    const paths = runtime.mailbox.paths();

    const firstRequest = makeRequest({ root: sourceDir, requestId: 'req_20261213_e2e_first', relativePath: '潮汐.epub', expectedSha256: sourceSha256 });
    const validatedRequest = validateRequestEnvelope(firstRequest);
    assert.equal(validatedRequest.ok, true, validatedRequest.message);
    writeRequest(paths, firstRequest);

    const first = await runtime.runner.scanOnce();
    assert.equal(first.completed, 1);
    assert.equal(first.failures.length, 0, JSON.stringify(first.failures));
    const firstReceipt = readResult(paths, firstRequest.requestId);
    assert.equal(validateResultEnvelope(firstReceipt).ok, true);
    assert.equal(firstReceipt.status, 'completed');
    assert.equal(firstReceipt.code, 'ok');
    assert.equal(firstReceipt.committed, 'committed');
    assert.equal(firstReceipt.result.vaultId, store.status().vaultId);
    assert.equal(firstReceipt.result.revision, store.currentRevision());
    assert.equal(firstReceipt.result.sourceSha256, sourceSha256);
    assert.equal(firstReceipt.result.format, 'epub');
    assert.equal(firstReceipt.result.outcome, 'opened');
    assert.match(firstReceipt.result.bookId, /^bk_st_[0-9a-f]{16}$/);
    assert.equal(runtime.opened.length, 1);
    assert.equal(runtime.opened[0].recordId, firstReceipt.result.recordId);
    assert.equal(runtime.tickets[0].mode, 'importAndOpen');
    // R051 契约随动：票据绑定 Main 实读原书摘要。
    assert.equal(runtime.tickets[0].expectedSha256, sourceSha256);
    assert.equal(Object.prototype.hasOwnProperty.call(runtime.tickets[0], 'root'), false);
    assert.equal(JSON.stringify(firstReceipt).includes(sourceDir), false, '回执不得泄漏源根绝对路径');
    const record = store.readRecord(firstReceipt.result.recordId);
    assert.equal(record.source.sha256, sourceSha256);

    const revisionAfterFirst = store.currentRevision();
    const replay = await runtime.runner.scanOnce();
    assert.equal(replay.duplicates, 1);
    assert.equal(store.currentRevision(), revisionAfterFirst, '同 requestId 重投不得推进金库 revision');
    assert.deepEqual(readResult(paths, firstRequest.requestId), firstReceipt);
    assert.equal(runtime.opened.length, 1, '同 requestId 重投不得再次打开阅读界面');

    await store.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS,
        operationId: 'op_r022_open_progress',
        expectedRevision: store.currentRevision(),
        payload: {
            updates: [{
                recordId: firstReceipt.result.recordId,
                versionId: `${sourceSha256}:epub`,
                position: { cfi: 'epubcfi(/6/4)', index: 1, percent: 42.5 },
            }],
        },
    });
    const revisionAfterProgress = store.currentRevision();
    store.close();

    store = await openVault(t, root, appDataRoot);
    if (!store) return;
    runtime = await makeRuntime({ store, sourceDir, sourcePath, mailboxRoot });
    const reopenPaths = runtime.mailbox.paths();
    assert.equal(store.readRecord(firstReceipt.result.recordId).position.cfi, 'epubcfi(/6/4)');

    const reopenRequest = makeRequest({ root: sourceDir, requestId: 'req_20261213_e2e_reopen', relativePath: '潮汐.epub', expectedSha256: sourceSha256 });
    writeRequest(reopenPaths, reopenRequest);
    const reopened = await runtime.runner.scanOnce();
    assert.equal(reopened.completed, 1);
    assert.equal(reopened.failures.length, 0, JSON.stringify(reopened.failures));
    const reopenReceipt = readResult(reopenPaths, reopenRequest.requestId);
    assert.equal(validateResultEnvelope(reopenReceipt).ok, true);
    assert.equal(reopenReceipt.status, 'completed');
    assert.equal(reopenReceipt.result.outcome, 'alreadyPresent');
    assert.equal(reopenReceipt.result.recordId, firstReceipt.result.recordId);
    assert.ok(reopenReceipt.result.revision >= revisionAfterProgress, '重开不得回拨 revision');
    assert.equal(runtime.opened[0].lastCfi, 'epubcfi(/6/4)');
    assert.equal(runtime.opened[0].currentChapter, 1);
    assert.equal(runtime.opened[0].progress, 42.5);
    assert.equal(store.readRecord(firstReceipt.result.recordId).position.percent, 42.5, '续读位置不得回退');

    const revisionAfterReopen = store.currentRevision();
    runtime.opened.length = 0;
    const failRequest = makeRequest({ root: sourceDir, requestId: 'req_20261213_e2e_fail', relativePath: '潮汐.epub', expectedSha256: sourceSha256 });
    writeRequest(reopenPaths, failRequest);
    runtime = await makeRuntime({ store, sourceDir, sourcePath, mailboxRoot, failOpen: true });
    const failed = await runtime.runner.scanOnce();
    assert.equal(failed.completed, 1);
    assert.equal(failed.failures.length, 0, JSON.stringify(failed.failures));
    const failReceipt = readResult(reopenPaths, failRequest.requestId);
    assert.equal(validateResultEnvelope(failReceipt).ok, true);
    assert.equal(failReceipt.status, 'failed');
    assert.equal(failReceipt.code, 'open-failed');
    assert.equal(failReceipt.committed, 'committed', '导入已提交时不得假称未提交');
    assert.equal(failReceipt.result.recordId, firstReceipt.result.recordId);
    assert.equal(failReceipt.result.sourceSha256, sourceSha256);
    assert.ok(failReceipt.result.revision >= revisionAfterReopen);
    store.close();
});

test('样例文档内嵌 JSON 逐条通过 v1 校验器', () => {
    const markdown = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'bridge-v1-请求回执样例.md'), 'utf8');
    const blocks = [...markdown.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map((match) => JSON.parse(match[1]));
    const requests = blocks.filter((block) => typeof block.action === 'string');
    const results = blocks.filter((block) => typeof block.status === 'string');
    assert.ok(requests.length >= 2, '样例至少要有两例请求');
    assert.ok(results.length >= 2, '样例至少要有两例回执');
    for (const request of requests) {
        const checked = validateRequestEnvelope(request);
        assert.equal(checked.ok, true, `${request.requestId}: ${checked.message}`);
    }
    for (const result of results) {
        const checked = validateResultEnvelope(result);
        assert.equal(checked.ok, true, `${result.requestId}: ${checked.message}`);
    }
    const firstResult = results.find((result) => result.requestId === 'req_20261213_first_open_001' && result.result?.outcome === 'opened');
    const replayResult = results.filter((result) => result.requestId === 'req_20261213_first_open_001').at(-1);
    assert.deepEqual(replayResult, firstResult, '同 requestId 重投样例必须返回既有结果');
    assert.equal(results.find((result) => result.requestId === 'req_20261213_reopen_002').result.outcome, 'alreadyPresent');
    assert.equal(results.find((result) => result.requestId === 'req_20261213_open_fail_003').code, 'open-failed');
    assert.equal(results.find((result) => result.requestId === 'req_20261213_open_fail_003').committed, 'committed');
});
