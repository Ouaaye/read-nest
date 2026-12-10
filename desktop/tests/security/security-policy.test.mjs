/**
 * @module desktop/tests/security/security-policy
 * @description 桌面 CSP 静态契约：connect-src 仅额外放行 http 回环，不放行裸 http: 通配。
 *
 * 运行：`node --test desktop/tests/security/security-policy.test.mjs`
 * 边界：只读磁盘源码做字符串断言，不启动 Electron、不访问网络。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'desktop/src/main/security-policy.cjs'), 'utf8');
const CONNECT_DIRECTIVE = SOURCE.match(/"connect-src [^"]+"/)?.[0] ?? '';
const CONNECT_TOKENS = CONNECT_DIRECTIVE.slice(1, -1).split(/\s+/).filter(Boolean);

test('CSP 存在 connect-src 指令', () => {
  assert.ok(CONNECT_DIRECTIVE, '未找到 connect-src 指令');
});

test('connect-src 保留 self/https 并放行两个 http 回环地址', () => {
  assert.deepEqual(CONNECT_TOKENS, [
    'connect-src',
    "'self'",
    'https:',
    'http://127.0.0.1:*',
    'http://localhost:*',
  ]);
});

test('connect-src 不含裸 http: 通配', () => {
  assert.ok(!CONNECT_TOKENS.includes('http:'));
  assert.ok(!CONNECT_TOKENS.includes('http://*'));
  assert.ok(!CONNECT_TOKENS.includes('http://*:*'));
});

test('其余高风险指令未被放开', () => {
  assert.ok(SOURCE.includes(`"default-src 'none'"`));
  assert.ok(SOURCE.includes(`"script-src 'self' 'unsafe-eval' 'sha256-`));
  assert.ok(SOURCE.includes(`"object-src 'none'"`));
});