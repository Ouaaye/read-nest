/**
 * @module desktop/tests/ui/sync-indicator-consistency
 * @description K3 同步指示一致性回归：桌面 Main 提交回执回灌本地保存胶囊、
 * revision 未前进不误报 ok、设置页徽标同源、tone→色单一映射 ready=绿/error=红、
 * 桌面顶栏只保留一个本地保存指示。
 *
 * 运行：`node --test desktop/tests/ui/sync-indicator-consistency.test.mjs`
 * 边界：纯内存与源码契约断言；不启动 Electron、不写真实金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackupStatusController } from '../../../js/services/backup-status-controller.js';
import { createPersistenceCoordinator } from '../../../js/services/persistence-coordinator.js';
import { createSettingsActions } from '../../../js/ui/settings-controller.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const readSource = relative => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const NOW = 1765500000000;

function withDesktopVault(status, fn) {
    const previous = globalThis.readnestDesktop;
    globalThis.readnestDesktop = { vault: { status: async () => ({ ok: true, value: status }) } };
    return Promise.resolve().then(fn).finally(() => {
        if (previous === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previous;
    });
}

test('桌面提交回执：revision 前进才 ok，未前进不误报', async () => {
    await withDesktopVault({ bound: true, state: 'ready', revision: 7 }, async () => {
        const controller = createBackupStatusController({ adapter: null, now: () => NOW });
        await controller.ready;
        assert.equal(controller.viewModel.value.state, 'idle');
        assert.equal(controller.viewModel.value.tone, 'idle');

        const skipped = await controller.trackVaultCommit(async () => ({ revision: 7 }));
        assert.equal(skipped.skipped, true);
        assert.equal(controller.viewModel.value.state, 'idle');
        assert.equal(controller.viewModel.value.updatedAt, 0);

        const saved = await controller.trackVaultCommit(async () => ({ revision: 8 }));
        assert.equal(saved.committed, undefined);
        assert.equal(saved.state, 'ok');
        assert.equal(controller.viewModel.value.state, 'ok');
        assert.equal(controller.viewModel.value.tone, 'ready');
        // R030/R043：桌面成功态常驻「已保存 HH:mm」（now 注入 NOW 保证同日短格式）。
        const nowDate = new Date(NOW);
        const hhmm = `${String(nowDate.getHours()).padStart(2, '0')}:${String(nowDate.getMinutes()).padStart(2, '0')}`;
        assert.equal(controller.viewModel.value.label, `已保存 ${hhmm}`);
        assert.match(controller.viewModel.value.title, /最近写入本地成功/);
        assert.equal(controller.viewModel.value.updatedAt, NOW);

        const failing = controller.trackVaultCommit(async () => { throw new Error('commit-failed'); });
        // R043 队列语义：已入队但尚未执行的提交显示「等待保存」，真正执行时才进入 WRITING。
        assert.equal(controller.viewModel.value.label, '等待保存');
        const failed = await failing;
        assert.equal(failed.rejected, true);
        assert.equal(controller.viewModel.value.state, 'error');
        assert.equal(controller.viewModel.value.tone, 'error');
        assert.equal(JSON.stringify(controller.viewModel.value).includes('commit-failed'), false);
        await controller.trackVaultCommit(async () => ({ revision: 8 }));
        // R030/R043：revision 未前进（skipped）按最新派发序号收敛回绑定待命态，不残留 error 也不误报 ok。
        assert.equal(controller.viewModel.value.state, 'idle');
        controller.stop();
    });
});

test('持久化协调器跟踪实际命令，保留原始回执与异常', async () => {
    await withDesktopVault({ bound: true, state: 'ready', revision: 7 }, async () => {
        const coordinator = createPersistenceCoordinator({ state: { settings: {} } });
        const receipt = { result: 'imported', revision: 8 };
        const writing = coordinator.reportVaultCommit(async () => receipt);
        assert.equal(coordinator.backupStatus.value.state, 'writing');
        assert.equal(await writing, receipt);
        assert.equal(coordinator.backupStatus.value.state, 'ok');

        const error = new Error('write-failed');
        await assert.rejects(coordinator.reportVaultCommit(async () => { throw error; }), failure => failure === error);
        assert.equal(coordinator.backupStatus.value.state, 'error');

        const existing = { result: 'already-exists', revision: 99 };
        assert.equal(await coordinator.reportVaultCommit(async () => existing), existing);
        // R030/R043：already-exists 映射为 skipped，按最新派发序号收敛回待命态（非 ok），原始回执仍原样返回。
        assert.equal(coordinator.backupStatus.value.state, 'idle');
    });
});

test('设置页徽标与顶栏胶囊同源：成功 ready、失败 error、未绑定 neutral', () => {
    const status = { value: { state: 'idle', tone: 'idle', label: '本地待命' } };
    const actions = createSettingsActions({
        state: { settings: { vaultBusy: '', vaultBound: true, vaultName: 'fixture' } },
        safe: fn => fn,
        showToast: () => {},
        db: null,
        getDefaultProfile: () => null,
        getBooks: () => [],
        setBooks: () => {},
        getReadingLogs: async () => [],
        onGistSaved: () => {},
        onAIConfigChanged: () => {},
        vaultAdapter: null,
        openDictPane: () => {},
        closeSettings: () => {},
        getBackupStatus: () => status.value,
    });
    assert.equal(actions.vaultStatusBadge().tone, 'idle');
    assert.equal(actions.vaultStatusBadge().label, '已绑定');

    status.value = { state: 'writing', tone: 'syncing', label: '保存中' };
    assert.deepEqual(actions.vaultStatusBadge(), { tone: 'syncing', label: '保存中' });

    status.value = { state: 'ok', tone: 'ready', label: '本地已落盘' };
    assert.equal(actions.vaultStatusBadge().tone, 'ready');
    assert.equal(actions.vaultStatusBadge().label, '已绑定');

    status.value = { state: 'error', tone: 'error', label: '备份写入失败' };
    assert.equal(actions.vaultStatusBadge().tone, 'error');
    assert.match(actions.vaultStatusBadge().label, /保存失败/);

    const state = { settings: { vaultBusy: '', vaultBound: false } };
    const unbound = createSettingsActions({
        state, safe: fn => fn, showToast: () => {}, db: null, getDefaultProfile: () => null,
        getBooks: () => [], setBooks: () => {}, getReadingLogs: async () => [], onGistSaved: () => {},
        onAIConfigChanged: () => {}, vaultAdapter: null, openDictPane: () => {}, closeSettings: () => {},
        getBackupStatus: () => ({ state: 'unbound', tone: 'neutral' }),
    });
    assert.deepEqual(unbound.vaultStatusBadge(), { tone: 'neutral', label: '未绑定' });
});

test('tone→色单一映射表：ready 绿、error 红，阅读器变体 ready 仍为绿系', () => {
    const style = readSource('js/templates/app-style.js');
    assert.match(style, /\.wr-status-pill,\.wr-vault-badge\{[^}]*--status-tone-ready:var\(--hl-green-swatch\)/);
    assert.match(style, /--status-tone-error:var\(--hl-pink-swatch-border\)/);
    assert.doesNotMatch(style, /\.wr-status-pill--reader\{[^}]*--status-tone-ready:/);
    assert.match(style, /\.wr-status-pill--reader\{[^}]*--status-tone-error:var\(--reader-danger\)/);
    assert.doesNotMatch(style, /data-tone="ready"[^{]*\{[^}]*--shelf-accent/);
    assert.doesNotMatch(style, /data-tone="error"[^{]*\{[^}]*--shelf-text-primary/);
});

test('桌面顶栏只保留本地保存指示：Git 胶囊按 isDesktopRuntime 隐藏', () => {
    const shelf = readSource('js/templates/bookshelf-template.js');
    const reader = readSource('js/templates/reader-template.js');
    assert.match(shelf, /<button v-if="!isDesktopRuntime"[^>]*data-testid="shelf-sync-pill"/s);
    assert.match(reader, /<button v-if="!isDesktopRuntime"[^>]*data-testid="reader-sync-status"/s);
    assert.match(shelf, /data-testid="backup-status-pill"/);
    assert.match(reader, /data-testid="reader-backup-status"/);

    const settings = readSource('js/templates/settings-templates.js');
    assert.match(settings, /data-testid="vault-binding-badge"[^>]*:data-tone="vaultStatusBadge\(\)\.tone"/);
    assert.doesNotMatch(settings, /🟢|⚪/);
});
