/**
 * @module desktop/tests/launcher/launcher-ipc
 * @description 书架快捷入口窄 IPC 通道契约测试：固定通道表、来源校验沿用、零载荷面与稳定错误信封。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-ipc.test.mjs`
 * 边界：流程实例为桩对象，不写盘、不启 Electron、不开浏览器；来源校验复用 `ipc-sender`，本件不重复实现判定。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { LAUNCHER_CHANNELS, registerLauncherIpcHandlers } = require('../../src/main/ipc-registry.cjs');
const { createLauncherError, LAUNCHER_ERROR_CODES } = require('../../src/main/launcher/launcher-errors.cjs');

const FRAME = { url: 'app://readnest/index.html' };
const MAIN_WINDOW = { isDestroyed: () => false, webContents: { id: 7 } };

/**
 * @param {Object} launcher 流程桩。
 * @returns {{handlers: Map<string, Function>, invoke: Function}} 注册结果与调用器。
 */
function register(launcher) {
    const handlers = new Map();
    const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
    registerLauncherIpcHandlers({ ipcMain, getMainWindow: () => MAIN_WINDOW, services: { launcher } });
    const trustedEvent = { senderFrame: FRAME, sender: { id: 7, mainFrame: FRAME } };
    return {
        handlers,
        invoke: (channel, payload, event = trustedEvent) => handlers.get(channel)(event, payload),
    };
}

/**
 * @returns {Object} 只记录调用的流程桩。
 */
function stubLauncher() {
    const calls = [];
    return {
        calls,
        status: () => { calls.push(['status']); return { state: 'unbound' }; },
        bind: () => { calls.push(['bind']); return { state: 'bound' }; },
        unbind: () => { calls.push(['unbind']); return { state: 'unbound' }; },
        open: () => { calls.push(['open']); return { state: 'reused', opened: true, url: 'http://127.0.0.1:8752/' }; },
    };
}

test('只注册四个固定通道，没有通用通道', () => {
    const { handlers } = register(stubLauncher());
    assert.deepEqual([...handlers.keys()].sort(), [
        'readnest:launcher:bind',
        'readnest:launcher:open',
        'readnest:launcher:status',
        'readnest:launcher:unbind',
    ]);
    assert.deepEqual(Object.values(LAUNCHER_CHANNELS).sort(), [...handlers.keys()].sort());
});

test('缺少流程实例时拒绝注册', () => {
    assert.throws(
        () => registerLauncherIpcHandlers({ ipcMain: { handle: () => {} }, getMainWindow: () => MAIN_WINDOW, services: {} }),
        /缺少书架快捷入口实例/,
    );
});

test('非主窗口、非主框架、非桌面壳 origin 的调用一律 denied-sender', async () => {
    const { handlers } = register(stubLauncher());
    const cases = [
        { senderFrame: FRAME, sender: { id: 9, mainFrame: FRAME } },
        { senderFrame: { url: 'app://readnest/other.html' }, sender: { id: 7, mainFrame: { url: 'app://readnest/other.html' } } },
        { senderFrame: { url: 'https://example.com/index.html' }, sender: { id: 7, mainFrame: { url: 'https://example.com/index.html' } } },
        { sender: { id: 7 } },
    ];
    for (const event of cases) {
        const response = await handlers.get(LAUNCHER_CHANNELS.OPEN)(event, undefined);
        assert.equal(response.ok, false);
        assert.equal(response.code, 'denied-sender');
    }
});

test('四个通道都不接受任何载荷：无载荷通过，带载荷一律 invalid-payload 且不触达流程', async () => {
    const launcher = stubLauncher();
    const { invoke } = register(launcher);
    for (const channel of Object.values(LAUNCHER_CHANNELS)) {
        const clean = await invoke(channel, undefined);
        assert.equal(clean.ok, true, `无载荷被拒：${channel}`);
        for (const payload of [{}, { launcherPath: 'C:\\secret' }, 'x', [], 0, { notes: [] }]) {
            const response = await invoke(channel, payload);
            assert.equal(response.ok, false, `未拒绝载荷：${channel} ${JSON.stringify(payload)}`);
            assert.equal(response.code, 'invalid-payload');
        }
    }
    assert.deepEqual(launcher.calls.map(([name]) => name).sort(), ['bind', 'open', 'status', 'unbind']);
});

test('绑定通道不接受路径参数：路径只在 Main 侧由选择器产生', async () => {
    const launcher = stubLauncher();
    const { invoke } = register(launcher);
    const response = await invoke(LAUNCHER_CHANNELS.BIND, { launcherPath: 'C:\\Program Files\\Shelf\\Shelf.exe' });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'invalid-payload');
    assert.deepEqual(launcher.calls, []);
});

test('业务失败码跨 IPC 保留，不退化成 internal-error', async () => {
    const launcher = stubLauncher();
    launcher.open = () => {
        throw createLauncherError(LAUNCHER_ERROR_CODES.NOT_BOUND, '尚未绑定书架入口。');
    };
    const { invoke } = register(launcher);
    const response = await invoke(LAUNCHER_CHANNELS.OPEN, undefined);
    assert.deepEqual(response, { ok: false, code: 'launcher-not-bound', message: '尚未绑定书架入口。' });
});

test('异步业务失败同样折成稳定失败信封', async () => {
    const launcher = stubLauncher();
    launcher.open = async () => {
        throw createLauncherError(LAUNCHER_ERROR_CODES.PORT_OCCUPIED, '端口被非约定服务占用。');
    };
    const { invoke } = register(launcher);
    const response = await invoke(LAUNCHER_CHANNELS.OPEN, undefined);
    assert.equal(response.ok, false);
    assert.equal(response.code, 'launcher-port-occupied');
});

test('成功信封只回状态与入口地址，不含机器绝对路径', async () => {
    const { invoke } = register(stubLauncher());
    const status = await invoke(LAUNCHER_CHANNELS.STATUS, undefined);
    assert.deepEqual(status, { ok: true, value: { state: 'unbound' } });
    const opened = await invoke(LAUNCHER_CHANNELS.OPEN, undefined);
    assert.equal(opened.ok, true);
    assert.equal(JSON.stringify(opened).includes('C:'), false);
});

test('preload 内联通道与注册表逐字一致，且只暴露四个零参方法', () => {
    const preloadPath = fileURLToPath(new URL('../../src/preload/preload.cjs', import.meta.url));
    const source = fs.readFileSync(preloadPath, 'utf8');
    for (const channel of Object.values(LAUNCHER_CHANNELS)) {
        assert.ok(source.includes(`'${channel}'`), `preload 缺少通道：${channel}`);
    }
    const block = source.slice(source.indexOf('launcher: {'));
    for (const method of ['status', 'bind', 'unbind', 'open']) {
        assert.match(block, new RegExp(`\\b${method}: \\(\\) => ipcRenderer\\.invoke\\(LAUNCHER_CHANNELS\\.`), `preload 方法不是零参：${method}`);
    }
    assert.equal(source.includes('ipcRenderer.invoke(LAUNCHER_CHANNELS'), true);
});
