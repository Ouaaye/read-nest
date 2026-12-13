/**
 * @module desktop/tests/notes/desktop-notes-hydrate
 * @description 桌面读侧笔记回灌回归：把金库 `readNotes` 返回的统一容器条目适配成阅读器消费形状，
 * 覆盖 entry 字段映射、ISO→毫秒换算、墓碑过滤、缺锚点负例与结构化降级。
 *
 * 运行：`node --test desktop/tests/notes/desktop-notes-hydrate.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部使用纯内存金库桩，不读写真实金库、不启动 Electron、不写正式信箱位。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adaptVaultNote, readVaultNotes } from '../../src/renderer/vault-bookshelf.mjs';

const SOURCE_SHA = 'a'.repeat(64);
const VERSION_ID = `${SOURCE_SHA}:epub`;
const RECORD_ID = `bk_st_0123456789abcdef:epub:${SOURCE_SHA}`;
const ok = (value) => ({ ok: true, value });

/**
 * 构造 Main 侧实况的金库笔记记录（统一容器 + ISO 时间戳 + 版本墓碑位）。
 * @param {Object} [overrides] 覆盖字段。
 * @returns {Object} 金库 `notes[]` 记录。
 */
function makeVaultNote(overrides = {}) {
    return {
        id: 'nt_epub_1',
        noteId: 'nt_epub_1',
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        isDeleted: false,
        entry: {
            chapter: '第一章 潮声',
            quote: ['海面渐亮。', '潮水退去。'],
            thought: ['读到这里想起故乡。', '第二段想法。'],
            stamp: '[2026-12-09 10:40]',
            annotated: true,
            date: '2026-12-09 10:40',
        },
        anchor: {
            engine: 'epub',
            cfi: 'epubcfi(/6/2!/4/2)',
            chapterIndex: 1,
            offsets: { start: 12, end: 38 },
        },
        color: 'blue',
        style: 'marker',
        createdAt: '2026-12-09T10:40:00.000+08:00',
        updatedAt: '2026-12-10T09:00:00.000+08:00',
        ...overrides,
    };
}

test('统一容器适配为渲染层笔记：段落、锚点、颜色线型与毫秒时间戳', () => {
    const note = adaptVaultNote(makeVaultNote());

    assert.equal(note.id, 'nt_epub_1');
    assert.equal(note.chapterIndex, 1);
    assert.equal(note.chapterTitle, '第一章 潮声');
    assert.equal(note.quote, '海面渐亮。\n\n潮水退去。');
    assert.equal(note.comment, '读到这里想起故乡。\n\n第二段想法。');
    assert.equal(note.cfi, 'epubcfi(/6/2!/4/2)');
    assert.equal(note.startOffset, 12);
    assert.equal(note.endOffset, 38);
    assert.equal(note.color, 'blue');
    assert.equal(note.styleType, 'marker');
    assert.equal(note.createdAt, Date.parse('2026-12-09T10:40:00.000+08:00'));
    assert.equal(note.updatedAt, Date.parse('2026-12-10T09:00:00.000+08:00'));
    assert.equal(Number.isSafeInteger(note.createdAt), true);
    assert.equal(Number.isSafeInteger(note.updatedAt), true);
});

test('PDF 页码锚点与直接写入的 pIdx/rects 原样透传', () => {
    const rects = [{ xPercent: 10, yPercent: 20, widthPercent: 30, heightPercent: 2 }];
    const note = adaptVaultNote(makeVaultNote({
        id: 'nt_pdf_1',
        noteId: 'nt_pdf_1',
        entry: { chapter: '定位未知', quote: ['跨页选段'], thought: [], stamp: '', annotated: false, date: '' },
        anchor: { engine: 'pdf', page: 7, chapterIndex: 6, offsets: { start: 0, end: 5 } },
        color: 'pink',
        style: 'underline',
        pIdx: 2,
        rects,
    }));

    assert.equal(note.pageNumber, 7);
    assert.equal(note.chapterIndex, 6);
    assert.equal(note.chapterTitle, '第 7 页');
    assert.equal(note.startOffset, 0);
    assert.equal(note.endOffset, 5);
    assert.equal(note.pIdx, 2);
    assert.deepEqual(note.rects, rects);
});

