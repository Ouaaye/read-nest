/**
 * @module desktop/main/backup/backup-flow
 * @description 技术方案 §4 的备份生成：固定一次已提交清单 → 流式复制闭包到同级独占暂存目录 → 核验 → 发布最终包名。
 *
 * 输入：`createBackupFlow({ store, vaultFs, fs, now })`；`createBackup({ destinationRoot })`。
 * 输出：`{ packageName, packageDir, sourceRevision, files, bytes, excluded }` 或稳定码错误。
 * 副作用：在用户选定目的地创建 `ReadNest-Backup-<时间>.rnbackup.partial/` 并复制金库字节，核验后重命名为最终名。
 * 边界：只读当前已提交 revision 的闭包，备份期间的新写入产生新对象/新清单，不会混入本次包；
 * 失败不发布成功包、不覆盖既有同名包；失败残留保持 `.partial` 后缀以便识别与清理；
 * 目的地经 `assertBackupDestination()` 规范化后必须在金库之外。机器绑定、凭据、暂存/恢复区、去重回执、
 * 无引用对象都不在闭包内，因此不会被复制。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { resolveInsideVault } = require('../vault/vault-paths.cjs');
const { collectClosure } = require('../vault/vault-closure.cjs');
const { buildBackupHeader, finalizeBackupHeader, deriveBackupManifest } = require('./backup-manifest.cjs');
const {
    assertBackupDestination,
    backupDirectoryName,
    partialPackagePath,
    assertBackupDirectoryName,
} = require('./backup-paths.cjs');
const { readBackupPackage, BACKUP_FILE_NAME } = require('./backup-package.cjs');
const { createCopyTools } = require('./backup-copy.cjs');

/**
 * @param {string} dir 目录。
 * @param {Object} fs 文件系统门面。
 * @returns {void}
 */
function ensureDir(fs, dir) {
    fs.mkdirSync(dir, { recursive: true });
}

/**
 * @param {Object} fs 文件系统门面。
 * @param {string} target 绝对路径。
 * @returns {boolean} 是否存在（不跟随链接）。
 */
function exists(fs, target) {
    try {
        fs.lstatSync(target);
        return true;
    } catch (error) {
        if (error?.code === 'ENOENT') return false;
        throw error;
    }
}

/**
 * 创建备份流程。
 * @param {{store: Object, vaultFs: Object, fs?: Object, now?: Function, copy?: Object, copyTools?: Object}} options 依赖。
 * @returns {Readonly<{createBackup: Function, describeDestination: Function}>} 流程实例。
 */
