/**
 * @module desktop/tests/vault-commit
 * @description 金库提交时序与故障注入：权限拒绝、磁盘写满、共享锁、发布冲突、指针回读故障与并发续读。
 *
 * 运行：`node --test desktop/tests/vault-commit.test.mjs`（真机轮执行；本轮不跑，Windows 替换语义需真机收证）。
 * 边界：全部使用临时目录与注入的文件系统门面，不写真实金库、不碰用户书库。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createVaultFs, sha256Hex } = require('../src/main/vault/vault-fs.cjs');
const { createVaultCommitter } = require('../src/main/vault/vault-commit.cjs');
const { resolveVaultPaths, manifestSegments, jsonObjectSegments } = require('../src/main/vault/vault-paths.cjs');
const { createVaultStore } = require('../src/main/vault/vault-store.cjs');
const { createSourceRegistry } = require('../src/main/source-registry.cjs');
const { createImportFlow } = require('../src/main/import/import-flow.cjs');

const NOW = () => '2026-12-09T01:00:00.000Z';

/**
 * @returns {string} 新建的临时目录。
 */
function makeTempRoot() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-vault-'));
}

/**
 * @param {string} root 金库根。
 * @param {string} operationId 操作 ID。
 * @returns {string} 暂存目录。
 */
function staging(root, operationId) {
    const paths = resolveVaultPaths(root);
    fs.mkdirSync(paths.stagingDir, { recursive: true });
    return fs.mkdtempSync(path.join(paths.stagingDir, operationId));
}

/**
 * @param {string} root 金库根。
 * @param {number} revision 目标 revision。
 * @returns {{manifest: Object, manifestData: Buffer, nextPointer: Object}} 事务物料。
 */
function buildTransaction(root, revision) {
    const manifest = {
        schemaVersion: 1,
        vaultId: 'vlt_test',
        revision,
        parentManifestSha256: revision === 1 ? null : sha256Hex(Buffer.from('parent')),
        operationId: `op_${revision}`,
        createdAt: NOW(),
        books: [],
        archives: [],
        logs: [],
        settings: null,
        dedupe: [],
        sources: [],
    };
    const manifestData = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return {
        manifest,
        manifestData,
        nextPointer: {
            schemaVersion: 1,
            vaultId: 'vlt_test',
            revision,
            manifestSha256: sha256Hex(manifestData),
            manifestBytes: manifestData.length,
            lastOperationId: `op_${revision}`,
            committedAt: NOW(),
        },
    };
}

test('正常事务：先对象后清单再指针，回读确认后返回已提交 revision', async () => {
    const root = makeTempRoot();
    const vaultFs = createVaultFs();
    const committer = createVaultCommitter({ vaultFs });
    const tx = buildTransaction(root, 1);
    const result = await committer.commitTransaction({
        root,
        stagingDir: staging(root, 'op_1'),
        operationId: 'op_1',
        previousPointer: null,
        nextPointer: tx.nextPointer,
        manifest: {
            segments: manifestSegments(tx.nextPointer.manifestSha256),
            data: tx.manifestData,
            sha256: tx.nextPointer.manifestSha256,
            bytes: tx.manifestData.length,
        },
    });
    assert.equal(result.outcome, 'committed');
    assert.equal(result.revision, 1);
    const pointer = JSON.parse(fs.readFileSync(path.join(root, 'vault.json'), 'utf8'));
    assert.equal(pointer.revision, 1);
    assert.equal(pointer.manifestSha256, tx.nextPointer.manifestSha256);
});

test('暂存写入失败：不替换指针，返回未提交并带稳定码', async () => {
    const root = makeTempRoot();
    const vaultFs = createVaultFs();
    const committer = createVaultCommitter({ vaultFs });
    const tx = buildTransaction(root, 1);
    const badObject = { sha256: 'e'.repeat(64), bytes: 3, data: Buffer.from('abc'), segments: jsonObjectSegments('e'.repeat(64)) };
    const result = await committer.commitTransaction({
        root,
        stagingDir: staging(root, 'op_bad'),
        operationId: 'op_bad',
        previousPointer: null,
        nextPointer: tx.nextPointer,
        objects: [{ ...badObject, sha256: 'f'.repeat(64) }],
        manifest: { segments: manifestSegments(tx.nextPointer.manifestSha256), data: tx.manifestData, sha256: tx.nextPointer.manifestSha256, bytes: tx.manifestData.length },
    });
    assert.equal(result.outcome, 'not-committed');
    assert.equal(fs.existsSync(path.join(root, 'vault.json')), false);
});

