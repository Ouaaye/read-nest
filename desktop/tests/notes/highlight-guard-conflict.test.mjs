/**
 * @module desktop/tests/notes/highlight-guard-conflict
 * @description R021 K1 划线护栏回归：桌面书架投影缺 `notes` 时首次划线必须先补空数组再合并；
 * 冲突判定只认「本次会被吸收/墓碑化的旧条目」在 await 窗口内被他人改动，而不是数组身份变化。
 *
 * 运行：`node --test desktop/tests/notes/highlight-guard-conflict.test.mjs`
 * 边界：纯内存夹具，手写最小 Range/DOM 替身；不启动 Electron、不读真实书库或金库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createReaderNotesController } from '../../../js/reader/reader-notes-controller.js';

const SELECT_CFI = 'epubcfi(/6/2!/4/2)';
const OLD_CFI = 'epubcfi(/6/2!/4/4)';
const PARAGRAPH = '0123456789ABCDEFGHIJKLMNOPQRST';

/** 构造只够本章字符坐标换算的最小 DOM：单个文本节点、树遍历器与 Range 工厂。 */
function createDom(text) {
  const textNode = { nodeType: 3, data: text, ownerDocument: null };
  const root = { ownerDocument: null, contains: (node) => node === textNode || node === root };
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
    startContainer: null,
    startOffset: 0,
    endContainer: null,
    endOffset: 0,
    collapsed: false,
    isCollapsed: false,
    setStart(node, offset) { this.startContainer = node; this.startOffset = offset; },
    setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; },
    collapse() {},
    cloneRange() { return makeRange(this.startOffset, this.endOffset); },
    compareBoundaryPoints() { return 0; },
  });
  return { doc, root, makeRange };
}

function createHarness(notes, { onResolveOld = null } = {}) {
  const dom = createDom(PARAGRAPH);
  const toasts = [];
  const saves = [];
  const state = { currentBook: { id: 'bk_r021', notes }, readerComment: { open: false } };
  const view = {
    resolveCFI: async (cfi) => {
      if (cfi === OLD_CFI && typeof onResolveOld === 'function') onResolveOld(state);
      return { index: 0, anchor: () => dom.makeRange(10, 20) };
    },
    getCFI: () => SELECT_CFI,
  };
  const engine = { _view: view, getCurrentLocation: () => ({ index: 0, title: '第一章' }) };
  const controller = createReaderNotesController({
    state,
    saveBookNow: async (book) => { saves.push(book); },
    showToast: (message) => toasts.push(String(message)),
    getAdapter: () => engine,
    isPdfBook: () => false,
    cfiResolveTimeoutMs: 200,
  });
  const selection = {
    text: 'ABCDEFGHIJ',
    cfi: SELECT_CFI,
    range: dom.makeRange(10, 20),
    rect: { left: 10, top: 20 },
    pIdx: 0,
  };
  return { controller, state, selection, toasts, saves };
}

function oldNote(overrides = {}) {
  return {
    id: 'n_old',
    cfi: OLD_CFI,
    chapterIndex: 0,
    startOffset: 10,
    endOffset: 20,
    quote: 'ABCDEFGHIJ',
    color: 'yellow',
    styleType: 'marker',
    createdAt: 1,
    updatedAt: 100,
    ...overrides,
  };
}

async function runUpsert(harness) {
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  try {
    const result = await harness.controller.upsertHighlightOrNote({ selection: harness.selection });
    return { result, book: harness.state.currentBook };
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
}

test('桌面投影 book.notes===undefined：首次划线补空数组并调用持久化门面', async () => {
  const harness = createHarness(undefined);
  const { result, book } = await runUpsert(harness);

  assert.ok(result, '首次划线必须返回已保存笔记');
  assert.ok(Array.isArray(book.notes), '合并后 book.notes 必须是数组');
  assert.equal(book.notes.length, 1);
  assert.equal(harness.saves.length, 1, '成功划线必须落盘一次');
  assert.equal(harness.toasts.some((message) => message.includes('笔记已更新')), false);
});

test('窗口期他人新增不受影响条目：并集保留且本次划线仍成功', async () => {
  const other = { id: 'n_other', chapterIndex: 1, startOffset: 0, endOffset: 3, updatedAt: 200, isDeleted: false };
  const harness = createHarness([oldNote()], {
    onResolveOld: (state) => { state.currentBook.notes = [state.currentBook.notes[0], other]; },
  });
  const { result, book } = await runUpsert(harness);

  assert.ok(result);
  assert.equal(harness.saves.length, 1);
  assert.ok(book.notes.some((note) => note.id === 'n_other'), '窗口期新增的无关条目必须保留');
  assert.equal(book.notes.find((note) => note.id === 'n_old')?.isDeleted, true);
});

test('窗口期数组身份变化但条目未改：不得误报冲突', async () => {
  const harness = createHarness([oldNote()], {
    onResolveOld: (state) => { state.currentBook.notes = state.currentBook.notes.slice(); },
  });
  const { result } = await runUpsert(harness);

  assert.ok(result, '仅数组身份变化不应触发冲突');
  assert.equal(harness.saves.length, 1);
  assert.equal(harness.toasts.length, 0);
});

test('受影响 note id 在窗口期被改动：如实报冲突且不覆盖并发结果', async () => {
  const changed = oldNote({ updatedAt: 999, comment: '他人刚改过' });
  const harness = createHarness([oldNote()], {
    onResolveOld: (state) => { state.currentBook.notes = [changed]; },
  });
  const { result, book } = await runUpsert(harness);

  assert.equal(result, null);
  assert.equal(harness.saves.length, 0, '冲突时不得落盘');
  assert.ok(harness.toasts.some((message) => message.includes('笔记已更新，请重新执行划线')));
  assert.equal(book.notes.length, 1);
  assert.equal(book.notes[0].updatedAt, 999, '并发写入结果必须原样保留');
});

test('受影响条目原地更新时间戳：护栏保留 await 前的时间戳值', async () => {
  const old = oldNote();
  const harness = createHarness([old], {
    onResolveOld: () => { old.updatedAt = 999; },
  });
  const { result, book } = await runUpsert(harness);

  assert.equal(result, null);
  assert.equal(harness.saves.length, 0);
  assert.equal(book.notes[0], old);
  assert.match(harness.toasts[0], /笔记已更新/);
});

test('await 期间切换书籍：静默路径改为可观测提示', async () => {
  const harness = createHarness([oldNote()], {
    onResolveOld: (state) => { state.currentBook = { id: 'bk_other', notes: [] }; },
  });
  const { result } = await runUpsert(harness);

  assert.equal(result, null);
  assert.equal(harness.saves.length, 0);
  assert.ok(harness.toasts.some((message) => message.includes('已切换书籍')));
});
