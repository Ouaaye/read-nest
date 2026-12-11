/**
 * @module desktop/tests/backup/desktop-backup-bridge
 * @description 设置页备份/恢复入口回归：桌面桥存在时走 `readnestDesktop.backup.*`，
 * 无桥时仍走网页适配器路径；取消与失败都不得伪装成成功。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsActions } from '../../../js/ui/settings-controller.js';

function makeActions({ toasts, confirm }) {
    globalThis.confirm = confirm;
    return createSettingsActions({
        state: { settings: {}, aiProfiles: [], chatSessions: [], dictSettingsOpen: false, view: 'shelf', currentBook: null },
        safe: fn => async (...args) => fn(...args),
        showToast: message => toasts.push(String(message)),
        db: { getAllBooks: async () => [], saveBook: async () => {}, getVocabularyList: async () => [] },
        getDefaultProfile: () => null,
        getBooks: () => [],
        getReadingLogs: async () => [],
        onGistSaved: () => {},
        onAIConfigChanged: () => {},
        vaultAdapter: null,
        openDictPane: () => {},
        closeSettings: () => {},
    });
}

function withDesktop(t, bridge) {
    const previous = globalThis.readnestDesktop;
    const previousConfirm = globalThis.confirm;
    globalThis.readnestDesktop = bridge;
    t.after(() => {
        if (previous === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previous;
        globalThis.confirm = previousConfirm;
    });
}

test('桌面备份：选目的地后创建备份包，不触碰网页适配器', async (t) => {
    const calls = [];
    const toasts = [];
    withDesktop(t, {
        backup: {
            chooseDestination: async () => { calls.push('choose-destination'); return { ok: true, value: { canceled: false, destinationToken: 'dst_1', packageName: 'ReadNest-Backup-1' } }; },
            create: async (request) => {
                calls.push(['create', request]);
                return { ok: true, value: { packageName: 'ReadNest-Backup-1', sourceRevision: 3, files: 12, bytes: 99 } };
            },
            choosePackage: async () => { calls.push('choose-package'); return { ok: true, value: { canceled: false, packageToken: 'pkg_1' } }; },
            previewRestore: async (request) => { calls.push(['preview', request]); return { ok: true, value: {} }; },
            restore: async (request) => { calls.push(['restore', request]); return { ok: true, value: {} }; },
        },
    });
    await makeActions({ toasts, confirm: () => true }).backupWorkspaceNow();
    assert.deepEqual(calls, ['choose-destination', ['create', { destinationToken: 'dst_1' }]]);
    assert.equal(toasts.length, 1);
    assert.ok(toasts[0].includes('ReadNest-Backup-1'), `应回显包名（实际：${toasts[0]}）`);
});

test('桌面备份：取消选择不创建，失败如实回显错误码', async (t) => {
    const toasts = [];
    const calls = [];
    withDesktop(t, {
        backup: {
            chooseDestination: async () => ({ ok: true, value: { canceled: true } }),
            create: async () => { calls.push('create'); return { ok: true, value: {} }; },
            choosePackage: async () => { calls.push('choose-package'); return { ok: true, value: { canceled: true } }; },
            previewRestore: async (request) => { calls.push(['preview', request]); return { ok: true, value: {} }; },
            restore: async (request) => { calls.push(['restore', request]); return { ok: true, value: {} }; },
        },
    });
    await makeActions({ toasts, confirm: () => true }).backupWorkspaceNow();
    assert.deepEqual(calls, []);
    assert.deepEqual(toasts, ['已取消备份']);

    toasts.length = 0;
    calls.length = 0;
    globalThis.readnestDesktop = {
        backup: {
            chooseDestination: async () => { calls.push('choose-destination'); return { ok: true, value: { canceled: false, destinationToken: 'dst_1' } }; },
            create: async () => { calls.push('create'); return { ok: false, code: 'backup-destination-rejected', message: '目的地在金库之内。' }; },
            choosePackage: async () => { calls.push('choose-package'); return { ok: true, value: { canceled: true } }; },
            previewRestore: async (request) => { calls.push(['preview', request]); return { ok: true, value: {} }; },
            restore: async (request) => { calls.push(['restore', request]); return { ok: true, value: {} }; },
        },
    };
    await makeActions({ toasts, confirm: () => true }).backupWorkspaceNow();
    assert.deepEqual(calls, ['choose-destination', 'create']);
    assert.equal(toasts.length, 1);
    assert.ok(toasts[0].includes('backup-destination-rejected'), `失败必须带稳定码（实际：${toasts[0]}）`);
});

test('桌面恢复：选包、选模式、预览后取消则不执行恢复', async (t) => {
    const calls = [];
    const toasts = [];
    withDesktop(t, {
        backup: {
            chooseDestination: async () => { calls.push('choose-destination'); return { ok: true, value: { canceled: false, destinationToken: 'dst_1' } }; },
            create: async (request) => { calls.push(['create', request]); return { ok: true, value: {} }; },
            choosePackage: async () => { calls.push('choose-package'); return { ok: true, value: { canceled: false, packageToken: 'pkg_1' } }; },
            previewRestore: async (request) => {
                calls.push(['preview', request]);
                return { ok: true, value: { planId: 'rst_1', mode: request.mode, packageName: 'pkg', vaultRevision: 5, willAdd: 1, willReplace: 0, willKeep: 2, notes: '说明' } };
            },
            restore: async () => { calls.push('restore'); return { ok: true, value: {} }; },
        },
    });
    const answers = [false, false];
    await makeActions({ toasts, confirm: () => answers.shift() }).restoreWorkspaceData();
    assert.deepEqual(calls, ['choose-package', ['preview', { mode: 'merge-missing', packageToken: 'pkg_1' }]]);
    assert.deepEqual(toasts, ['已取消恢复']);
});

test('桌面恢复：执行失败如实回显，不刷新书架也不报成功', async (t) => {
    const toasts = [];
    const calls = [];
    const vaultCalls = [];
    withDesktop(t, {
        vault: {
            choose: () => { vaultCalls.push('choose'); },
            status: async () => { vaultCalls.push('status'); return { ok: true, value: { state: 'ready' } }; },
        },
        backup: {
            chooseDestination: async () => { calls.push('choose-destination'); return { ok: true, value: { canceled: false, destinationToken: 'dst_1' } }; },
            create: async (request) => { calls.push(['create', request]); return { ok: true, value: {} }; },
            choosePackage: async () => { calls.push('choose-package'); return { ok: true, value: { canceled: false, packageToken: 'pkg_1' } }; },
            previewRestore: async (request) => {
                calls.push(['preview', request]);
                return { ok: true, value: { planId: 'rst_1', vaultRevision: 5, willAdd: 1, willReplace: 0, willKeep: 0 } };
            },
            restore: async (request) => {
                calls.push(['restore', request]);
                assert.deepEqual(request, { planId: 'rst_1', expectedRevision: 5 });
                return { ok: false, code: 'backup-preview-stale', message: '预览已失效。' };
            },
        },
    });
    await makeActions({ toasts, confirm: () => true }).restoreWorkspaceData();
    assert.deepEqual(calls, [
        'choose-package',
        ['preview', { mode: 'overwrite', packageToken: 'pkg_1' }],
        ['restore', { planId: 'rst_1', expectedRevision: 5 }],
    ]);
    assert.deepEqual(vaultCalls, []);
    assert.equal(toasts.length, 1);
    assert.ok(toasts[0].includes('backup-preview-stale'), `失败必须带稳定码（实际：${toasts[0]}）`);
    assert.ok(!toasts[0].includes('恢复完成'), `失败不得报成功（实际：${toasts[0]}）`);
});

test('无桌面桥：备份入口仍走网页适配器路径', async (t) => {
    const previous = globalThis.readnestDesktop;
    delete globalThis.readnestDesktop;
    t.after(() => {
        if (previous !== undefined) globalThis.readnestDesktop = previous;
    });
    const toasts = [];
    const actions = makeActions({ toasts, confirm: () => true });
    await assert.rejects(actions.backupWorkspaceNow(), /本地工作区适配器未就绪/);
    await assert.rejects(actions.restoreWorkspaceData(), /本地工作区适配器未就绪/);
    assert.deepEqual(toasts, []);
});
