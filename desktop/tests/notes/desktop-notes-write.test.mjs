/**
 * @module desktop/tests/notes/desktop-notes-write
 * @description R024 段2 桌面写侧回归：划线/想法三写经 notes 门面逐条落金库，
 * 删除走墓碑；桌面态 IndexedDB 不再接收 notes，网页态仍走 saveBookNow。
 *
 * 运行：`node --test desktop/tests/notes/desktop-notes-write.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部纯内存桩；不启动 Electron、不读写真实金库、不写正式信箱位。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
    adaptVaultNote,
    removeVaultNote,
    saveVaultNote,
} from '../../src/renderer/vault-bookshelf.mjs';
import { createReaderNotesController } from '../../../js/reader/reader-notes-controller.js';
import { createModalController } from '../../../js/ui/modal-controller.js';
import { createDictController } from '../../../js/ui/dict-controller.js';
import { createPersistenceCoordinator } from '../../../js/services/persistence-coordinator.js';

const SOURCE_SHA = 'a'.repeat(64);
const VERSION_ID = `${SOURCE_SHA}:epub`;
const RECORD_ID = `bk_st_0123456789abcdef:epub:${SOURCE_SHA}`;
const CREATED_MS = Date.UTC(2026, 11, 9, 2, 40, 0);
const ok = value => ({ ok: true, value });

/** 等待控制器内部的微任务链（写门面为异步）落定。 */
async function flush() {
    for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

function makeBook(overrides = {}) {
    return {
        id: RECORD_ID,
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        updatedAt: 1,
        notes: [],
        currentChapter: 0,
        ...overrides,
    };
}

function rendererNote(overrides = {}) {
    return {
        id: 'n_renderer_1',
        chapterIndex: 2,
        chapterTitle: '第二章 潮声',
        pIdx: 3,
        startOffset: 11,
        endOffset: 29,
        quote: '原有摘录原文',
        comment: '读到这里的想法',
        color: 'purple',
        styleType: 'underline',
        cfi: 'epubcfi(/6/4!/4/2)',
        createdAt: CREATED_MS,
        updatedAt: CREATED_MS,
        ...overrides,
    };
}

test('readVaultNotes 适配出的条目带 vaultNoteId，编辑/删除沿用 Main 主键', () => {
    const note = adaptVaultNote({
        id: 'nt_main_9', noteId: 'nt_main_9', versionId: VERSION_ID, isDeleted: false,
        entry: { chapter: '第一章', quote: ['原文'], thought: ['想法'], stamp: '', annotated: true, date: '' },
        anchor: { engine: 'epub', cfi: 'epubcfi(/6/2!/4/2)', chapterIndex: 0, offsets: { start: 1, end: 3 } },
        color: 'yellow', style: 'marker', createdAt: '2026-12-09 10:40', updatedAt: '2026-12-09 10:40',
    });
    assert.equal(note.id, 'nt_main_9');
    assert.equal(note.vaultNoteId, 'nt_main_9');
});

test('saveVaultNote 新建：请求带 recordId/versionId 与 draft 形状，不带 noteId', async () => {
    const requests = [];
    const bridge = {
        notes: {
            save: async request => {
                requests.push(request);
                return ok({ noteId: 'nt_main_1', created: true, isDeleted: false, revision: 2, operationId: 'op_notes_1' });
            },
        },
    };
    const note = rendererNote();
    const receipt = await saveVaultNote(bridge, makeBook(), note);

    assert.equal(receipt.noteId, 'nt_main_1');
    assert.equal(note.vaultNoteId, 'nt_main_1', 'Main 生成的笔记 ID 必须回写到内存笔记');
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.equal(request.recordId, RECORD_ID);
    assert.equal(request.versionId, VERSION_ID);
    assert.equal('noteId' in request, false, '新建不得自造 noteId');
    assert.deepEqual(request.draft, {
        chapter: '第二章 潮声',
        quote: '原有摘录原文',
        comment: '读到这里的想法',
        color: 'purple',
        style: 'underline',
        anchor: {
            engine: 'epub',
            cfi: 'epubcfi(/6/4!/4/2)',
            chapterIndex: 2,
            offsets: { start: 11, end: 29 },
        },
        createdAt: new Date(CREATED_MS).toISOString(),
        annotatedAt: new Date(CREATED_MS).toISOString(),
    });
    assert.equal('pIdx' in request.draft, false, 'Main schema 不承接 pIdx，不得伪装');
    assert.equal('rects' in request.draft, false, 'Main schema 不承接 rects，不得伪装');
});

test('saveVaultNote 编辑：携带 vaultNoteId；PDF 页锚点显式给出 engine', async () => {
    const requests = [];
    const bridge = {
        notes: {
            save: async request => {
                requests.push(request);
                return ok({ noteId: request.noteId, created: false, isDeleted: false, revision: 3 });
            },
        },
    };
    const note = rendererNote({
        vaultNoteId: 'nt_pdf_1', cfi: undefined, chapterTitle: '第 7 页',
        pageNumber: 7, chapterIndex: 6, startOffset: 0, endOffset: 5,
    });
    await saveVaultNote(bridge, makeBook(), note);

    assert.equal(requests[0].noteId, 'nt_pdf_1');
    assert.deepEqual(requests[0].draft.anchor, {
        engine: 'pdf', page: 7, chapterIndex: 6, offsets: { start: 0, end: 5 },
    });
});

test('removeVaultNote 走墓碑命令；缺桥/缺身份/缺笔记 ID 明确拒绝', async () => {
    const removed = [];
    const bridge = {
        notes: {
            remove: async request => {
                removed.push(request);
                return ok({ noteId: request.noteId, isDeleted: true, revision: 4 });
            },
        },
    };
    const receipt = await removeVaultNote(bridge, makeBook(), 'nt_main_1');
    assert.equal(receipt.isDeleted, true);
    assert.deepEqual(removed, [{ recordId: RECORD_ID, versionId: VERSION_ID, noteId: 'nt_main_1' }]);

    await assert.rejects(() => removeVaultNote({}, makeBook(), 'nt_main_1'), /写桥不可用/);
    await assert.rejects(() => removeVaultNote(bridge, { recordId: RECORD_ID }, 'nt_main_1'), /版本 ID/);
    await assert.rejects(() => removeVaultNote(bridge, makeBook(), ''), /金库笔记 ID/);
});

test('阅读器三写：新建/改想法/删除逐条走门面，删除留墓碑不硬删，桌面态零 saveBookNow', async () => {
    const book = makeBook();
    const writes = [];
    let saves = 0;
    const controller = createReaderNotesController({
        state: { currentBook: book, readerComment: { open: false } },
        saveBookNow: async () => { saves += 1; },
        usesDesktopVault: () => true,
        vaultNotes: {
            save: async (target, note) => {
                writes.push({ type: 'save', target, note });
                note.vaultNoteId = note.vaultNoteId || `nt_main_${writes.length}`;
                return { noteId: note.vaultNoteId, created: true, isDeleted: false };
            },
            remove: async (target, noteId) => {
                writes.push({ type: 'remove', target, noteId });
                return { noteId, isDeleted: true };
            },
        },
        isPdfBook: () => false,
        getAdapter: () => null,
    });

    const first = await controller.upsertHighlightOrNote({
        selection: {
            text: 'ABCDEFGHIJ', chapterIndex: 0, pIdx: 0,
            startOffset: 10, endOffset: 20, paragraphText: '0123456789ABCDEFGHIJKLMNOPQRST',
        },
        color: 'yellow', style: 'marker', comment: '甲',
    });
    assert.ok(first, '桌面划线必须仍返回已保存笔记');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].type, 'save');
    assert.equal(writes[0].target, book, '门面必须拿到带记录键/版本 ID 的书');
    assert.equal(writes[0].target.recordId, RECORD_ID);
    assert.equal(writes[0].target.versionId, VERSION_ID);
    assert.equal(writes[0].note.quote, 'ABCDEFGHIJ');
    assert.equal(writes[0].note.comment, '甲');
    assert.equal(first.vaultNoteId, 'nt_main_1');
    assert.equal(saves, 0, '桌面态不得回退整书 saveBookNow');

    await controller.saveNotePatch(first, { comment: '乙' });
    assert.equal(writes.length, 2);
    assert.equal(writes[1].type, 'save');
    assert.equal(writes[1].note.comment, '乙');
    assert.equal(writes[1].note.vaultNoteId, 'nt_main_1');
    assert.equal(saves, 0);

    const deleted = await controller.deleteNote(first);
    assert.equal(deleted, true);
    assert.equal(writes.length, 3);
    assert.equal(writes[2].type, 'remove');
    assert.equal(writes[2].noteId, 'nt_main_1');
    assert.equal(book.notes.length, 1, '删除是墓碑，不得从内存数组硬删');
    assert.equal(book.notes[0].isDeleted, true);
    assert.equal(saves, 0);
});

