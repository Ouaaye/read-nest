/**
 * @module desktop/tests/vault/desktop-bind-bridge
 * @description 渲染层金库绑定桥接的静态契约：存在性分支、四态映射、网页线回退与 fs-driver 边界。
 *
 * 运行：`node --test desktop/tests/vault/desktop-bind-bridge.test.mjs`
 * 边界：只读磁盘源码做字符串断言，不启动 Electron、不访问网络、不触碰真实金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SETTINGS_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'js/ui/settings-controller.js'), 'utf8');
const FS_DRIVER_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'js/storage/fs-driver.js'), 'utf8');

test('绑定入口存在桌面桥分支，且只在 choose 可用时启用', () => {
  assert.match(SETTINGS_SOURCE, /globalThis\.readnestDesktop\?\.vault/);
  assert.match(SETTINGS_SOURCE, /globalThis\.readnestDesktop\?\.vault\?\.choose === 'function'/);
  assert.match(SETTINGS_SOURCE, /resolveDesktopVaultBridge\(\)/);
});

test('choose 结果包含 bound/rejected/fault/canceled 四态映射', () => {
  assert.match(SETTINGS_SOURCE, /payload\.bound !== true/);
  assert.match(SETTINGS_SOURCE, /case 'rejected':/);
  assert.match(SETTINGS_SOURCE, /case 'fault':/);
  assert.match(SETTINGS_SOURCE, /case 'canceled':/);
  assert.match(SETTINGS_SOURCE, /payload\.code \|\| 'unknown'/);
  assert.match(SETTINGS_SOURCE, /payload\.message \|\| '未提供原因'/);
});

test('bound 成功文案取主进程状态，缺失时回退「本地金库」', () => {
  assert.match(SETTINGS_SOURCE, /applyDesktopVaultStatus\(payload\.status\)/);
  assert.match(SETTINGS_SOURCE, /resolveDesktopVaultName\(status\)/);
  assert.match(SETTINGS_SOURCE, /return name \? name\.trim\(\) : '本地金库'/);
  assert.ok(SETTINGS_SOURCE.includes("已绑定本地目录「${state.settings.vaultName || '本地金库'}」"));
  assert.match(SETTINGS_SOURCE, /await bridge\.status\(\)/);
});

test('解绑走桌面 vault.close()，网页线仍走 unbindDirectory()', () => {
  assert.match(SETTINGS_SOURCE, /await desktopVault\.close\(\)/);
  assert.ok(SETTINGS_SOURCE.includes('await vaultAdapter.unbindDirectory();'));
});

test('无桥环境保留原 File System Access 路径与既有文案', () => {
  assert.ok(SETTINGS_SOURCE.includes('await vaultAdapter.bindDirectory();'));
  assert.ok(SETTINGS_SOURCE.includes('当前浏览器不支持 File System Access API，请使用 Chromium 系浏览器'));
  assert.ok(SETTINGS_SOURCE.includes('已取消本地目录授权'));
  assert.ok(SETTINGS_SOURCE.includes('已解除本地工作区绑定'));
});

test('fs-driver 未被桥接改动：仍只探测 showDirectoryPicker', () => {
  assert.ok(FS_DRIVER_SOURCE.includes("typeof this.#scope?.showDirectoryPicker === 'function'"));
  assert.ok(!FS_DRIVER_SOURCE.includes('readnestDesktop'));
});
