/** R027 封面闭包回归：纯清单与内存文件系统门面，无落盘。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyClosedPath, collectClosure, verifyManifestClosure } = require('../../src/main/vault/vault-closure.cjs');

const source = { sha256: 'a'.repeat(64), bytes: 12, format: 'txt' };
const cover = { sha256: 'b'.repeat(64), bytes: 23, mimeType: 'image/jpeg' };
const coverPath = `objects/cover/${cover.sha256}.jpg`;

/** @param {Object[]} books 书账。 @returns {Object} 最小闭包输入。 */
function manifestWith(books) {
    return { books, sources: [source], archives: [], logs: [], settings: null, dedupe: [] };
}

test('封面条目的路径、摘要和长度来自书账，共用对象只收一次', () => {
    const books = [
        { recordId: 'first', source, coverObject: cover },
        { recordId: 'second', source, coverObject: { ...cover } },
        { recordId: 'without-cover', source },
    ];
    for (const selected of [books.slice(0, 1), books]) {
        const closure = collectClosure(manifestWith(selected));
        assert.deepEqual(closure.issues, []);
        assert.deepEqual(closure.entries.filter(({ kind }) => kind === 'cover'), [{
            kind: 'cover', segments: coverPath.split('/'), sha256: cover.sha256, bytes: cover.bytes, format: undefined,
        }]);
    }
    assert.equal(collectClosure(manifestWith(books.slice(-1))).entries.some(({ kind }) => kind === 'cover'), false);
});

test('封面路径白名单只接受规范的三段 .jpg 路径', () => {
    assert.deepEqual(classifyClosedPath(coverPath), { ok: true, kind: 'cover', segments: coverPath.split('/') });
    for (const invalid of [
        coverPath.replace('.jpg', '.png'), `objects/${cover.sha256}.jpg`, `objects/cover/x/${cover.sha256}.jpg`,
        `/${coverPath}`, `C:/${coverPath}`, coverPath.replace(cover.sha256, cover.sha256.toUpperCase()),
    ]) {
        assert.equal(classifyClosedPath(invalid).ok, false, invalid);
    }
});

test('完整核验报告缺封面，只核阅读副本时不探测封面', () => {
    const root = path.resolve('fixture-vault');
    const sourcePath = path.join(root, 'objects', 'source', `${source.sha256}.txt`);
    const checked = [];
    const options = {
        root,
        manifest: manifestWith([
            { recordId: 'first', source, coverObject: cover },
            { recordId: 'second', source, coverObject: cover },
        ]),
        fs: {
            realpathSync: (target) => target,
            lstatSync() {
                throw Object.assign(new Error('absent'), { code: 'ENOENT' });
            },
        },
        vaultFs: {
            pathExists(target) {
                checked.push(target);
                return target === sourcePath;
            },
            hashFile(target) {
                assert.equal(target, sourcePath);
                return source;
            },
        },
    };
    assert.throws(() => verifyManifestClosure(options), (error) =>
        error.code === 'reference-broken' && error.detail.kind === 'cover' && error.detail.sha256 === cover.sha256);
    assert.deepEqual(checked, [sourcePath, path.join(root, ...coverPath.split('/'))]);
    checked.length = 0;
    verifyManifestClosure({ ...options, kinds: ['source'] });
    assert.deepEqual(checked, [sourcePath]);
});
