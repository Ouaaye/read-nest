/**
 * @module desktop/tests/launcher/launcher-health
 * @description health 契约校验的纯函数测试：身份、协议版本、就绪字段与来源必须结构化匹配，
 * HTTP 200 本身不构成「可打开」的依据。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-health.test.mjs`
 * 边界：纯内存判定，不起服务、不连 8752、不读真实书架。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const health = require('../../src/main/launcher/launcher-health.cjs');
const { LAUNCHER_ERROR_CODES } = require('../../src/main/launcher/launcher-errors.cjs');

const ORIGIN = 'http://127.0.0.1:8752';

/**
 * @param {Object} [overrides] 覆盖字段。
 * @returns {Object} 合法 health 载荷。
 */
function payload(overrides = {}) {
    return { serviceId: 'my-bookshelf', protocolVersion: 1, ready: true, ...overrides };
}

/**
 * @param {unknown} value 待校验载荷。
 * @returns {Object} 校验结果。
 */
function check(value) {
    return health.validateHealthPayload(value, { origin: ORIGIN });
}

test('固定契约常量与入口地址只暴露 127.0.0.1:8752 的 /api/health 与 /', () => {
    assert.equal(health.SHELF_SERVICE_ID, 'my-bookshelf');
    assert.equal(health.SHELF_PROTOCOL_VERSION, 1);
    assert.equal(health.SHELF_HOST, '127.0.0.1');
    assert.equal(health.SHELF_PORT, 8752);
    assert.equal(health.SHELF_HEALTH_PATH, '/api/health');
    assert.equal(health.shelfOrigin(), 'http://127.0.0.1:8752');
    assert.equal(health.shelfHealthUrl(), 'http://127.0.0.1:8752/api/health');
    assert.equal(health.shelfOpenUrl(), 'http://127.0.0.1:8752/');
});

test('身份、版本、就绪三项齐全且匹配时通过，并只回规范化字段', () => {
    const checked = check(payload({ appVersion: '1.2.3', extra: 'ignored' }));
    assert.equal(checked.ok, true);
    assert.deepEqual(checked.value, {
        serviceId: 'my-bookshelf',
        protocolVersion: 1,
        ready: true,
        appVersion: '1.2.3',
    });
});

test('appVersion 缺省时规范化为 null，不影响通过', () => {
    const checked = check(payload());
    assert.equal(checked.ok, true);
    assert.equal(checked.value.appVersion, null);
});

test('非对象载荷（null、数组、字符串、数字）一律按畸形拒绝', () => {
    for (const value of [null, undefined, [], 'ok', 7, true]) {
        const checked = check(value);
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(value)}`);
        assert.equal(checked.code, LAUNCHER_ERROR_CODES.HEALTH_MALFORMED);
    }
});

test('serviceId 缺失或不是约定值时按身份不符拒绝（仿冒 200）', () => {
    for (const value of [payload({ serviceId: undefined }), payload({ serviceId: 'other-service' }), payload({ serviceId: 42 })]) {
        const checked = check(value);
        assert.equal(checked.ok, false);
        assert.equal(checked.code, LAUNCHER_ERROR_CODES.HEALTH_IDENTITY_MISMATCH);
    }
});

test('protocolVersion 缺失或不匹配时按版本不符拒绝（仿冒 200）', () => {
    for (const value of [payload({ protocolVersion: undefined }), payload({ protocolVersion: 2 }), payload({ protocolVersion: '1' })]) {
        const checked = check(value);
        assert.equal(checked.ok, false);
        assert.equal(checked.code, LAUNCHER_ERROR_CODES.HEALTH_VERSION_MISMATCH);
    }
});

test('ready 非布尔按畸形拒绝，ready=false 按未就绪拒绝', () => {
    const malformed = check(payload({ ready: 'true' }));
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, LAUNCHER_ERROR_CODES.HEALTH_MALFORMED);

    const notReady = check(payload({ ready: false }));
    assert.equal(notReady.ok, false);
    assert.equal(notReady.code, LAUNCHER_ERROR_CODES.HEALTH_NOT_READY);

    const missing = check(payload({ ready: undefined }));
    assert.equal(missing.ok, false);
    assert.equal(missing.code, LAUNCHER_ERROR_CODES.HEALTH_MALFORMED);
});

test('origin 字段出现时必须等于探测来源，否则按非同源拒绝', () => {
    const same = check(payload({ origin: ORIGIN }));
    assert.equal(same.ok, true);

    for (const value of [payload({ origin: 'http://127.0.0.1:9999' }), payload({ origin: 'https://evil.example' })]) {
        const checked = check(value);
        assert.equal(checked.ok, false);
        assert.equal(checked.code, LAUNCHER_ERROR_CODES.HEALTH_ORIGIN_MISMATCH);
    }

    const wrongType = check(payload({ origin: 8752 }));
    assert.equal(wrongType.ok, false);
    assert.equal(wrongType.code, LAUNCHER_ERROR_CODES.HEALTH_MALFORMED);
});

test('appVersion 出现但不是非空字符串时按畸形拒绝', () => {
    for (const value of [payload({ appVersion: 1 }), payload({ appVersion: '' }), payload({ appVersion: {} })]) {
        const checked = check(value);
        assert.equal(checked.ok, false);
        assert.equal(checked.code, LAUNCHER_ERROR_CODES.HEALTH_MALFORMED);
    }
});

test('未知扩展字段被容忍，不因对端新增字段而误判身份', () => {
    const checked = check(payload({ startedAt: '2026-12-10T00:00:00.000Z', pid: 4242, nested: { a: 1 } }));
    assert.equal(checked.ok, true);
    assert.deepEqual(Object.keys(checked.value).sort(), ['appVersion', 'protocolVersion', 'ready', 'serviceId']);
});

test('校验顺序：身份先于版本，版本先于就绪', () => {
    const both = check({ serviceId: 'other', protocolVersion: 9, ready: false });
    assert.equal(both.code, LAUNCHER_ERROR_CODES.HEALTH_IDENTITY_MISMATCH);

    const versionAndReady = check({ serviceId: 'my-bookshelf', protocolVersion: 9, ready: false });
    assert.equal(versionAndReady.code, LAUNCHER_ERROR_CODES.HEALTH_VERSION_MISMATCH);
});
