/**
 * @module desktop/tests/launcher/launcher-flow
 * @description 书架快捷入口流程契约测试：六类验收场景（未绑定 / 失效重绑 / 就绪复用 / 按需启动 / 启动慢 / 错误占用）
 * 与仿冒 HTTP 200 矩阵；系统浏览器只在身份与就绪契约全符合时打开，且是唯一打开路径。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-flow.test.mjs`
 * 边界：探测、启动与打开全部为桩（不连 8752、不起真实进程、不开浏览器）；绑定档案用 `.rn-qa/launcher-tmp/`
 * 下的假 `.exe` 真文件核验；端到端真机联动属对端轮，本件不冒充已联测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { healthyPayload } from './health-stub.mjs';

const require = createRequire(import.meta.url);
const { createLauncherFlow } = require('../../src/main/launcher/launcher-flow.cjs');
const { createBindingProfile } = require('../../src/main/launcher/launcher-binding.cjs');
const { LAUNCHER_ERROR_CODES } = require('../../src/main/launcher/launcher-errors.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'launcher-tmp');
const ORIGIN = 'http://127.0.0.1:59123';
const OPEN_URL = `${ORIGIN}/`;

const REFUSED = { ok: false, kind: 'refused', code: LAUNCHER_ERROR_CODES.HEALTH_UNREACHABLE, message: '连接被拒。' };
const TIMEOUT = { ok: false, kind: 'timeout', code: LAUNCHER_ERROR_CODES.HEALTH_TIMEOUT, message: '探测超时。' };
const UNREACHABLE = { ok: false, kind: 'unreachable', code: LAUNCHER_ERROR_CODES.HEALTH_UNREACHABLE, message: '连接被重置。' };
const MALFORMED = { ok: false, kind: 'malformed', code: LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, message: '响应不是 JSON。' };
const REDIRECT = { ok: false, kind: 'redirect', code: LAUNCHER_ERROR_CODES.HEALTH_REDIRECT_REJECTED, message: '不跟随重定向。' };
const STATUS = { ok: false, kind: 'status', code: LAUNCHER_ERROR_CODES.HEALTH_UNEXPECTED_STATUS, status: 500, message: '意外状态。' };
const READY = { ok: true, payload: healthyPayload() };

/**
 * @returns {{dir: string, launcherPath: string}} 临时目录与假启动器绝对路径。
 */
function makeLauncher() {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const dir = fs.mkdtempSync(path.join(TEMP_BASE, 'flow-'));
    const launcherPath = path.join(dir, 'MyBookShelf.exe');
    fs.writeFileSync(launcherPath, 'fake-launcher-bytes', 'utf8');
    return { dir, launcherPath };
}

/**
 * @param {Object} [options] 依赖与脚本化结果。
 * @returns {Object} 测试夹具。
 */
function createHarness(options = {}) {
    const {
        profile = null,
        probeResults = [READY],
        spawnThrows = null,
        openThrows = null,
        pickedPath = null,
        startTimeoutMs = 1000,
        pollIntervalMs = 1,
    } = options;
    const calls = { probe: 0, spawn: [], open: [], bind: 0, clear: 0, kill: 0 };
    let index = 0;
    let stored = profile;
    let clock = 0;
    const child = { kill: () => { calls.kill += 1; return true; } };
    const flow = createLauncherFlow({
        bindingStore: {
            read: () => stored,
            write: (next) => { stored = next; calls.bind += 1; },
            clear: () => { stored = null; calls.clear += 1; },
        },
        probe: async () => {
            calls.probe += 1;
            const result = probeResults[Math.min(index, probeResults.length - 1)];
            index += 1;
            return result;
        },
        spawnLauncher: (...args) => {
            calls.spawn.push(args);
            if (spawnThrows) throw spawnThrows;
            return child;
        },
        openExternal: async (url) => {
            calls.open.push(url);
            if (openThrows) throw openThrows;
        },
        pickLauncherPath: async () => pickedPath,
        origin: ORIGIN,
        openUrl: OPEN_URL,
        startTimeoutMs,
        pollIntervalMs,
        now: () => { clock += 1; return clock; },
        sleep: async () => {},
        logger: { log() {}, error() {} },
    });
    return { flow, calls, child, stored: () => stored };
}

/**
 * @param {Promise<unknown>} promise 待断言的调用。
 * @param {string} code 期望稳定码。
 * @returns {Promise<void>} 断言完成后兑现。
 */
async function expectCode(promise, code) {
    await assert.rejects(promise, (error) => {
        assert.equal(error.name, 'DesktopLauncherError');
        assert.equal(error.code, code);
        return true;
    });
}

