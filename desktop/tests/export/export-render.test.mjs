/**
 * @module desktop/tests/export/export-render.test
 * @description 单书导出的静态验收：技术方案 §6《潮汐,手记》黄金样例逐字对齐、缺失语义、转义、过滤与排序。
 *
 * 运行：`node --test desktop/tests/export/export-render.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部纯内存断言，不读写真实金库、不写真实 07-Highlights、不碰用户目录、不启动 Electron。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const model = require('../../src/main/notes/note-model.cjs');
const render = require('../../src/main/export/export-render.cjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = fs.readFileSync(path.join(HERE, 'fixtures', 'golden-tide-note.md'), 'utf8');
const EXPORTED_AT = new Date('2026-12-08T09:00:00+08:00');

/**
 * @param {Object} entry 统一容器条目。
 * @param {Object} [anchor] 锚点。
 * @param {string} [noteId] 稳定 ID。
 * @returns {Object} 笔记对象。
 */
function note(entry, anchor = { engine: 'epub', chapterIndex: 0 }, noteId = 'nt_x') {
    return {
        noteId,
        entry: {
            chapter: '定位未知',
            quote: [],
            thought: [],
            stamp: '',
            annotated: false,
            date: '',
            ...entry,
        },
        anchor,
        isDeleted: false,
    };
}

test('《潮汐,手记》黄金样例逐字对齐', () => {
    const notes = [
        note({ chapter: '第一章', quote: ['海面渐亮。'], stamp: '[2026-12-03 20:00]' }, { engine: 'epub', chapterIndex: 0 }, 'nt_1'),
        note(
            { chapter: '第一章', quote: ['远处的灯在水上移动。'], thought: ['这句把时间写成了空间。'], annotated: true, date: '2026-12-03 20:10' },
            { engine: 'epub', chapterIndex: 0, offsets: { start: 10, end: 22 } },
            'nt_2',
        ),
        note({ chapter: '定位未知', thought: ['下次重读这一节。'], annotated: true }, { engine: 'epub' }, 'nt_3'),
    ];
    const rendered = render.renderBookMarkdown({ title: '潮汐,手记', notes, exportedAt: EXPORTED_AT });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.text, GOLDEN);
});

test('无可导出内容时不生成空文件', () => {
    const onlyDeleted = [note({ quote: ['一句'] }, { engine: 'epub', chapterIndex: 0 }, 'nt_1')];
    onlyDeleted[0].isDeleted = true;
    assert.deepEqual(render.renderBookMarkdown({ title: '书', notes: onlyDeleted, exportedAt: EXPORTED_AT }), {
        ok: false,
        reason: 'no-exportable-notes',
    });
    assert.deepEqual(render.renderBookMarkdown({ title: '书', notes: [], exportedAt: EXPORTED_AT }), {
        ok: false,
        reason: 'no-exportable-notes',
    });
});

test('缺引文不输出空「原文」行，批注无日期只写「发表想法」', () => {
    const rendered = render.renderBookMarkdown({
        title: '书',
        notes: [note({ chapter: '第一章', thought: ['只有想法。'], annotated: true }, { engine: 'epub', chapterIndex: 0 })],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.text.includes('原文：'), false);
    assert.equal(rendered.text.includes('- **发表想法**'), true);
});

test('纯划线无时间省略时间行，有 stamp 才输出', () => {
    const withoutTime = render.renderBookMarkdown({
        title: '书',
        notes: [note({ chapter: '第一章', quote: ['一句'] }, { engine: 'epub', chapterIndex: 0 })],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(withoutTime.text.includes('[2026'), false);
    const withTime = render.renderBookMarkdown({
        title: '书',
        notes: [note({ chapter: '第一章', quote: ['一句'], stamp: '[2026-12-03 20:00]' }, { engine: 'epub', chapterIndex: 0 })],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(withTime.text.includes('  [2026-12-03 20:00]'), true);
});

test('原文里的 Markdown 结构字符在行首被转义，不伪造章节或列表', () => {
    const rendered = render.renderBookMarkdown({
        title: '书',
        notes: [note({ chapter: '第一章', quote: ['## 伪章节\n- 伪列表\n> 伪引用'] }, { engine: 'epub', chapterIndex: 0 })],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.text.includes('\n## 伪章节'), false);
    assert.equal(rendered.text.includes('\\## 伪章节'), true);
    assert.equal(rendered.text.includes('\\- 伪列表'), true);
    assert.equal(rendered.text.includes('\\> 伪引用'), true);
});

test('原文首行以「原文：」开头时不会被误解析为引用块', () => {
    const rendered = render.renderBookMarkdown({
        title: '书',
        notes: [note({ chapter: '第一章', quote: ['原文：这句其实是正文'], thought: ['想法'], annotated: true }, { engine: 'epub', chapterIndex: 0 })],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.text.includes('  > 原文：原文：这句其实是正文'), true);
});

test('删除标记笔记被过滤，不写墓碑', () => {
    const rendered = render.renderBookMarkdown({
        title: '书',
        notes: [
            note({ chapter: '第一章', quote: ['留下的'] }, { engine: 'epub', chapterIndex: 0 }, 'nt_keep'),
            { ...note({ chapter: '第一章', quote: ['删掉的'] }, { engine: 'epub', chapterIndex: 0 }, 'nt_gone'), isDeleted: true },
        ],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(rendered.ok, true);
    assert.equal(rendered.text.includes('留下的'), true);
    assert.equal(rendered.text.includes('删掉的'), false);
});

test('落款固定为「来源：ReadNest 导出于 YYYY-MM-DD」且不声称已清洗', () => {
    const rendered = render.renderBookMarkdown({
        title: '书',
        notes: [note({ chapter: '第一章', quote: ['一句'] }, { engine: 'epub', chapterIndex: 0 })],
        exportedAt: EXPORTED_AT,
    });
    assert.equal(rendered.text.endsWith('来源：ReadNest 导出于 2026-12-08\n'), true);
    assert.equal(rendered.text.includes('清洗'), false);
});
