/**
 * @module desktop/tests/security/app-scheme
 * @description `app://readnest/` 白名单解析回归：挂载前缀剥离后拼接、非白名单扩展名拒绝、`..` 越权拒绝。
 *
 * 运行：`node --test desktop/tests/security/app-scheme.test.mjs`
 * 边界：在系统临时目录搭合成目录树真跑解析函数；不启动 Electron、不访问网络、不触碰真实金库与书库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveAppRequest } = require('../../src/main/app-scheme.cjs');

/**
 * 搭建一套最小的仓库根 + 桌面根目录树。
 * @returns {{base: string, repoRoot: string, desktopRoot: string}} 合成根路径。
 */
function makeRoots() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-r012-scheme-'));
  const repoRoot = path.join(base, 'repo');
  const desktopRoot = path.join(base, 'desktop');
  fs.mkdirSync(path.join(repoRoot, 'js', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'js', 'testing'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'css'), { recursive: true });
  fs.mkdirSync(path.join(desktopRoot, 'vendor'), { recursive: true });
  fs.mkdirSync(path.join(desktopRoot, 'src', 'renderer'), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, 'js', 'nested', 'mod.js'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'js', 'testing', 'suite.js'), 'export const t = 1;\n');
  fs.writeFileSync(path.join(repoRoot, 'js', 'plot.map'), '{}\n');
  fs.writeFileSync(path.join(repoRoot, 'css', 'themes.css'), '.a { color: currentColor; }\n');
  fs.writeFileSync(path.join(desktopRoot, 'vendor', 'vue.js'), '// vue\n');
  fs.writeFileSync(path.join(desktopRoot, 'src', 'renderer', 'index.html'), '<html></html>\n');
  return { base, repoRoot, desktopRoot };
}

test('挂载前缀剥离后拼接：/js/ 不会重复进入磁盘路径', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const result = resolveAppRequest('app://readnest/js/nested/mod.js', roots);

  assert.equal(result.ok, true);
  assert.equal(result.contentType, 'text/javascript; charset=utf-8');
  assert.equal(result.filePath, fs.realpathSync(path.join(roots.repoRoot, 'js', 'nested', 'mod.js')));
  assert.ok(!result.filePath.includes(path.join('js', 'js')), '磁盘路径不应重复出现 js 段');
});

test('/css/ 与 /vendor/ 挂载同样只拼接前缀之后的相对段', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const css = resolveAppRequest('app://readnest/css/themes.css', roots);
  const vendor = resolveAppRequest('app://readnest/vendor/vue.js', roots);

  assert.equal(css.ok, true);
  assert.equal(css.filePath, fs.realpathSync(path.join(roots.repoRoot, 'css', 'themes.css')));
  assert.equal(vendor.ok, true);
  assert.equal(vendor.filePath, fs.realpathSync(path.join(roots.desktopRoot, 'vendor', 'vue.js')));
});

test('根路径映射到渲染进程 index.html', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const result = resolveAppRequest('app://readnest/', roots);

  assert.equal(result.ok, true);
  assert.equal(result.filePath, fs.realpathSync(path.join(roots.desktopRoot, 'src', 'renderer', 'index.html')));
});

test('非白名单扩展名一律拒绝', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const result = resolveAppRequest('app://readnest/js/plot.map', roots);

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.reason, 'extension-not-allowed');
});

test('`..` 越权路径仍拒绝（编码斜杠解码后命中 path-traversal）', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const result = resolveAppRequest('app://readnest/js/..%2f..%2fsecret.js', roots);

  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(result.reason, 'path-traversal');
});

test('显式拒绝 /js/testing/ 开发测试入口', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const result = resolveAppRequest('app://readnest/js/testing/suite.js', roots);

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'denied-prefix');
});

test('反斜杠路径与外来 origin 拒绝', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const backslash = resolveAppRequest('app://readnest/js/a%5Cb.js', roots);
  const foreign = resolveAppRequest('app://evil/js/nested/mod.js', roots);

  assert.equal(backslash.ok, false);
  assert.equal(backslash.reason, 'illegal-path-character');
  assert.equal(foreign.ok, false);
  assert.equal(foreign.reason, 'foreign-origin');
});

test('挂载根内不存在的文件按 not-found 拒绝', (t) => {
  const roots = makeRoots();
  t.after(() => fs.rmSync(roots.base, { recursive: true, force: true }));

  const result = resolveAppRequest('app://readnest/js/nested/missing.js', roots);

  assert.equal(result.ok, false);
  assert.equal(result.status, 404);
  assert.equal(result.reason, 'not-found');
});