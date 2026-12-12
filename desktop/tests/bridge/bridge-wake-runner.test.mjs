/**
 * @module desktop/tests/bridge/bridge-wake-runner
 * @description R022 D1 唤醒与认领驱动契约测试：固定 flag 识别、wake 前零磁盘触碰、
 * 单次扫描的确定性顺序与幂等、过期/畸形既有错误码、addWish 显式未支持终态、
 * 未接线动作不伪造回执、ACL 拒绝如实反映到状态面。
 *
 * 运行：`node --test desktop/tests/bridge/bridge-wake-runner.test.mjs`
 * 边界：全部在 `.rn-qa/bridge-tmp/` 下建临时信箱，不创建也不写入 `%LOCALAPPDATA%/ReadNest/bridge-v1` 正式位；
 * ACL 文本为注入 fixture；不启动 Electron、不跑真实导入口。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createVaultFs } = require('../../src/main/vault/vault-fs.cjs');
const { createBridgeMailbox } = require('../../src/main/bridge/bridge-mailbox.cjs');
const { BRIDGE_ERROR_CODES } = require('../../src/main/bridge/bridge-errors.cjs');
const { validateResultEnvelope } = require('../../src/main/bridge/bridge-envelope.cjs');
const {
    BRIDGE_WAKE_FLAG,
    ADD_WISH_UNSUPPORTED_RECEIPT,
    hasBridgeWakeFlag,
    createBridgeRunner,
    createBridgeWakeController,
} = require('../../src/main/bridge/bridge-runner.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'bridge-tmp');
const FIXED_NOW = Date.parse('2026-12-13T00:00:00.000Z');
const SILENT_LOGGER = { log() {}, error() {} };

/**
 * @param {string} dir 目录绝对路径。
 * @returns {string} 私有 ACL 文本。
 */
function privateAcl(dir) {
    return [
        `${dir} BUILTIN\\Administrators:(OI)(CI)(F)`,
        'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
        'DESKTOP\\chen:(OI)(CI)(F)',
    ].join('\r\n');
}

/**
 * @param {string} dir 目录绝对路径。
 * @returns {string} 对 Everyone 开放修改权限的 ACL 文本。
 */
function publicAcl(dir) {
    return [
        `${dir} BUILTIN\\Administrators:(OI)(CI)(F)`,
        'Everyone:(OI)(CI)(M)',
        'DESKTOP\\chen:(OI)(CI)(F)',
    ].join('\r\n');
}

/**
 * @returns {{root: string, mailbox: Object, paths: Object}} 临时信箱。
 */
function makeMailbox() {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = fs.mkdtempSync(path.join(TEMP_BASE, 'wake-runner-'));
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => FIXED_NOW,
        readAcl: (dir) => privateAcl(dir),
        currentUser: 'chen',
    });
    return { root, mailbox, paths: mailbox.paths() };
}

/**
 * @param {string} requestId 请求 ID。
 * @param {string} [action] 请求动作。
 * @param {Object} [overrides] 顶层覆盖。
 * @returns {Object} 合法请求信封。
 */
function makeRequest(requestId, action = 'addWish', overrides = {}) {
    return {
        protocolVersion: 1,
        requestId,
        issuedAt: new Date(FIXED_NOW).toISOString(),
        expiresAt: new Date(FIXED_NOW + 10 * 60 * 1000).toISOString(),
        action,
        source: {
            catalogEntryId: 'entry-001',
            root: 'C:\\Users\\chen\\OneDrive\\Book',
            relativePath: '文学/潮汐.epub',
            format: 'epub',
            expectedSha256: 'a'.repeat(64),
        },
        ...overrides,
    };
}

/**
 * @param {Object} paths 信箱路径表。
 * @param {Object} envelope 请求信封。
 * @returns {string} 请求文件绝对路径。
 */
