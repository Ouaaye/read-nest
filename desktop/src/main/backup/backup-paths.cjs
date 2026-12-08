/**
 * @module desktop/main/backup/backup-paths
 * @description 备份目的地的准入判定：规范化目录后拒绝金库内路径、重解析点绕回与非法包名。
 *
 * 输入：`assertBackupDestination({ fs, vaultRoot, destinationRoot })`、`resolveBackupPackagePath()`。
 * 输出：通过判定的目的地绝对路径，或带稳定码的 `DesktopVaultError`。
 * 副作用：只读 `realpath`/`lstat` 探测；不创建、不改写任何字节。
 * 边界：技术方案 §4 要求「对目录规范化后拒绝金库内路径及链接绕回」；本模块先对已存在的最深祖先取
 * `realpath`，再逐段 `lstat` 拒绝符号链接/重解析点，最后用真实路径与真实金库根比较包含关系——
 * 这样即使目的地尚不存在，也不会因 `..` 或链接前缀绕过判定。目的地根不存在时由调用方创建（已核验的路径）。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');

/** 包名时间戳形态：`ReadNest-Backup-YYYYMMDD-HHmmss.rnbackup`。 */
const BACKUP_DIRECTORY_PATTERN = /^ReadNest-Backup-\d{8}-\d{6}\.rnbackup$/;

/** 暂存包名：最终名加 `.partial` 后缀，失败后只保留这一种可识别残留。 */
const BACKUP_PARTIAL_SUFFIX = '.partial';

/**
 * @param {string} child 绝对路径。
 * @param {string} parent 绝对路径。
 * @returns {boolean} `child` 是否等于 `parent` 或位于其之内。
 */
function isInside(child, parent) {
    const normalizedChild = path.resolve(child);
    const normalizedParent = path.resolve(parent);
    if (normalizedChild === normalizedParent) return true;
    const separator = normalizedParent.endsWith(path.sep) ? '' : path.sep;
    return normalizedChild.toLowerCase().startsWith((normalizedParent + separator).toLowerCase());
}

/**
 * 找出路径中已存在的最深祖先并取真实路径；不存在的尾段原样拼回。
 * @param {Object} fs 文件系统门面。
 * @param {string} target 绝对路径。
 * @returns {{realPath: string, missingTail: string[]}} 真实祖先与缺失尾段。
 */
function resolveExistingAncestor(fs, target) {
    const missingTail = [];
    let current = path.resolve(target);
    for (;;) {
        try {
            const real = fs.realpathSync(current);
            return { realPath: real, missingTail: missingTail.reverse() };
        } catch (error) {
            if (error?.code !== 'ENOENT') throw error;
            const parent = path.dirname(current);
            if (parent === current) throw error;
            missingTail.push(path.basename(current));
            current = parent;
        }
    }
}

/**
 * 逐段探测已存在的路径组件，拒绝符号链接与重解析点。
 * @param {Object} fs 文件系统门面。
 * @param {string} realAncestor 已确认真实的祖先目录。
 * @param {string[]} tail 尚未存在的相对尾段。
 * @returns {string} 拼接后的规范化绝对路径。
 */
function assertNoReparseAlongTail(fs, realAncestor, tail) {
    let current = realAncestor;
    for (const segment of tail) {
        current = path.join(current, segment);
        let stats;
        try {
            stats = fs.lstatSync(current);
        } catch (error) {
            if (error?.code === 'ENOENT') continue;
            throw error;
        }
        if (stats.isSymbolicLink()) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '备份目的地路径含链接或重解析点。', {
                segment,
            });
        }
        if (!stats.isDirectory()) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '备份目的地路径的中间段不是目录。', {
                segment,
            });
        }
    }
    return current;
}

/**
 * 核验备份目的地：规范化后必须在金库之外，且路径中无链接绕回。
 * @param {{fs: Object, vaultRoot: string, destinationRoot: string}} options 参数。
 * @returns {{destinationRoot: string, vaultRoot: string}} 规范化后的目的地与金库根。
 * @throws {Error} 目的地为空、等于/位于金库内、或路径含链接时抛 `backup-destination-rejected`。
 */
function assertBackupDestination({ fs = nodeFs, vaultRoot, destinationRoot }) {
    if (typeof vaultRoot !== 'string' || !vaultRoot) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少金库根，无法判定备份目的地。');
    }
    if (typeof destinationRoot !== 'string' || !destinationRoot.trim()) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '备份目的地不能为空。');
    }
    if (destinationRoot.includes('\0')) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '备份目的地含非法字符。');
    }

    const realVaultRoot = fs.realpathSync(vaultRoot);
    const ancestor = resolveExistingAncestor(fs, destinationRoot);
    const normalizedDestination = assertNoReparseAlongTail(fs, ancestor.realPath, ancestor.missingTail);

    if (isInside(normalizedDestination, realVaultRoot)) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_DESTINATION_REJECTED, '备份目的地不能位于金库之内。', {
            destinationRoot: normalizedDestination,
        });
    }
    return { destinationRoot: normalizedDestination, vaultRoot: realVaultRoot };
}

/**
 * 生成规范包名。
 * @param {Date} date 产生时间。
 * @returns {string} `ReadNest-Backup-YYYYMMDD-HHmmss.rnbackup`。
 */
function backupDirectoryName(date) {
    const pad = (value) => String(value).padStart(2, '0');
    const stamp = `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}`
        + `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
    return `ReadNest-Backup-${stamp}.rnbackup`;
}

/**
 * 校验包名形态，防止把任意目录当成备份包发布或读取。
 * @param {string} name 目录名。
 * @returns {string} 合法包名。
 * @throws {Error} 形态非法时抛 `backup-path-invalid`。
 */
function assertBackupDirectoryName(name) {
    if (typeof name !== 'string' || !BACKUP_DIRECTORY_PATTERN.test(name)) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PATH_INVALID, '备份包名必须为 ReadNest-Backup-<时间>.rnbackup。', { name });
    }
    return name;
}

/**
 * @param {string} packagePath 最终包目录绝对路径。
 * @returns {string} 同级独占暂存目录绝对路径。
 */
function partialPackagePath(packagePath) {
    return `${packagePath}${BACKUP_PARTIAL_SUFFIX}`;
}

module.exports = {
    BACKUP_DIRECTORY_PATTERN,
    BACKUP_PARTIAL_SUFFIX,
    isInside,
    resolveExistingAncestor,
    assertBackupDestination,
    backupDirectoryName,
    assertBackupDirectoryName,
    partialPackagePath,
};