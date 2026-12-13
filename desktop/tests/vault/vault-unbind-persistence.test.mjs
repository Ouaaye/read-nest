/**
 * @module desktop/tests/vault/vault-unbind-persistence
 * @description 解绑持久化契约：CLOSE 成功后只移除机器配置 `vault` 节，保留其余节与 schemaVersion；
 * 重复解绑幂等、缺失/损坏配置不新建不覆盖、绑定写入路径行为不变。
 *
 * 运行：`node --test desktop/tests/vault/vault-unbind-persistence.test.mjs`
 * 边界：全部在 `.rn-qa/vault-unbind-tmp/` 下合成应用资料根，不碰 `%LOCALAPPDATA%` 正式位与真实金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/** 只桩掉 `electron.dialog` 以加载真实 vault-ipc；不启动 Electron（同 vault-remove-book 先例）。 */
function loadVaultIpc() {
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') return { dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } };
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require('../../src/main/vault/vault-ipc.cjs');
    } finally {
        Module._load = originalLoad;
    }
}

const {
    VAULT_CHANNELS,
    VAULT_CONFIG_KEY,
    persistVaultBinding,
    clearVaultBinding,
    registerVaultIpcHandlers,
} = loadVaultIpc();
const { MACHINE_CONFIG_SCHEMA_VERSION } = require('../../src/main/app-data-paths.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'vault-unbind-tmp');
const FRAME = { url: 'app://readnest/index.html' };
const MAIN_WINDOW = { isDestroyed: () => false, webContents: { id: 7 } };

/**
 * @returns {string} 临时应用资料根目录。
 */
function makeRoot() {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    return fs.mkdtempSync(path.join(TEMP_BASE, 'unbind-'));
}

/**
 * @param {string} root 应用资料根。
 * @returns {string} 机器配置文件路径。
 */
function configFile(root) {
    return path.join(root, 'config', 'app-config.json');
}

/**
 * @param {string} root 应用资料根。
 * @param {Object} config 机器配置。
 * @returns {void}
 */
function writeConfig(root, config) {
    fs.mkdirSync(path.dirname(configFile(root)), { recursive: true });
    fs.writeFileSync(configFile(root), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

/**
 * @param {string} root 应用资料根。
 * @returns {Object} 已解析的机器配置。
 */
function readRaw(root) {
    return JSON.parse(fs.readFileSync(configFile(root), 'utf8'));
}

/**
 * @param {string} root 应用资料根。
 * @param {Function} closeImpl `store.close` 的实现。
 * @returns {Function} 以主窗口可信来源调用 CLOSE 通道的函数。
 */
function closeHandler(root, closeImpl) {
    const handlers = new Map();
    const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
    registerVaultIpcHandlers({
        ipcMain,
        getMainWindow: () => MAIN_WINDOW,
        services: {
            appDataRoot: root,
            store: { close: closeImpl, status: () => ({ state: 'unbound' }) },
        },
    });
    const event = { senderFrame: FRAME, sender: { id: 7, mainFrame: FRAME } };
    return () => handlers.get(VAULT_CHANNELS.CLOSE)(event);
}

test('解绑只移除 vault 节，保留其余节与 schemaVersion', () => {
    const root = makeRoot();
    const vault = { vaultId: 'vault_1', revision: 4, root: path.join(root, 'vault'), boundAt: '2026-12-10T00:00:00.000Z' };
    const launcher = { launcherPath: path.join(root, 'shelf.exe'), executableSha256: 'a'.repeat(64) };
    writeConfig(root, {
        schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
        vault,
        launcher,
        integrations: { readerPartner: null },
        customFlag: true,
    });

    const result = clearVaultBinding(root);

    assert.deepEqual(result, { ok: true, removed: true });
    const config = readRaw(root);
    assert.equal(VAULT_CONFIG_KEY in config, false);
    assert.deepEqual(config.launcher, launcher);
    assert.deepEqual(config.integrations, { readerPartner: null });
    assert.equal(config.customFlag, true);
    assert.equal(config.schemaVersion, MACHINE_CONFIG_SCHEMA_VERSION);
});

test('重复解绑幂等：第二次不再改写文件', () => {
    const root = makeRoot();
    writeConfig(root, {
        schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
        vault: { vaultId: 'vault_1', revision: 1, root: path.join(root, 'vault') },
        launcher: { launcherPath: 'shelf.exe' },
    });

    assert.deepEqual(clearVaultBinding(root), { ok: true, removed: true });
    const afterFirst = fs.readFileSync(configFile(root), 'utf8');
    assert.deepEqual(clearVaultBinding(root), { ok: true, removed: false });
    assert.equal(fs.readFileSync(configFile(root), 'utf8'), afterFirst);
});

test('配置缺失时视为未绑定，不新建空配置', () => {
    const root = makeRoot();

    assert.deepEqual(clearVaultBinding(root), { ok: true, removed: false, reason: 'missing' });
    assert.equal(fs.existsSync(configFile(root)), false);
});

test('配置损坏时拒绝写入，原文件逐字保留', () => {
    const root = makeRoot();
    fs.mkdirSync(path.dirname(configFile(root)), { recursive: true });
    const broken = '{ not-json';
    fs.writeFileSync(configFile(root), broken, 'utf8');

    assert.deepEqual(clearVaultBinding(root), { ok: false, removed: false, reason: 'corrupt' });
    assert.equal(fs.readFileSync(configFile(root), 'utf8'), broken);
});

test('绑定写入路径不受影响：只更新 vault 节并保留其余节', () => {
    const root = makeRoot();
    const launcher = { launcherPath: path.join(root, 'shelf.exe') };
    writeConfig(root, {
        schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
        launcher,
        integrations: { readerPartner: { serviceId: 'my-bookshelf' } },
    });

    const written = persistVaultBinding(root, {
        vaultId: 'vault_2',
        revision: 7,
        vaultRoot: path.join(root, 'vault'),
    });

    assert.equal(written.ok, true);
    const config = readRaw(root);
    assert.equal(config.vault.vaultId, 'vault_2');
    assert.equal(config.vault.revision, 7);
    assert.equal(config.vault.root, path.join(root, 'vault'));
    assert.equal(typeof config.vault.boundAt, 'string');
    assert.deepEqual(config.launcher, launcher);
    assert.deepEqual(config.integrations, { readerPartner: { serviceId: 'my-bookshelf' } });

    assert.deepEqual(clearVaultBinding(root), { ok: true, removed: true });
    assert.equal(VAULT_CONFIG_KEY in readRaw(root), false);
    assert.deepEqual(readRaw(root).launcher, launcher);
});

test('CLOSE 通道在锁释放成功后清除机器绑定', async () => {
    const root = makeRoot();
    writeConfig(root, {
        schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
        vault: { vaultId: 'vault_1', revision: 2, root: path.join(root, 'vault') },
        launcher: { launcherPath: 'shelf.exe' },
    });
    const invoke = closeHandler(root, () => 'released');

    const response = await invoke();

    assert.equal(response.ok, true);
    assert.equal(response.value.released, 'released');
    assert.deepEqual(response.value.binding, { ok: true, removed: true });
    assert.equal(VAULT_CONFIG_KEY in readRaw(root), false);
    assert.deepEqual(readRaw(root).launcher, { launcherPath: 'shelf.exe' });
});

test('锁释放异常时保留机器绑定，交给下一次解绑重试', async () => {
    const root = makeRoot();
    const vault = { vaultId: 'vault_1', revision: 2, root: path.join(root, 'vault') };
    writeConfig(root, { schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION, vault });
    const invoke = closeHandler(root, () => 'failed:EBUSY');

    const response = await invoke();

    assert.equal(response.ok, true);
    assert.equal(response.value.released, 'failed:EBUSY');
    assert.deepEqual(response.value.binding, { ok: false, removed: false, reason: 'lock-release-failed' });
    assert.deepEqual(readRaw(root).vault, vault);
});
