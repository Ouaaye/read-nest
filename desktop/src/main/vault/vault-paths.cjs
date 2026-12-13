/**
 * @module desktop/main/vault/vault-paths
 * @description 金库目录布局、摘要/格式校验与「由摘要和格式生成」的受控路径解析。
 *
 * 输入：金库根目录绝对路径、64 位小写十六进制摘要、受支持格式名。
 * 输出：布局常量、绝对路径表，以及通过边界校验的目标绝对路径。
 * 副作用：`resolveVaultPaths()` 只做路径拼接；`resolveInsideVault()` 会 `realpath`/`lstat` 只读探测，不写字节。
 * 边界：所有不可信相对路径都必须先经 `assertSha256Hex()` / `assertFormat()` 再交给本模块；
 * 拒绝链接、重解析点、路径别名、越界与非普通文件；模块导入不触碰磁盘。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');

const { VAULT_ERROR_CODES, createVaultError } = require('./vault-errors.cjs');

/** 指针与清单的 schema 版本；未知版本一律拒绝写入（技术方案 §2）。 */
const VAULT_SCHEMA_VERSION = 1;

/** 金库内相对布局；索引只从清单派生，不从目录枚举推断当前书架。 */
const VAULT_LAYOUT = Object.freeze({
    POINTER_FILE: 'vault.json',
    RECOVERY_DIR: 'recovery',
    PREVIOUS_POINTER_FILE: path.join('recovery', 'previous.json'),
    SNAPSHOTS_DIR: 'snapshots',
    OBJECTS_DIR: 'objects',
    OBJECTS_JSON_DIR: path.join('objects', 'json'),
    OBJECTS_SOURCE_DIR: path.join('objects', 'source'),
    STAGING_DIR: 'staging',
});

/** 首版支持的阅读副本格式；与双引擎承接范围一致。 */
const SUPPORTED_FORMATS = Object.freeze(['epub', 'mobi', 'azw3', 'txt', 'fb2', 'pdf']);

/** 顶层允许出现的条目；出现其他条目即视为不明非空目录。 */
const KNOWN_TOP_LEVEL_ENTRIES = Object.freeze([
    VAULT_LAYOUT.POINTER_FILE,
    VAULT_LAYOUT.RECOVERY_DIR,
    VAULT_LAYOUT.SNAPSHOTS_DIR,
    VAULT_LAYOUT.OBJECTS_DIR,
    VAULT_LAYOUT.STAGING_DIR,
]);

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * @param {unknown} value 待校验摘要。
 * @returns {boolean} 是否为 64 位小写十六进制。
 */
function isSha256Hex(value) {
    return typeof value === 'string' && SHA256_HEX_PATTERN.test(value);
}

/**
 * @param {unknown} value 待校验摘要。
 * @param {string} label 出错时的定位标签。
 * @returns {string} 合法摘要。
 * @throws {Error} 非法时抛 `invalid-argument`。
 */
function assertSha256Hex(value, label) {
    if (!isSha256Hex(value)) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, `${label} 必须是 64 位小写十六进制摘要。`, { label, value });
    }
    return value;
}

/**
 * @param {unknown} value 待校验格式名。
 * @returns {string} 合法格式名。
 * @throws {Error} 不在 `SUPPORTED_FORMATS` 时抛 `invalid-argument`。
 */
function assertFormat(value) {
    if (typeof value !== 'string' || !SUPPORTED_FORMATS.includes(value)) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, `不支持的格式：${String(value)}`, { value });
    }
    return value;
}

/**
 * @param {string} root 金库根目录绝对路径。
 * @returns {{root: string, pointer: string, recoveryDir: string, previousPointer: string, snapshotsDir: string, objectsJsonDir: string, objectsSourceDir: string, stagingDir: string}} 绝对路径表。
 */
function resolveVaultPaths(root) {
    return {
        root,
        pointer: path.join(root, VAULT_LAYOUT.POINTER_FILE),
        recoveryDir: path.join(root, VAULT_LAYOUT.RECOVERY_DIR),
        previousPointer: path.join(root, VAULT_LAYOUT.PREVIOUS_POINTER_FILE),
        snapshotsDir: path.join(root, VAULT_LAYOUT.SNAPSHOTS_DIR),
        objectsJsonDir: path.join(root, VAULT_LAYOUT.OBJECTS_JSON_DIR),
        objectsSourceDir: path.join(root, VAULT_LAYOUT.OBJECTS_SOURCE_DIR),
        stagingDir: path.join(root, VAULT_LAYOUT.STAGING_DIR),
    };
}

/**
 * @param {string} manifestSha256 清单摘要。
 * @returns {string[]} 清单相对路径段。
 */
