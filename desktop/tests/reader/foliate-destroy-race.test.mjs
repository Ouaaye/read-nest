/**
 * @module desktop/tests/reader/foliate-destroy-race
 * @description 快速开书/返回书架的静态契约：适配器销毁前必须让出一帧，等 paginator
 * `setStyles` 排入的 rAF 在视图有效时跑完；vendor 字节不改，上游缺陷只做规避。
 *
 * 运行：`node --test desktop/tests/reader/foliate-destroy-race.test.mjs`
 * 边界：只读源码做顺序断言，不启动浏览器、不触碰真实书籍或金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const ADAPTER_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'js/core/foliate-adapter.js'), 'utf8');
const PAGINATOR_SOURCE = fs.readFileSync(path.join(REPO_ROOT, 'desktop/vendor/foliate/paginator.js'), 'utf8');

test('销毁前先让出一帧，再关闭视图', () => {
    assert.match(ADAPTER_SOURCE, /async destroy\(\)/);
    const waitAt = ADAPTER_SOURCE.indexOf('await nextFrame();');
    const closeAt = ADAPTER_SOURCE.indexOf('this._view?.close?.();');
    assert.ok(waitAt > 0, 'destroy 必须等待一帧');
    assert.ok(closeAt > waitAt, '先等待一帧，后关闭视图');
});

test('让帧实现带 rAF 与超时兜底，避免隐藏页永不触发', () => {
    assert.match(ADAPTER_SOURCE, /function nextFrame\(\)/);
    assert.match(ADAPTER_SOURCE, /globalThis\.requestAnimationFrame\(done\)/);
    assert.match(ADAPTER_SOURCE, /setTimeout\(done, 50\)/);
});

test('vendor paginator 保持上游实现：延迟回调仍未判空', () => {
    assert.match(PAGINATOR_SOURCE, /requestAnimationFrame\(\(\) =>/);
    assert.ok(PAGINATOR_SOURCE.includes('getBackground(this.#view.document)'));
});
