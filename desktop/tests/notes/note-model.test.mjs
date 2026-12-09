/**
 * @module desktop/tests/notes/note-model.test
 * @description 笔记结构静态验收：统一容器字段、缺失语义、纯划线不误投想法、多段保留、锚点与排序、删除墓碑。
 *
 * 运行：`node --test desktop/tests/notes/note-model.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部纯内存断言，不读写真实金库、不碰用户书库、不启动 Electron、不联网。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const model = require('../../src/main/notes/note-model.cjs');
const anchor = require('../../src/main/notes/note-anchor.cjs');

const NOW = () => new Date('2026-12-09T10:40:00.000+08:00');
const CONTEXT = Object.freeze({
    noteId: 'nt_0001',
    recordId: 'bk_st_0123456789abcdef:epub:',
    versionId: `${'a'.repeat(64)}:epub`,
    sourceSha256: 'a'.repeat(64),
    now: NOW,
});

/**
 * @param {Object} overrides 覆盖字段。
 * @returns {Object} 组合后的控制器输入。
 */
function draft(overrides = {}) {
    return { cfi: 'epubcfi(/6/2!/4/2/2)', chapter: '第一章', ...overrides };
}

test('落盘结构含 noteId/sourceSha256/entry/anchor 且 entry 字段齐全', () => {
    const built = model.createNote(draft({ quote: '海面渐亮。' }), CONTEXT);
    assert.equal(built.ok, true);
    const note = built.value;
    assert.equal(note.noteId, 'nt_0001');
    assert.equal(note.sourceSha256, CONTEXT.sourceSha256);
    assert.deepEqual(Object.keys(note.entry).sort(), ['annotated', 'chapter', 'date', 'quote', 'stamp', 'thought']);
    assert.deepEqual(note.anchor, { engine: 'epub', cfi: 'epubcfi(/6/2!/4/2/2)' });
});

test('stamp/date 缺失为空串，纯划线不误投成想法', () => {
    const built = model.createNote(draft({ quote: '海面渐亮。', comment: '' }), CONTEXT);
    assert.equal(built.ok, true);
    assert.deepEqual(built.value.entry.quote, ['海面渐亮。']);
    assert.deepEqual(built.value.entry.thought, []);
    assert.equal(built.value.entry.annotated, false);
    assert.equal(built.value.entry.stamp, '');
    assert.equal(built.value.entry.date, '');
});

test('comment 字段映射成想法并保留原文', () => {
    const built = model.createNote(
        draft({ quote: '远处的灯在水上移动。', comment: '这句把时间写成了空间。', timestamp: '[2026-12-03 20:10]' }),
        CONTEXT,
    );
    assert.equal(built.ok, true);
    assert.deepEqual(built.value.entry.thought, ['这句把时间写成了空间。']);
    assert.deepEqual(built.value.entry.quote, ['远处的灯在水上移动。']);
    assert.equal(built.value.entry.annotated, true);
    assert.equal(built.value.entry.date, '2026-12-03 20:10');
});

test('多段内容保留，段内换行不会被压成一段', () => {
    const built = model.createNote(
        draft({ quote: ['第一段\n第二行', '第二段'], thought: '想法一\n\n想法二' }),
        CONTEXT,
    );
    assert.equal(built.ok, true);
    assert.deepEqual(built.value.entry.quote, ['第一段\n第二行', '第二段']);
    assert.deepEqual(built.value.entry.thought, ['想法一', '想法二']);
});

test('批注 stamp 与 date 同源时，展示时间不重复', () => {
    const built = model.createNote(
        draft({
            quote: '远处的灯在水上移动。',
            comment: '这句把时间写成了空间。',
            stamp: '*[2026-12-03 20:10]*',
        }),
        CONTEXT,
    );
    assert.equal(built.ok, true);
    assert.equal(built.value.entry.date, '2026-12-03 20:10');
    assert.equal(built.value.entry.stamp, '');
});

test('章节未知回落「定位未知」', () => {
    const built = model.createNote(draft({ chapter: '   ', quote: '一句' }), CONTEXT);
    assert.equal(built.ok, true);
    assert.equal(built.value.entry.chapter, model.UNKNOWN_CHAPTER_LABEL);
});

test('无锚点、无时间、无内容分别拒绝', () => {
    assert.equal(model.createNote({ quote: '一句' }, CONTEXT).reason, 'anchor-missing');
    const noContent = model.createNote(draft({ quote: '   ' }), CONTEXT);
    assert.equal(noContent.ok, true);
    assert.equal(model.isUsableNote(noContent.value), false);
    const annotatedWithoutThought = model.createNote(draft({ quote: '一句', annotated: true }), CONTEXT);
    assert.equal(annotatedWithoutThought.reason, 'entry-annotated-without-thought');
});

