/**
 * @module desktop/tests/launcher/launcher-probe
 * @description health 探测契约测试：短超时直连、不跟随重定向、非 200 与畸形响应分类。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-probe.test.mjs`
 * 边界：只用 `listen(0)` 随机端口的本地 stub，测毕自关；**不连 8752、不触碰真实书架目录**。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import net from 'node:net';

import { startHealthStub, healthyPayload, respondJson } from './health-stub.mjs';

const require = createRequire(import.meta.url);
const { createHealthProbe, DEFAULT_PROBE_TIMEOUT_MS, MAX_HEALTH_BYTES } = require('../../src/main/launcher/launcher-probe.cjs');
const { LAUNCHER_ERROR_CODES } = require('../../src/main/launcher/launcher-errors.cjs');

/**
 * @returns {Promise<number>} 一个已释放的本地端口，用于构造「连接被拒」。
 */
async function releasedPort() {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

/**
 * @param {number} port 端口。
 * @param {number} [timeoutMs] 超时。
 * @returns {Function} 探测函数。
 */
function probeFor(port, timeoutMs = 1000) {
    return createHealthProbe({ port, timeoutMs });
}

test('阈值常量：短超时与响应体上限', () => {
    assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 1500);
    assert.equal(MAX_HEALTH_BYTES, 64 * 1024);
});

test('200 + 合法 JSON：原样回载荷，结构判定交给 health 契约', async () => {
    const stub = await startHealthStub((_req, res) => respondJson(res, 200, healthyPayload()));
    try {
        const result = await probeFor(stub.port)();
        assert.equal(result.ok, true);
        assert.deepEqual(result.payload, healthyPayload());
        assert.deepEqual(stub.requests, [{ method: 'GET', url: '/api/health' }]);
    } finally {
        await stub.close();
    }
});

test('200 但 body 不是 JSON：按畸形拒绝，不看状态码', async () => {
    const stub = await startHealthStub((_req, res) => respondJson(res, 200, 'not-json-at-all'));
    try {
        const result = await probeFor(stub.port)();
        assert.equal(result.ok, false);
        assert.equal(result.kind, 'malformed');
        assert.equal(result.code, LAUNCHER_ERROR_CODES.HEALTH_MALFORMED);
    } finally {
        await stub.close();
    }
});

test('200 但响应体超上限：按畸形拒绝，不把大响应读进内存', async () => {
    const stub = await startHealthStub((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(`{"padding":"${'x'.repeat(MAX_HEALTH_BYTES + 1024)}"}`);
    });
    try {
        const result = await probeFor(stub.port)();
        assert.equal(result.ok, false);
        assert.equal(result.kind, 'malformed');
    } finally {
        await stub.close();
    }
});

test('3xx 一律不跟随：返回重定向拒绝，目标服务零请求', async () => {
    const target = await startHealthStub((_req, res) => respondJson(res, 200, healthyPayload()));
    const redirector = await startHealthStub((_req, res) => {
        res.writeHead(302, { Location: `${target.origin}/api/health` });
        res.end();
    });
    try {
        const result = await probeFor(redirector.port)();
        assert.equal(result.ok, false);
        assert.equal(result.kind, 'redirect');
        assert.equal(result.code, LAUNCHER_ERROR_CODES.HEALTH_REDIRECT_REJECTED);
        assert.equal(target.requests.length, 0);
    } finally {
        await redirector.close();
        await target.close();
    }
});

test('非 200 状态码：按意外状态拒绝', async () => {
    for (const status of [404, 500, 503]) {
        const stub = await startHealthStub((_req, res) => respondJson(res, status, healthyPayload()));
        try {
            const result = await probeFor(stub.port)();
            assert.equal(result.ok, false, `未拒绝：${status}`);
            assert.equal(result.kind, 'status');
            assert.equal(result.code, LAUNCHER_ERROR_CODES.HEALTH_UNEXPECTED_STATUS);
            assert.equal(result.status, status);
        } finally {
            await stub.close();
        }
    }
});

test('端口空闲（连接被拒）：kind=refused，供按需启动判定', async () => {
    const port = await releasedPort();
    const result = await probeFor(port)();
    assert.equal(result.ok, false);
    assert.equal(result.kind, 'refused');
});

test('对端不响应：短超时后按超时拒绝，不无限等待', async () => {
    const stub = await startHealthStub(() => { /* 永不响应 */ });
    try {
        const started = Date.now();
        const result = await probeFor(stub.port, 80)();
        assert.equal(result.ok, false);
        assert.equal(result.kind, 'timeout');
        assert.equal(result.code, LAUNCHER_ERROR_CODES.HEALTH_TIMEOUT);
        assert.ok(Date.now() - started < 2000, '超时判定必须及时返回');
    } finally {
        await stub.close();
    }
});

test('探测路径固定为 /api/health，方法固定为 GET', async () => {
    const stub = await startHealthStub((_req, res) => respondJson(res, 200, healthyPayload()));
    try {
        await probeFor(stub.port)();
        assert.deepEqual(stub.requests, [{ method: 'GET', url: '/api/health' }]);
    } finally {
        await stub.close();
    }
});