const PARAGRAPH = '0123456789ABCDEFGHIJKLMNOPQRST';
const SELECT_CFI = 'epubcfi(/6/2!/4/2)';
const OLD_CFI = 'epubcfi(/6/2!/4/4)';

/** 最小 DOM 替身：单个文本节点、树遍历器与 Range 工厂（同护栏回归件口径）。 */
function createDom(text) {
    const textNode = { nodeType: 3, data: text, ownerDocument: null };
    const root = { ownerDocument: null, contains: node => node === textNode || node === root };
    const doc = {
        body: root,
        documentElement: root,
        createTreeWalker: () => {
            let visited = false;
            return { nextNode: () => (visited ? null : (visited = true, textNode)) };
        },
    };
    textNode.ownerDocument = doc;
    root.ownerDocument = doc;
    const makeRange = (start, end) => {
        const range = doc.createRange();
        range.startContainer = textNode;
        range.endContainer = textNode;
        range.startOffset = start;
        range.endOffset = end;
        return range;
    };
    doc.createRange = () => ({
        startContainer: null, startOffset: 0, endContainer: null, endOffset: 0,
        collapsed: false, isCollapsed: false,
        setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
        setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
        collapse() {}, cloneRange() { return makeRange(this.startOffset, this.endOffset); },
        compareBoundaryPoints() { return 0; },
    });
    return { doc, makeRange };
}