function writeRequest(paths, envelope) {
    fs.mkdirSync(paths.requestsDir, { recursive: true });
    const target = path.join(paths.requestsDir, `${envelope.requestId}.json`);
    fs.writeFileSync(target, `${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
    return target;
}

/**
 * @param {Object} paths 信箱路径表。
 * @param {string} requestId 请求 ID。
 * @param {string} text 原始文本。
 * @returns {string} 请求文件绝对路径。
 */
function writeRawRequest(paths, requestId, text) {
    fs.mkdirSync(paths.requestsDir, { recursive: true });
    const target = path.join(paths.requestsDir, `${requestId}.json`);
    fs.writeFileSync(target, text, 'utf8');
    return target;
}

/**
 * @param {Object} paths 信箱路径表。
 * @param {string} requestId 请求 ID。
 * @returns {Object|null} 已解析回执；不存在时返回 `null`。
 */
function readResult(paths, requestId) {
    const target = path.join(paths.resultsDir, `${requestId}.json`);
    if (!fs.existsSync(target)) return null;
    return JSON.parse(fs.readFileSync(target, 'utf8'));
}

test('wake flag：冷启动与 second-instance argv 命中同一固定 flag，普通启动不触发', () => {
    assert.equal(BRIDGE_WAKE_FLAG, '--bridge-wake');
    assert.equal(hasBridgeWakeFlag(['C:\\Apps\\ReadNest.exe', '--bridge-wake']), true);
    assert.equal(hasBridgeWakeFlag(['C:\\Apps\\ReadNest.exe', '--allow-file-access-from-files', '--bridge-wake']), true);
    assert.equal(hasBridgeWakeFlag(['C:\\Apps\\ReadNest.exe']), false);
    assert.equal(hasBridgeWakeFlag(['C:\\Apps\\ReadNest.exe', '--bridge-wake-extra']), false);
    assert.equal(hasBridgeWakeFlag(undefined), false);
    assert.equal(hasBridgeWakeFlag('--bridge-wake'), false);
});

test('无唤醒不建布局：runner 扫描前不 ensureLayout，wake 才显式建立', async () => {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = path.join(TEMP_BASE, `no-wake-${process.pid}-${Date.now()}`);
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => FIXED_NOW,
        readAcl: (dir) => privateAcl(dir),
        currentUser: 'chen',
    });
    const runner = createBridgeRunner({ mailbox, logger: SILENT_LOGGER });

    assert.equal(mailbox.status().state, 'absent');
    assert.equal(fs.existsSync(root), false);

    const report = await runner.scanOnce();
    assert.equal(report.scanned, 0);
    assert.equal(fs.existsSync(root), false);

    const controller = createBridgeWakeController({ mailbox, runner, logger: SILENT_LOGGER });
    const result = await controller.wake('cold-start');
    assert.equal(result.state, 'scanned');
    assert.equal(fs.existsSync(path.join(root, 'requests')), true);
    assert.equal(mailbox.status().state, 'ready');
});

test('wake 幂等：并发唤醒共用一次 ensureLayout 与一次扫描', async () => {
    let layouts = 0;
    let scans = 0;
    const mailbox = {
        ensureLayout: () => { layouts += 1; },
        status: () => ({ state: 'ready' }),
    };
    const runner = {
        scanOnce: async () => {
            scans += 1;
            await new Promise((resolve) => setTimeout(resolve, 20));
            return { scanned: 0 };
        },
    };
    const controller = createBridgeWakeController({ mailbox, runner, logger: SILENT_LOGGER });

    const first = controller.wake('cold-start');
    const second = controller.wake('second-instance');
    assert.equal(first, second);
    await Promise.all([first, second]);
    assert.equal(layouts, 1);
    assert.equal(scans, 1);

    await controller.wake('manual');
    assert.equal(layouts, 2);
    assert.equal(scans, 2);
});

test('runner 按文件名升序认领，同 requestId 重扫返回既有回执而不二次分发', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    const laterId = 'req_20261213_bbbbbbbb';
    const earlierId = 'req_20261213_aaaaaaaa';
    writeRequest(paths, makeRequest(laterId));
    writeRequest(paths, makeRequest(earlierId));

    const dispatched = [];
    const runner = createBridgeRunner({
        mailbox,
        dispatchAction: ({ requestId }) => {
            dispatched.push(requestId);
            return { status: 'rejected', code: BRIDGE_ERROR_CODES.REQUEST_MALFORMED, committed: 'uncommitted' };
        },
        logger: SILENT_LOGGER,
    });

    const first = await runner.scanOnce();
    assert.deepEqual(dispatched, [earlierId, laterId]);
    assert.equal(first.scanned, 2);
    assert.equal(first.claimed, 2);
    assert.equal(first.completed, 2);
    assert.equal(first.failures.length, 0);

    const second = await runner.scanOnce();
    assert.equal(second.duplicates, 2);
    assert.equal(dispatched.length, 2);
    assert.equal(readResult(paths, earlierId).requestId, earlierId);
    assert.equal(readResult(paths, laterId).requestId, laterId);
});

test('过期、畸形信封与非法文件名走 mailbox 既有稳定码，不伪造回执', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    const expiredId = 'req_20261213_expired1';
    const malformedId = 'req_20261213_malform1';
    writeRequest(paths, makeRequest(expiredId, 'addWish', {
        issuedAt: new Date(FIXED_NOW - 20 * 60 * 1000).toISOString(),
        expiresAt: new Date(FIXED_NOW - 10 * 60 * 1000).toISOString(),
    }));
    writeRawRequest(paths, malformedId, '{ not-json');
    writeRawRequest(paths, 'bad', '{}');

    const runner = createBridgeRunner({ mailbox, logger: SILENT_LOGGER });
    const report = await runner.scanOnce();
    const failures = new Map(report.failures.map((failure) => [failure.requestId, failure]));

    assert.equal(failures.get(expiredId).stage, 'claim');
    assert.equal(failures.get(expiredId).code, BRIDGE_ERROR_CODES.REQUEST_EXPIRED);
    assert.equal(failures.get(malformedId).stage, 'claim');
    assert.equal(failures.get(malformedId).code, BRIDGE_ERROR_CODES.REQUEST_MALFORMED);
    assert.equal(failures.get('bad').stage, 'claim');
    assert.equal(failures.get('bad').code, BRIDGE_ERROR_CODES.REQUEST_ID_INVALID);
    assert.equal(report.completed, 0);
    assert.equal(readResult(paths, expiredId), null);
    assert.equal(readResult(paths, malformedId), null);
});

test('addWish 首轮返回显式未支持终态，不假执行', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    const requestId = 'req_20261213_addwish1';
    writeRequest(paths, makeRequest(requestId, 'addWish'));

    const runner = createBridgeRunner({ mailbox, logger: SILENT_LOGGER });
    const report = await runner.scanOnce();
    const receipt = readResult(paths, requestId);

    assert.equal(report.completed, 1);
    assert.equal(report.rejected, 1);
    assert.equal(receipt.status, ADD_WISH_UNSUPPORTED_RECEIPT.status);
    assert.equal(receipt.code, ADD_WISH_UNSUPPORTED_RECEIPT.code);
    assert.equal(receipt.code, BRIDGE_ERROR_CODES.REQUEST_MALFORMED);
    assert.equal(receipt.committed, 'uncommitted');
    assert.equal(receipt.result, undefined);
    assert.equal(validateResultEnvelope(receipt).ok, true);
});

test('open 在 D1 没有执行器：只记失败，不伪造回执', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    const requestId = 'req_20261213_openreq1';
    writeRequest(paths, makeRequest(requestId, 'open'));

    const runner = createBridgeRunner({ mailbox, logger: SILENT_LOGGER });
    const report = await runner.scanOnce();

    assert.equal(report.completed, 0);
    assert.equal(report.failures.length, 1);
    assert.equal(report.failures[0].stage, 'dispatch');
    assert.equal(report.failures[0].code, 'action-not-wired');
    assert.equal(readResult(paths, requestId), null);
});

test('ACL 拒绝如实反映到 status 面，且不建正式目录', async () => {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = path.join(TEMP_BASE, `acl-${process.pid}-${Date.now()}`);
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => FIXED_NOW,
        readAcl: (dir) => publicAcl(dir),
        currentUser: 'chen',
    });
    const runner = createBridgeRunner({ mailbox, logger: SILENT_LOGGER });
    const controller = createBridgeWakeController({ mailbox, runner, logger: SILENT_LOGGER });

    const result = await controller.wake('cold-start');
    assert.equal(result.state, 'layout-rejected');
    assert.equal(result.code, BRIDGE_ERROR_CODES.ACL_REJECTED);
    assert.equal(mailbox.status().state, 'rejected');
    assert.equal(mailbox.status().code, BRIDGE_ERROR_CODES.ACL_REJECTED);
    assert.equal(fs.existsSync(root), false);
});
