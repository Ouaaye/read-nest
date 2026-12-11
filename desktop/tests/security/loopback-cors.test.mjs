/**
 * @module desktop/tests/security/loopback-cors
 * @description 本机 AI 网关 CORS 回归：桌面壳发起的 loopback 响应补固定 origin，
 * 外网与陌生发起页不补，OPTIONS 预检在网关回非 2xx 时由本侧短路为 200。
 *
 * 运行：`node --test desktop/tests/security/loopback-cors.test.mjs`
 * 边界：桩 session 直调 onHeadersReceived，不启动 Electron、不访问网络。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { applySessionSecurityPolicy } = require('../../src/main/security-policy.cjs');

function createHarness() {
    let onHeadersReceived = null;
    const session = {
        setPermissionRequestHandler() {},
        setPermissionCheckHandler() {},
        webRequest: {
            onHeadersReceived(handler) {
                onHeadersReceived = handler;
            },
        },
    };
    applySessionSecurityPolicy(session);
    assert.equal(typeof onHeadersReceived, 'function');
    const dispatch = (details) => new Promise((resolve) => {
        onHeadersReceived(details, resolve);
    });
    return { dispatch };
}

const shellDetails = (overrides = {}) => ({
    url: 'http://127.0.0.1:3425/v1/models',
    method: 'GET',
    statusCode: 200,
    responseHeaders: { 'content-type': ['application/json'] },
    webContents: { getURL: () => 'app://readnest/index.html' },
    ...overrides,
});

test('桌面壳发起的 127.0.0.1 响应补固定 origin 与 Vary', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails());
    assert.deepEqual(response.responseHeaders['Access-Control-Allow-Origin'], ['app://readnest']);
    assert.deepEqual(response.responseHeaders.Vary, ['Origin']);
    assert.equal(response.statusLine, undefined);
});

test('localhost 响应同样补头，保留原响应头', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails({
        url: 'http://localhost:3425/v1/models',
        responseHeaders: { 'content-type': ['application/json'] },
    }));
    assert.deepEqual(response.responseHeaders['Access-Control-Allow-Origin'], ['app://readnest']);
    assert.deepEqual(response.responseHeaders['content-type'], ['application/json']);
});

test('网关自带通配 origin 时被固定 origin 覆盖，不形成重复值', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails({
        responseHeaders: { 'access-control-allow-origin': ['*'] },
    }));
    const headers = response.responseHeaders;
    assert.deepEqual(headers['Access-Control-Allow-Origin'], ['app://readnest']);
    assert.equal(Object.keys(headers).filter((key) => key.toLowerCase() === 'access-control-allow-origin').length, 1);
});

test('外网 https 响应不补 CORS 头', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails({ url: 'https://api.example.com/v1/models' }));
    assert.equal(response.responseHeaders['Access-Control-Allow-Origin'], undefined);
    assert.equal(response.responseHeaders.Vary, undefined);
});

test('非本壳发起页请求 loopback 不补 CORS 头', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails({
        webContents: { getURL: () => 'https://evil.example/index.html' },
    }));
    assert.equal(response.responseHeaders['Access-Control-Allow-Origin'], undefined);
});

test('OPTIONS 预检在网关 404 时短路为 200 并放行 Content-Type', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails({
        url: 'http://127.0.0.1:3425/v1/chat/completions',
        method: 'OPTIONS',
        statusCode: 404,
    }));
    assert.equal(response.statusLine, 'HTTP/1.1 200 OK');
    assert.deepEqual(response.responseHeaders['Access-Control-Allow-Origin'], ['app://readnest']);
    assert.deepEqual(response.responseHeaders['Access-Control-Allow-Methods'], ['GET, POST, OPTIONS']);
    assert.deepEqual(response.responseHeaders['Access-Control-Allow-Headers'], ['Content-Type, Authorization']);
});

test('OPTIONS 预检已为 204 时不改写状态行', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch(shellDetails({ method: 'OPTIONS', statusCode: 204 }));
    assert.equal(response.statusLine, undefined);
    assert.deepEqual(response.responseHeaders['Access-Control-Allow-Origin'], ['app://readnest']);
});

test('应用自身响应仍注入 CSP', async () => {
    const { dispatch } = createHarness();
    const response = await dispatch({
        url: 'app://readnest/index.html',
        method: 'GET',
        responseHeaders: {},
    });
    assert.equal(Array.isArray(response.responseHeaders['Content-Security-Policy']), true);
});