test('场景一 未绑定：给稳定码，不探测、不启动、不打开浏览器', async () => {
    const { flow, calls } = createHarness({ profile: null });
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.NOT_BOUND);
    assert.equal(calls.probe, 0);
    assert.equal(calls.spawn.length, 0);
    assert.equal(calls.open.length, 0);
    assert.deepEqual(flow.status(), { state: 'unbound' });
});

test('场景二 失效：启动器被换内容后要求重绑，不探测、不启动、不打开；重绑后恢复可用', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const tampered = createHarness({ profile });
    fs.writeFileSync(launcherPath, 'tampered-bytes-longer', 'utf8');

    assert.equal(tampered.flow.status().state, 'invalid');
    await expectCode(tampered.flow.open(), LAUNCHER_ERROR_CODES.BINDING_INVALID);
    assert.equal(tampered.calls.probe, 0);
    assert.equal(tampered.calls.spawn.length, 0);
    assert.equal(tampered.calls.open.length, 0);

    const rebound = createHarness({ profile, pickedPath: launcherPath, probeResults: [READY] });
    const bound = await rebound.flow.bind();
    assert.equal(bound.state, 'bound');
    assert.equal(rebound.calls.bind, 1);
    const opened = await rebound.flow.open();
    assert.deepEqual(opened, { state: 'reused', opened: true, url: OPEN_URL });
});

test('场景三 已就绪复用：契约全符合才打开系统浏览器，且不启动第二服务', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({ profile, probeResults: [READY] });
    const opened = await flow.open();
    assert.deepEqual(opened, { state: 'reused', opened: true, url: OPEN_URL });
    assert.deepEqual(calls.open, [OPEN_URL]);
    assert.equal(calls.spawn.length, 0);
    assert.equal(calls.probe, 1);
});

test('场景四 未启动按需启动：端口空闲才启动，启动后契约符合才打开', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({ profile, probeResults: [REFUSED, READY] });
    const opened = await flow.open();
    assert.deepEqual(opened, { state: 'started', opened: true, url: OPEN_URL });
    assert.equal(calls.spawn.length, 1);
    assert.deepEqual(calls.spawn[0], [launcherPath], '启动只传启动器路径，不传任何参数');
    assert.deepEqual(calls.open, [OPEN_URL]);
});

test('场景五 启动慢：轮询有上限，超时报稳定码，不打开浏览器、不杀已启动进程', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({ profile, probeResults: [REFUSED], startTimeoutMs: 3 });
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.START_TIMEOUT);
    assert.equal(calls.spawn.length, 1);
    assert.equal(calls.open.length, 0);
    assert.equal(calls.kill, 0);
    assert.equal(calls.probe, 4, '首次探测 + 三次轮询后到上限');
});

test('场景六 错误占用：端口上不是约定服务时给稳定码，不启动第二服务、不换端口、不杀进程', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const occupied = [
        { ok: true, payload: healthyPayload({ serviceId: 'other-service' }) },
        { ok: true, payload: healthyPayload({ origin: 'http://127.0.0.1:9999' }) },
        UNREACHABLE,
        MALFORMED,
        REDIRECT,
        STATUS,
    ];
    for (const probeResult of occupied) {
        const { flow, calls } = createHarness({ profile, probeResults: [probeResult] });
        await expectCode(flow.open(), LAUNCHER_ERROR_CODES.PORT_OCCUPIED);
        assert.equal(calls.spawn.length, 0, `误启动：${JSON.stringify(probeResult)}`);
        assert.equal(calls.open.length, 0, `误打开：${JSON.stringify(probeResult)}`);
        assert.equal(calls.kill, 0);
    }
});

test('仿冒 HTTP 200 矩阵：内容不符、版本不符、非同源、未就绪分别拒绝且不打开浏览器', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const matrix = [
        { name: 'serviceId 伪造', probeResult: { ok: true, payload: healthyPayload({ serviceId: 'evil' }) }, code: LAUNCHER_ERROR_CODES.PORT_OCCUPIED },
        { name: 'body 字段类型伪造', probeResult: { ok: true, payload: { serviceId: 'my-bookshelf', protocolVersion: 1, ready: 'yes' } }, code: LAUNCHER_ERROR_CODES.PORT_OCCUPIED },
        { name: 'body 非 JSON', probeResult: MALFORMED, code: LAUNCHER_ERROR_CODES.PORT_OCCUPIED },
        { name: '版本不符', probeResult: { ok: true, payload: healthyPayload({ protocolVersion: 2 }) }, code: LAUNCHER_ERROR_CODES.HEALTH_VERSION_MISMATCH },
        { name: '非同源 origin', probeResult: { ok: true, payload: healthyPayload({ origin: 'https://evil.example' }) }, code: LAUNCHER_ERROR_CODES.PORT_OCCUPIED },
        { name: '302 重定向', probeResult: REDIRECT, code: LAUNCHER_ERROR_CODES.PORT_OCCUPIED },
        { name: '未就绪', probeResult: { ok: true, payload: healthyPayload({ ready: false }) }, code: LAUNCHER_ERROR_CODES.HEALTH_NOT_READY },
    ];
    for (const entry of matrix) {
        const { flow, calls } = createHarness({ profile, probeResults: [entry.probeResult] });
        await expectCode(flow.open(), entry.code);
        assert.equal(calls.open.length, 0, `仿冒未被拦住：${entry.name}`);
        assert.equal(calls.spawn.length, 0, `仿冒触发误启动：${entry.name}`);
    }
});