test('R021 per-id 护栏冲突：桌面态不回退写门面、也不回退 saveBookNow', async () => {
    const dom = createDom(PARAGRAPH);
    const old = {
        id: 'n_old', cfi: OLD_CFI, chapterIndex: 0, startOffset: 10, endOffset: 20,
        quote: 'ABCDEFGHIJ', color: 'yellow', styleType: 'marker', createdAt: 1, updatedAt: 100,
        vaultNoteId: 'nt_old',
    };
    const book = makeBook({ notes: [old] });
    const toasts = [];
    const writes = [];
    let saves = 0;
    const view = {
        resolveCFI: async (cfi) => {
            if (cfi === OLD_CFI) old.updatedAt = 999;
            return { index: 0, anchor: () => dom.makeRange(10, 20) };
        },
        getCFI: () => SELECT_CFI,
    };
    const engine = { _view: view, getCurrentLocation: () => ({ index: 0, title: '第一章' }) };
    const controller = createReaderNotesController({
        state: { currentBook: book, readerComment: { open: false } },
        saveBookNow: async () => { saves += 1; },
        showToast: message => toasts.push(String(message)),
        getAdapter: () => engine,
        isPdfBook: () => false,
        usesDesktopVault: () => true,
        vaultNotes: {
            save: async (_book, note) => { writes.push(['save', note]); return { noteId: 'nt_new' }; },
            remove: async (_book, noteId) => { writes.push(['remove', noteId]); return { noteId }; },
        },
        cfiResolveTimeoutMs: 200,
    });
    const originalError = console.error;
    const originalWarn = console.warn;
    console.error = () => {};
    console.warn = () => {};
    let result;
    try {
        result = await controller.upsertHighlightOrNote({
            selection: {
                text: 'ABCDEFGHIJ', cfi: SELECT_CFI, range: dom.makeRange(10, 20),
                rect: { left: 10, top: 20 }, pIdx: 0,
            },
        });
    } finally {
        console.error = originalError;
        console.warn = originalWarn;
    }
    assert.equal(result, null);
    assert.equal(writes.length, 0, '护栏冲突时不得写金库');
    assert.equal(saves, 0, '护栏冲突时不得回退 IndexedDB');
    assert.ok(toasts.some(message => message.includes('笔记已更新，请重新执行划线')));
    assert.equal(book.notes[0].updatedAt, 999, '并发写入结果必须原样保留');
});

