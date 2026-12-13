/**
 * @module desktop/main/backup/restore-flow
 * @description 技术方案 §4 的恢复：只写当前绑定金库，预检 → 预览 → 二次核验 → 以新提交纪元整份切换。
 *
 * 输入：`createRestoreFlow({ store, vaultFs, coalescer, importFlow, fs, now })`；
 * `previewRestore({ mode, packageDir })`、`executeRestore({ planId })`。
 * 输出：预览摘要（保留/跳过/将消失清单）与已提交结果；失败抛稳定码错误。
 * 副作用：读取备份包；把包内对象、阅读副本与封面复制进金库暂存；经 `vault-store` 串行队列提交一次 `restoreSnapshot`。
 * 边界：**绝不回拨 revision**——恢复清单由 `vault-reducer` 在当前 revision 上加一、parent 指向当前清单；
 * 旧写会话因 revision 变化自然失效，合并中的进度与待确认导入在切换前显式作废；
 * 提交前失败继续使用原快照（对象与清单都不替换）；包在预览后被换、当前 revision 变化都拒绝并要求重算；
 * 坏包不强制恢复；活动指针已损坏的故障态不走恢复入口，交人工核对。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { jsonObjectSegments } = require('../vault/vault-paths.cjs');
const { COMMAND_TYPES } = require('../vault/vault-reducer.cjs');
const { sha256Hex } = require('../vault/vault-fs.cjs');
const { collectClosure, toPosixPath } = require('../vault/vault-closure.cjs');
const { readBackupPackage, BACKUP_FILE_NAME } = require('./backup-package.cjs');
const { createCopyTools } = require('./backup-copy.cjs');

/** 恢复模式：全量覆盖 / 保留现有只补缺失。 */
const RESTORE_MODES = Object.freeze(['overwrite', 'merge-missing']);

/** 预览计划表上限；超出淘汰最旧一条。 */
const MAX_PLANS = 8;

/**
 * @returns {string} 计划 ID。
 */
function createPlanId() {
    return `rst_${randomBytes(12).toString('hex')}`;
}

/**
 * @param {Object} a 列表 A。
 * @param {Object} b 列表 B。
 * @returns {Object} 深拷贝。
 */
function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

/**
 * 按 recordId 去重（保留首次出现），冲突槽重复时保留首个并记录。
 * @param {Array<Object>} books 记录。
 * @returns {{books: Array<Object>, duplicates: string[]}} 去重结果。
 */
function dedupeBooks(books) {
    const seenIds = new Set();
    const seenSlots = new Set();
    const output = [];
    const duplicates = [];
    for (const record of books) {
        if (seenIds.has(record.recordId) || seenSlots.has(record.conflictSlot)) {
            duplicates.push(record.recordId);
            continue;
        }
        seenIds.add(record.recordId);
        seenSlots.add(record.conflictSlot);
        output.push(record);
    }
    return { books: output, duplicates };
}

/**
 * 创建恢复流程。
 * @param {{store: Object, vaultFs: Object, coalescer?: Object, importFlow?: Object, fs?: Object, now?: Function, copyTools?: Object}} options 依赖。
 * @returns {Readonly<Object>} 流程实例。
 */
