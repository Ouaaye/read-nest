/**
 * @module desktop/tests/bridge/bridge-mailbox
 * @description bridge-v1 信箱生命周期契约测试：布局与 ACL fail-closed、认领、幂等重放、载荷冲突、
 * 过期与超限拒绝、原子回执发布与回读确认、孤儿治理不误删对端在途件。
 *
 * 运行：`node --test desktop/tests/bridge/bridge-mailbox.test.mjs`
 * 边界：全部在 `.rn-qa/bridge-tmp/` 下建临时信箱，不创建也不写入 `%LOCALAPPDATA%/ReadNest/bridge-v1` 正式位；
 * ACL 文本为注入 fixture；书架对端未实现，任何端到端断言都不写。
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

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'bridge-tmp');

const REQUEST_ID = 'req_20261210_abcdef01';
const OTHER_REQUEST_ID = 'req_20261210_abcdef02';

/** 固定时钟起点：取加载时刻，避免与 `utimes` 造出的文件年龄产生时钟偏差。 */
const BASE_NOW = Date.now();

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
 * @param {Object} [overrides] 顶层覆盖。
 * @param {Object} [sourceOverrides] `source` 覆盖。
 * @returns {Object} 请求信封。
 */
function makeRequest(overrides = {}, sourceOverrides = {}) {
    return {
        protocolVersion: 1,
        requestId: REQUEST_ID,
        issuedAt: new Date(BASE_NOW).toISOString(),
        expiresAt: new Date(BASE_NOW + 10 * 60 * 1000).toISOString(),
        action: 'addWish',
        source: {
            catalogEntryId: 'entry-001',
            root: 'C:\\Users\\chen\\OneDrive\\Book',
            relativePath: '文学/潮汐.epub',
            format: 'epub',
            expectedSha256: 'a'.repeat(64),
            ...sourceOverrides,
        },
        ...overrides,
    };
}

/**
 * @param {Object} [overrides] `result` 覆盖。
 * @returns {Object} 合法 `result` 体。
 */
function makeResultBody(overrides = {}) {
    return {
        vaultId: 'vault-001',
        revision: 7,
        recordId: `bk_st_0123456789abcdef:epub:${'c'.repeat(64)}`,
        bookId: 'bk_st_0123456789abcdef',
        sourceSha256: 'c'.repeat(64),
        format: 'epub',
        outcome: 'imported',
        ...overrides,
    };
}

/**
 * @param {Object} [options] 覆盖参数。
 * @returns {{root: string, mailbox: Object, paths: Object, clock: {value: number}}} 临时信箱。
 */
function makeMailbox(options = {}) {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = fs.mkdtempSync(path.join(TEMP_BASE, 'mailbox-'));
    const clock = { value: BASE_NOW };
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => clock.value,
        readAcl: (dir) => privateAcl(dir),
        currentUser: 'chen',
        ...options,
    });
    return { root, mailbox, paths: mailbox.paths(), clock };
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
 * @param {string} target 文件绝对路径。
 * @param {number} ageMs 距今毫秒数。
 * @returns {void}
 */
function ageFile(target, ageMs) {
    const stamp = new Date(Date.now() - ageMs);
    fs.utimesSync(target, stamp, stamp);
}

test('status：目录不存在时只报 absent，不创建任何目录', () => {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = path.join(TEMP_BASE, `absent-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => BASE_NOW,
        readAcl: (dir) => privateAcl(dir),
        currentUser: 'chen',
    });
    assert.equal(mailbox.status().state, 'absent');
    assert.equal(fs.existsSync(root), false);
});

test('ensureLayout：私有 ACL 下建立 requests/ 与 results/', () => {
    const { mailbox, paths } = makeMailbox();
    const created = mailbox.ensureLayout();
    assert.equal(created.root, paths.root);
    assert.equal(fs.statSync(paths.requestsDir).isDirectory(), true);
    assert.equal(fs.statSync(paths.resultsDir).isDirectory(), true);
    assert.equal(mailbox.status().state, 'ready');
});

test('ensureLayout：ACL 校验失败即拒绝，目录一个都不建', () => {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = path.join(TEMP_BASE, `rejected-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => BASE_NOW,
        readAcl: (dir) => publicAcl(dir),
        currentUser: 'chen',
    });
    assert.throws(() => mailbox.ensureLayout(), (error) => error.code === 'bridge-acl-rejected');
    assert.equal(fs.existsSync(root), false);
});

