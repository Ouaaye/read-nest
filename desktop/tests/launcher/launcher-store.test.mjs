/**
 * @module desktop/tests/launcher/launcher-store
 * @description 绑定档案持久化契约测试：只写机器配置的 `launcher` 段，保留金库绑定与其他配置；
 * 配置损坏时不得当空配置覆盖。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-store.test.mjs`
 * 边界：全部在 `.rn-qa/launcher-tmp/` 下建临时应用资料根，不碰 `%LOCALAPPDATA%` 正式位。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createLauncherBindingStore } = require('../../src/main/launcher/launcher-store.cjs');
const { createBindingProfile } = require('../../src/main/launcher/launcher-binding.cjs');
const { LAUNCHER_ERROR_CODES } = require('../../src/main/launcher/launcher-errors.cjs');
const { MACHINE_CONFIG_SCHEMA_VERSION } = require('../../src/main/app-data-paths.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'launcher-tmp');

/**
 * @returns {string} 临时应用资料根目录。
 */
function makeRoot() {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    return fs.mkdtempSync(path.join(TEMP_BASE, 'store-'));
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
 * @returns {Object} 已解析的机器配置。
 */
function readRaw(root) {
    return JSON.parse(fs.readFileSync(configFile(root), 'utf8'));
}

/**
 * @param {string} root 应用资料根。
 * @returns {string} 临时假启动器路径。
 */
function makeLauncher(root) {
    const dir = path.join(root, 'shelf');
    fs.mkdirSync(dir, { recursive: true });
    const launcherPath = path.join(dir, 'MyBookShelf.exe');
    fs.writeFileSync(launcherPath, 'fake-launcher-bytes', 'utf8');
    return launcherPath;
}

test('缺失配置时 read 回 null，write 新建并写入 schemaVersion 与 launcher 段', () => {
    const root = makeRoot();
    const store = createLauncherBindingStore({ appDataRoot: root });
    assert.equal(store.read(), null);

    const profile = createBindingProfile({ launcherPath: makeLauncher(root) }).value;
    store.write(profile);

    const config = readRaw(root);
    assert.equal(config.schemaVersion, MACHINE_CONFIG_SCHEMA_VERSION);
    assert.deepEqual(config.launcher, profile);
    assert.deepEqual(store.read(), profile);
});

test('写入 launcher 段不覆盖已有 vault 绑定与其他配置键', () => {
    const root = makeRoot();
    const vault = { vaultId: 'vault_1', revision: 3, root: path.join(root, 'vault') };
    fs.mkdirSync(path.dirname(configFile(root)), { recursive: true });
    fs.writeFileSync(configFile(root), `${JSON.stringify({
        schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
        vault,
        integrations: { readerPartner: null },
    })}\n`, 'utf8');

    const store = createLauncherBindingStore({ appDataRoot: root });
    store.write(createBindingProfile({ launcherPath: makeLauncher(root) }).value);

    const config = readRaw(root);
    assert.deepEqual(config.vault, vault);
    assert.deepEqual(config.integrations, { readerPartner: null });
    assert.equal(config.schemaVersion, MACHINE_CONFIG_SCHEMA_VERSION);
});

test('clear 只删 launcher 段，vault 绑定保留', () => {
    const root = makeRoot();
    const vault = { vaultId: 'vault_1', revision: 3, root: path.join(root, 'vault') };
    fs.mkdirSync(path.dirname(configFile(root)), { recursive: true });
    fs.writeFileSync(configFile(root), `${JSON.stringify({ schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION, vault })}\n`, 'utf8');

    const store = createLauncherBindingStore({ appDataRoot: root });
    store.write(createBindingProfile({ launcherPath: makeLauncher(root) }).value);
    store.clear();

    const config = readRaw(root);
    assert.equal('launcher' in config, false);
    assert.deepEqual(config.vault, vault);
    assert.equal(store.read(), null);
});

test('配置损坏时读写都拒绝且不覆盖原文件', () => {
    const root = makeRoot();
    fs.mkdirSync(path.dirname(configFile(root)), { recursive: true });
    const broken = '{ not-json';
    fs.writeFileSync(configFile(root), broken, 'utf8');

    const store = createLauncherBindingStore({ appDataRoot: root });
    assert.throws(() => store.read(), (error) => {
        assert.equal(error.name, 'DesktopLauncherError');
        assert.equal(error.code, LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE);
        return true;
    });
    assert.throws(() => store.write(createBindingProfile({ launcherPath: makeLauncher(root) }).value), (error) => {
        assert.equal(error.code, LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE);
        return true;
    });
    assert.equal(fs.readFileSync(configFile(root), 'utf8'), broken);
});

test('store 暴露 read/write/clear 三件，缺少应用资料根时拒绝创建', () => {
    const root = makeRoot();
    const store = createLauncherBindingStore({ appDataRoot: root });
    for (const name of ['read', 'write', 'clear']) {
        assert.equal(typeof store[name], 'function');
    }
    assert.throws(() => createLauncherBindingStore({ appDataRoot: '' }), /应用资料根/);
});