test('网页态（无桥）三写仍走 saveBookNow，删除同样留墓碑', async () => {
    const book = makeBook({ recordId: undefined, versionId: undefined });
    const saves = [];
    const controller = createReaderNotesController({
        state: { currentBook: book, readerComment: { open: false } },
        saveBookNow: async snapshot => { saves.push(snapshot); },
        isPdfBook: () => false,
        getAdapter: () => null,
    });
    const first = await controller.upsertHighlightOrNote({
        selection: {
            text: 'ABCDEFGHIJ', chapterIndex: 0, pIdx: 0,
            startOffset: 10, endOffset: 20, paragraphText: PARAGRAPH,
        },
        comment: '网页想法',
    });
    assert.ok(first);
    assert.equal(saves.length, 1);
    await controller.saveNotePatch(first, { comment: '网页改后' });
    assert.equal(saves.length, 2);
    assert.equal(await controller.deleteNote(first), true);
    assert.equal(saves.length, 3);
    assert.equal(book.notes[0].isDeleted, true);
});

test('persistence saveBookNow：桌面态 db.saveBook 剥离 notes，网页态原样保留', async () => {
    const desktopWrites = [];
    const desktop = createPersistenceCoordinator({
        state: { settings: { vaultBound: true } },
        db: { saveBook: async snapshot => { desktopWrites.push(snapshot); } },
        fsAdapter: {},
        usesDesktopVault: () => true,
    });
    const book = { id: 'bk_persist', updatedAt: 2, notes: [{ id: 'n1', quote: '原文' }], progress: 0.4 };
    await desktop.saveBookNow(book);
    assert.equal(desktopWrites.length, 1);
    assert.equal('notes' in desktopWrites[0], false, '桌面态不得把 notes 写回 IndexedDB');
    assert.equal(desktopWrites[0].progress, 0.4, '其余字段本轮保留原落盘行为');
    assert.ok(Array.isArray(book.notes) && book.notes.length === 1, '不得改动内存书');

    const webWrites = [];
    const web = createPersistenceCoordinator({
        state: { settings: { vaultBound: false } },
        db: { saveBook: async snapshot => { webWrites.push(snapshot); } },
        fsAdapter: {},
        usesDesktopVault: () => false,
    });
    await web.saveBookNow(book);
    assert.equal(webWrites.length, 1);
    assert.deepEqual(webWrites[0].notes, [{ id: 'n1', quote: '原文' }], '网页态必须保持整书落盘');
});

