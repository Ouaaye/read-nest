/**
 * @module desktop/tests/backup/backup-matrix
 * @description 阶段 3 备份/恢复注入矩阵（静态交付，本轮不运行）：不同字节、同 SHA 异进度、同名异格式、
 * 损坏对象、缺文件、未知版本、重复路径、越界/重解析点、确认后 revision 变化、源包被换。
 *
 * 运行：`node --test desktop/tests/backup/backup-matrix.test.mjs`（真机轮执行）。
 * 边界：全部使用临时目录，封面用例走 `vault-store` 并注入卷准入，其余直接走 `vault-commit` 提交层；
 * 绝不写真实金库（`my-reading-data`）、用户书库或云同步目录。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const require = createRequire(import.meta.url);
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createVaultCommitter } = require('../../src/main/vault/vault-commit.cjs');
const { applyCommand, COMMAND_TYPES } = require('../../src/main/vault/vault-reducer.cjs');
const { coverSegments, manifestSegments } = require('../../src/main/vault/vault-paths.cjs');
const { createBackupFlow } = require('../../src/main/backup/backup-flow.cjs');
const { createRestoreFlow } = require('../../src/main/backup/restore-flow.cjs');
const { readBackupPackage } = require('../../src/main/backup/backup-package.cjs');
const { createCopyTools } = require('../../src/main/backup/backup-copy.cjs');
const { assertBackupDestination, backupDirectoryName } = require('../../src/main/backup/backup-paths.cjs');
const { assertClosureMatchesManifest, buildBackupHeader, finalizeBackupHeader, validateBackupManifest } = require('../../src/main/backup/backup-manifest.cjs');
const { createProgressCoalescer } = require('../../src/main/progress-coalescer.cjs');
const { createVaultId, createVaultStore } = require('../../src/main/vault/vault-store.cjs');

const NOW = () => '2026-12-09T01:00:00.000Z';
const DIGEST = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * @returns {string} 新临时目录。
 */