for (const fsCode of ['EACCES', 'EPERM', 'ENOSPC', 'EBUSY']) {
    test(`注入 ${fsCode}：未提交，保留旧指针原字节`, async (context) => {
        const root = makeTempRoot();
        context.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const { pointer: pointerPath } = resolveVaultPaths(root);
        const initial = buildTransaction(root, 1);
        const previousBytes = Buffer.from(`${JSON.stringify(initial.nextPointer, null, 2)}\n`, 'utf8');
        fs.writeFileSync(pointerPath, previousBytes);

        const tx = buildTransaction(root, 2);
        const stagingDir = staging(root, 'op_2');
        const sharedLock = fsCode === 'EBUSY';
        const injectedError = Object.assign(new Error(`injected ${fsCode}`), { code: fsCode });
        let injectedCalls = 0;
        let retryWaits = 0;
        const vaultFs = createVaultFs({
            fs: {
                ...fs,
                openSync(filePath, flags, ...args) {
                    if ((fsCode === 'EACCES' || fsCode === 'EPERM') && flags === 'wx' && path.dirname(filePath) === stagingDir) {
                        injectedCalls += 1;
                        throw injectedError;
                    }
                    return fs.openSync(filePath, flags, ...args);
                },
                writeSync(...args) {
                    if (fsCode === 'ENOSPC') {
                        injectedCalls += 1;
                        throw injectedError;
                    }
                    return fs.writeSync(...args);
                },
                renameSync(from, to) {
                    if (sharedLock && to === pointerPath) {
                        injectedCalls += 1;
                        throw injectedError;
                    }
                    return fs.renameSync(from, to);
                },
            },
            maxReplaceAttempts: 3,
            sleep: async () => { retryWaits += 1; },
        });
        const result = await createVaultCommitter({ vaultFs }).commitTransaction({
            root,
            stagingDir,
            operationId: 'op_2',
            previousPointer: initial.nextPointer,
            nextPointer: tx.nextPointer,
            manifest: { segments: manifestSegments(tx.nextPointer.manifestSha256), data: tx.manifestData, sha256: tx.nextPointer.manifestSha256, bytes: tx.manifestData.length },
        });

        assert.equal(result.outcome, 'not-committed');
        assert.equal(result.code, sharedLock ? 'pointer-replace-failed' : 'staging-failed');
        assert.equal(result.stage, sharedLock ? 'replace' : 'staging-write');
        assert.equal(result.detail.fsCode, fsCode);
        assert.equal(injectedCalls, sharedLock ? 3 : 1);
        assert.equal(retryWaits, sharedLock ? 2 : 0);
        assert.deepEqual(fs.readFileSync(pointerPath), previousBytes);
    });
}

test('对象已存在且内容不一致：报 object-conflict，不覆盖', async () => {
    const root = makeTempRoot();
    const vaultFs = createVaultFs();
    const committer = createVaultCommitter({ vaultFs });
    const tx = buildTransaction(root, 1);
    // 待写对象的大小与摘要必须自洽，否则会在暂存校验阶段先以 write-verify-failed 停下，走不到对象发布。
    const data = Buffer.from('abc');
    const sha = sha256Hex(data);
    const target = path.join(root, 'objects', 'json', `${sha}.json`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'different', 'utf8');
    const result = await committer.commitTransaction({
        root,
        stagingDir: staging(root, 'op_conflict'),
        operationId: 'op_conflict',
        previousPointer: null,
        nextPointer: tx.nextPointer,
        objects: [{ sha256: sha, bytes: data.length, data, segments: jsonObjectSegments(sha) }],
        manifest: { segments: manifestSegments(tx.nextPointer.manifestSha256), data: tx.manifestData, sha256: tx.nextPointer.manifestSha256, bytes: tx.manifestData.length },
    });
    assert.equal(result.outcome, 'not-committed');
    assert.equal(result.code, 'object-conflict');
    assert.equal(fs.readFileSync(target, 'utf8'), 'different');
});

