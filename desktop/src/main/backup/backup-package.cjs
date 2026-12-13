/**
 * @module desktop/main/backup/backup-package
 * @description 读取并核验一个 `ReadNest-Backup-<时间>.rnbackup/` 目录包：结构、路径封闭、无多余/重复项、
 * 逐文件大小与 SHA-256、清单结构、引用闭包与快照一致性。
 *
 * 输入：`readBackupPackage({ fs, packageDir, copy, allowPartial })`；`copy.hashFileAt` 逐块校验、`copy.readFileVerified` 读 JSON。
 * 输出：已核验的清单、JSON 对象、副本与封面路径索引、v1 缺封面列表及包指纹，或抛稳定码错误。
 * 副作用：只读文件并计算摘要；不写任何字节、不改包内容。
 * 边界：包是明文与不可信的：任何未知顶层目录、未知文件、符号链接/重解析点、多余项、缺失项、
 * 摘要不符或闭包不一致都拒绝；v1 仅允许清单引用的封面未登记在包内。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { validateManifest } = require('../vault/vault-schema.cjs');
const { classifyClosedPath, toPosixPath } = require('../vault/vault-closure.cjs');
const {
    validateBackupManifest,
    assertClosureMatchesManifest,
    validateSnapshotConsistency,
} = require('./backup-manifest.cjs');
const { assertBackupDirectoryName } = require('./backup-paths.cjs');

/** 包内固定文件名。 */
const BACKUP_FILE_NAME = 'backup.json';

/**
 * 递归枚举包内文件（拒绝链接与特殊文件），返回 POSIX 相对路径。
 * @param {Object} fs 文件系统门面。
 * @param {string} root 包根绝对路径。
 * @returns {string[]} 相对路径列表。
 * @throws {Error} 遇到符号链接、非普通文件或不可枚举项时抛 `backup-package-corrupt`。
 */
function listPackageFiles(fs, root) {
    const files = [];
    const visit = (dir, prefix) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (error) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份包目录不可枚举。', {
                fsCode: error?.code || null,
            });
        }
        for (const entry of entries) {
            const child = path.join(dir, entry.name);
            const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
            const stats = fs.lstatSync(child);
            if (stats.isSymbolicLink()) {
                throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份包含链接或重解析点。', { relative });
            }
            if (stats.isDirectory()) visit(child, relative);
            else if (stats.isFile()) files.push(relative);
            else throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份包含非普通文件。', { relative });
        }
    };
    visit(root, '');
    return files;
}

/**
 * 读取并完整核验一个备份包。
 * @param {{fs?: Object, packageDir: string, copy: Object, allowPartial?: boolean}} options 参数；
 * `copy.hashFileAt` 提供逐块摘要、`copy.readFileVerified` 读取 JSON 对象；`allowPartial` 只允许生成流程
 * 核验尚未发布的 `.partial` 暂存包。
 * @returns {Object} 已核验包内容与元数据。
 * @throws {Error} 包缺失、命名非法、结构/摘要/闭包/一致性不符时抛稳定码错误。
 */