function makeTempRoot(prefix = 'readnest-backup-') {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 直接走 `vault-commit` 的伪造金库：只保留备份/恢复关心的接口（不触 Windows 卷查询）。
 * @param {string} vaultRoot 金库根。
 * @returns {Object} 金库门面。
 */
function createFixtureVault(vaultRoot) {
    const vaultFs = createVaultFs();
    const committer = createVaultCommitter({ vaultFs });
    const state = { vaultId: 'vlt_fixture', revision: 0, manifestSha256: null, manifest: null };
    let sequence = 0;
    const nextStaging = () => {
        sequence += 1;
        const dir = path.join(vaultRoot, 'staging', `op_auto${sequence}`);
        fs.mkdirSync(dir, { recursive: true });
        return dir;
    };
    async function runCommand(command) {
        const stagingDir = command.stagingDir || nextStaging();
        const applied = applyCommand(
            { vaultId: state.vaultId, revision: state.revision, manifestSha256: state.manifestSha256, manifest: state.manifest },
            { type: command.type, operationId: command.operationId, payload: command.payload || {} },
            { now: NOW },
        );
        const data = Buffer.from(`${JSON.stringify(applied.manifest, null, 2)}\n`, 'utf8');
        const sha = sha256Hex(data);
        const outcome = await committer.commitTransaction({
            root: vaultRoot,
            stagingDir,
            operationId: command.operationId,
            previousPointer: state.manifest
                ? { schemaVersion: 1, vaultId: state.vaultId, revision: state.revision, manifestSha256: state.manifestSha256, manifestBytes: 0, lastOperationId: 'op_prev', committedAt: NOW() }
                : null,
            nextPointer: { schemaVersion: 1, vaultId: state.vaultId, revision: applied.manifest.revision, manifestSha256: sha, manifestBytes: data.length, lastOperationId: command.operationId, committedAt: NOW() },
            objects: applied.objects,
            preStagedObjects: (command.preStagedSources || []).map((source) => ({
                stagedPath: source.stagedPath,
                segments: ['objects', 'source', `${source.sha256}.${source.format}`],
                sha256: source.sha256,
                bytes: source.bytes,
            })),
            manifest: { segments: manifestSegments(sha), data, sha256: sha, bytes: data.length },
        });
        if (outcome.outcome !== 'committed') {
            const failure = new Error(`commit ${outcome.code}`);
            failure.code = outcome.code;
            failure.notCommitted = true;
            throw failure;
        }
        state.revision = applied.manifest.revision;
        state.manifestSha256 = sha;
        state.manifest = applied.manifest;
        return { revision: state.revision, manifestSha256: sha, result: applied.result };
    }
    return {
        vaultFs,
        status: () => ({
            state: state.manifest ? 'ready' : 'uninitialized',
            vaultId: state.vaultId,
            revision: state.revision,
            manifestSha256: state.manifestSha256,
            readOnly: false,
            fault: null,
        }),
        readManifest: () => (state.manifest ? JSON.parse(JSON.stringify(state.manifest)) : null),
        currentRevision: () => state.revision,
        runCommand,
        createOperationStaging: (operationId) => {
            const dir = path.join(vaultRoot, 'staging', operationId);
            fs.mkdirSync(dir, { recursive: true });
            return dir;
        },
        vaultRoot: () => vaultRoot,
        close: () => 'released',
    };
}

/**
 * 造一份阅读副本与记录。
 * @param {string} vaultRoot 金库根。
 * @param {{body: string, title: string, slot: string, tag: string, recordId?: string}} options 参数。
 * @returns {{record: Object, stagedPath: string, stagingDir: string, sha: string}} 物料。
 */
function makeBook(vaultRoot, { body, title, slot, tag, recordId }) {
    const sha = DIGEST(body);
    const stagingDir = path.join(vaultRoot, 'staging', `op_src_${tag}`);
    fs.mkdirSync(stagingDir, { recursive: true });
    const stagedPath = path.join(stagingDir, `${sha}.txt`);
    fs.writeFileSync(stagedPath, body);
    const bookId = `bk_st_${sha.slice(0, 16)}`;
    return {
        sha,
        stagedPath,
        stagingDir,
        record: {
            recordId: recordId || `${bookId}:txt:${sha}`,
            bookId,
            title,
            author: '',
            format: 'txt',
            versionId: `${sha}:txt`,
            status: 'active',
            conflictSlot: slot,
            source: { sha256: sha, bytes: Buffer.byteLength(body), format: 'txt' },
            position: null,
            notes: [],
            createdAt: NOW(),
            updatedAt: NOW(),
        },
    };
}

/**
 * @param {Object} vault 金库门面。
 * @param {Object} book 物料。
 * @param {string} operationId 操作 ID。
 * @returns {Promise<Object>} 提交结果。
 */
function importBook(vault, book, operationId) {
    return vault.runCommand({
        type: COMMAND_TYPES.IMPORT_RECORD,
        operationId,
        expectedRevision: vault.currentRevision(),
        payload: { record: book.record },
        preStagedSources: [{ stagedPath: book.stagedPath, sha256: book.sha, bytes: book.record.source.bytes, format: 'txt' }],
        stagingDir: book.stagingDir,
    });
}

/**
 * 新建一个已初始化 revision 1 的伪造金库。
 * @returns {Promise<Object>} 金库门面。
 */
async function initializedVault() {
    const vaultRoot = makeTempRoot();
    const vault = createFixtureVault(vaultRoot);
    await vault.runCommand({ type: COMMAND_TYPES.INIT, operationId: 'op_init', expectedRevision: 0 });
    return vault;
}

/**
 * 在测试目录内创建可重开的真实 store，只注入卷准入判定。
 * @param {string} parent 测试专用根目录。
 * @param {string} name 金库目录名。
 * @returns {Object} 已绑定的金库。
 */
function openCoverTestVault(parent, name) {
    const root = path.join(parent, name);
    fs.mkdirSync(root, { recursive: true });
    const store = createVaultStore({
        now: NOW,
        inspectCandidate: (root) => ({ ok: true, root, state: fs.existsSync(path.join(root, 'vault.json')) ? 'ready' : 'empty' }),
    });
    const bound = store.bind({ root, appDataRoot: path.join(parent, 'app') });
    assert.equal(bound.ok, true, bound.message);
    return store;
}

/** @param {import('node:test').TestContext} t 测试上下文。 @returns {Promise<Object>} 带共享封面的完整备份。 */
async function makeCoverBackup(t) {
    const parent = makeTempRoot('readnest-cover-backup-');
    t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
    const store = openCoverTestVault(parent, 'source');
    const vaultFs = createVaultFs();
    const coverData = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
    const cover = { sha256: sha256Hex(coverData), bytes: coverData.length, mimeType: 'image/jpeg' };
    const segments = coverSegments(cover.sha256);
    try {
        await store.initialize();
        for (const title of ['First', 'Second']) {
            const book = makeBook(store.vaultRoot(), { body: `${title} body`, title, slot: `${title.toLowerCase()}|txt`, tag: title });
            const stagedCover = path.join(book.stagingDir, segments[2]);
            fs.writeFileSync(stagedCover, coverData);
            await store.runCommand({
                type: COMMAND_TYPES.IMPORT_RECORD,
                operationId: `op_import_${title.toLowerCase()}`,
                expectedRevision: store.currentRevision(),
                payload: { record: { ...book.record, coverObject: cover } },
                preStagedSources: [{ stagedPath: book.stagedPath, ...book.record.source }],
                preStagedCovers: [{ stagedPath: stagedCover, sha256: cover.sha256, bytes: cover.bytes }],
                stagingDir: book.stagingDir,
            });
        }
        const destinationRoot = path.join(parent, 'backups');
        fs.mkdirSync(destinationRoot);
        const { packageDir } = await createBackupFlow({ store, vaultFs, now: NOW }).createBackup({ destinationRoot });
        return { parent, packageDir, vaultFs, cover, segments };
    } finally {
        store.close();
    }
}

test('v2 封面往返：共用封面入包一次，全量覆盖与只补缺失均可从新库回读', async (t) => {
    const { parent, packageDir, vaultFs, cover, segments } = await makeCoverBackup(t);
    const pkg = readBackupPackage({ fs, packageDir, copy: createCopyTools() });
    assert.equal(pkg.header.backupVersion, 2);
    assert.deepEqual(pkg.header.entries.filter((entry) => entry.path.startsWith('objects/cover/')), [
        { path: segments.join('/'), sha256: cover.sha256, bytes: cover.bytes },
    ]);

    for (const mode of ['overwrite', 'merge-missing']) {
        const store = openCoverTestVault(parent, mode);
        try {
            await store.initialize();
            const flow = createRestoreFlow({ store, vaultFs, now: NOW });
            const preview = flow.previewRestore({ mode, packageDir });
            assert.deepEqual(preview.warnings, []);
            await flow.executeRestore({ planId: preview.planId });

            const books = store.readManifest().books;
            assert.equal(books.length, 2);
            assert.equal(sha256Hex(fs.readFileSync(path.join(store.vaultRoot(), ...segments))), cover.sha256);
            for (const { recordId, versionId, coverObject } of books) {
                assert.deepEqual(coverObject, cover);
                assert.equal(sha256Hex(store.readCover({ recordId, versionId }).bytes), cover.sha256);
            }
        } finally {
            store.close();
        }
    }
});

test('相同缺封面包：v2 拒绝，v1 告警恢复并在重开后保留封面引用', async (t) => {
    const { parent, packageDir, vaultFs, cover, segments } = await makeCoverBackup(t);
    const headerPath = path.join(packageDir, 'backup.json');
    const pkg = readBackupPackage({ fs, packageDir, copy: createCopyTools() });
    const header = pkg.header;
    const relativePath = segments.join('/');
    fs.rmSync(path.join(packageDir, ...segments));
    header.entries = header.entries.filter((entry) => entry.path !== relativePath);
    fs.writeFileSync(headerPath, JSON.stringify(finalizeBackupHeader(header)));

    const sourceEntry = header.entries.find((entry) => entry.path.startsWith('objects/source/'));
    const withoutSource = header.entries.filter((entry) => entry !== sourceEntry);
    const missingSource = assertClosureMatchesManifest(pkg.manifest, pkg.manifestSha256, withoutSource, 1);
    assert.deepEqual(missingSource.detail?.missing, [sourceEntry.path]);
    const extraPath = coverSegments('f'.repeat(64)).join('/');
    const withExtra = [...header.entries, { path: extraPath, bytes: cover.bytes, sha256: 'f'.repeat(64) }];
    const extraCover = assertClosureMatchesManifest(pkg.manifest, pkg.manifestSha256, withExtra, 1);
    assert.deepEqual(extraCover.detail?.extra, [extraPath]);

    const store = openCoverTestVault(parent, 'legacy-target');
    try {
        await store.initialize();
        const flow = createRestoreFlow({ store, vaultFs, now: NOW });
        const preview = () => flow.previewRestore({ mode: 'overwrite', packageDir });
        assert.throws(preview, (error) => error.code === 'backup-closure-incomplete' && error.detail.missing.includes(relativePath));
        fs.writeFileSync(headerPath, JSON.stringify(finalizeBackupHeader({ ...header, backupVersion: 1 })));
        const plan = preview();
        assert.match(plan.notes, /v1 备份缺少.*封面/);
        assert.equal(plan.warnings[0].code, 'backup-v1-missing-covers');
        assert.deepEqual(plan.warnings[0].paths, [relativePath]);
        const result = await flow.executeRestore({ planId: plan.planId });
        assert.deepEqual(result.warnings, plan.warnings);
        assert.equal(fs.existsSync(path.join(store.vaultRoot(), ...segments)), false);
    } finally {
        store.close();
    }

    const reopened = openCoverTestVault(parent, 'legacy-target');
    try {
        assert.equal(reopened.status().state, 'ready');
        const books = reopened.readManifest().books;
        assert.equal(books.length, 2);
        for (const { recordId, versionId, coverObject } of books) {
            assert.deepEqual(coverObject, cover);
            assert.throws(() => reopened.readCover({ recordId, versionId }), (error) => error.code === 'source-object-missing');
        }
    } finally {
        reopened.close();
    }
});

test('不同字节 / 删除原件：备份后从包恢复到空库，阅读副本与进度可读', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'version one body', title: 'Book One', slot: 'book one|txt', tag: 'v1' });
    await importBook(vault, book, 'op_import');
    await vault.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS,
        operationId: 'op_progress',
        expectedRevision: vault.currentRevision(),
        payload: { updates: [{ recordId: book.record.recordId, versionId: book.record.versionId, position: { cfi: 'p/1' } }] },
    });

    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    assert.equal(backup.files > 0, true);

    const target = await initializedVault();
    const restoreFlow = createRestoreFlow({ store: target, vaultFs: target.vaultFs, now: NOW });
    const preview = restoreFlow.previewRestore({ mode: 'overwrite', packageDir: backup.packageDir });
    const restored = await restoreFlow.executeRestore({ planId: preview.planId });
    const manifest = target.readManifest();
    assert.equal(manifest.books.length, 1);
    assert.equal(manifest.books[0].position.cfi, 'p/1');
    assert.equal(restored.revision, 2);
    assert.equal(fs.readFileSync(path.join(target.vaultRoot(), 'objects', 'source', `${book.sha}.txt`), 'utf8'), 'version one body');
});

