/**
 * @module desktop/tests/export/export-naming.test
 * @description 导出命名静态验收：书名清洗、不合规短名要求、Windows 保留名与尾随点空格拒绝。
 *
 * 运行：`node --test desktop/tests/export/export-naming.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：纯字符串断言，不探测文件系统。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const naming = require('../../src/main/export/export-naming.cjs');

test('清洗后生成「书名_原始划线笔记.md」', () => {
    const built = naming.buildExportFileName('【海边的卡夫卡】');
    assert.equal(built.ok, true);
    assert.equal(built.fileName, '海边的卡夫卡_原始划线笔记.md');
    assert.deepEqual(built.notes, ['去书名号']);
});

test('半角逗号改顿号', () => {
    const built = naming.buildExportFileName('潮汐,手记');
    assert.equal(built.ok, true);
    assert.equal(built.fileName, '潮汐、手记_原始划线笔记.md');
    assert.deepEqual(built.notes, ['半角逗号→顿号']);
});

test('下划线是分隔符，出现即要求合规短名', () => {
    const built = naming.buildExportFileName('我的_书');
    assert.equal(built.ok, false);
    assert.equal(built.reason, 'invalid-book-name');
    assert.deepEqual(built.problems, ['underscore-separator']);
});

test('Windows 保留字符与设备名拒绝', () => {
    for (const bad of ['书名:副题', 'a/b', 'a\\b', 'a?b', 'a*b', 'a"b', 'a<b', 'a>b', 'a|b']) {
        const built = naming.buildExportFileName(bad);
        assert.equal(built.ok, false, bad);
        assert.equal(built.reason, 'invalid-book-name', bad);
    }
    assert.deepEqual(naming.buildExportFileName('CON').problems, ['reserved-device-name']);
    assert.deepEqual(naming.buildExportFileName('con.md').problems, ['reserved-device-name']);
});

test('尾随点、尾随空格、空名、控制字符拒绝', () => {
    assert.deepEqual(naming.buildExportFileName('书名.').problems, ['trailing-dot-or-space']);
    assert.deepEqual(naming.buildExportFileName('潮汐、手记 ').problems, ['trailing-dot-or-space']);
    assert.deepEqual(naming.buildExportFileName('书\u0001名').problems, ['control-character']);
    assert.equal(naming.buildExportFileName('   ').reason, 'missing-title');
    assert.equal(naming.buildExportFileName('').reason, 'missing-title');
});

test('首部空白单独记录，但不自动伪造其他内容', () => {
    const built = naming.buildExportFileName('  潮汐,手记');
    assert.equal(built.ok, true);
    assert.equal(built.fileName, '潮汐、手记_原始划线笔记.md');
    assert.deepEqual(built.notes, ['去首部空白', '半角逗号→顿号']);
});

test('用户给的短名按同一规则清洗，不自动伪造', () => {
    assert.deepEqual(naming.buildShortName('《备用,短名》'), {
        ok: true,
        fileName: '备用、短名_原始划线笔记.md',
        bookName: '备用、短名',
        notes: ['去书名号', '半角逗号→顿号'],
    });
    assert.equal(naming.buildShortName('坏_名').ok, false);
});