test('编辑器 updateNote/deleteNoteFromEditor：桌面态走门面并留墓碑，网页态走 saveBookNow', async () => {
    const book = makeBook({ notes: [{ id: 'n1', vaultNoteId: 'nt_1', comment: '旧', updatedAt: 1 }] });
    const writes = [];
    let saves = 0;
    const controller = createModalController({
        state: {},
        usesDesktopVault: () => true,
        saveBookNow: async () => { saves += 1; },
        vaultNotes: {
            save: async (_book, note) => { writes.push(['save', note.comment]); return { noteId: 'nt_1' }; },
            remove: async (_book, noteId) => { writes.push(['remove', noteId]); return { noteId }; },
        },
    });
    controller.updateNote(book, book.notes[0], 'comment', '新想法');
    await flush();
    assert.deepEqual(writes[0], ['save', '新想法']);
    assert.equal(book.notes[0].comment, '新想法');
    controller.deleteNoteFromEditor(book, book.notes[0]);
    await flush();
    assert.deepEqual(writes[1], ['remove', 'nt_1']);
    assert.equal(book.notes.length, 1);
    assert.equal(book.notes[0].isDeleted, true);
    assert.equal(saves, 0);

    const webBook = makeBook({ notes: [{ id: 'n2', comment: '旧', updatedAt: 1 }] });
    const webSaves = [];
    const webController = createModalController({
        state: {},
        usesDesktopVault: () => false,
        saveBookNow: async snapshot => { webSaves.push(snapshot); },
    });
    webController.updateNote(webBook, webBook.notes[0], 'comment', '网页新想法');
    await flush();
    assert.equal(webSaves.length, 1);
    webController.deleteNoteFromEditor(webBook, webBook.notes[0]);
    await flush();
    assert.equal(webSaves.length, 2);
    assert.equal(webBook.notes[0].isDeleted, true);
});

test('AI 见解存想法：桌面态由 createNote 门面写、不再整书落盘；网页态仍 saveBookNow', async () => {
    const desktopBook = makeBook();
    let desktopSaves = 0;
    const desktopToasts = [];
    const desktop = createDictController({
        state: { currentBook: desktopBook, dict: {}, dictConfig: {} },
        isPdfBook: () => false,
        showToast: message => desktopToasts.push(String(message)),
        saveBookNow: async () => { desktopSaves += 1; },
        usesDesktopVault: () => true,
        createNote: async (selection, options) => {
            const note = {
                id: 'n_ai', quote: selection.text, comment: options.comment,
                color: options.color, styleType: options.style, createdAt: Date.now(), updatedAt: Date.now(),
                vaultNoteId: 'nt_ai',
            };
            desktopBook.notes.push(note);
            return note;
        },
    });
    const desktopAnchor = {
        text: '原文', bookId: desktopBook.id, chapterIndex: 0, pIdx: 0,
        startOffset: 0, endOffset: 2, range: {},
    };
    const desktopNote = await desktop.collectAiInsightToNote({ content: 'AI 见解' }, {
        anchor: desktopAnchor, book: desktopBook,
    });
    assert.ok(desktopNote);
    assert.equal(desktopSaves, 0, '桌面态不得回退整书 saveBookNow');
    assert.ok(desktopToasts.includes('已保存为想法'));

    const webBook = makeBook();
    const webSaves = [];
    const web = createDictController({
        state: { currentBook: webBook, dict: {}, dictConfig: {} },
        isPdfBook: () => false,
        saveBookNow: async snapshot => { webSaves.push(snapshot); },
        usesDesktopVault: () => false,
        createNote: async () => ({ id: 'n_web_ai', quote: '原文', comment: 'AI', createdAt: 1, updatedAt: 1 }),
    });
    const webAnchor = { ...desktopAnchor, bookId: webBook.id };
    await web.collectAiInsightToNote({ content: 'AI 见解' }, { anchor: webAnchor, book: webBook });
    assert.equal(webSaves.length, 1, '网页态保留整书落盘');
});

test('装配与红线：app.js 仍把 createNote 接到阅读器控制器且不超过 864 行', () => {
    const appSource = readFileSync(new URL('../../../js/app.js', import.meta.url), 'utf8');
    assert.match(appSource, /createNote: \(selection, options\) => readerNotesController\.upsertHighlightOrNote/);
    const lines = appSource.replace(/\n$/, '').split(/\r?\n/).length;
    assert.ok(lines <= 864, `js/app.js 不得超过 864 行（实际 ${lines}）`);
});