test('同 SHA 异进度：备份固定旧进度，恢复后进度回到快照值而非较新值', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'same bytes', title: 'Same', slot: 'same|txt', tag: 's' });
    await importBook(vault, book, 'op_import');
    await vault.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS,
        operationId: 'op_p1',
        expectedRevision: vault.currentRevision(),
        payload: { updates: [{ recordId: book.record.recordId, versionId: book.record.versionId, position: { cfi: 'old' } }] },
    });
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    await vault.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS,
        operationId: 'op_p2',
        expectedRevision: vault.currentRevision(),
        payload: { updates: [{ recordId: book.record.recordId, versionId: book.record.versionId, position: { cfi: 'newer' } }] },
    });
    const restoreFlow = createRestoreFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const preview = restoreFlow.previewRestore({ mode: 'overwrite', packageDir: backup.packageDir });
    await restoreFlow.executeRestore({ planId: preview.planId });
    assert.equal(vault.readManifest().books[0].position.cfi, 'old');
    assert.equal(preview.skipped.length, 0);
});

test('同名异格式：互不命中可独立成记录，备份同时包含两本', async () => {
    const vault = await initializedVault();
    const txtBody = 'same title txt';
    const txt = makeBook(vault.vaultRoot(), { body: txtBody, title: 'Same', slot: 'same|txt', tag: 'txt' });
    await importBook(vault, txt, 'op_imp_txt');
    const pdfBody = '%PDF-1.4 same title';
    const pdfSha = DIGEST(pdfBody);
    const pdfStaging = path.join(vault.vaultRoot(), 'staging', 'op_src_pdf');
    fs.mkdirSync(pdfStaging, { recursive: true });
    const pdfPath = path.join(pdfStaging, `${pdfSha}.pdf`);
    fs.writeFileSync(pdfPath, pdfBody);
    const pdfRecord = {
        recordId: `bk_st_${pdfSha.slice(0, 16)}:pdf:${pdfSha}`,
        bookId: `bk_st_${pdfSha.slice(0, 16)}`,
        title: 'Same',
        author: '',
        format: 'pdf',
        versionId: `${pdfSha}:pdf`,
        status: 'active',
        conflictSlot: 'same|pdf',
        source: { sha256: pdfSha, bytes: Buffer.byteLength(pdfBody), format: 'pdf' },
        position: null,
        notes: [],
        createdAt: NOW(),
        updatedAt: NOW(),
    };
    await vault.runCommand({
        type: COMMAND_TYPES.IMPORT_RECORD,
        operationId: 'op_imp_pdf',
        expectedRevision: vault.currentRevision(),
        payload: { record: pdfRecord },
        preStagedSources: [{ stagedPath: pdfPath, sha256: pdfSha, bytes: pdfRecord.source.bytes, format: 'pdf' }],
        stagingDir: pdfStaging,
    });
    assert.equal(vault.readManifest().books.length, 2);

    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const pkg = readBackupPackage({ fs, packageDir: backup.packageDir, copy: createCopyTools() });
    assert.equal(pkg.manifest.books.length, 2);
    assert.equal(pkg.sourcesBySha.has(txt.sha), true);
    assert.equal(pkg.sourcesBySha.has(pdfSha), true);
});