test('ensureLayout：ACL 不可验证时 fail-closed', () => {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = path.join(TEMP_BASE, `unverifiable-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => BASE_NOW,
        readAcl: () => { throw new Error('icacls 不可用'); },
        currentUser: 'chen',
    });
    assert.throws(() => mailbox.ensureLayout(), (error) => error.code === 'bridge-acl-unverifiable');
    assert.equal(fs.existsSync(root), false);
});

test('认领合法请求：返回已认领视图，源根绝对路径不外泄', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());

    const claimed = await mailbox.claimRequest({ requestId: REQUEST_ID });
    assert.equal(claimed.state, 'claimed');
    assert.equal(claimed.requestId, REQUEST_ID);
    assert.match(claimed.requestSha256, /^[0-9a-f]{64}$/);
    assert.equal(claimed.request.action, 'addWish');
    assert.equal(claimed.request.source.relativePath, '文学/潮汐.epub');
    assert.equal(claimed.request.source.catalogEntryId, 'entry-001');
    assert.equal(claimed.request.source.expectedSha256, 'a'.repeat(64));
    assert.equal('root' in claimed.request.source, false);
});

test('认领不存在的请求：bridge-request-missing', async () => {
    const { mailbox } = makeMailbox();
    mailbox.ensureLayout();
    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-request-missing',
    );
});

test('认领已过期请求：bridge-request-expired，且不删除请求文件', async () => {
    const { mailbox, paths, clock } = makeMailbox();
    mailbox.ensureLayout();
    const target = writeRequest(paths, makeRequest());
    clock.value = BASE_NOW + 11 * 60 * 1000;

    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-request-expired',
    );
    assert.equal(fs.existsSync(target), true);
});

test('认领超大信封：bridge-envelope-too-large', async () => {
    const { mailbox, paths } = makeMailbox({ maxEnvelopeBytes: 128 });
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());

    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-envelope-too-large',
    );
});

test('认领畸形 JSON 与畸形 schema：bridge-request-malformed', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    fs.writeFileSync(path.join(paths.requestsDir, `${REQUEST_ID}.json`), '{ not json', 'utf8');
    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-request-malformed',
    );

    writeRequest(paths, makeRequest({ action: 'delete' }));
    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-request-malformed',
    );
});

test('认领协议版本不兼容：bridge-protocol-version-unsupported', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest({ protocolVersion: 2 }));
    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-protocol-version-unsupported',
    );
});

test('非法请求 ID 在进入文件层之前就被拒绝', async () => {
    const { mailbox } = makeMailbox();
    mailbox.ensureLayout();
    for (const requestId of ['../evil', 'short', 'a'.repeat(129), '']) {
        await assert.rejects(
            mailbox.claimRequest({ requestId }),
            (error) => error.code === 'bridge-request-id-invalid',
            `未拒绝：${JSON.stringify(requestId)}`,
        );
    }
});

test('回执原子发布并回读确认：落盘内容与提交内容一致', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());

    const published = await mailbox.completeRequest({
        requestId: REQUEST_ID,
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: makeResultBody(),
    });
    assert.equal(published.outcome, 'published');
    assert.equal(published.bytes > 0, true);

    const target = path.join(paths.resultsDir, `${REQUEST_ID}.json`);
    const onDisk = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.equal(onDisk.protocolVersion, 1);
    assert.equal(onDisk.requestId, REQUEST_ID);
    assert.equal(onDisk.status, 'completed');
    assert.equal(onDisk.committed, 'committed');
    assert.equal(onDisk.result.outcome, 'imported');
    assert.match(onDisk.requestSha256, /^[0-9a-f]{64}$/);
    assert.equal(fs.readdirSync(paths.resultsDir).filter((name) => name.endsWith('.tmp')).length, 0);
});

test('相同 ID 同载荷重放：查既有结果，不再重复处理', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());

    await mailbox.completeRequest({
        requestId: REQUEST_ID,
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: makeResultBody(),
    });

    const replayed = await mailbox.claimRequest({ requestId: REQUEST_ID });
    assert.equal(replayed.state, 'duplicate');
    assert.equal(replayed.result.status, 'completed');
    assert.equal(replayed.result.result.outcome, 'imported');

    const again = await mailbox.completeRequest({
        requestId: REQUEST_ID,
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: makeResultBody(),
    });
    assert.equal(again.outcome, 'replayed');
});

test('相同 ID 不同载荷：拒绝，不覆盖既有回执', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());
    await mailbox.completeRequest({
        requestId: REQUEST_ID,
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: makeResultBody(),
    });

    const resultPath = path.join(paths.resultsDir, `${REQUEST_ID}.json`);
    const before = fs.readFileSync(resultPath, 'utf8');

    writeRequest(paths, makeRequest({}, { relativePath: '文学/另一本.epub' }));
    await assert.rejects(
        mailbox.claimRequest({ requestId: REQUEST_ID }),
        (error) => error.code === 'bridge-request-conflict',
    );
    assert.equal(fs.readFileSync(resultPath, 'utf8'), before);
});

test('同 ID 换回执内容：拒绝覆盖', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());
    await mailbox.completeRequest({
        requestId: REQUEST_ID,
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: makeResultBody(),
    });

    await assert.rejects(
        mailbox.completeRequest({ requestId: REQUEST_ID, status: 'rejected', code: 'source-unavailable' }),
        (error) => error.code === 'bridge-request-conflict',
    );
});

test('回执载荷不合法时拒绝发布', async () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();
    writeRequest(paths, makeRequest());

    await assert.rejects(
        mailbox.completeRequest({ requestId: REQUEST_ID, status: 'completed', code: 'ok' }),
        (error) => error.code === 'bridge-result-malformed',
    );
    await assert.rejects(
        mailbox.completeRequest({
            requestId: REQUEST_ID,
            status: 'completed',
            code: 'ok',
            result: { ...makeResultBody(), notePath: 'C:\\secret' },
        }),
        (error) => error.code === 'bridge-result-malformed',
    );
    assert.equal(fs.readdirSync(paths.resultsDir).length, 0);
});

test('孤儿治理：只回收自己的超宽限期临时件，不碰 requests/ 内对端在途件', () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();

    const staleTemp = path.join(paths.resultsDir, `${REQUEST_ID}.json.op_deadbeef.tmp`);
    fs.writeFileSync(staleTemp, '半截', 'utf8');
    ageFile(staleTemp, 60 * 60 * 1000);

    const freshTemp = path.join(paths.resultsDir, `${OTHER_REQUEST_ID}.json.op_feedface.tmp`);
    fs.writeFileSync(freshTemp, '在途', 'utf8');

    const peerRequest = path.join(paths.requestsDir, `${REQUEST_ID}.json`);
    fs.writeFileSync(peerRequest, '{"peer":"在途"}', 'utf8');
    const peerTemp = path.join(paths.requestsDir, `${OTHER_REQUEST_ID}.json.tmp`);
    fs.writeFileSync(peerTemp, '对端临时', 'utf8');

    const report = mailbox.sweepOrphans();
    assert.deepEqual(report.removedTemps, [`${REQUEST_ID}.json.op_deadbeef.tmp`]);
    assert.deepEqual(report.removedResults, []);
    assert.equal(fs.existsSync(staleTemp), false);
    assert.equal(fs.existsSync(freshTemp), true);
    assert.equal(fs.existsSync(peerRequest), true);
    assert.equal(fs.existsSync(peerTemp), true);
});

test('孤儿治理：回执超保留期才回收，未超期与未知条目一律保留', () => {
    const { mailbox, paths } = makeMailbox();
    mailbox.ensureLayout();

    const expired = path.join(paths.resultsDir, `${REQUEST_ID}.json`);
    fs.writeFileSync(expired, '{"old":true}', 'utf8');
    ageFile(expired, 8 * 24 * 60 * 60 * 1000);

    const fresh = path.join(paths.resultsDir, `${OTHER_REQUEST_ID}.json`);
    fs.writeFileSync(fresh, '{"fresh":true}', 'utf8');

    const unknown = path.join(paths.resultsDir, 'readme.txt');
    fs.writeFileSync(unknown, '不是协议产物', 'utf8');
    ageFile(unknown, 30 * 24 * 60 * 60 * 1000);

    const report = mailbox.sweepOrphans();
    assert.deepEqual(report.removedResults, [`${REQUEST_ID}.json`]);
    assert.equal(fs.existsSync(expired), false);
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(unknown), true);
    assert.equal(report.kept.includes('readme.txt'), true);
});

test('孤儿治理：results/ 不存在时返回空报告，不创建目录', () => {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const root = path.join(TEMP_BASE, `sweep-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    const mailbox = createBridgeMailbox({
        vaultFs: createVaultFs(),
        root,
        now: () => BASE_NOW,
        readAcl: (dir) => privateAcl(dir),
        currentUser: 'chen',
    });
    const report = mailbox.sweepOrphans();
    assert.deepEqual(report, { removedTemps: [], removedResults: [], kept: [] });
    assert.equal(fs.existsSync(root), false);
});
