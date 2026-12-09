/**
 * @module desktop/tests/launcher/launcher-binding
 * @description 书架启动器绑定档案契约测试：候选准入、档案构造与失效重绑判定。
 *
 * 运行：`node --test desktop/tests/launcher/launcher-binding.test.mjs`
 * 边界：全部用 `.rn-qa/launcher-tmp/` 下的假 `.exe` 文件，不碰真实书架目录、不碰 `%LOCALAPPDATA%` 正式位、
 * 不启动任何进程；链接用例在无权限环境自跳并记 diagnostic。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const binding = require('../../src/main/launcher/launcher-binding.cjs');
const { LAUNCHER_ERROR_CODES } = require('../../src/main/launcher/launcher-errors.cjs');
const { sha256Hex } = require('../../src/main/vault/vault-fs.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'launcher-tmp');

/**
 * @returns {string} `.rn-qa/launcher-tmp/` 下的新临时目录。
 */
function makeDirectory() {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    return fs.mkdtempSync(path.join(TEMP_BASE, 'binding-'));
}

/**
 * @param {string} dir 目录。
 * @param {string} name 文件名。
 * @param {string} [content] 内容。
 * @returns {string} 绝对路径。
 */
function writeLauncher(dir, name, content = 'fake-launcher-bytes') {
    const target = path.join(dir, name);
    fs.writeFileSync(target, content, 'utf8');
    return target;
}

test('候选准入：绝对路径 + .exe + 非空常规文件才可绑定', () => {
    const dir = makeDirectory();
    const launcherPath = writeLauncher(dir, 'MyBookShelf.exe');
    const created = binding.createBindingProfile({ launcherPath, now: () => Date.parse('2026-12-10T00:00:00.000Z') });
    assert.equal(created.ok, true);
    assert.deepEqual(created.value, {
        contractVersion: binding.BINDING_CONTRACT_VERSION,
        launcherPath,
        fileSize: Buffer.byteLength('fake-launcher-bytes'),
        sha256: sha256Hex(Buffer.from('fake-launcher-bytes', 'utf8')),
        boundAt: '2026-12-10T00:00:00.000Z',
    });
});

test('候选拒绝：相对路径、非 .exe、不存在、目录、空文件', () => {
    const dir = makeDirectory();
    const exe = writeLauncher(dir, 'MyBookShelf.exe');
    const empty = writeLauncher(dir, 'Empty.exe', '');
    const notExe = writeLauncher(dir, 'MyBookShelf.txt');
    const candidates = [
        'MyBookShelf.exe',
        '',
        null,
        notExe,
        path.join(dir, 'missing.exe'),
        dir,
        empty,
    ];
    for (const launcherPath of candidates) {
        const created = binding.createBindingProfile({ launcherPath });
        assert.equal(created.ok, false, `未拒绝：${String(launcherPath)}`);
        assert.equal(created.code, LAUNCHER_ERROR_CODES.BINDING_REJECTED);
    }
    assert.equal(fs.existsSync(exe), true);
});

test('候选拒绝：启动器是链接时拒绝（不可把链接当交付物）', (t) => {
    const dir = makeDirectory();
    const real = writeLauncher(dir, 'MyBookShelf.exe');
    const link = path.join(dir, 'LinkedShelf.exe');
    try {
        fs.symlinkSync(real, link, 'file');
    } catch (error) {
        t.diagnostic(`当前环境无法创建文件链接（${error?.code || error?.message || 'unknown'}），本条跳过。`);
        t.skip('无法创建文件链接');
        return;
    }
    const created = binding.createBindingProfile({ launcherPath: link });
    assert.equal(created.ok, false);
    assert.equal(created.code, LAUNCHER_ERROR_CODES.BINDING_REJECTED);
});

test('绑定档案完好时核验通过', () => {
    const dir = makeDirectory();
    const launcherPath = writeLauncher(dir, 'MyBookShelf.exe');
    const created = binding.createBindingProfile({ launcherPath });
    const verified = binding.verifyBindingProfile(created.value);
    assert.equal(verified.ok, true);
    assert.equal(verified.value.launcherPath, launcherPath);
});

test('失效判定：启动器被删除、被换内容、变成链接或目录时一律要求重绑', () => {
    const dir = makeDirectory();
    const removed = writeLauncher(dir, 'Removed.exe');
    const resized = writeLauncher(dir, 'Resized.exe');
    const relinked = writeLauncher(dir, 'Relinked.exe');
    const removedProfile = binding.createBindingProfile({ launcherPath: removed }).value;
    const resizedProfile = binding.createBindingProfile({ launcherPath: resized }).value;
    const relinkedProfile = binding.createBindingProfile({ launcherPath: relinked }).value;

    fs.rmSync(removed);
    fs.writeFileSync(resized, 'fake-launcher-bytes-and-more', 'utf8');
    fs.rmSync(relinked);
    fs.mkdirSync(relinked);

    for (const profile of [removedProfile, resizedProfile, relinkedProfile]) {
        const verified = binding.verifyBindingProfile(profile);
        assert.equal(verified.ok, false);
        assert.equal(verified.code, LAUNCHER_ERROR_CODES.BINDING_INVALID);
        assert.equal(verified.value, undefined, '失效结果不得带任何可降级使用的值');
    }
});

test('失效判定：契约版本、路径形态、扩展名任一不符都要求重绑', () => {
    const dir = makeDirectory();
    const launcherPath = writeLauncher(dir, 'MyBookShelf.exe');
    const profile = binding.createBindingProfile({ launcherPath }).value;
    const cases = [
        { ...profile, contractVersion: binding.BINDING_CONTRACT_VERSION + 1 },
        { ...profile, contractVersion: undefined },
        { ...profile, launcherPath: 'MyBookShelf.exe' },
        { ...profile, launcherPath: path.join(dir, 'MyBookShelf.txt') },
        { ...profile, fileSize: profile.fileSize + 1 },
        { ...profile, fileSize: 'x' },
        null,
        undefined,
        [],
        'profile',
    ];
    for (const candidate of cases) {
        const verified = binding.verifyBindingProfile(candidate);
        assert.equal(verified.ok, false, `未拒绝：${JSON.stringify(candidate)}`);
        assert.equal(verified.code, LAUNCHER_ERROR_CODES.BINDING_INVALID);
    }
});

test('失效不自动降级：核验失败不会回退成「未绑定可用」或「忽略差异」', () => {
    const dir = makeDirectory();
    const launcherPath = writeLauncher(dir, 'MyBookShelf.exe');
    const profile = binding.createBindingProfile({ launcherPath }).value;
    fs.writeFileSync(launcherPath, 'tampered', 'utf8');
    const verified = binding.verifyBindingProfile(profile);
    assert.equal(verified.ok, false);
    assert.equal(verified.code, LAUNCHER_ERROR_CODES.BINDING_INVALID);
    assert.match(verified.message, /重新绑定/);
});