test('损坏对象：包内一个闭包文件被改写后，读包以 backup-verify-failed 拒绝', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'corrupt me', title: 'Corrupt', slot: 'corrupt|txt', tag: 'c' });
    await importBook(vault, book, 'op_import');
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const header = JSON.parse(fs.readFileSync(path.join(backup.packageDir, 'backup.json'), 'utf8'));
    const entry = header.entries.find((item) => item.path.startsWith('snapshots/'));
    const target = path.join(backup.packageDir, ...entry.path.split('/'));
    fs.writeFileSync(target, `${fs.readFileSync(target, 'utf8')} `);
    assert.throws(
        () => readBackupPackage({ fs, packageDir: backup.packageDir, copy: createCopyTools() }),
        (error) => error.code === 'backup-verify-failed',
    );
});

test('缺文件：删掉闭包中一个文件后以闭包不完整拒绝', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'missing file', title: 'Missing', slot: 'missing|txt', tag: 'm' });
    await importBook(vault, book, 'op_import');
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const header = JSON.parse(fs.readFileSync(path.join(backup.packageDir, 'backup.json'), 'utf8'));
    const entry = header.entries.find((item) => item.path.startsWith('objects/source/'));
    fs.rmSync(path.join(backup.packageDir, ...entry.path.split('/')));
    assert.throws(
        () => readBackupPackage({ fs, packageDir: backup.packageDir, copy: createCopyTools() }),
        (error) => error.code === 'backup-closure-incomplete',
    );
});