test('墓碑条目被过滤，缺锚点负例不臆造定位字段', () => {
    assert.equal(adaptVaultNote(makeVaultNote({ isDeleted: true })), null);

    const note = adaptVaultNote({
        id: 'nt_bare_1',
        entry: { chapter: '第二章', quote: ['只有原文'], thought: [], stamp: '', annotated: false, date: '' },
        color: 'green',
        style: 'wavy',
        createdAt: '2026-12-11T08:00:00+08:00',
        updatedAt: '2026-12-11T08:00:00+08:00',
    });
    assert.equal(note.quote, '只有原文');
    assert.equal(note.comment, '');
    assert.equal(note.chapterIndex, 0);
    assert.equal(note.chapterTitle, '第二章');
    assert.equal(note.styleType, 'wavy');
    assert.equal(note.cfi, undefined);
    assert.equal(note.pageNumber, undefined);
    assert.equal(note.startOffset, undefined);
    assert.equal(note.endOffset, undefined);
});

test('readVaultNotes 用记录键与版本 ID 查询并过滤墓碑，成功空库返回空数组', async () => {
    const requests = [];
    const vault = {
        readNotes: async (request) => {
            requests.push(request);
            return ok({
                recordId: RECORD_ID,
                versionId: VERSION_ID,
                notes: [makeVaultNote(), makeVaultNote({ id: 'nt_tomb', noteId: 'nt_tomb', isDeleted: true })],
            });
        },
    };

    const result = await readVaultNotes(vault, { recordId: RECORD_ID, versionId: VERSION_ID });
    assert.equal(result.ok, true);
    assert.deepEqual(result.notes.map((note) => note.id), ['nt_epub_1']);
    assert.deepEqual(requests, [{ recordId: RECORD_ID, versionId: VERSION_ID }]);

    const empty = await readVaultNotes(
        { readNotes: async () => ok({ recordId: RECORD_ID, versionId: VERSION_ID, notes: [] }) },
        { recordId: RECORD_ID, versionId: VERSION_ID },
    );
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.notes, []);
});

test('readNotes 拒绝、缺身份、无桥、抛错与畸形响应都返回结构化降级', async () => {
    const book = { recordId: RECORD_ID, versionId: VERSION_ID };

    const rejected = await readVaultNotes(
        { readNotes: async () => ({ ok: false, code: 'vault-not-bound', message: '金库尚未绑定。' }) },
        book,
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, 'read-notes-failed');
    assert.match(rejected.message, /尚未绑定/);
    assert.deepEqual(rejected.notes, []);

    let called = 0;
    const missingIdentity = await readVaultNotes(
        { readNotes: async () => { called += 1; return ok({ notes: [] }); } },
        { title: '无身份' },
    );
    assert.equal(missingIdentity.ok, false);
    assert.equal(missingIdentity.code, 'notes-missing-identity');
    assert.equal(called, 0, '缺身份时不得发起笔记查询');

    const noBridge = await readVaultNotes({}, book);
    assert.equal(noBridge.ok, false);
    assert.equal(noBridge.code, 'read-notes-unavailable');
    assert.deepEqual(noBridge.notes, []);

    const thrown = await readVaultNotes({ readNotes: async () => { throw new Error('IPC 断开'); } }, book);
    assert.equal(thrown.ok, false);
    assert.equal(thrown.code, 'read-notes-failed');
    assert.match(thrown.message, /IPC 断开/);

    const malformed = await readVaultNotes(
        { readNotes: async () => ok({ recordId: RECORD_ID, versionId: VERSION_ID }) },
        book,
    );
    assert.equal(malformed.ok, false);
    assert.equal(malformed.code, 'read-notes-malformed');
});

test('网页无桥路径：回灌只对桌面记录键生效，且在开书前完成', () => {
    const source = readFileSync(new URL('../../../js/ui/reader-actions.js', import.meta.url), 'utf8');
    const hydrateAt = source.indexOf('async function hydrateDesktopNotes(');
    assert.ok(hydrateAt > 0, '阅读入口必须提供桌面笔记回灌函数');
    const hydrateBody = source.slice(hydrateAt, hydrateAt + 800);
    assert.ok(hydrateBody.includes(`typeof vault.readNotes !== 'function'`), '无桥环境必须直接跳过');
    assert.ok(hydrateBody.includes(`typeof book?.recordId !== 'string'`), '网页条目没有记录键时必须跳过');
    const callAt = source.indexOf('await hydrateDesktopNotes(book)');
    const beforeOpenAt = source.indexOf('onBeforeOpen(book)');
    assert.ok(callAt > 0 && callAt < beforeOpenAt, '回灌必须在开书前完成且不阻断');
});
