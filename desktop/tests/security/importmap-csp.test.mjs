/**
 * @module desktop/tests/security/importmap-csp
 * @description 本地 import map 的 CSP 哈希契约：script-src 固定哈希必须等于 index.html 现段实算值，connect-src 保留 R011 回环两项。
 *
 * 运行：`node --test desktop/tests/security/importmap-csp.test.mjs`
 * 边界：只读磁盘文件并用 node:crypto 实算；不启动 Electron、不访问网络、不写任何文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const HTML = fs.readFileSync(path.join(REPO_ROOT, 'desktop/src/renderer/index.html'), 'utf8');
const POLICY = fs.readFileSync(path.join(REPO_ROOT, 'desktop/src/main/security-policy.cjs'), 'utf8');

const IMPORTMAP = /<script type="importmap">([\s\S]*?)<\/script>/.exec(HTML)?.[1] ?? '';
const DIGEST = createHash('sha256').update(IMPORTMAP, 'utf8').digest('base64');
const PINNED_HASH = 'sha256-xlT7aixqbc5MWYtdwdYHRUaYWvyVbCc+iCs2kq+5yUw=';

const SCRIPT_DIRECTIVE = POLICY.match(/"script-src [^"]*"/)?.[0]?.slice(1, -1) ?? '';
const SCRIPT_TOKENS = SCRIPT_DIRECTIVE.split(/\s+/).filter(Boolean);
const CONNECT_DIRECTIVE = POLICY.match(/"connect-src [^"]*"/)?.[0]?.slice(1, -1) ?? '';
const CONNECT_TOKENS = CONNECT_DIRECTIVE.split(/\s+/).filter(Boolean);

test('index.html 存在内联 import map 段', () => {
  assert.ok(IMPORTMAP.length > 0, '未找到 importmap 段');
  assert.match(IMPORTMAP, /"imports"/);
  assert.match(IMPORTMAP, /\/vendor\/foliate\/view\.js/);
});

test('CSP script-src 的 sha256 等于 index.html 现段实算值（未修剪原文口径）', () => {
  assert.equal(DIGEST, 'xlT7aixqbc5MWYtdwdYHRUaYWvyVbCc+iCs2kq+5yUw=');
  assert.equal(`sha256-${DIGEST}`, PINNED_HASH);
  assert.ok(SCRIPT_TOKENS.includes(`'${PINNED_HASH}'`), 'script-src 未包含 importmap 固定哈希');
});

test('哈希口径为 script 标签内原文，修剪空白会得到另一值', () => {
  const trimmedDigest = createHash('sha256').update(IMPORTMAP.trim(), 'utf8').digest('base64');
  assert.notEqual(trimmedDigest, DIGEST);
});

test('script-src 仍保留 self 与 unsafe-eval，不放开远程脚本', () => {
  assert.equal(SCRIPT_TOKENS[0], 'script-src');
  assert.ok(SCRIPT_TOKENS.includes(`'self'`));
  assert.ok(SCRIPT_TOKENS.includes(`'unsafe-eval'`));
  assert.ok(!SCRIPT_TOKENS.includes('https:'));
  assert.ok(!SCRIPT_TOKENS.includes('*'));
});

test('connect-src 保留 R011 的 127.0.0.1 与 localhost 回环两项', () => {
  assert.deepEqual(CONNECT_TOKENS, [
    'connect-src',
    "'self'",
    'https:',
    'http://127.0.0.1:*',
    'http://localhost:*',
  ]);
});

test('默认拒绝指令未被放宽', () => {
  assert.ok(POLICY.includes(`"default-src 'none'"`));
  assert.ok(POLICY.includes(`"object-src 'none'"`));
  assert.ok(POLICY.includes(`"base-uri 'none'"`));
});