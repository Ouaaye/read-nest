/**
 * @module desktop/tests/backup/backup-copy-chunk
 * @description 备份复制分块回归：跨块（>CHUNK_BYTES）源经 `copyFileVerified` 后，
 * 目标字节数与 sha256 必须与源完全一致；短写循环必须按文件位置续写；
 * 摘要不符时 `backup-copy-verify` 拦截语义不得回退。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { copyFileVerified } = require('../../src/main/backup/backup-copy.cjs');
const { CHUNK_BYTES } = require('../../src/main/vault/vault-fs.cjs');
const { VAULT_ERROR_CODES } = require('../../src/main/vault/vault-errors.cjs');

/** 合成源：CHUNK_BYTES + 17 字节（与真机复现同尺寸），字节值随位置变化，块被覆写时必然可检出。 */
const SOURCE_BYTES = CHUNK_BYTES + 17;

function makeSource() {
    const source = Buffer.alloc(SOURCE_BYTES);
    for (let index = 0; index < source.length; index += 1) source[index] = (index * 31 + 7) % 251;
    return source;
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function makeDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

test('跨块备份复制：目标字节数、逐字节内容与摘要必须与源完全一致', (t) => {
    const dir = makeDir(t, 'readnest-r015-backup-copy-');
    const sourcePath = path.join(dir, 'source.bin');
    const targetPath = path.join(dir, 'target.bin');
    const source = makeSource();
    fs.writeFileSync(sourcePath, source);

    const result = copyFileVerified({
        sourcePath,
        targetPath,
        expectedSha256: sha256(source),
        expectedBytes: source.length,
    });

    const target = fs.readFileSync(targetPath);
    assert.equal(result.bytes, source.length);
    assert.equal(result.sha256, sha256(source));
    assert.equal(target.length, source.length);
    assert.equal(sha256(target), sha256(source));
    assert.equal(target.equals(source), true);
    assert.equal(target[0], source[0]);
    assert.equal(target[CHUNK_BYTES], source[CHUNK_BYTES]);
});

test('短写循环：每次 writeSync 只落一部分时仍按文件位置连续追加', (t) => {
    const dir = makeDir(t, 'readnest-r015-backup-short-');
    const sourcePath = path.join(dir, 'source.bin');
    const targetPath = path.join(dir, 'target.bin');
    const source = makeSource();
    fs.writeFileSync(sourcePath, source);

    const MAX_WRITE = 4096;
    const facade = Object.create(fs);
    facade.writeSync = (handle, buffer, offset, length, position) => (
        fs.writeSync(handle, buffer, offset, Math.min(length, MAX_WRITE), position)
    );
    const result = copyFileVerified({
        fs: facade,
        sourcePath,
        targetPath,
        expectedSha256: sha256(source),
        expectedBytes: source.length,
    });

    const target = fs.readFileSync(targetPath);
    assert.equal(result.bytes, source.length);
    assert.equal(target.length, source.length);
    assert.equal(sha256(target), sha256(source));
    assert.equal(target.equals(source), true);
});

test('摘要不符：backup-copy-verify 仍须拦下，不得报成功', (t) => {
    const dir = makeDir(t, 'readnest-r015-backup-verify-');
    const sourcePath = path.join(dir, 'source.bin');
    const targetPath = path.join(dir, 'target.bin');
    const source = makeSource();
    fs.writeFileSync(sourcePath, source);

    assert.throws(
        () => copyFileVerified({
            sourcePath,
            targetPath,
            expectedSha256: 'f'.repeat(64),
            expectedBytes: source.length,
        }),
        (error) => error.code === VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED
            && error.detail?.stage === 'backup-copy-verify'
            && error.detail?.expectedSha256 === 'f'.repeat(64)
            && error.detail?.actualBytes === source.length,
    );
});

test('字节数不符：backup-copy-verify 仍须拦下，不得报成功', (t) => {
    const dir = makeDir(t, 'readnest-r015-backup-bytes-');
    const sourcePath = path.join(dir, 'source.bin');
    const targetPath = path.join(dir, 'target.bin');
    const source = makeSource();
    fs.writeFileSync(sourcePath, source);

    assert.throws(
        () => copyFileVerified({
            sourcePath,
            targetPath,
            expectedSha256: sha256(source),
            expectedBytes: source.length - 1,
        }),
        (error) => error.code === VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED
            && error.detail?.stage === 'backup-copy-verify'
            && error.detail?.expectedBytes === source.length - 1
            && error.detail?.actualSha256 === sha256(source),
    );
});