function manifestSegments(manifestSha256) {
    return [VAULT_LAYOUT.SNAPSHOTS_DIR, `${assertSha256Hex(manifestSha256, 'manifestSha256')}.json`];
}

/**
 * @param {string} objectSha256 JSON 对象摘要。
 * @returns {string[]} JSON 对象相对路径段。
 */
function jsonObjectSegments(objectSha256) {
    return [...VAULT_LAYOUT.OBJECTS_JSON_DIR.split(path.sep), `${assertSha256Hex(objectSha256, 'objectSha256')}.json`];
}

/**
 * @param {string} sourceSha256 阅读副本摘要。
 * @param {string} format 副本格式。
 * @returns {string[]} 阅读副本相对路径段。
 */
function sourceObjectSegments(sourceSha256, format) {
    return [
        ...VAULT_LAYOUT.OBJECTS_SOURCE_DIR.split(path.sep),
        `${assertSha256Hex(sourceSha256, 'sourceSha256')}.${assertFormat(format)}`,
    ];
}

/**
 * @param {string} sha256 封面字节摘要。
 * @returns {string[]} 内容寻址的封面相对路径段。
 * @throws {Error} 摘要非法时抛 `invalid-argument`。
 */
function coverSegments(sha256) {
    return [VAULT_LAYOUT.OBJECTS_DIR, 'cover', `${assertSha256Hex(sha256, 'coverSha256')}.jpg`];
}

/**
 * 校验一段受控相对路径并返回绝对路径。
 *
 * 逐段只读探测：符号链接/重解析点拒绝；`realpath` 与拼接结果不一致视为路径别名拒绝；
 * 解析结果逃出金库根拒绝；末段存在但不是普通文件或目录拒绝。缺失段之后的路径不再探测，
 * 因为更深的组件不可能存在。
 *
 * @param {string} root 金库根目录绝对路径。
 * @param {string[]} segments 已由摘要/格式或布局常量生成的相对路径段。
 * @param {{fs?: Object}} [options] 可注入的文件系统门面。
 * @returns {string} 通过校验的绝对路径。
 * @throws {Error} 段非法、越界、别名、链接或非普通文件时抛对应稳定码。
 */
function resolveInsideVault(root, segments, { fs = nodeFs } = {}) {
    if (!Array.isArray(segments) || segments.length === 0) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '相对路径段不能为空。');
    }
    for (const segment of segments) {
        if (typeof segment !== 'string' || !segment) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '相对路径段必须是非空字符串。');
        }
        if (segment.includes('\0') || segment.includes('/') || segment.includes('\\')) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '相对路径段不得含分隔符或 NUL。', { segment });
        }
        if (segment === '.' || segment === '..') {
            throw createVaultError(VAULT_ERROR_CODES.PATH_ESCAPED_VAULT, '相对路径段不得为 . 或 ..。', { segment });
        }
    }

    const realRoot = fs.realpathSync(root);
    let current = realRoot;
    for (let index = 0; index < segments.length; index += 1) {
        const next = path.join(current, segments[index]);
        let stats;
        try {
            stats = fs.lstatSync(next);
        } catch (error) {
            if (error?.code === 'ENOENT') return path.join(current, ...segments.slice(index));
            throw error;
        }
        if (stats.isSymbolicLink()) {
            throw createVaultError(VAULT_ERROR_CODES.PATH_ESCAPED_VAULT, '拒绝链接或重解析点。', { segment: segments[index] });
        }
        const real = fs.realpathSync(next);
        if (real !== next) {
            throw createVaultError(VAULT_ERROR_CODES.PATH_ALIAS, '拒绝路径别名。', { segment: segments[index], real });
        }
        const isLast = index === segments.length - 1;
        if (!isLast && !stats.isDirectory()) {
            throw createVaultError(VAULT_ERROR_CODES.PATH_NOT_REGULAR_FILE, '中间段必须是目录。', { segment: segments[index] });
        }
        if (isLast && !stats.isFile() && !stats.isDirectory()) {
            throw createVaultError(VAULT_ERROR_CODES.PATH_NOT_REGULAR_FILE, '目标不是普通文件或目录。', { segment: segments[index] });
        }
        current = next;
    }
    return current;
}

module.exports = {
    VAULT_SCHEMA_VERSION,
    VAULT_LAYOUT,
    SUPPORTED_FORMATS,
    KNOWN_TOP_LEVEL_ENTRIES,
    isSha256Hex,
    assertSha256Hex,
    assertFormat,
    resolveVaultPaths,
    manifestSegments,
    jsonObjectSegments,
    sourceObjectSegments,
    coverSegments,
    resolveInsideVault,
};
