/**
 * @module desktop/tests/vault/vault-fs-chunk-copy
 * @description 金库分块复制回归：跨块（>CHUNK_BYTES）字节与摘要必须与源完全一致，
 * 短写循环必须按文件位置续写，发布后校验不符不得留下坏对象。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { CHUNK_BYTES, createVaultFs } = require('../../src/main/vault/vault-fs.cjs');
const { VAULT_ERROR_CODES } = require('../../src/main/vault/vault-errors.cjs');

/** 合成源：CHUNK_BYTES + 17 字节，字节值随位置变化，块被覆写时必然可检出。 */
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

// R052 契约随动
test('跨块复制：目标字节数、逐字节内容与摘要必须与源完全一致', async (t) => {
    const dir = makeDir(t, 'readnest-r015-copy-');
    const sourcePath = path.join(dir, 'source.bin');
    const stagedPath = path.join(dir, 'staged.bin');
    const source = makeSource();
    fs.writeFileSync(sourcePath, source);

    const vaultFs = createVaultFs();
    const result = await vaultFs.copySourceToStaging({
        sourcePath,
        stagedPath,
        expectedSha256: sha256(source),
    });

    const staged = fs.readFileSync(stagedPath);
    assert.equal(result.bytes, source.length);
    assert.equal(staged.length, source.length);
    assert.equal(sha256(staged), sha256(source));
    assert.equal(staged.equals(source), true);
    assert.equal(staged[0], source[0]);
    assert.equal(staged[CHUNK_BYTES], source[CHUNK_BYTES]);
});

// R052 契约随动
test('短写循环：每次句柄 write 只落一部分时仍按文件位置连续追加', async (t) => {
    const dir = makeDir(t, 'readnest-r015-short-');
    const sourcePath = path.join(dir, 'source.bin');
    const stagedPath = path.join(dir, 'staged.bin');
    const source = makeSource();
    fs.writeFileSync(sourcePath, source);

    const MAX_WRITE = 4096;
    const facade = {
        ...fs,
        promises: {
            async open(target, flags) {
                const handle = await fs.promises.open(target, flags);
                if (flags === 'wx') {
                    const write = handle.write.bind(handle);
                    handle.write = (buffer, offset, length, position) => (
                        write(buffer, offset, Math.min(length, MAX_WRITE), position)
                    );
                }
                return handle;
            },
        },
    };
    const vaultFs = createVaultFs({ fs: facade });
    const result = await vaultFs.copySourceToStaging({
        sourcePath,
        stagedPath,
        expectedSha256: sha256(source),
    });

    const staged = fs.readFileSync(stagedPath);
    assert.equal(result.bytes, source.length);
    assert.equal(staged.length, source.length);
    assert.equal(sha256(staged), sha256(source));
    assert.equal(staged.equals(source), true);
});

test('发布后校验不符：坏对象不得滞留在目标路径', async (t) => {
    const dir = makeDir(t, 'readnest-r015-publish-');
    const stagedPath = path.join(dir, 'staged.json');
    const target = path.join(dir, 'objects', 'source', 'abc.bin');
    const data = Buffer.from('{"ok":true}\n', 'utf8');
    fs.writeFileSync(stagedPath, data);

    const vaultFs = createVaultFs();
    await assert.rejects(
        vaultFs.publishImmutable({
            stagedPath,
            target,
            expectedSha256: 'f'.repeat(64),
            expectedBytes: data.length,
            code: VAULT_ERROR_CODES.OBJECT_PUBLISH_FAILED,
        }),
        (error) => error.code === VAULT_ERROR_CODES.WRITE_VERIFY_FAILED,
    );
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(stagedPath), false);
});
