/**
 * @module desktop/tests/vault/vault-bookshelf-open
 * @description 桌面书架条目打开链回归：投影条目缺 file 时，按记录键与版本 ID 从金库取回原书字节，
 * 补齐阅读引擎消费面所需的 file/fileName；缺记录身份必须拒绝，读取失败不得伪装成占位。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hydrateVaultBook } from '../../src/renderer/vault-bookshelf.mjs';

const SOURCE = Buffer.from('第一章\n潮声。\n', 'utf8');
const ok = (value) => ({ ok: true, value });

function makeVault(requests) {
    return {
        readSource: async (request) => {
            requests.push(request);
            const { offset, length } = request;
            const bytes = SOURCE.subarray(offset, offset + length);
            return ok({
                offset,
                length: bytes.length,
                totalBytes: SOURCE.length,
                sha256: 'a'.repeat(64),
                format: 'txt',
                base64: bytes.toString('base64'),
            });
        },
    };
}

test('投影条目按记录取回原书字节，补齐 file 与 fileName', async () => {
    const requests = [];
    const book = { recordId: 'rec_test', versionId: 'a'.repeat(64) + ':txt', title: '潮声', format: 'txt' };
    const hydrated = await hydrateVaultBook(makeVault(requests), book);

    assert.equal(hydrated, book);
    assert.equal(hydrated.file instanceof File, true);
    assert.equal(hydrated.fileName, '潮声.txt');
    assert.equal(await hydrated.file.text(), SOURCE.toString('utf8'));
    assert.deepEqual(requests, [
        { recordId: 'rec_test', versionId: `${'a'.repeat(64)}:txt`, offset: 0, length: 1 },
        { recordId: 'rec_test', versionId: `${'a'.repeat(64)}:txt`, offset: 1, length: SOURCE.length - 1 },
    ]);
});

test('已带 file 的条目原样返回，不触发任何读源', async () => {
    const requests = [];
    const file = new File([SOURCE], '已有.txt');
    const book = { recordId: 'rec_test', versionId: 'ver:txt', file };
    assert.equal(await hydrateVaultBook(makeVault(requests), book), book);
    assert.deepEqual(requests, []);
});

test('缺记录键或版本 ID 时拒绝打开', async () => {
    const vault = makeVault([]);
    await assert.rejects(hydrateVaultBook(vault, { title: '无身份' }), /记录键或版本 ID/);
    await assert.rejects(hydrateVaultBook(vault, { recordId: 'rec_test' }), /记录键或版本 ID/);
});

test('读源失败照实抛出，不返回可打开条目', async () => {
    const vault = { readSource: async () => ({ ok: false, code: 'source-object-missing', message: '阅读副本缺失。' }) };
    await assert.rejects(
        hydrateVaultBook(vault, { recordId: 'rec_test', versionId: 'ver:txt', title: '潮声' }),
        /阅读副本缺失/,
    );
});

test('阅读入口在桌面桥存在时先补齐再打开，非桌面仍走占位提示', () => {
    const source = readFileSync(new URL('../../../js/ui/reader-actions.js', import.meta.url), 'utf8');
    const openBook = source.slice(source.indexOf('async function openBook('));
    const hydrateAt = openBook.indexOf('await hydrateDesktopBook(book)');
    const toastAt = openBook.indexOf('该书为同步占位');
    assert.ok(hydrateAt > 0, 'openBook 必须在占位提示前尝试桌面补齐');
    assert.ok(hydrateAt < toastAt, '桌面补齐失败前不得先提示占位');
    assert.ok(source.includes("await import('/vault-bookshelf.mjs')"), '桌面补齐必须复用渲染侧金库书架模块');
    assert.ok(source.includes('typeof vault.readSource !== \'function\''), '无桥环境必须退回占位提示');
});