function readBackupPackage({ fs = nodeFs, packageDir, copy, allowPartial = false }) {
    if (typeof packageDir !== 'string' || !packageDir) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_MISSING, '未指定备份包目录。');
    }
    let stats;
    try {
        stats = fs.lstatSync(packageDir);
    } catch (error) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_MISSING, '备份包目录不存在。', { fsCode: error?.code || null });
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份包必须是普通目录。');
    }
    const packageName = path.basename(packageDir);
    if (allowPartial) {
        assertBackupDirectoryName(packageName.replace(/\.partial$/, ''));
    } else {
        assertBackupDirectoryName(packageName);
    }

    const backupPath = path.join(packageDir, BACKUP_FILE_NAME);
    let backupBytes;
    try {
        backupBytes = fs.readFileSync(backupPath);
    } catch (error) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份包缺少 backup.json。', {
            fsCode: error?.code || null,
        });
    }
    let header;
    try {
        header = JSON.parse(backupBytes.toString('utf8'));
    } catch (error) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, 'backup.json 不是合法 JSON。', {
            reason: error?.message || String(error),
        });
    }
    const validatedHeader = validateBackupManifest(header);
    if (!validatedHeader.ok) {
        throw createVaultError(validatedHeader.code, 'backup.json 结构不合法。', { reason: validatedHeader.reason });
    }

    const files = listPackageFiles(fs, packageDir);
    const seenLower = new Set();
    const fileMap = new Map();
    for (const relative of files) {
        const lowered = relative.toLowerCase();
        if (seenLower.has(lowered)) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_DUPLICATE_ENTRY, '备份包含大小写重复路径。', { relative });
        }
        seenLower.add(lowered);
        fileMap.set(relative, path.join(packageDir, ...relative.split('/')));
    }

    const entryPaths = new Set();
    for (const entry of header.entries) {
        if (entryPaths.has(entry.path.toLowerCase())) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_DUPLICATE_ENTRY, 'backup.json 条目重复。', { path: entry.path });
        }
        entryPaths.add(entry.path.toLowerCase());
        const actualPath = fileMap.get(entry.path);
        if (!actualPath) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '备份条目对应的文件缺失。', { path: entry.path });
        }
        // 逐块哈希：阅读副本可能很大，核验不能把它整个读进内存。
        const actualHash = copy.hashFileAt(actualPath);
        if (actualHash.sha256 !== entry.sha256 || actualHash.bytes !== entry.bytes) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED, '备份条目摘要或字节数不符。', {
                path: entry.path,
                expectedSha256: entry.sha256,
                actualSha256: actualHash.sha256,
                expectedBytes: entry.bytes,
                actualBytes: actualHash.bytes,
            });
        }
    }
    const unexpected = files.filter((relative) => relative !== BACKUP_FILE_NAME && !entryPaths.has(relative.toLowerCase()));
    if (unexpected.length > 0) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '备份包含未登记文件。', { unexpected });
    }
    if (!files.includes(BACKUP_FILE_NAME)) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份包缺少 backup.json。');
    }

    const manifestEntry = header.entries.find((entry) => entry.path === toPosixPath(['snapshots', `${header.snapshot.manifestSha256}.json`]));
    const manifestPath = fileMap.get(manifestEntry.path);
    const manifestBytes = copy.readFileVerified({
        fs,
        filePath: manifestPath,
        expectedSha256: manifestEntry.sha256,
        expectedBytes: manifestEntry.bytes,
        code: VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED,
    });
    const actualManifestSha = createHash('sha256').update(manifestBytes).digest('hex');
    if (actualManifestSha !== header.snapshot.manifestSha256) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '清单摘要与 backup.json 声明不一致。', {
            expected: header.snapshot.manifestSha256,
            actual: actualManifestSha,
        });
    }
    let manifest;
    try {
        manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch (error) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份清单不是合法 JSON。', {
            reason: error?.message || String(error),
        });
    }
    const validatedManifest = validateManifest(manifest);
    if (!validatedManifest.ok) {
        const code = validatedManifest.reason === 'unsupported-schema-version'
            ? VAULT_ERROR_CODES.BACKUP_VERSION_UNSUPPORTED
            : VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT;
        throw createVaultError(code, '备份清单结构不合法。', { reason: validatedManifest.reason });
    }
    if (manifest.dedupe.length > 0) {
        throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份清单不应包含机器性去重回执。', {
            dedupe: manifest.dedupe.length,
        });
    }
    const closure = assertClosureMatchesManifest(manifest, header.snapshot.manifestSha256, header.entries, header.backupVersion);
    if (!closure.ok) {
        throw createVaultError(closure.code, '备份清单引用闭包不完整。', closure.detail);
    }

    const objects = new Map();
    const objectData = new Map();
    const sourcesBySha = new Map();
    const coversBySha = new Map();
    for (const entry of header.entries) {
        const classified = classifyClosedPath(entry.path);
        const packagePath = fileMap.get(entry.path);
        if (classified.kind === 'source') {
            sourcesBySha.set(entry.sha256, {
                packagePath,
                bytes: entry.bytes,
                format: path.extname(classified.segments[2]).slice(1),
            });
            continue;
        }
        if (classified.kind === 'cover') {
            coversBySha.set(entry.sha256, packagePath);
            continue;
        }
        const bytes = copy.readFileVerified({
            fs,
            filePath: packagePath,
            expectedSha256: entry.sha256,
            expectedBytes: entry.bytes,
            code: VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED,
        });
        let parsed;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        } catch (error) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份 JSON 对象不可解析。', {
                path: entry.path,
                reason: error?.message || String(error),
            });
        }
        objects.set(entry.sha256, parsed);
        objectData.set(entry.sha256, bytes);
    }

    const consistency = validateSnapshotConsistency(manifest, (ref) => {
        const parsed = objects.get(ref.sha256);
        if (parsed === undefined) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_CLOSURE_INCOMPLETE, '一致性核验引用的对象缺失。', { sha256: ref.sha256 });
        }
        return parsed;
    });
    if (!consistency.ok) {
        throw createVaultError(consistency.code, '备份快照内部不一致。', consistency.detail);
    }

    const slots = new Set();
    for (const record of manifest.books) {
        if (slots.has(record.conflictSlot)) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PACKAGE_CORRUPT, '备份中存在同名同格式重复槽。', {
                conflictSlot: record.conflictSlot,
            });
        }
        slots.add(record.conflictSlot);
    }

    return {
        header,
        manifest,
        manifestSha256: header.snapshot.manifestSha256,
        manifestText: manifestBytes.toString('utf8'),
        manifestBytes,
        objects,
        objectData,
        sourcesBySha,
        coversBySha,
        missingLegacyCovers: closure.missingLegacyCovers,
        fingerprint: createHash('sha256').update(backupBytes).digest('hex'),
    };
}

module.exports = {
    BACKUP_FILE_NAME,
    listPackageFiles,
    readBackupPackage,
};
