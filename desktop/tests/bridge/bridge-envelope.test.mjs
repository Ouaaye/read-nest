/**
 * @module desktop/tests/bridge/bridge-envelope
 * @description bridge-v1 信封 schema 契约测试：请求与回执的版本、字段集、取值域与闭合约束。
 *
 * 运行：`node --test desktop/tests/bridge/bridge-envelope.test.mjs`
 * 边界：只调用纯函数，不写盘、不启 Electron、不依赖网络；书架对端未实现，端到端联动不在本件范围。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const envelope = require('../../src/main/bridge/bridge-envelope.cjs');

/**
 * @param {Object} [overrides] 顶层覆盖。
 * @param {Object} [sourceOverrides] `source` 覆盖。
 * @returns {Object} 合法请求信封。
 */
function makeRequest(overrides = {}, sourceOverrides = {}) {
    return {
        protocolVersion: 1,
        requestId: 'req_20261210_abcdef01',
        issuedAt: '2026-12-10T00:00:00.000Z',
        expiresAt: '2026-12-10T00:10:00.000Z',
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
 * @param {Object} [overrides] 顶层覆盖。
 * @param {Object} [resultOverrides] `result` 覆盖。
 * @returns {Object} 合法终态回执信封。
 */
function makeResult(overrides = {}, resultOverrides = {}) {
    return {
        protocolVersion: 1,
        requestId: 'req_20261210_abcdef01',
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        requestSha256: 'b'.repeat(64),
        result: {
            vaultId: 'vault-001',
            revision: 7,
            recordId: 'bk_st_0123456789abcdef:epub:' + 'c'.repeat(64),
            bookId: 'bk_st_0123456789abcdef',
            sourceSha256: 'c'.repeat(64),
            format: 'epub',
            outcome: 'imported',
            ...resultOverrides,
        },
        ...overrides,
    };
}

test('合法请求信封通过校验并原样返回', () => {
    const value = makeRequest();
    const checked = envelope.validateRequestEnvelope(value);
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.value, value);
});

test('协议版本不是 1 时按版本不兼容拒绝，而不是按畸形拒绝', () => {
    const checked = envelope.validateRequestEnvelope(makeRequest({ protocolVersion: 2 }));
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-protocol-version-unsupported');
});

test('请求 ID 只接受 8–128 位安全字符，路径穿越与超长一律拒绝', () => {
    for (const requestId of ['../evil', 'short', 'a'.repeat(129), 'req/../x', 'req id 01', '']) {
        const checked = envelope.validateRequestEnvelope(makeRequest({ requestId }));
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(requestId)}`);
        assert.equal(checked.code, 'bridge-request-id-invalid');
    }
});

test('未知顶层字段按 v1 闭合字段集拒绝', () => {
    const checked = envelope.validateRequestEnvelope({ ...makeRequest(), note: '夹带' });
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-request-malformed');
});

test('action 只允许 addWish 与 open', () => {
    for (const action of ['delete', 'OPEN', '', null]) {
        const checked = envelope.validateRequestEnvelope(makeRequest({ action }));
        assert.equal(checked.ok, false, `未拒绝：${String(action)}`);
        assert.equal(checked.code, 'bridge-request-malformed');
    }
    assert.equal(envelope.validateRequestEnvelope(makeRequest({ action: 'open' })).ok, true);
});

test('issuedAt 与 expiresAt 必须可解析且 expiresAt 晚于 issuedAt', () => {
    const cases = [
        { issuedAt: '不是时间' },
        { expiresAt: '不是时间' },
        { issuedAt: '2026-12-10T00:10:00.000Z', expiresAt: '2026-12-10T00:00:00.000Z' },
        { issuedAt: '2026-12-10T00:00:00.000Z', expiresAt: '2026-12-10T00:00:00.000Z' },
    ];
    for (const overrides of cases) {
        const checked = envelope.validateRequestEnvelope(makeRequest(overrides));
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(overrides)}`);
        assert.equal(checked.code, 'bridge-request-malformed');
    }
});

test('source 缺字段、字段类型不对或含未知字段一律拒绝', () => {
    const cases = [
        { catalogEntryId: '' },
        { catalogEntryId: 42 },
        { root: '' },
        { root: '相对路径' },
        { relativePath: '' },
        { format: 'docx' },
        { expectedSha256: 'A'.repeat(64) },
        { expectedSha256: 'a'.repeat(63) },
        { extra: '夹带' },
    ];
    for (const sourceOverrides of cases) {
        const checked = envelope.validateRequestEnvelope(makeRequest({}, sourceOverrides));
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(sourceOverrides)}`);
        assert.equal(checked.code, 'bridge-request-malformed');
    }
});

test('source.relativePath 拒绝绝对路径、盘符、点段与 NUL', () => {
    for (const relativePath of ['C:\\books\\a.epub', '/etc/passwd', '\\\\host\\share\\a.epub', '../a.epub', 'a/../../b.epub', 'a\u0000.epub']) {
        const checked = envelope.validateRequestEnvelope(makeRequest({}, { relativePath }));
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(relativePath)}`);
        assert.equal(checked.code, 'bridge-request-malformed');
    }
});

