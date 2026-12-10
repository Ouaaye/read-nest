/**
 * @module desktop/tests/vault/vault-guard-volumetype
 * @description Windows 卷查询的 DriveType 兼容回归：字符串 `Fixed` 与数字 `3` 都算固定卷，且不得残留 `[int]` 强转。
 *
 * 运行：`node --test desktop/tests/vault/vault-guard-volumetype.test.mjs`
 * 边界：只读磁盘源码做字符串与集合断言，不启动 Electron、不访问网络、不调用 PowerShell、不触碰真实金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'desktop/src/main/vault/vault-guard.cjs'), 'utf8');
const QUERY = /const WINDOWS_VOLUME_QUERY = String\.raw`([\s\S]*?)`;/.exec(SOURCE)?.[1] ?? '';

/**
 * 从 `-in @(...)` 片段里取出允许值集合，模拟 PowerShell 的字符串成员判定。
 * @returns {string[]} 允许的 DriveType 字符串值。
 */
function allowedDriveTypes() {
  const inner = /-in @\(([^)]*)\)/.exec(QUERY)?.[1] ?? '';
  return inner
    .split(',')
    .map((token) => token.trim().replace(/^'/, '').replace(/'$/, ''))
    .filter((token) => token.length > 0);
}

test('WINDOWS_VOLUME_QUERY 以 String.raw 承载，保留 $env 不被插值', () => {
  assert.ok(SOURCE.includes('const WINDOWS_VOLUME_QUERY = String.raw`'));
  assert.match(QUERY, /\$env:READNEST_VAULT_PROBE_ROOT/);
});

test('DriveType 兼容判定同时接受 Fixed 与 3', () => {
  assert.match(QUERY, /\(\[string\]\$volumes\[0\]\.DriveType -in @\('Fixed', '3'\)\)/);
  assert.deepEqual(allowedDriveTypes(), ['Fixed', '3']);
});

test('Fixed / 3 / 集合外值三态判定', () => {
  const allowed = allowedDriveTypes();
  assert.equal(allowed.includes('Fixed'), true);
  assert.equal(allowed.includes('3'), true);
  assert.equal(allowed.includes('Network'), false);
  assert.equal(allowed.includes('Removable'), false);
  assert.equal(allowed.includes('CDRom'), false);
});

test('不再残留 [int] 强转或 -eq 3 旧判定', () => {
  assert.ok(!QUERY.includes('[int]$volumes[0].DriveType'));
  assert.ok(!/DriveType\s+-eq\s+3\b/.test(QUERY));
});

test('NTFS 与单卷前提仍在同一判定链上', () => {
  assert.match(QUERY, /\$volumes\.Count -eq 1/);
  assert.match(QUERY, /\$volumes\[0\]\.FileSystem -eq 'NTFS'/);
});