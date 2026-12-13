/**
 * @module desktop/tests/launcher/launcher-settings-ui
 * @description 通过内存 preload 桩核对设置小节的装配、状态与 IPC 动作回执。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createSettingsActions,
    createSettingsUiState,
    resolveLauncherSettingsTemplate,
} from '../../../js/ui/settings-controller.js';
import { SETTINGS_MODAL_TEMPLATE } from '../../../js/templates/settings-templates.js';

const success = (value) => ({ ok: true, value });

function createFixture(t, launcher) {
    const originalBridge = Object.getOwnPropertyDescriptor(globalThis, 'readnestDesktop');
    if (launcher) globalThis.readnestDesktop = { launcher };
    else delete globalThis.readnestDesktop;
    t.after(() => {
        if (originalBridge) Object.defineProperty(globalThis, 'readnestDesktop', originalBridge);
        else delete globalThis.readnestDesktop;
    });
    const settings = createSettingsUiState();
    const toasts = [];
    const actions = createSettingsActions({ state: { settings }, safe: (fn) => fn, showToast: (message) => toasts.push(message) });
    return { settings, actions, toasts };
}

test('桌面设置刷新一次启动器状态，小节的条件及四个定位符齐全', async (t) => {
    let statusCalls = 0;
    const { settings, actions } = createFixture(t, {
        status: () => {
            statusCalls += 1;
            return success({ state: 'bound' });
        },
    });
    await actions.refreshWorkspaceStatus();
    assert.equal(statusCalls, 1);
    assert.equal(settings.launcherSupported, true);
    const template = resolveLauncherSettingsTemplate(SETTINGS_MODAL_TEMPLATE);
    assert.equal(template, SETTINGS_MODAL_TEMPLATE);
    const section = template.match(/<section v-if="state\.settings\.launcherSupported"[^>]*>[\s\S]*?<\/section>/)?.[0];
    assert.ok(section?.includes('书架联动'));
    for (const testId of ['launcher-status-badge', 'launcher-bind', 'launcher-open', 'launcher-unbind']) {
        assert.ok(section.includes(`data-testid="${testId}"`));
    }
});

test('网页设置保留原区块相邻关系，省去整段书架联动', async (t) => {
    const { settings, actions } = createFixture(t);
    await actions.refreshWorkspaceStatus();
    assert.equal(settings.launcherSupported, false);
    assert.equal(settings.launcherStatus, 'unbound');
    assert.equal(settings.launcherError, '');
    const template = resolveLauncherSettingsTemplate(SETTINGS_MODAL_TEMPLATE);
    assert.doesNotMatch(template, /书架联动|launcherSupported|data-testid="launcher-/);
    assert.match(template, /data-testid="local-workspace-card"[\s\S]*?<\/section>\n\n      <section data-testid="dict-settings-shortcut"/);
});

test('启动器状态映射五态徽标，保留状态回执的稳定码和文案', async (t) => {
    let receipt;
    const { settings, actions } = createFixture(t, { status: () => success(receipt) });
    for (const [state, tone, label] of [
        ['unbound', 'neutral', '未绑定'],
        ['bound', 'ready', '已绑定'],
        ['invalid', 'error', '绑定已失效'],
        ['unavailable', 'error', '不可用'],
        ['canceled', 'neutral', '已取消'],
    ]) {
        receipt = state === 'invalid'
            ? { state, code: 'launcher-binding-invalid', message: '启动器绑定已失效。' }
            : { state };
        await actions.refreshWorkspaceStatus();
        assert.deepEqual(actions.launcherStatusBadge(), { tone, label });
        assert.equal(settings.launcherError, receipt.code ? 'launcher-binding-invalid：启动器绑定已失效。' : '');
    }
});

test('绑定取消释放 busy，保留已有绑定并阻止等待期间的重复动作', async (t) => {
    let finishBind;
    let bindCalls = 0;
    const { settings, actions, toasts } = createFixture(t, {
        status: () => success({ state: 'bound' }),
        bind: () => {
            bindCalls += 1;
            return new Promise((resolve) => { finishBind = resolve; });
        },
    });
    await actions.refreshWorkspaceStatus();
    const pending = actions.bindLauncher();
    assert.equal(settings.launcherBusy, 'bind');
    assert.equal(await actions.bindLauncher(), undefined);
    assert.equal(bindCalls, 1);
    finishBind(success({ state: 'canceled' }));
    assert.deepEqual(await pending, { state: 'canceled' });
    assert.equal(settings.launcherBusy, '');
    assert.equal(settings.launcherStatus, 'bound');
    assert.deepEqual(toasts, []);
});

test('打开失败显示 IPC 稳定码，只有 opened 为 true 才报告成功', async (t) => {
    let response = { ok: false, code: 'launcher-port-occupied', message: '端口上运行的不是已约定的书架服务。' };
    const { settings, actions, toasts } = createFixture(t, {
        status: () => success({ state: 'bound' }),
        open: () => response,
    });
    await actions.refreshWorkspaceStatus();
    await assert.rejects(actions.openLauncher(), /launcher-port-occupied/);
    assert.equal(settings.launcherError, 'launcher-port-occupied：端口上运行的不是已约定的书架服务。');
    assert.equal(actions.launcherStatusBadge().tone, 'error');
    assert.equal(settings.launcherBusy, '');
    response = success({ state: 'started', opened: false, url: 'http://127.0.0.1:8752/' });
    await assert.rejects(actions.openLauncher(), /launcher-open-failed/);
    assert.deepEqual(toasts, []);
    response = success({ ...response.value, opened: true });
    assert.deepEqual(await actions.openLauncher(), response.value);
    assert.equal(settings.launcherStatus, 'bound');
    assert.equal(settings.launcherError, '');
    assert.equal(settings.launcherBusy, '');
    assert.deepEqual(toasts, ['已打开书架']);
});

test('绑定和解绑采用各自的成功回执更新界面', async (t) => {
    const { settings, actions } = createFixture(t, {
        bind: () => success({ state: 'bound' }),
        unbind: () => success({ state: 'unbound' }),
    });
    assert.deepEqual(await actions.bindLauncher(), { state: 'bound' });
    assert.equal(settings.launcherStatus, 'bound');
    assert.deepEqual(await actions.unbindLauncher(), { state: 'unbound' });
    assert.equal(settings.launcherStatus, 'unbound');
    assert.equal(settings.launcherBusy, '');
});

test('缺失桌面桥时直接执行动作会抛错且无成功提示', async (t) => {
    const { settings, actions, toasts } = createFixture(t);
    for (const action of [actions.bindLauncher, actions.openLauncher, actions.unbindLauncher]) {
        await assert.rejects(action(), /桌面书架联动桥未就绪/);
        assert.equal(settings.launcherError, '桌面书架联动桥未就绪');
        assert.equal(settings.launcherBusy, '');
    }
    assert.deepEqual(toasts, []);
});