function createRestoreFlow({
    store,
    vaultFs,
    coalescer = null,
    importFlow = null,
    fs = nodeFs,
    now = () => new Date().toISOString(),
    copyTools = createCopyTools(fs),
}) {
    const plans = new Map();

    /**
     * @returns {string} 金库根；未绑定时抛错。
     */
    function requireRoot() {
        const root = store.vaultRoot();
        if (!root) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '尚未绑定金库，无法恢复。');
        return root;
    }

    /**
     * 拒绝在只读故障态下走恢复入口（损坏指针必须先人工核对，不做盲写）。
     * @param {Object} status 状态摘要。
     * @returns {void}
     */
    function assertWritable(status) {
        if (status.state === 'unbound' || status.state === 'uninitialized') {
            throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '金库尚未就绪，无法恢复。', { state: status.state });
        }
        if (status.state === 'fault' || status.readOnly) {
            throw createVaultError(
                VAULT_ERROR_CODES.BACKUP_FAULT_STATE,
                '活动指针或引用已损坏，恢复入口停用；请保留证据后人工核对，再从已验证备份到单独空目录检视，不盲写原目录。',
                { fault: status.fault },
            );
        }
    }

    /**
     * 「保留现有，只补缺失」的冲突判定：记录键 / 版本 SHA / 同名同格式槽，任一命中即跳过该条。
     * @param {Object} backupManifest 备份清单。
     * @param {Object} currentManifest 当前清单。
     * @returns {{included: Array<Object>, skipped: Array<Object>, includedVersions: Set<string>}} 分类结果。
     */
    function classifyMerge(backupManifest, currentManifest) {
        const currentRecordIds = new Set(currentManifest.books.map((record) => record.recordId));
        const currentSlots = new Set(currentManifest.books.map((record) => record.conflictSlot));
        const knownVersions = new Set();
        for (const record of currentManifest.books) {
            knownVersions.add(record.versionId);
            knownVersions.add(record.source.sha256);
        }
        for (const entry of currentManifest.archives) knownVersions.add(entry.versionId);

        const included = [];
        const skipped = [];
        for (const record of backupManifest.books) {
            const reasons = [];
            if (currentRecordIds.has(record.recordId)) reasons.push('record-id-exists');
            if (currentSlots.has(record.conflictSlot)) reasons.push('slot-exists');
            if (knownVersions.has(record.versionId) || knownVersions.has(record.source.sha256)) reasons.push('version-exists');
            if (reasons.length > 0) {
                skipped.push({ recordId: record.recordId, title: record.title, reasons });
                continue;
            }
            included.push(record);
            currentRecordIds.add(record.recordId);
            currentSlots.add(record.conflictSlot);
            knownVersions.add(record.versionId);
            knownVersions.add(record.source.sha256);
        }
        return { included, skipped, includedVersions: new Set(included.map((record) => record.versionId)) };
    }

    /**
     * 过滤日志段：只保留列入恢复范围的版本，去掉不属于任何活动/归档版本的条目。
     * @param {Object} segment 原日志段。
     * @param {Set<string>} versions 允许保留的版本 ID。
     * @returns {{kept: Array<Object>, changed: boolean}} 结果。
     */
    function filterLogSegment(segment, versions) {
        const kept = segment.entries.filter((entry) => versions.has(entry.versionId));
        return { kept, changed: kept.length !== segment.entries.length };
    }

    /**
     * 为投影清单准备待发布对象与待复制副本。
     * @param {{mode: string, pkg: Object, currentManifest: Object, included: Array<Object>, includedVersions: Set<string>}} options 输入。
     * @returns {{projected: Object, objectsToPublish: Array<Object>, sourcesToPublish: Array<Object>, filesToStage: Array<Object>}} 计划物料。
     */
    function buildPlanMaterial({ mode, pkg, currentManifest, included, includedVersions }) {
        const backupManifest = pkg.manifest;
        const objectsToPublish = [];
        const pushed = new Set();
        const sourcesToPublish = [];
        const sourceKeys = new Set();

        /**
         * @param {string} sha 摘要。
         * @returns {void}
         */
        function pushObject(sha) {
            if (pushed.has(sha)) return;
            const data = pkg.objectData.get(sha);
            if (!data) {
                throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '备份缺少清单引用的 JSON 对象。', { sha256: sha });
            }
            pushed.add(sha);
            objectsToPublish.push({ sha256: sha, bytes: data.length, segments: jsonObjectSegments(sha), data });
        }

        /**
         * @param {{sha256: string, bytes: number, format: string}} ref 阅读副本引用。
         * @returns {void}
         */
        function pushSource(ref) {
            const key = `${ref.sha256}:${ref.format}`;
            if (sourceKeys.has(key)) return;
            sourceKeys.add(key);
            sourcesToPublish.push({ sha256: ref.sha256, bytes: ref.bytes, format: ref.format });
        }

        /**
         * @returns {Array<Object>} 待复制副本及其包内路径。
         */
        function filesToStage() {
            return sourcesToPublish.map((ref) => {
                const located = pkg.sourcesBySha.get(ref.sha256);
                if (!located || located.format !== ref.format) {
                    throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '备份包内缺少阅读副本。', {
                        sha256: ref.sha256,
                        format: ref.format,
                    });
                }
                return { sha256: ref.sha256, bytes: ref.bytes, format: ref.format, packagePath: located.packagePath };
            });
        }

        if (mode === 'overwrite') {
            for (const ref of backupManifest.logs) pushObject(ref.sha256);
            if (backupManifest.settings) pushObject(backupManifest.settings.sha256);
            for (const entry of backupManifest.archives) pushObject(entry.record.sha256);
            for (const ref of backupManifest.sources) pushSource(ref);
            return {
                projected: {
                    books: clone(backupManifest.books),
                    archives: clone(backupManifest.archives),
                    logs: clone(backupManifest.logs),
                    settings: backupManifest.settings === null ? null : { ...backupManifest.settings },
                    sources: clone(backupManifest.sources),
                },
                objectsToPublish,
                sourcesToPublish,
                filesToStage: filesToStage(),
            };
        }

        // merge-missing：现有整条与设置不动；只补无冲突书及其内嵌笔记、归档、日志段与副本。
        for (const record of included) pushSource(record.source);

        const projectedArchives = clone(currentManifest.archives);
        const existingArchiveVersions = new Set(projectedArchives.map((entry) => entry.versionId));
        for (const entry of backupManifest.archives) {
            const owner = included.find((record) => record.recordId === entry.recordId);
            if (!owner) continue;
            if (existingArchiveVersions.has(entry.versionId)) continue;
            pushObject(entry.record.sha256);
            const archived = pkg.objects.get(entry.record.sha256);
            if (archived && archived.record && archived.record.source) pushSource(archived.record.source);
            projectedArchives.push(clone(entry));
            existingArchiveVersions.add(entry.versionId);
        }

        const allowedVersions = new Set(includedVersions);
        for (const entry of projectedArchives) allowedVersions.add(entry.versionId);

        const projectedLogs = clone(currentManifest.logs);
        for (const ref of backupManifest.logs) {
            const segment = pkg.objects.get(ref.sha256);
            if (!segment || !Array.isArray(segment.entries)) {
                throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '备份日志段不可读。', { sha256: ref.sha256 });
            }
            const filtered = filterLogSegment(segment, allowedVersions);
            if (filtered.kept.length === 0) continue;
            if (!filtered.changed) {
                pushObject(ref.sha256);
                projectedLogs.push({ sha256: ref.sha256, bytes: ref.bytes });
                continue;
            }
            const data = Buffer.from(JSON.stringify({
                schemaVersion: segment.schemaVersion,
                kind: 'reading-log-segment',
                createdAt: segment.createdAt,
                entries: filtered.kept,
            }), 'utf8');
            const sha = sha256Hex(data);
            if (!pushed.has(sha)) {
                pushed.add(sha);
                objectsToPublish.push({ sha256: sha, bytes: data.length, segments: jsonObjectSegments(sha), data });
            }
            projectedLogs.push({ sha256: sha, bytes: data.length });
        }

        const projectedSources = clone(currentManifest.sources);
        for (const ref of sourcesToPublish) {
            if (!projectedSources.some((existing) => existing.sha256 === ref.sha256 && existing.format === ref.format)) {
                projectedSources.push({ sha256: ref.sha256, bytes: ref.bytes, format: ref.format });
            }
        }

        return {
            projected: {
                books: [...clone(currentManifest.books), ...clone(included)],
                archives: projectedArchives,
                logs: projectedLogs,
                settings: currentManifest.settings === null ? null : { ...currentManifest.settings },
                sources: projectedSources,
            },
            objectsToPublish,
            sourcesToPublish,
            filesToStage: filesToStage(),
        };
    }

    /**
     * 提交前闭包预演：投影清单引用的每一份文件都必须已在金库，或即将由本计划发布/复制。
     * @param {{root: string, material: Object, pkg: Object}} options 参数。
     * @returns {{coversToStage: Array<Object>, warnings: Array<Object>}} 封面暂存物料与 v1 缺封面告警。
     * @throws {Error} 投影闭包缺口或自身不自洽时抛 `backup-closure-incomplete`。
     */
    function assertProjectedClosure({ root, material, pkg }) {
        const { projected, objectsToPublish, filesToStage } = material;
        const availableJson = new Set(objectsToPublish.map((object) => object.sha256));
        const availableSources = new Set(filesToStage.map((ref) => `${ref.sha256}:${ref.format}`));
        const legacyMissing = new Set(pkg.missingLegacyCovers);
        const missing = [];
        const coversToStage = [];
        const projection = { ...projected, dedupe: [] };
        const closure = collectClosure(projection, {});
        if (closure.issues.length > 0) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '投影清单引用不自洽。', { issues: closure.issues });
        }
        for (const entry of closure.entries) {
            if (entry.kind === 'json' && availableJson.has(entry.sha256)) continue;
            if (entry.kind === 'source' && availableSources.has(`${entry.sha256}:${entry.format}`)) continue;
            if (entry.kind === 'cover' && pkg.coversBySha.has(entry.sha256)) {
                coversToStage.push({
                    sha256: entry.sha256,
                    bytes: entry.bytes,
                    fileName: entry.segments[2],
                    packagePath: pkg.coversBySha.get(entry.sha256),
                });
                continue;
            }
            if (vaultFs.pathExists(path.join(root, ...entry.segments))) continue;
            const relativePath = toPosixPath(entry.segments);
            if (entry.kind === 'cover' && legacyMissing.has(relativePath)) {
                missing.push(relativePath);
                continue;
            }
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '投影清单引用的文件既不在金库也不在备份包内。', {
                kind: entry.kind,
                sha256: entry.sha256,
            });
        }
        const warnings = missing.length === 0 ? [] : [{
            code: 'backup-v1-missing-covers',
            message: `此 v1 备份缺少 ${missing.length} 个封面对象，受影响书籍恢复后将按无封面显示。`,
            paths: missing,
        }];
        return { coversToStage, warnings };
    }

    /**
     * 预览恢复：读包、分类、生成计划，不写任何金库字节。
     * @param {{mode: string, packageDir: string}} options 参数。
     * @returns {Object} 预览摘要与计划 ID。
     * @throws {Error} 包损坏、模式非法、投影闭包不完整时抛稳定码错误。
     */
    function previewRestore({ mode, packageDir }) {
        if (!RESTORE_MODES.includes(mode)) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_MODE_INVALID, '恢复模式必须是 overwrite 或 merge-missing。', { mode });
        }
        const root = requireRoot();
        const status = store.status();
        assertWritable(status);
        const pkg = readBackupPackage({ fs, packageDir, copy: copyTools });
        const currentManifest = store.readManifest();
        if (!currentManifest) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '没有可切换的当前清单。');

        const classification = mode === 'merge-missing'
            ? classifyMerge(pkg.manifest, currentManifest)
            : { included: pkg.manifest.books, skipped: [], includedVersions: new Set(pkg.manifest.books.map((record) => record.versionId)) };

        const material = buildPlanMaterial({
            mode,
            pkg,
            currentManifest,
            included: classification.included,
            includedVersions: classification.includedVersions,
        });
        const { coversToStage, warnings } = assertProjectedClosure({ root, material, pkg });

        const projected = dedupeBooks(material.projected.books);
        if (projected.duplicates.length > 0) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '恢复后清单出现重复记录或冲突槽。', {
                duplicates: projected.duplicates,
            });
        }
        material.projected.books = projected.books;

        const projectedRecordIds = new Set(material.projected.books.map((record) => record.recordId));
        const dropped = mode === 'overwrite'
            ? currentManifest.books
                .filter((record) => !projectedRecordIds.has(record.recordId))
                .map((record) => ({ recordId: record.recordId, title: record.title, versionId: record.versionId }))
            : [];

        const plan = {
            planId: createPlanId(),
            mode,
            packageDir,
            packageFingerprint: pkg.fingerprint,
            packageName: path.basename(packageDir),
            vaultRevision: store.currentRevision(),
            vaultId: status.vaultId,
            manifestSha256: pkg.manifestSha256,
            projected: material.projected,
            objectsToPublish: material.objectsToPublish,
            sourcesToPublish: material.sourcesToPublish,
            filesToStage: material.filesToStage,
            coversToStage,
            warnings,
            createdAt: now(),
        };
        rememberPlan(plan);

        const modeNote = mode === 'overwrite'
            ? '全量覆盖：活动阅读域、设置与归档以备份快照为准；机器配置不替换；备份后的进度与笔记不保留。'
            : '保留现有，只补缺失：冲突条目一律跳过，不取较新进度、不逐字段合并。';
        return {
            planId: plan.planId,
            mode,
            packageName: plan.packageName,
            packageRevision: pkg.manifest.revision,
            vaultRevision: plan.vaultRevision,
            willKeep: mode === 'overwrite' ? 0 : currentManifest.books.length,
            willAdd: classification.included.length,
            willReplace: mode === 'overwrite' ? currentManifest.books.length : 0,
            dropped,
            skipped: classification.skipped,
            notes: [modeNote, ...warnings.map(({ message }) => message)].join('\n'),
            warnings: clone(warnings),
            counts: {
                books: material.projected.books.length,
                archives: material.projected.archives.length,
                logs: material.projected.logs.length,
                sources: material.projected.sources.length,
                objectsToPublish: material.objectsToPublish.length,
                sourcesToCopy: material.filesToStage.length,
            },
        };
    }

    /**
     * 记忆计划，超出上限时淘汰最旧的一条。
     * @param {Object} plan 计划。
     * @returns {void}
     */
    function rememberPlan(plan) {
        plans.set(plan.planId, plan);
        if (plans.size > MAX_PLANS) {
            const oldest = [...plans.keys()][0];
            plans.delete(oldest);
        }
    }

    /**
     * 执行恢复：二次核验（包指纹 + 逐文件重摘）→ 复制到暂存 → 新提交纪元切换。
     * @param {{planId: string}} request 参数。
     * @returns {Promise<Object>} 已提交结果。
     * @throws {Error} 计划失效、包被换、revision 变化、复制或提交失败时抛稳定码错误。
     */
    async function executeRestore({ planId }) {
        const plan = plans.get(planId);
        if (!plan) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PREVIEW_STALE, '恢复预览已失效，请重新预览。', { planId });
        }
        const status = store.status();
        assertWritable(status);
        if (store.currentRevision() !== plan.vaultRevision) {
            plans.delete(planId);
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PREVIEW_STALE, '预览后金库 revision 已变化，必须重算预览。', {
                expected: plan.vaultRevision,
                current: store.currentRevision(),
            });
        }

        // 二次核验 A：backup.json 指纹未变（防包在预览后被换）。
        const backupPath = path.join(plan.packageDir, BACKUP_FILE_NAME);
        let backupBytes;
        try {
            backupBytes = fs.readFileSync(backupPath);
        } catch (error) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_MISSING, '备份包已被移走。', { fsCode: error?.code || null });
        }
        if (sha256Hex(backupBytes) !== plan.packageFingerprint) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CHANGED, '备份包在预览后已被修改，拒绝恢复。');
        }
        const reaffirmed = readBackupPackage({ fs, packageDir: plan.packageDir, copy: copyTools });
        if (reaffirmed.manifestSha256 !== plan.manifestSha256) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CHANGED, '备份清单摘要与预览时不一致，拒绝恢复。');
        }

        const operationId = `op_${randomBytes(12).toString('hex')}`;
        const stagingDir = store.createOperationStaging(operationId);
        const preStagedSources = [];
        const preStagedCovers = [];

        /**
         * @param {Object} ref 待复制的包内二进制对象引用。
         * @param {string} fileName 暂存文件名。
         * @returns {{stagedPath: string, sha256: string, bytes: number}} 已验证的暂存物料。
         */
        function stageBinary(ref, fileName) {
            const stagedPath = path.join(stagingDir, fileName);
            copyTools.copyFileVerified({
                sourcePath: ref.packagePath,
                targetPath: stagedPath,
                expectedSha256: ref.sha256,
                expectedBytes: ref.bytes,
                code: VAULT_ERROR_CODES.BACKUP_PACKAGE_CHANGED,
            });
            return { stagedPath, sha256: ref.sha256, bytes: ref.bytes };
        }

        try {
            // 二次核验 B：从包复制到暂存，复制原语逐块比对摘要并独立重摘目标，等于对每个文件再摘一次。
            for (const ref of plan.filesToStage) {
                preStagedSources.push({ ...stageBinary(ref, `${ref.sha256}.${ref.format}`), format: ref.format });
            }
            for (const ref of plan.coversToStage) preStagedCovers.push(stageBinary(ref, ref.fileName));

            // 旧写会话失效：合并中的进度与待确认导入在切换前作废，等待者收到明确失败。
            if (coalescer && typeof coalescer.discardAll === 'function') {
                coalescer.discardAll(createVaultError(
                    VAULT_ERROR_CODES.BACKUP_PREVIEW_STALE,
                    '金库已恢复为新快照，旧会话待提交进度作废。',
                ));
            }
            if (importFlow && typeof importFlow.invalidatePending === 'function') {
                importFlow.invalidatePending(createVaultError(
                    VAULT_ERROR_CODES.CONFIRMATION_STALE,
                    '金库已恢复为新快照，旧覆盖确认作废。',
                ));
            }

            const committed = await store.runCommand({
                type: COMMAND_TYPES.RESTORE_SNAPSHOT,
                operationId,
                // 确认绑定的 revision 就是预览时那一个：期间任何写入都让本次切换失败，不静默套用旧预览。
                expectedRevision: plan.vaultRevision,
                payload: {
                    mode: plan.mode,
                    manifest: plan.projected,
                    objects: plan.objectsToPublish,
                    sources: plan.sourcesToPublish,
                    skipped: [],
                },
                preStagedSources,
                preStagedCovers,
                stagingDir,
            });
            plans.delete(planId);
            return {
                mode: plan.mode,
                revision: committed.revision,
                manifestSha256: committed.manifestSha256,
                counts: committed.result,
                warnings: plan.warnings,
            };
        } catch (error) {
            if (error?.notCommitted) vaultFs.removeQuietly(stagingDir);
            throw error;
        }
    }

    return Object.freeze({ previewRestore, executeRestore, RESTORE_MODES });
}

module.exports = {
    RESTORE_MODES,
    createRestoreFlow,
};
