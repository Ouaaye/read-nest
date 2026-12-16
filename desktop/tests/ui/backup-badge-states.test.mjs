/** 仅合成桌面状态桥、书架投影与窗口焦点。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackupStatusController } from '../../../js/services/backup-status-controller.js';

test('投影、focus 重查及三态隔离', async context => {
    const previous = globalThis.readnestDesktop;
    let state = 'unbound';
    let reads = 0;
    globalThis.readnestDesktop = { vault: { status: async () => {
        reads += 1;
        return { ok: true, value: { state } };
    } } };
    context.after(() => { globalThis.readnestDesktop = previous; });
    const defaultView = new EventTarget();
    let books = [];
    let source, refresh;
    const controller = createBackupStatusController({
        state: { settings: {}, getShelfProjection: () => books }, documentRef: { defaultView },
        watch(getter, callback) { source = getter; refresh = callback; },
    });
    await controller.ready;
    const badge = () => controller.viewModel.value;
    // R021 桌面桥统一用 DESKTOP_LABELS；R043 沿用桌面「未绑定」+ neutral（设置页徽标同源断言）。
    assert.equal(badge().label, '未绑定');
    assert.equal(badge().tone, 'neutral');
    state = 'ready';
    books = [{ id: 'book' }];
    assert.equal(source()[1], books);
    await refresh();
    assert.equal(badge().state, 'idle');
    await controller.track(Promise.reject(new Error('fixture')));
    // R021/R043 桌面态失败文案为「保存失败」（网页态才是「备份写入失败」）。
    assert.equal(badge().label, '保存失败');
    assert.equal(badge().tone, 'error');
    state = 'unbound';
    defaultView.dispatchEvent(new Event('focus'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(badge().state, 'unbound');
    controller.stop();
    const before = reads;
    defaultView.dispatchEvent(new Event('focus'));
    assert.equal(reads, before);
});