test('未知版本：backupVersion 为 3 时以 backup-version-unsupported 拒绝', async () => {
    const vault = await initializedVault();
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const backupPath = path.join(backup.packageDir, 'backup.json');
    const header = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    fs.writeFileSync(backupPath, `${JSON.stringify({ ...header, backupVersion: 3 }, null, 2)}\n`);
    assert.throws(
        () => readBackupPackage({ fs, packageDir: backup.packageDir, copy: createCopyTools() }),
        (error) => error.code === 'backup-version-unsupported',
    );
    assert.equal(validateBackupManifest({ ...finalizeBackupHeader(header) }).ok, true);
});

test('重复路径：条目路径重复时以 backup-duplicate-entry 拒绝', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'dup path', title: 'Dup', slot: 'dup|txt', tag: 'd' });
    await importBook(vault, book, 'op_import');
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const backupPath = path.join(backup.packageDir, 'backup.json');
    const header = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    header.entries.push({ ...header.entries[0] });
    header.totals.files = header.entries.length;
    header.totals.bytes = header.entries.reduce((sum, entry) => sum + entry.bytes, 0);
    fs.writeFileSync(backupPath, `${JSON.stringify(header, null, 2)}\n`);
    assert.throws(
        () => readBackupPackage({ fs, packageDir: backup.packageDir, copy: createCopyTools() }),
        (error) => error.code === 'backup-duplicate-entry',
    );
});