function createBackupFlow({
    store,
    vaultFs,
    fs = nodeFs,
    now = () => new Date().toISOString(),
    copyTools = createCopyTools(fs),
}) {
    /**
     * 校验目的地并给出将要创建的包名（预览用，不建目录）。
     * @param {{destinationRoot: string, at?: Date, packageName?: string}} options 参数。
     * @returns {{destinationRoot: string, packageName: string, packageDir: string}} 目的地摘要。
     */
    function describeDestination({ destinationRoot, at = new Date(), packageName: requestedName }) {
        const root = store.vaultRoot();
        if (!root) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '尚未绑定金库，无法备份。');
        const destination = assertBackupDestination({ fs, vaultRoot: root, destinationRoot });
        const packageName = requestedName ? assertBackupDirectoryName(requestedName) : backupDirectoryName(at);
        const packageDir = path.join(destination.destinationRoot, packageName);
        if (exists(fs, packageDir) || exists(fs, partialPackagePath(packageDir))) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '同一时间戳的备份包已存在，请稍后重试。', {
                packageName,
            });
        }
        return { destinationRoot: destination.destinationRoot, packageName, packageDir };
    }

    /**
     * 生成一次完整备份。
     * @param {{destinationRoot: string, packageName?: string}} options 目的地。
     * @returns {Promise<Object>} 备份结果摘要。
     * @throws {Error} 金库未就绪/故障、目的地非法、复制或核验失败时抛稳定码错误。
     */
    async function createBackup({ destinationRoot, packageName }) {
        const status = store.status();
        if (status.state === 'unbound' || status.state === 'uninitialized') {
            throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '金库尚未就绪，无法备份。', { state: status.state });
        }
        if (status.state === 'fault' || status.readOnly) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_FAULT_STATE, '金库处于只读故障态，拒绝备份。', { fault: status.fault });
        }
        const manifest = store.readManifest();
        if (!manifest) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '没有可备份的已提交清单。');

        const description = describeDestination({ destinationRoot, at: new Date(now()), packageName });
        const partialDir = partialPackagePath(description.packageDir);

        const derived = deriveBackupManifest(manifest);
        const derivedText = `${JSON.stringify(derived, null, 2)}\n`;
        const derivedData = Buffer.from(derivedText, 'utf8');
        const header = buildBackupHeader({
            manifest,
            manifestData: derivedData,
            sourceVaultId: status.vaultId,
            sourceRevision: status.revision,
            createdAt: now(),
        });
        // 源清单摘要记录金库指针里那一份（含本机去重回执），快照摘要是备份派生清单自身的摘要；
        // 两者故意不同，恢复侧只信后者，前者仅供追溯「这份包由哪一版金库生成」。
        header.source.manifestSha256 = status.manifestSha256;
        const { entries } = collectClosure(derived, { manifestSha256: header.snapshot.manifestSha256 });

        ensureDir(fs, partialDir);
        try {
            for (const entry of entries) {
                const target = path.join(partialDir, ...entry.segments);
                ensureDir(fs, path.dirname(target));
                if (entry.kind === 'manifest') {
                    fs.writeFileSync(target, derivedData, { flag: 'wx' });
                    const actual = copyTools.readFileVerified({
                        filePath: target,
                        expectedSha256: header.snapshot.manifestSha256,
                        expectedBytes: derivedData.length,
                    });
                    if (actual.length !== derivedData.length) {
                        throw createVaultError(VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED, '写入的备份清单字节数不符。');
                    }
                } else {
                    const sourceTarget = resolveVaultFile(entry.segments);
                    copyTools.copyFileVerified({
                        sourcePath: sourceTarget,
                        targetPath: target,
                        expectedSha256: entry.sha256,
                        expectedBytes: entry.bytes,
                    });
                }
            }

            const finalized = finalizeBackupHeader(header);
            fs.writeFileSync(path.join(partialDir, BACKUP_FILE_NAME), `${JSON.stringify(finalized, null, 2)}\n`, { flag: 'wx' });

            // 发布前整包复核：路径封闭、逐文件摘要、闭包完整、快照自洽。核验失败不发布。
            readBackupPackage({ fs, packageDir: partialDir, copy: copyTools, allowPartial: true });
            if (exists(fs, description.packageDir)) {
                throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '目标备份包已存在，拒绝覆盖。', {
                    packageName: description.packageName,
                });
            }
            fs.renameSync(partialDir, description.packageDir);
            return {
                packageName: description.packageName,
                packageDir: description.packageDir,
                sourceVaultId: finalized.source.vaultId,
                sourceRevision: finalized.source.revision,
                files: finalized.totals.files,
                bytes: finalized.totals.bytes,
                excluded: finalized.excluded,
                residue: null,
            };
        } catch (error) {
            // 失败只留可识别临时目录，不发布成功包、不覆盖旧包。
            return Promise.reject(Object.assign(error, {
                detail: { ...(error?.detail || {}), partialDir, packageName: description.packageName },
            }));
        }
    }

    /**
     * 把闭包相对路径段解析为金库内的实际文件路径（只用于已知闭包段，不含任意用户输入）。
     * @param {string[]} segments 相对路径段。
     * @returns {string} 绝对路径。
     */
    function resolveVaultFile(segments) {
        return resolveInsideVault(store.vaultRoot(), segments, { fs });
    }

    return Object.freeze({ createBackup, describeDestination });
}

module.exports = {
    createBackupFlow,
};
