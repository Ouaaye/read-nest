/**
 * @module desktop/tests/launcher/launcher-runtime
 * @description 真实启动器适配层契约测试：只按固定方式脱离启动已绑定 `.exe`，
 * 不继承证书/代理等敏感父环境，不传任何 argv；系统浏览器打开只接受约定入口地址。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-runtime.test.mjs`
 * 边界：不启动真实进程（`spawn` 注入桩），不调用真实系统浏览器（`shell.openExternal` 注入桩）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createLauncherRuntime } = require('../../src/main/launcher/launcher-runtime.cjs');
const { shelfOpenUrl } = require('../../src/main/launcher/launcher-health.cjs');

const OPEN_URL = shelfOpenUrl();

/**
 * @param {Object} [options] 注入覆盖。
 * @returns {{runtime: Object, calls: Object}} 运行时与调用记录。
 */
function createHarness(options = {}) {
    const calls = { spawn: [], openExternal: [] };
    const child = { pid: 1234, unref: () => { calls.unref = (calls.unref || 0) + 1; } };
    const runtime = createLauncherRuntime({
        spawn: (command, args, spawnOptions) => {
            calls.spawn.push({ command, args, spawnOptions });
            return options.child === undefined ? child : options.child;
        },
        openExternal: async (url) => {
            calls.openExternal.push(url);
            if (options.openThrows) throw options.openThrows;
        },
        openUrl: OPEN_URL,
    });
    return { runtime, calls, child };
}

test('启动器按固定方式脱离启动：不带 shell、不继承敏感父环境、不传 argv', () => {
    const { runtime, calls } = createHarness();
    const result = runtime.spawnLauncher('C:\\Shelf\\MyBookShelf.exe');
    assert.equal(result, calls.spawn.length === 1 ? result : null);
    assert.equal(result.pid, 1234);
    assert.equal(calls.unref, 1, '必须脱离 ReadNest 生命周期，退出 ReadNest 不停止书架');
    assert.equal(calls.spawn.length, 1);

    const [{ command, args, spawnOptions }] = calls.spawn;
    assert.equal(command, 'C:\\Shelf\\MyBookShelf.exe');
    assert.deepEqual(args, []);
    assert.equal(spawnOptions.shell, false);
    assert.equal(spawnOptions.detached, true);
    assert.equal(spawnOptions.windowsHide, false);
    assert.equal(spawnOptions.stdio, 'ignore');

    const env = spawnOptions.env;
    for (const key of ['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'QODER_TOKEN']) {
        assert.equal(key in env, false, `敏感父环境未被剥离：${key}`);
    }
});

test('系统浏览器只打开约定入口；传入其他地址一律拒绝', async () => {
    const { runtime, calls } = createHarness();
    await runtime.openExternal(OPEN_URL);
    assert.deepEqual(calls.openExternal, [OPEN_URL]);

    for (const url of ['https://evil.example/', 'http://127.0.0.1:8753/', 'http://localhost:8752/', 'javascript:alert(1)']) {
        await assert.rejects(runtime.openExternal(url), (error) => {
            assert.equal(error.name, 'DesktopLauncherError');
            return true;
        });
        assert.deepEqual(calls.openExternal, [OPEN_URL]);
    }
});

test('系统浏览器打开失败透传错误，由流程层折成稳定码', async () => {
    const { runtime } = createHarness({ openThrows: Object.assign(new Error('no-handler'), { code: 'ENOENT' }) });
    await assert.rejects(runtime.openExternal(OPEN_URL), /no-handler/);
});

test('启动器进程句柄缺失或 spawn 抛错原样上抛，由流程层折成稳定码', () => {
    const { runtime } = createHarness({ child: null });
    assert.equal(runtime.spawnLauncher('C:\\Shelf\\MyBookShelf.exe'), null);

    const throwing = createLauncherRuntime({
        spawn: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
        openExternal: async () => {},
        openUrl: OPEN_URL,
    });
    assert.throws(() => throwing.spawnLauncher('C:\\Shelf\\MyBookShelf.exe'), /ENOENT/);
});

test('缺少必需依赖时拒绝创建', () => {
    assert.throws(() => createLauncherRuntime({ openUrl: OPEN_URL }), /spawn/);
    assert.throws(() => createLauncherRuntime({ spawn: () => {}, openUrl: OPEN_URL }), /openExternal/);
    assert.throws(() => createLauncherRuntime({ spawn: () => {}, openExternal: async () => {} }), /openUrl/);
});