test('越界/重解析点：金库内目的地、.. 绕回与目录联接绕回都拒绝', async () => {
    const vault = await initializedVault();
    const vaultRoot = vault.vaultRoot();
    assert.throws(
        () => assertBackupDestination({ fs, vaultRoot, destinationRoot: path.join(vaultRoot, 'inside') }),
        (error) => error.code === 'backup-destination-rejected',
    );
    const outside = makeTempRoot('readnest-outside-');
    assert.throws(
        () => assertBackupDestination({ fs, vaultRoot, destinationRoot: path.join(outside, '..', path.basename(vaultRoot), 'x') }),
        (error) => error.code === 'backup-destination-rejected',
    );
    assert.equal(backupDirectoryName(new Date('2026-12-09T01:02:03Z')), 'ReadNest-Backup-20261209-010203.rnbackup');
});

test('真实重解析点注入：目录联接指向金库作为备份目的地时以 backup-destination-rejected 拒绝', async () => {
    const vault = await initializedVault();
    const vaultRoot = vault.vaultRoot();
    const outside = makeTempRoot('readnest-reparse-');
    const linkedDestination = path.join(outside, 'vault-junction');
    fs.symlinkSync(vaultRoot, linkedDestination, process.platform === 'win32' ? 'junction' : 'dir');

    // 注入非空转：字面路径在临时目录（金库外），解析后却落回金库根。
    assert.ok(path.resolve(linkedDestination).startsWith(path.resolve(outside)));
    assert.equal(
        path.resolve(fs.realpathSync(linkedDestination)).toLowerCase(),
        path.resolve(fs.realpathSync(vaultRoot)).toLowerCase(),
    );

    assert.throws(
        () => assertBackupDestination({ fs, vaultRoot, destinationRoot: linkedDestination }),
        (error) => error.code === 'backup-destination-rejected',
    );

    // 联接下尚不存在的子路径同样拒绝：尾段不存在，只能靠解析后的真实路径判包含关系。
    assert.throws(
        () => assertBackupDestination({ fs, vaultRoot, destinationRoot: path.join(linkedDestination, 'nested-backup') }),
        (error) => error.code === 'backup-destination-rejected',
    );
});

test('确认后 revision 变化：预览与执行之间发生写入，执行以 backup-preview-stale 拒绝', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'revision drift', title: 'Drift', slot: 'drift|txt', tag: 'r' });
    await importBook(vault, book, 'op_import');
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const restoreFlow = createRestoreFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const preview = restoreFlow.previewRestore({ mode: 'overwrite', packageDir: backup.packageDir });
    await vault.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS,
        operationId: 'op_drift',
        expectedRevision: vault.currentRevision(),
        payload: { updates: [{ recordId: book.record.recordId, versionId: book.record.versionId, position: { cfi: 'drifted' } }] },
    });
    await assert.rejects(
        restoreFlow.executeRestore({ planId: preview.planId }),
        (error) => error.code === 'backup-preview-stale',
    );
    assert.equal(vault.readManifest().books[0].position.cfi, 'drifted');
});