test('指针替换后回读失败：返回 unknown，绝不报「旧版未改」', async () => {
    const root = makeTempRoot();
    const realFs = createVaultFs();
    const flaky = Object.freeze({
        ...realFs,
        readTextFile: ({ target }) => {
            if (target.endsWith('vault.json')) return '{tampered:true}';
            return realFs.readTextFile({ target, missingCode: 'missing', unreadableCode: 'unreadable' });
        },
    });
    const committer = createVaultCommitter({ vaultFs: flaky });
    const tx = buildTransaction(root, 1);
    const result = await committer.commitTransaction({
        root,
        stagingDir: staging(root, 'op_unknown'),
        operationId: 'op_unknown',
        previousPointer: null,
        nextPointer: tx.nextPointer,
        manifest: { segments: manifestSegments(tx.nextPointer.manifestSha256), data: tx.manifestData, sha256: tx.nextPointer.manifestSha256, bytes: tx.manifestData.length },
    });
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.code, 'commit-outcome-unknown');
});

test('初始化 → 导入 → 并发阅读命令 → 重开：同 revision 的进度写入仅第一条提交', async (t) => {
    const root = makeTempRoot();
    const appDataRoot = makeTempRoot();
    const sourcePath = path.join(makeTempRoot(), '潮汐,手记.txt');
    fs.writeFileSync(sourcePath, '第一章\n海面渐亮。', 'utf8');

    const store = createVaultStore({ now: NOW });
    const bound = store.bind({ root, appDataRoot });
    // 卷准入类拒绝（无卷查询权限的环境）属环境前置缺失，不是并发/revision-conflict 语义失败：跳过并留签名。
    if (!bound.ok && bound.code === 'layout-rejected-unsupported-volume') {
        t.diagnostic(`bind 被卷准入拒绝：code=${bound.code} message=${bound.message} detail=${JSON.stringify(bound.detail || null)}`);
        t.skip(`环境无卷准入查询能力（${bound.code}）`);
        return;
    }
    assert.equal(bound.ok, true);
    await store.runCommand({ type: 'init', operationId: 'op_0', expectedRevision: 0 });

    const registry = createSourceRegistry({ now: NOW });
    const registered = registry.register({ filePath: sourcePath });
    const flow = createImportFlow({ store, vaultFs: createVaultFs(), sourceRegistry: registry, now: NOW });
    const imported = await flow.startImport({
        sourceToken: registered.value.sourceToken,
        intent: 'open',
        parse: { title: '潮汐,手记', format: 'txt', chapters: [{ content: '第一章 海面渐亮。' }] },
    });
    assert.equal(imported.result, 'imported');
    const opened = await flow.reportOpenOutcome({ recordId: imported.recordId, versionId: imported.versionId, opened: true });
    assert.equal(opened.result, 'opened');

    const pinnedManifest = store.readManifest();
    const acceptedPosition = { cfi: 'epubcfi(/6/2)' };
    const firstSave = store.runCommand({
        type: 'saveProgress',
        operationId: 'op_progress',
        expectedRevision: pinnedManifest.revision,
        payload: { updates: [{ recordId: imported.recordId, versionId: imported.versionId, position: acceptedPosition }] },
    });
    const competingSave = store.runCommand({
        type: 'saveProgress',
        operationId: 'op_progress_competing',
        expectedRevision: pinnedManifest.revision,
        payload: { updates: [{ recordId: imported.recordId, versionId: imported.versionId, position: { cfi: 'epubcfi(/6/4)' } }] },
    });
    const [saved] = await Promise.all([
        firstSave,
        assert.rejects(competingSave, { code: 'revision-conflict' }),
    ]);
    assert.equal(saved.revision, pinnedManifest.revision + 1);
    assert.equal(store.currentRevision(), saved.revision);
    store.close();

    const reopened = createVaultStore({ now: NOW });
    const rebound = reopened.bind({ root, appDataRoot });
    assert.equal(rebound.ok, true);
    assert.equal(rebound.value.revision, saved.revision);
    assert.deepEqual(reopened.readRecord(imported.recordId).position, acceptedPosition);
    reopened.close();
});