test('PDF 锚点必须有页码，EPUB 锚点拒绝页码', () => {
    assert.equal(model.normalizeAnchor({ engine: 'pdf' }).reason, 'anchor-pdf-missing-page');
    assert.equal(model.normalizeAnchor({ engine: 'epub', page: 3 }).reason, 'anchor-page-engine-mismatch');
    assert.equal(model.normalizeAnchor({ engine: 'pdf', page: 0 }).reason, 'anchor-bad-page');
    assert.deepEqual(model.normalizeAnchor({ engine: 'pdf', page: 7, offsets: { start: 3, end: 9 } }).value, {
        engine: 'pdf',
        page: 7,
        offsets: { start: 3, end: 9 },
    });
    assert.equal(model.normalizeAnchor({ engine: 'epub', cfi: 'not-a-cfi' }).reason, 'anchor-bad-cfi');
});

test('锚点一致性：EPUB 需 CFI 或章节序，PDF 需页码', () => {
    assert.equal(anchor.validateStoredAnchor({ engine: 'epub' }).reason, 'anchor-epub-needs-cfi-or-chapter');
    assert.equal(anchor.validateStoredAnchor({ engine: 'epub', chapterIndex: 0 }).ok, true);
    assert.equal(anchor.validateStoredAnchor({ engine: 'pdf', page: 2 }).ok, true);
    assert.equal(anchor.validateStoredAnchor({ engine: 'txt' }).reason, 'anchor-bad-engine');
});

test('排序按 TOC 次序，再章内偏移，最后稳定 ID', () => {
    const notes = [
        { noteId: 'nt_b', entry: { chapter: '第二章' }, anchor: { engine: 'epub', chapterIndex: 1, offsets: { start: 5, end: 9 } } },
        { noteId: 'nt_c', entry: { chapter: '第一章' }, anchor: { engine: 'epub', chapterIndex: 0, offsets: { start: 50, end: 60 } } },
        { noteId: 'nt_a', entry: { chapter: '第一章' }, anchor: { engine: 'epub', chapterIndex: 0, offsets: { start: 10, end: 20 } } },
    ];
    const sorted = model.sortNotes(notes).map((note) => note.noteId);
    assert.deepEqual(sorted, ['nt_a', 'nt_c', 'nt_b']);
});

test('未知章节按首次出现排在已编号章节之后，而非拼音序', () => {
    const notes = [
        { noteId: 'nt_unknown', entry: { chapter: '定位未知' }, anchor: { engine: 'epub' } },
        { noteId: 'nt_first', entry: { chapter: '第一章' }, anchor: { engine: 'epub', chapterIndex: 0 } },
    ];
    const sorted = model.sortNotes(notes).map((note) => note.noteId);
    assert.deepEqual(sorted, ['nt_first', 'nt_unknown']);
});

test('缺锚点条目按章内起点排序，不被排到同章有锚点的批注之后', () => {
    const notes = [
        { noteId: 'nt_thought', entry: { chapter: '第一章' }, anchor: { engine: 'epub', chapterIndex: 0, offsets: { start: 8, end: 12 } } },
        { noteId: 'nt_plain', entry: { chapter: '第一章' }, anchor: { engine: 'epub', chapterIndex: 0 } },
    ];
    assert.deepEqual(model.sortNotes(notes).map((note) => note.noteId), ['nt_plain', 'nt_thought']);
});

test('toVaultNote 保留金库三件套，readNoteRecord 可还原', () => {
    const built = model.createNote(draft({ quote: '一句', comment: '想法' }), CONTEXT);
    const record = model.toVaultNote(built.value);
    assert.equal(record.id, 'nt_0001');
    assert.equal(record.versionId, CONTEXT.versionId);
    assert.equal(record.isDeleted, false);
    const restored = model.readNoteRecord(record);
    assert.equal(restored.noteId, 'nt_0001');
    assert.deepEqual(restored.entry.thought, ['想法']);
    assert.equal(restored.isDeleted, false);
});

test('删除标记的笔记不可导出', () => {
    const built = model.createNote(draft({ quote: '一句' }), CONTEXT);
    assert.equal(model.isUsableNote({ ...built.value, isDeleted: true }), false);
});

test('createdAt 保留来源时区原值', () => {
    const built = model.createNote(
        draft({ quote: '一句', createdAt: '2026-12-03T20:10:00+08:00' }),
        CONTEXT,
    );
    assert.equal(built.ok, true);
    assert.equal(built.value.createdAt, '2026-12-03T20:10:00+08:00');
});