test('探测超时：不启动、给稳定码、提示稍后重试', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({ profile, probeResults: [TIMEOUT] });
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.HEALTH_TIMEOUT);
    assert.equal(calls.spawn.length, 0);
    assert.equal(calls.open.length, 0);
});

test('启动期间端口被非约定服务占用：立即中止，不打开浏览器', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({
        profile,
        probeResults: [REFUSED, { ok: true, payload: healthyPayload({ serviceId: 'other-service' }) }],
    });
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.PORT_OCCUPIED);
    assert.equal(calls.spawn.length, 1);
    assert.equal(calls.open.length, 0);
    assert.equal(calls.kill, 0);
});

test('启动器无法启动时报稳定码，不打开浏览器', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({ profile, probeResults: [REFUSED], spawnThrows: new Error('ENOENT') });
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.START_FAILED);
    assert.equal(calls.open.length, 0);
});

test('系统浏览器打开失败时报稳定码，不伪装成已打开', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow } = createHarness({ profile, probeResults: [READY], openThrows: new Error('no-browser') });
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.OPEN_FAILED);
});

test('打开路径唯一：成功用例只打开一次且 URL 恒为约定入口', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const reused = createHarness({ profile, probeResults: [READY] });
    await reused.flow.open();
    assert.deepEqual(reused.calls.open, [OPEN_URL]);

    const started = createHarness({ profile, probeResults: [REFUSED, READY] });
    await started.flow.open();
    assert.deepEqual(started.calls.open, [OPEN_URL]);
});

test('数据隔离：调用方传入的任何参数都不进入启动参数或打开地址', async () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow, calls } = createHarness({ profile, probeResults: [REFUSED, READY] });
    await flow.open({ vaultRoot: 'C:\\secret', notes: [{ content: 'x' }], token: 'shelf-token' });
    assert.deepEqual(calls.spawn[0], [launcherPath]);
    assert.deepEqual(calls.open, [OPEN_URL]);
});

test('绑定：取消不写档案；非法候选给稳定码；解绑后回到未绑定', async () => {
    const { dir, launcherPath } = makeLauncher();
    const canceled = createHarness({ pickedPath: null });
    assert.deepEqual(await canceled.flow.bind(), { state: 'canceled' });
    assert.equal(canceled.calls.bind, 0);

    const rejected = createHarness({ pickedPath: path.join(dir, 'missing.exe') });
    await expectCode(rejected.flow.bind(), LAUNCHER_ERROR_CODES.BINDING_REJECTED);
    assert.equal(rejected.calls.bind, 0);

    const bound = createHarness({ pickedPath: launcherPath });
    const result = await bound.flow.bind();
    assert.equal(result.state, 'bound');
    assert.equal(bound.flow.status().state, 'bound');
    assert.deepEqual(bound.flow.unbind(), { state: 'unbound' });
    assert.equal(bound.calls.clear, 1);
    assert.equal(bound.flow.status().state, 'unbound');
});

test('状态视图不外泄机器绝对路径', () => {
    const { launcherPath } = makeLauncher();
    const profile = createBindingProfile({ launcherPath }).value;
    const { flow } = createHarness({ profile });
    const status = flow.status();
    assert.equal(status.state, 'bound');
    assert.equal(JSON.stringify(status).includes(launcherPath), false);
});

test('绑定档案存储不可读时不静默降级成未绑定：状态与打开都给稳定码', async () => {
    const flow = createLauncherFlow({
        bindingStore: {
            read: () => {
                throw createLauncherError(LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE, '配置损坏。');
            },
            write: () => {},
            clear: () => {},
        },
        probe: async () => READY,
        spawnLauncher: () => ({}),
        openExternal: async () => {},
        pickLauncherPath: async () => null,
        origin: ORIGIN,
        openUrl: OPEN_URL,
        logger: { log() {}, error() {} },
    });
    const status = flow.status();
    assert.equal(status.state, 'unavailable');
    assert.equal(status.code, LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE);
    assert.equal(JSON.stringify(status).includes('config'), false, '状态视图不得回显机器路径');
    await expectCode(flow.open(), LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE);
});