test('源包被换：预览后改写 backup.json，执行以 backup-package-changed 拒绝', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'package swap', title: 'Swap', slot: 'swap|txt', tag: 'w' });
    await importBook(vault, book, 'op_import');
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const backup = await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const restoreFlow = createRestoreFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const preview = restoreFlow.previewRestore({ mode: 'overwrite', packageDir: backup.packageDir });
    const backupPath = path.join(backup.packageDir, 'backup.json');
    const header = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    fs.writeFileSync(backupPath, `${JSON.stringify({ ...header, createdAt: '2026-12-09T03:00:00.000Z' }, null, 2)}\n`);
    await assert.rejects(
        restoreFlow.executeRestore({ planId: preview.planId }),
        (error) => error.code === 'backup-package-changed',
    );
});

test('备份期间写入隔离：备份固定快照，新导入不进入本次包', async () => {
    const vault = await initializedVault();
    const first = makeBook(vault.vaultRoot(), { body: 'first body', title: 'First', slot: 'first|txt', tag: 'f' });
    await importBook(vault, first, 'op_imp_first');
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    const pending = backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const late = makeBook(vault.vaultRoot(), { body: 'late body', title: 'Late', slot: 'late|txt', tag: 'l' });
    await importBook(vault, late, 'op_imp_late');
    const backup = await pending;
    const pkg = readBackupPackage({ fs, packageDir: backup.packageDir, copy: createCopyTools() });
    assert.equal(pkg.manifest.books.length, 1);
    assert.equal(vault.readManifest().books.length, 2);
});

test('撤回：以新 revision 提交上一快照，不回拨计数', async () => {
    const vault = await initializedVault();
    const book = makeBook(vault.vaultRoot(), { body: 'rollback body', title: 'Rollback', slot: 'rollback|txt', tag: 'b' });
    await importBook(vault, book, 'op_import');
    const snapshot = vault.readManifest();
    const backupFlow = createBackupFlow({ store: vault, vaultFs: vault.vaultFs, now: NOW });
    await backupFlow.createBackup({ destinationRoot: makeTempRoot('readnest-dest-') });
    const before = vault.currentRevision();
    const rollback = await vault.runCommand({
        type: COMMAND_TYPES.RESTORE_SNAPSHOT,
        operationId: 'op_rollback',
        expectedRevision: vault.currentRevision(),
        payload: {
            mode: 'overwrite',
            manifest: { books: snapshot.books, archives: snapshot.archives, logs: snapshot.logs, settings: snapshot.settings, sources: snapshot.sources },
            objects: [], sources: [], skipped: [],
        },
    });
    assert.equal(rollback.revision, before + 1);
    assert.equal(vault.readManifest().books.length, 1);
});

test('进度合并器：恢复切换时 discardAll 让旧等待者收到明确失败', async () => {
    const coalescer = createProgressCoalescer({ commit: () => Promise.resolve({ revision: 1 }) });
    const pending = coalescer.submit({ recordId: 'r1', versionId: 'v1', position: { cfi: 'x' } });
    const failure = new Error('restored');
    failure.code = 'backup-preview-stale';
    assert.equal(coalescer.discardAll(failure), 1);
    await assert.rejects(pending, (error) => error.code === 'backup-preview-stale');
});

test('契约骨架：buildBackupHeader 产出 format/backupVersion/source/snapshot/entries/excluded', () => {
    const header = buildBackupHeader({
        manifest: {
            schemaVersion: 1,
            vaultId: createVaultId(),
            revision: 3,
            parentManifestSha256: null,
            operationId: 'op_contract',
            createdAt: NOW(),
            books: [], archives: [], logs: [], settings: null, dedupe: [], sources: [],
        },
        manifestData: Buffer.from('{"schemaVersion":1}\n'),
        sourceVaultId: 'vlt_contract',
        sourceRevision: 3,
        createdAt: NOW(),
    });
    const finalized = finalizeBackupHeader(header);
    assert.equal(finalized.format, 'readnest-backup');
    assert.equal(finalized.backupVersion, 2);
    assert.equal(finalized.source.vaultId, 'vlt_contract');
    assert.equal(finalized.source.revision, 3);
    assert.equal(finalized.excluded.machineReceipts, 0);
    assert.equal(validateBackupManifest(finalized).ok, true);
    assert.equal(sha256Hex(Buffer.from('x')), DIGEST('x'));
});
