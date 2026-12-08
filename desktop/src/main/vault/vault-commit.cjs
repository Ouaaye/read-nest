/**
 * @module desktop/main/vault/vault-commit
 * @description 金库唯一提交点：按技术方案 §2 的提交时序把一次事务落到磁盘，并区分「未提交」与「结果未知」。
 *
 * 输入：`commitTransaction({ root, stagingDir, operationId, previousPointer, nextPointer, objects, preStagedObjects, manifest })`。
 * 输出：`{ outcome: 'committed', revision, manifestSha256, operationId, flush, stagingCleanup }`、
 * `{ outcome: 'not-committed', code, stage, detail }` 或 `{ outcome: 'unknown', code, stage, detail }`。
 * 副作用：写暂存文件、发布不可变对象与清单、写 `recovery/previous.json`、原子替换 `vault.json`、回读确认。
 * 边界：绝不先删目标、绝不跨卷移动、绝不失败后退化为原地截断；替换之前失败只影响暂存或无引用对象，旧指针不变；
 * 替换之后回读失败一律记 `commit-outcome-unknown`，调用方必须停写，不得改报「旧版肯定未改」。
 *
 * 时序与 §2 的逐条对应见本文件 `commitTransaction` 内的步骤注释。
 */

'use strict';

const path = require('node:path');

const { VAULT_ERROR_CODES, createVaultError, isVaultError } = require('./vault-errors.cjs');
const { resolveVaultPaths, resolveInsideVault } = require('./vault-paths.cjs');
const { sha256Hex } = require('./vault-fs.cjs');
const { validatePointer } = require('./vault-schema.cjs');

/**
 * @param {Object} pointer 指针对象。
 * @returns {Buffer} 落盘字节（两空格缩进 + 末尾换行）。
 */
function serializePointer(pointer) {
    return Buffer.from(`${JSON.stringify(pointer, null, 2)}\n`, 'utf8');
}

/**
 * 创建提交引擎。
 * @param {{vaultFs: Object}} options 依赖；`vaultFs` 由 `createVaultFs()` 产出，可注入文件系统门面。
 * @returns {Readonly<{commitTransaction: Function}>} 提交引擎。
 */
