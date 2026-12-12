/** 临时金库对照网页镜像；只使用夹具目录，不启动 Electron。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import storeModule from '../../src/main/vault/vault-store.cjs';
import { FileSystemAdapter } from '../../../js/storage/fs-adapter.js';
import { createPersistenceCoordinator } from '../../../js/services/persistence-coordinator.js';
import { createBackupStatusController } from '../../../js/services/backup-status-controller.js';

test('桌面导入投影与删除后不派发网页镜像，不冒报成功', async context => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-auto-'));
    const root = path.join(temp, 'vault');
    const appDataRoot = path.join(temp, 'app');
    const previous = globalThis.readnestDesktop;
    const store = storeModule.createVaultStore({ inspectCandidate: candidate => ({ ok: true, state: 'empty', root: candidate }) });
    context.after(() => {
        if (previous === undefined) delete globalThis.readnestDesktop;
        else globalThis.readnestDesktop = previous;
        store.close();
        fs.rmSync(temp, { recursive: true, force: true });
    });
    fs.mkdirSync(root);
    fs.mkdirSync(appDataRoot);
    assert.equal(store.bind({ root, appDataRoot }).ok, true);
    await store.initialize();
    globalThis.readnestDesktop = { vault: { status: async () => ({ ok: true, value: store.status() }) } };
    const adapter = new FileSystemAdapter();
    const books = [{ id: 'bk_st_fixture', updatedAt: 1 }];
    const coordinator = createPersistenceCoordinator({
        state: { settings: { vaultBound: true } }, fsAdapter: adapter,
        db: { saveBook: async () => true }, getBooks: () => books,
    });
    const drain = () => new Promise(resolve => setImmediate(resolve));
    await drain();
    assert.equal(coordinator.backupStatus.value.state, 'idle');
    await coordinator.saveBookNow(books[0]);
    await drain();
    assert.equal(coordinator.backupStatus.value.state, 'idle');
    coordinator.allowShelfShrink([books.pop().id]);
    coordinator.onShelfChange();
    await drain();
    assert.equal(coordinator.backupStatus.value.state, 'idle');
    assert.equal(coordinator.backupStatus.value.updatedAt, 0);
    assert.equal(adapter.lastError, null);
    assert.equal(await adapter.saveShelfIndex([]), false);
    assert.equal(adapter.lastError.code, 'unbound');

    const controller = createBackupStatusController({ adapter });
    await controller.ready;
    const target = path.join(temp, 'synthetic-write');
    const write = () => fs.promises.writeFile(target, 'fixture', { flag: 'wx' });
    assert.equal((await controller.track(write)).state, 'ok');
    const failure = await controller.track(write);
    assert.equal(failure.error.code, 'EEXIST');
    assert.equal(controller.viewModel.value.label, '备份写入失败');
    assert.equal(JSON.stringify(controller.viewModel.value).includes(temp), false);
    fs.unlinkSync(target);
    assert.equal((await controller.track(write)).state, 'ok');
    assert.equal(controller.viewModel.value.label, '本地已落盘');
    controller.stop();
});
