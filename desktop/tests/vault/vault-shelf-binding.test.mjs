/**
 * @module desktop/tests/vault/vault-shelf-binding
 * @description 桌面绑定态一致性回归：顶栏胶囊与设置页同源读主进程金库状态，
 * 封面计数把金库投影条目算作可读书，未绑定导入必须先给绑定指引。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createBackupStatusController } from '../../../js/services/backup-status-controller.js';
import { importVaultBook } from '../../src/renderer/vault-bookshelf.mjs';

const ok = (value) => ({ ok: true, value });

function withDesktop(t, bridge) {
    const previous = globalThis.readnestDesktop;
    if (bridge === undefined) delete globalThis.readnestDesktop;
    else globalThis.readnestDesktop = bridge;
    t.after(() => {
        if (previous === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previous;
    });
}

function makeController() {
    return createBackupStatusController({ adapter: null, state: { settings: { vaultBound: false } } });
}

test('顶栏胶囊：桌面桥已绑定显示待命，未绑定显示未绑定', async (t) => {
    // 桌面桥在场时文案取 DESKTOP_LABELS（R021 K3 修法契约①：未绑定/等待保存/保存中/已保存/保存失败；
    // ④ 三处呈现允许文案差异，色语义必须一致），网页线才用 LABELS 的「本地待命 / 本地未绑定」。
    withDesktop(t, { vault: { status: async () => ok({ state: 'ready', revision: 3 }) } });
    const bound = makeController();
    await bound.ready;
    assert.equal(bound.viewModel.value.state, 'idle');
    assert.equal(bound.viewModel.value.label, '等待保存');

    globalThis.readnestDesktop = { vault: { status: async () => ok({ state: 'unbound', bound: false }) } };
    const unbound = makeController();
    await unbound.ready;
    assert.equal(unbound.viewModel.value.state, 'unbound');
    assert.equal(unbound.viewModel.value.label, '未绑定');
});

test('顶栏胶囊：桥读取失败降级为未绑定，不伪装成功', async (t) => {
    withDesktop(t, { vault: { status: async () => ({ ok: false, code: 'vault-fault', message: '故障' }) } });
    const controller = makeController();
    await controller.ready;
    assert.equal(controller.viewModel.value.state, 'unbound');
});

test('顶栏胶囊：无桌面桥时仍读网页适配器句柄', async (t) => {
    withDesktop(t, undefined);
    const controller = createBackupStatusController({
        adapter: { getStoredHandle: async () => ({ name: 'C:/private/vault' }) },
        state: { settings: { vaultBound: true } },
    });
    await controller.ready;
    assert.equal(controller.viewModel.value.state, 'idle');
    assert.equal(JSON.stringify(controller.viewModel.value).includes('private'), false);
});

test('封面计数：桌面金库投影条目计入图书数量', () => {
    const source = readFileSync(new URL('../../../js/ui/bookshelf-view.js', import.meta.url), 'utf8');
    assert.ok(source.includes('const hasReadableSource = (book) => Boolean(book?.file || book?.recordId);'));
    assert.equal(source.split('hasReadableSource(').length - 1, 2, '两处图书计数都必须走同一可读判定');
});

test('未绑定导入：先给绑定指引，不打开原生选择器', async () => {
    const vault = {
        status: async () => ok({ state: 'unbound', bound: false }),
        selectSource: async () => assert.fail('未绑定不应打开选择器'),
    };
    await assert.rejects(
        importVaultBook({ vault, parseBookFile: () => assert.fail('不应解析'), deepToRaw: value => value }),
        /绑定本地金库目录/,
    );
});

test('已绑定导入：状态判定通过后照常进入选择流程', async () => {
    const calls = [];
    const vault = {
        status: async () => { calls.push('status'); return ok({ state: 'ready' }); },
        selectSource: async () => { calls.push('select-source'); return ok({ canceled: true }); },
    };
    assert.equal(await importVaultBook({ vault, parseBookFile: () => assert.fail('不应解析'), deepToRaw: value => value }), null);
    assert.deepEqual(calls, ['status', 'select-source']);
});