function createVaultCommitter({ vaultFs }) {
    /**
     * 执行一次事务提交。
     * @param {{root: string, stagingDir: string, operationId: string, previousPointer: Object|null, nextPointer: Object, objects: Array<Object>, preStagedObjects: Array<Object>, manifest: Object}} transaction 事务参数。
     * @returns {Promise<Object>} 提交结果；`outcome` 区分已提交 / 未提交 / 结果未知。
     */
    async function commitTransaction({
        root,
        stagingDir,
        operationId,
        previousPointer,
        nextPointer,
        objects = [],
        preStagedObjects = [],
        manifest,
    }) {
        const paths = resolveVaultPaths(root);
        const flush = {};
        let pointerReplaced = false;
        let previousBackedUp = false;

        try {
            // 步骤 2–3：同卷独占暂存 → UTF-8 写入、校验大小/哈希、刷新文件句柄并关闭。
            const publishQueue = [];
            for (const object of objects) {
                const stagedPath = vaultFs.writeStagedFile({
                    stagingDir,
                    name: `object-${object.sha256}.json`,
                    data: object.data,
                    expectedSha256: object.sha256,
                    expectedBytes: object.bytes,
                });
                publishQueue.push({
                    stagedPath,
                    segments: object.segments,
                    sha256: object.sha256,
                    bytes: object.bytes,
                    code: VAULT_ERROR_CODES.OBJECT_PUBLISH_FAILED,
                });
            }
            for (const preStaged of preStagedObjects) {
                publishQueue.push({
                    stagedPath: preStaged.stagedPath,
                    segments: preStaged.segments,
                    sha256: preStaged.sha256,
                    bytes: preStaged.bytes,
                    code: VAULT_ERROR_CODES.OBJECT_PUBLISH_FAILED,
                });
            }

            // 步骤 4：先发布不可变对象（存在目标不覆盖内容，先重新校验）。
            for (const item of publishQueue) {
                const target = resolveInsideVault(root, item.segments);
                await vaultFs.publishImmutable({
                    stagedPath: item.stagedPath,
                    target,
                    expectedSha256: item.sha256,
                    expectedBytes: item.bytes,
                    code: item.code,
                });
            }

            // 步骤 5：再发布不可变清单。
            const manifestStaged = vaultFs.writeStagedFile({
                stagingDir,
                name: `manifest-${manifest.sha256}.json`,
                data: manifest.data,
                expectedSha256: manifest.sha256,
                expectedBytes: manifest.bytes,
            });
            const manifestTarget = resolveInsideVault(root, manifest.segments);
            await vaultFs.publishImmutable({
                stagedPath: manifestStaged,
                target: manifestTarget,
                expectedSha256: manifest.sha256,
                expectedBytes: manifest.bytes,
                code: VAULT_ERROR_CODES.MANIFEST_PUBLISH_FAILED,
            });

            flush.objectsJson = vaultFs.flushDirectory(paths.objectsJsonDir);
            flush.objectsSource = vaultFs.flushDirectory(paths.objectsSourceDir);
            flush.snapshots = vaultFs.flushDirectory(paths.snapshotsDir);

            // 步骤 6：保存旧活动指针到 recovery/previous.json（仅用于显式故障恢复）。
            if (previousPointer) {
                const previousData = serializePointer(previousPointer);
                vaultFs.ensureDir(paths.recoveryDir);
                await vaultFs.replaceFileAtomically({
                    target: paths.previousPointer,
                    tempName: `previous.json.${operationId}.tmp`,
                    data: previousData,
                    expectedSha256: sha256Hex(previousData),
                    expectedBytes: previousData.length,
                    code: VAULT_ERROR_CODES.POINTER_BACKUP_FAILED,
                });
                flush.recovery = vaultFs.flushDirectory(paths.recoveryDir);
                previousBackedUp = true;
            }

            // 步骤 7：同目录写并刷新新指针临时文件，使用 Windows 同卷替换语义原子替换 vault.json。
            const pointerData = serializePointer(nextPointer);
            const pointerSha256 = sha256Hex(pointerData);
            await vaultFs.replaceFileAtomically({
                target: paths.pointer,
                tempName: `vault.json.${operationId}.tmp`,
                data: pointerData,
                expectedSha256: pointerSha256,
                expectedBytes: pointerData.length,
                code: VAULT_ERROR_CODES.POINTER_REPLACE_FAILED,
            });
            pointerReplaced = true;
            flush.root = vaultFs.flushDirectory(root);

            // 步骤 8：回读确认。
            const readBack = vaultFs.readTextFile({
                target: paths.pointer,
                missingCode: VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN,
                unreadableCode: VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN,
            });
            if (sha256Hex(Buffer.from(readBack, 'utf8')) !== pointerSha256) {
                throw createVaultError(VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN, '指针回读摘要与提交内容不符。', {
                    stage: 'read-back',
                    expectedSha256: pointerSha256,
                });
            }
            let parsed;
            try {
                parsed = JSON.parse(readBack);
            } catch (error) {
                throw createVaultError(VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN, '指针回读内容无法解析。', {
                    stage: 'read-back',
                    reason: error?.message || String(error),
                });
            }
            const validated = validatePointer(parsed);
            if (!validated.ok) {
                throw createVaultError(VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN, '指针回读结构不合法。', {
                    stage: 'read-back',
                    reason: validated.reason,
                });
            }
            if (validated.value.revision !== nextPointer.revision
                || validated.value.manifestSha256 !== nextPointer.manifestSha256
                || validated.value.vaultId !== nextPointer.vaultId
                || validated.value.lastOperationId !== nextPointer.lastOperationId) {
                throw createVaultError(VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN, '指针回读字段与提交内容不一致。', {
                    stage: 'read-back',
                    expected: nextPointer,
                    actual: validated.value,
                });
            }

            // 步骤 9：对调用方返回已提交 revision（暂存清理失败不影响已提交事实，只记录）。
            const stagingCleanup = vaultFs.removeQuietly(stagingDir);
            return {
                outcome: 'committed',
                revision: nextPointer.revision,
                manifestSha256: nextPointer.manifestSha256,
                operationId,
                flush,
                stagingCleanup,
            };
        } catch (error) {
            const code = isVaultError(error) ? error.code : VAULT_ERROR_CODES.STAGING_FAILED;
            const detail = isVaultError(error) ? (error.detail || {}) : { reason: error?.message || String(error) };
            if (pointerReplaced) {
                return {
                    outcome: 'unknown',
                    code: VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN,
                    stage: 'read-back',
                    detail: { ...detail, operationId, attemptedRevision: nextPointer.revision },
                };
            }
            if (previousBackedUp) {
                // 旧指针已拷到 recovery，但新指针未替换成功：活动版本仍是旧的，可重试；记下这条线索便于核对，
                // 不把 `recovery/previous.json` 的存在误读成「已经提交过」。
                console.error(`[vault] 提交在替换指针前失败，recovery/previous.json 记录了候选旧指针：${operationId}`);
            }
            // 替换之前失败：旧指针未改。暂存与本次指针临时文件属无引用残留，清理并如实记账；
            // 已发布的不可变对象可能已无引用，按方案 §2 首版不做自动历史回收，保留给后续审计。
            const residue = vaultFs.cleanupResidue({
                stagingRoot: paths.stagingDir,
                pointerDir: root,
                pointerName: 'vault.json',
                recoveryDir: paths.recoveryDir,
                recoveryName: 'previous.json',
                // 只清本次操作的暂存：并发导入可能在队列外先建好自己的暂存目录。
                stagingNames: [path.basename(stagingDir)],
            });
            return {
                outcome: 'not-committed',
                code,
                stage: detail.stage || 'unknown',
                detail: { ...detail, operationId },
                residue,
            };
        }
    }

    return Object.freeze({ commitTransaction });
}

module.exports = {
    serializePointer,
    createVaultCommitter,
};