test('expectedSha256 可省略，缺省不等于非法', () => {
    const value = makeRequest();
    delete value.source.expectedSha256;
    const checked = envelope.validateRequestEnvelope(value);
    assert.equal(checked.ok, true);
    // R051 契约随动：缺省不在信封层补值，由 Main 首次探测绑定。
    assert.equal(Object.hasOwn(checked.value.source, 'expectedSha256'), false);
});

test('非对象载荷（含数组与 null）按畸形拒绝', () => {
    for (const value of [null, [], 'text', 7]) {
        const checked = envelope.validateRequestEnvelope(value);
        assert.equal(checked.ok, false);
        assert.equal(checked.code, 'bridge-request-malformed');
    }
});

test('合法终态回执通过校验', () => {
    const value = makeResult();
    const checked = envelope.validateResultEnvelope(value);
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.value, value);
});

test('回执协议版本不兼容与未知顶层字段分别拒绝', () => {
    const versioned = envelope.validateResultEnvelope(makeResult({ protocolVersion: 3 }));
    assert.equal(versioned.ok, false);
    assert.equal(versioned.code, 'bridge-protocol-version-unsupported');

    const extra = envelope.validateResultEnvelope({ ...makeResult(), absolutePath: 'C:\\secret' });
    assert.equal(extra.ok, false);
    assert.equal(extra.code, 'bridge-result-malformed');
});

test('status 取值域闭合，awaitingConfirmation 属合法非终态', () => {
    const awaiting = envelope.validateResultEnvelope(makeResult({ status: 'awaitingConfirmation' }, null));
    assert.equal(awaiting.ok, true);
    for (const status of ['done', 'COMPLETED', '', null]) {
        const checked = envelope.validateResultEnvelope(makeResult({ status }));
        assert.equal(checked.ok, false, `未拒绝：${String(status)}`);
        assert.equal(checked.code, 'bridge-result-malformed');
    }
    assert.equal(envelope.TERMINAL_STATUSES.includes('awaitingConfirmation'), false);
    assert.equal(envelope.TERMINAL_STATUSES.includes('completed'), true);
});

test('completed 必须带 result；缺 result 时拒绝', () => {
    const value = makeResult();
    delete value.result;
    const checked = envelope.validateResultEnvelope(value);
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-result-malformed');
});

test('result 字段集闭合，夹带额外字段（如绝对路径）一律拒绝', () => {
    const checked = envelope.validateResultEnvelope(makeResult({}, { notePath: 'C:\\Users\\chen\\notes.md' }));
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-result-malformed');
});

test('result 内部字段类型与取值域受检', () => {
    const cases = [
        { vaultId: '' },
        { revision: -1 },
        { revision: 1.5 },
        { recordId: '' },
        { bookId: 'bk_st_xyz' },
        { sourceSha256: 'c'.repeat(63) },
        { format: 'docx' },
        { outcome: 'deleted' },
    ];
    for (const resultOverrides of cases) {
        const checked = envelope.validateResultEnvelope(makeResult({}, resultOverrides));
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(resultOverrides)}`);
        assert.equal(checked.code, 'bridge-result-malformed');
    }
});

test('committed 取值域闭合，缺省允许', () => {
    for (const committed of ['yes', 'COMMITTED', 1]) {
        const checked = envelope.validateResultEnvelope(makeResult({ committed }));
        assert.equal(checked.ok, false, `未拒绝：${String(committed)}`);
        assert.equal(checked.code, 'bridge-result-malformed');
    }
    const value = makeResult();
    delete value.committed;
    assert.equal(envelope.validateResultEnvelope(value).ok, true);
});

test('requestSha256 可省略，出现时必须是 64 位小写十六进制', () => {
    const without = makeResult();
    delete without.requestSha256;
    assert.equal(envelope.validateResultEnvelope(without).ok, true);

    const checked = envelope.validateResultEnvelope(makeResult({ requestSha256: 'b'.repeat(63) }));
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-result-malformed');
});

test('规范化摘要对键序不敏感、对内容敏感', () => {
    const first = envelope.canonicalDigest(makeRequest());
    const reordered = {
        source: {
            format: 'epub',
            relativePath: '文学/潮汐.epub',
            root: 'C:\\Users\\chen\\OneDrive\\Book',
            catalogEntryId: 'entry-001',
            expectedSha256: 'a'.repeat(64),
        },
        action: 'addWish',
        expiresAt: '2026-12-10T00:10:00.000Z',
        issuedAt: '2026-12-10T00:00:00.000Z',
        requestId: 'req_20261210_abcdef01',
        protocolVersion: 1,
    };
    assert.equal(envelope.canonicalDigest(reordered), first);
    assert.notEqual(envelope.canonicalDigest(makeRequest({ requestId: 'req_20261210_abcdef02' })), first);
    assert.notEqual(envelope.canonicalDigest(makeRequest({}, { relativePath: '文学/另一本.epub' })), first);
    assert.match(first, /^[0-9a-f]{64}$/);
});
