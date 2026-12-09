/**
 * @module desktop/tests/bridge/bridge-ipc
 * @description 信箱窄 IPC 通道契约测试：固定通道表、来源校验沿用、载荷校验与稳定错误信封。
 *
 * 运行：`node --test desktop/tests/bridge/bridge-ipc.test.mjs`
 * 边界：信箱实例为桩对象，不写盘、不启 Electron；来源校验复用 `ipc-sender`，本件不重复实现判定。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { BRIDGE_CHANNELS, registerBridgeIpcHandlers } = require('../../src/main/bridge/bridge-ipc.cjs');
const { createBridgeError, BRIDGE_ERROR_CODES } = require('../../src/main/bridge/bridge-errors.cjs');

const FRAME = { url: 'app://readnest/index.html' };
const MAIN_WINDOW = { isDestroyed: () => false, webContents: { id: 7 } };

/**
 * @param {Object} mailbox 信箱桩。
 * @returns {{handlers: Map<string, Function>, invoke: Function}} 注册结果与调用器。
 */
function register(mailbox) {
    const handlers = new Map();
    const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
    registerBridgeIpcHandlers({ ipcMain, getMainWindow: () => MAIN_WINDOW, services: { mailbox } });
    const trustedEvent = { senderFrame: FRAME, sender: { id: 7, mainFrame: FRAME } };
    return {
        handlers,
        invoke: (channel, payload, event = trustedEvent) => handlers.get(channel)(event, payload),
    };
}

/**
 * @returns {Object} 只记录调用的信箱桩。
 */
function stubMailbox() {
    const calls = [];
    return {
        calls,
        status: () => { calls.push(['status']); return { state: 'absent' }; },
        claimRequest: (request) => { calls.push(['claimRequest', request]); return { state: 'claimed' }; },
        completeRequest: (request) => { calls.push(['completeRequest', request]); return { outcome: 'published' }; },
        sweepOrphans: () => { calls.push(['sweepOrphans']); return { removedTemps: [], removedResults: [], kept: [] }; },
    };
}

test('只注册四个固定通道，没有通用通道', () => {
    const { handlers } = register(stubMailbox());
    assert.deepEqual([...handlers.keys()].sort(), [
        'readnest:bridge:claim',
        'readnest:bridge:complete',
        'readnest:bridge:status',
        'readnest:bridge:sweep',
    ]);
    assert.deepEqual(Object.values(BRIDGE_CHANNELS).sort(), [...handlers.keys()].sort());
});

test('缺少信箱实例时拒绝注册', () => {
    assert.throws(
        () => registerBridgeIpcHandlers({ ipcMain: { handle: () => {} }, getMainWindow: () => MAIN_WINDOW, services: {} }),
        /缺少信箱实例/,
    );
});

test('非主窗口、非主框架、非桌面壳 origin 的调用一律 denied-sender', async () => {
    const { handlers } = register(stubMailbox());
    const channel = BRIDGE_CHANNELS.STATUS;
    const cases = [
        { senderFrame: FRAME, sender: { id: 9, mainFrame: FRAME } },
        { senderFrame: { url: 'app://readnest/other.html' }, sender: { id: 7, mainFrame: { url: 'app://readnest/other.html' } } },
        { senderFrame: { url: 'https://example.com/index.html' }, sender: { id: 7, mainFrame: { url: 'https://example.com/index.html' } } },
        { sender: { id: 7 } },
    ];
    for (const event of cases) {
        const response = await handlers.get(channel)(event, undefined);
        assert.equal(response.ok, false);
        assert.equal(response.code, 'denied-sender');
    }
});

test('status / sweep 不接受任何路径参数，只回 Main 侧结果', async () => {
    const mailbox = stubMailbox();
    const { invoke } = register(mailbox);
    const status = await invoke(BRIDGE_CHANNELS.STATUS, { root: 'C:\\secret' });
    assert.deepEqual(status, { ok: true, value: { state: 'absent' } });
    const sweep = await invoke(BRIDGE_CHANNELS.SWEEP, { directory: 'C:\\secret' });
    assert.equal(sweep.ok, true);
    assert.deepEqual(mailbox.calls, [['status'], ['sweepOrphans']]);
});

test('claim 载荷必须是带 requestId 的对象', async () => {
    const mailbox = stubMailbox();
    const { invoke } = register(mailbox);
    for (const payload of [undefined, null, [], 'req', { requestId: '' }, { requestId: 7 }]) {
        const response = await invoke(BRIDGE_CHANNELS.CLAIM, payload);
        assert.equal(response.ok, false, `未拒绝：${JSON.stringify(payload)}`);
        assert.equal(response.code, 'bridge-request-id-invalid');
    }
    assert.deepEqual(mailbox.calls, []);
});

test('claim 只透传 requestId，不接受调用方自选字段', async () => {
    const mailbox = stubMailbox();
    const { invoke } = register(mailbox);
    const response = await invoke(BRIDGE_CHANNELS.CLAIM, { requestId: 'req_20261210_abcdef01', root: 'C:\\secret' });
    assert.deepEqual(response, { ok: true, value: { state: 'claimed' } });
    assert.deepEqual(mailbox.calls, [['claimRequest', { requestId: 'req_20261210_abcdef01' }]]);
});

test('complete 载荷只透传固定字段', async () => {
    const mailbox = stubMailbox();
    const { invoke } = register(mailbox);
    const response = await invoke(BRIDGE_CHANNELS.COMPLETE, {
        requestId: 'req_20261210_abcdef01',
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: { outcome: 'imported' },
        targetPath: 'C:\\secret',
    });
    assert.equal(response.ok, true);
    assert.deepEqual(mailbox.calls, [['completeRequest', {
        requestId: 'req_20261210_abcdef01',
        status: 'completed',
        code: 'ok',
        committed: 'committed',
        result: { outcome: 'imported' },
    }]]);
});

test('complete 载荷非对象时拒绝', async () => {
    const { invoke } = register(stubMailbox());
    for (const payload of [undefined, null, [], 'x']) {
        const response = await invoke(BRIDGE_CHANNELS.COMPLETE, payload);
        assert.equal(response.ok, false);
        assert.equal(response.code, 'bridge-result-malformed');
    }
});

test('业务失败码跨 IPC 保留，不退化成 internal-error', async () => {
    const mailbox = stubMailbox();
    mailbox.claimRequest = () => {
        throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_EXPIRED, '请求已过期。');
    };
    const { invoke } = register(mailbox);
    const response = await invoke(BRIDGE_CHANNELS.CLAIM, { requestId: 'req_20261210_abcdef01' });
    assert.deepEqual(response, { ok: false, code: 'bridge-request-expired', message: '请求已过期。' });
});

test('异步业务失败同样折成稳定失败信封', async () => {
    const mailbox = stubMailbox();
    mailbox.completeRequest = async () => {
        throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_CONFLICT, '同 ID 不同载荷。');
    };
    const { invoke } = register(mailbox);
    const response = await invoke(BRIDGE_CHANNELS.COMPLETE, { requestId: 'req_20261210_abcdef01', status: 'rejected', code: 'x' });
    assert.equal(response.ok, false);
    assert.equal(response.code, 'bridge-request-conflict');
});
