/**
 * @module desktop/tests/notes/note-flow.test
 * @description 笔记流程静态验收：新建/编辑/删除全部经金库 `writeNote` 唯一写路径，删除写墓碑，编辑不改他人笔记。
 *
 * 运行：`node --test desktop/tests/notes/note-flow.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：金库用纯内存桩，不读写真实金库、不碰用户书库、不启动 Electron。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createNoteFlow } = require('../../src/main/notes/note-flow.cjs');
const { COMMAND_TYPES } = require('../../src/main/vault/vault-reducer.cjs');

const SOURCE_SHA = 'c'.repeat(64);
const VERSION_ID = `${SOURCE_SHA}:epub`;
const RECORD_ID = `bk_st_0123456789abcdef:epub:${SOURCE_SHA}`;
const NOW = () => new Date('2026-12-09T10:40:00.000+08:00');

/**
 * @returns {Object} 可变内存金库桩，记录每次提交的命令。
 */
function makeStore() {
    const record = {
        recordId: RECORD_ID,
        bookId: 'bk_st_0123456789abcdef',
        title: '潮汐,手记',
        author: '',
        format: 'epub',
        versionId: VERSION_ID,
        status: 'active',
        source: { sha256: SOURCE_SHA, bytes: 10, format: 'epub' },
        notes: [],
    };
    const commands = [];
    let revision = 1;
    return {
        readRecord: () => record,
        currentRevision: () => revision,
        commands,
        record,
        runCommand: async (command) => {
            commands.push(command);
            assert.equal(command.type, COMMAND_TYPES.WRITE_NOTE);
            assert.equal(command.expectedRevision, revision);
            const note = command.payload.note;
            const index = record.notes.findIndex((existing) => existing.id === note.id);
            if (index >= 0) record.notes[index] = note;
            else record.notes.push(note);
            revision += 1;
            return { revision, operationId: command.operationId, result: { noteId: note.id, created: index < 0 } };
        },
    };
}

/**
 * @param {Object} store 金库桩。
 * @returns {Object} 笔记流程。
 */
function flow(store) {
    return createNoteFlow({ store, now: NOW, newNoteId: () => 'nt_fixed0001' });
}

test('新建笔记经 writeNote 提交并落盘统一容器', async () => {
    const store = makeStore();
    const result = await flow(store).saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, chapter: '第一章', quote: '海面渐亮。' },
    });
    assert.equal(result.created, true);
    assert.equal(store.commands.length, 1);
    const saved = store.record.notes[0];
    assert.equal(saved.id, 'nt_fixed0001');
    assert.equal(saved.versionId, VERSION_ID);
    assert.deepEqual(saved.entry.quote, ['海面渐亮。']);
    assert.deepEqual(saved.entry.thought, []);
    assert.equal(saved.isDeleted, false);
});

test('编辑沿用同一 noteId，不新建第二条', async () => {
    const store = makeStore();
    const noteFlow = flow(store);
    await noteFlow.saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '海面渐亮。' },
    });
    const edited = await noteFlow.saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        noteId: 'nt_fixed0001',
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '海面渐亮。', comment: '补一个想法' },
    });
    assert.equal(edited.created, false);
    assert.equal(store.record.notes.length, 1);
    assert.deepEqual(store.record.notes[0].entry.thought, ['补一个想法']);
});

test('编辑保留首次 createdAt，并把 updatedAt 刷成当前时刻', async () => {
    const store = makeStore();
    const noteFlow = createNoteFlow({
        store,
        now: () => new Date('2026-12-09T10:40:00.000+08:00'),
        newNoteId: () => 'nt_fixed0001',
    });
    await noteFlow.saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '海面渐亮。' },
    });
    const createdAt = store.record.notes[0].createdAt;
    const laterFlow = createNoteFlow({
        store,
        now: () => new Date('2026-12-10T09:00:00.000+08:00'),
        newNoteId: () => 'nt_unused',
    });
    await laterFlow.saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        noteId: 'nt_fixed0001',
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '海面渐亮。', comment: '补一个想法' },
    });
    assert.equal(store.record.notes[0].createdAt, createdAt);
    assert.notEqual(store.record.notes[0].updatedAt, createdAt);
    assert.match(store.record.notes[0].updatedAt, /^2026-12-10T09:00:00\.000\+08:00$/);
});

test('编辑不存在的笔记被拒绝', async () => {
    const store = makeStore();
    await assert.rejects(
        flow(store).saveNote({
            recordId: RECORD_ID,
            versionId: VERSION_ID,
            noteId: 'nt_missing',
            draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '一句' },
        }),
        { message: /不在当前书当前版本内/ },
    );
});

test('删除写墓碑位，不物理移除', async () => {
    const store = makeStore();
    const noteFlow = flow(store);
    await noteFlow.saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '一句' },
    });
    const deleted = await noteFlow.deleteNote({ recordId: RECORD_ID, versionId: VERSION_ID, noteId: 'nt_fixed0001' });
    assert.equal(deleted.isDeleted, true);
    assert.equal(store.record.notes.length, 1);
    assert.equal(store.record.notes[0].isDeleted, true);
});

test('列表默认过滤墓碑，显式要求时包含', async () => {
    const store = makeStore();
    const noteFlow = flow(store);
    await noteFlow.saveNote({
        recordId: RECORD_ID,
        versionId: VERSION_ID,
        draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '一句' },
    });
    await noteFlow.deleteNote({ recordId: RECORD_ID, versionId: VERSION_ID, noteId: 'nt_fixed0001' });
    assert.equal(noteFlow.listNotes({ recordId: RECORD_ID, versionId: VERSION_ID }).notes.length, 0);
    assert.equal(noteFlow.listNotes({ recordId: RECORD_ID, versionId: VERSION_ID, includeDeleted: true }).notes.length, 1);
});

test('非 active 记录拒绝写入笔记', async () => {
    const store = makeStore();
    store.record.status = 'imported';
    await assert.rejects(
        flow(store).saveNote({
            recordId: RECORD_ID,
            versionId: VERSION_ID,
            draft: { anchor: { engine: 'epub', cfi: 'epubcfi(/6/2)' }, quote: '一句' },
        }),
        { code: 'status-not-active' },
    );
});
