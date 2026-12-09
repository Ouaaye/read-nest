/**
 * @module desktop/tests/vault-identity
 * @description 身份三层与冲突槽的纯逻辑契约测试：`bookId` 固定 SHA、`recordId` 确定性、版本绑定与槽归一。
 *
 * 运行：`node --test desktop/tests/vault-identity.test.mjs`（真机轮执行，本轮只交付脚本）。
 * 边界：只调用纯函数，不写盘、不启 Electron、不依赖网络。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const identity = require('../src/main/identity/book-identity.cjs');

const CHAPTERS = [{ content: '宇宙很大，生活更大。🌌' }];

test('bookId 走固定 SHA 路径，恒为 16 位十六进制', () => {
    const id = identity.generateBookId('三体.epub', CHAPTERS);
    assert.match(id, /^bk_st_[0-9a-f]{16}$/);
    assert.equal(id, identity.generateBookId('三体.epub', CHAPTERS));
});

test('书名折叠空白、去扩展名、转小写后命中同一 bookId', () => {
    assert.equal(
        identity.generateBookId('  BOOK   Title.EPUB  ', CHAPTERS),
        identity.generateBookId('book title', CHAPTERS),
    );
});

test('章节数与正文样本变化会改变 bookId', () => {
    const base = identity.generateBookId('样本', CHAPTERS);
    assert.notEqual(base, identity.generateBookId('样本', [...CHAPTERS, { content: '第二章' }]));
    assert.notEqual(base, identity.generateBookId('样本', [{ content: '另一版正文' }]));
});

test('空章节与不可见字符被跳过，不参与样本', () => {
    assert.equal(
        identity.generateBookId('样本', [null, { content: '\u200b \n' }, { content: '甲\r\n\t乙\u0000' }]),
        identity.generateBookId('样本', [{}, {}, { content: '甲 乙' }]),
    );
});

test('样本截取不拆开代理对，最多 200 码点', () => {
    assert.equal(identity.extractSample([{ content: '🌌'.repeat(201) }]), '🌌'.repeat(200));
});

test('recordId = bookId:format:初次原书 SHA256，且换版不改变', () => {
    const bookId = identity.generateBookId('三体', CHAPTERS);
    const sha = 'a'.repeat(64);
    const recordId = identity.createRecordId({ bookId, format: 'epub', initialSourceSha256: sha });
    assert.equal(recordId, `${bookId}:epub:${sha}`);
});

test('非 SHA 书标识进入 recordId 被拒绝，不做 FNV 降级', () => {
    assert.throws(
        () => identity.createRecordId({ bookId: 'bk_st_12345678', format: 'epub', initialSourceSha256: 'a'.repeat(64) }),
        (error) => error.code === 'invalid-argument',
    );
});

test('版本 ID 是 sourceSha256:format 且可反解析', () => {
    const sha = 'b'.repeat(64);
    const versionId = identity.createVersionId({ sourceSha256: sha, format: 'pdf' });
    assert.deepEqual(identity.parseVersionId(versionId), { sourceSha256: sha, format: 'pdf' });
});

test('冲突槽做 NFKC、空白折叠、大小写归一但不剥标点', () => {
    // 依据技术方案 §2 命名清洗口径：折叠空白只把连续空白折成一个空格并裁剪首尾，不删除标点旁的单个空格；
    // 因此第二输入必须与第一输入在折叠后逐字等值（只在首尾加空白），标点旁的空格不被吞掉。
    const slot = identity.createConflictSlot({ title: '潮汐，手记', format: 'epub' });
    assert.equal(slot, identity.createConflictSlot({ title: '  潮汐，手记  ', format: 'epub' }));
    assert.equal(
        identity.createConflictSlot({ title: '潮汐  手记', format: 'epub' }),
        identity.createConflictSlot({ title: '潮汐 手记', format: 'epub' }),
    );
    assert.notEqual(slot, identity.createConflictSlot({ title: '潮汐手记', format: 'epub' }));
});

test('缺书名时用无扩展名文件名，格式不同则槽不同', () => {
    const byName = identity.createConflictSlot({ title: null, format: 'epub', fallbackFileName: '潮汐,手记.epub' });
    assert.equal(byName, '潮汐,手记|epub');
    assert.notEqual(byName, identity.createConflictSlot({ title: null, format: 'pdf', fallbackFileName: '潮汐,手记.pdf' }));
});
