/**
 * @module desktop/main/export/export-writer
 * @description 单书导出的落盘器：新文件不覆盖、同名三分支（覆盖 / 另存 / 取消）、覆盖前重校验目标未变。
 *
 * 输入：`createExportWriter({ fs, now, maxReplaceAttempts })`；`writeNew()`、`overwrite()`、`writeUnique()`。
 * 输出：`{ outcome: 'written'|'conflict'|'canceled'|'renamed', path, fingerprint }` 或抛稳定码错误。
 * 副作用：只在用户明确给出的导出目录里创建临时文件与最终文件；绝不写金库、绝不删除既有文件。
 * 边界：
 *  - 覆盖前先比对「确认时指纹」（大小、修改时间、摘要），不一致即 `export-target-changed`，旧文件原样保留。
 *  - 写入走「同目录临时文件 → 校验摘要 → 同卷替换」，任一步失败都清理临时文件，绝不截断旧文件。
 *  - 「另存」在同一目录里用 `(2)`、`(3)`… 后缀，独占创建，不覆盖任何既有文件。
 *  - 导出内容一律 UTF-8 + LF；文本本身由渲染层保证，写盘时再做一次 CRLF 归一。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { createVaultError, VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');
const { EXPORT_ASSET_SUFFIX } = require('./export-naming.cjs');

/** 覆盖时的有限重试次数，对齐金库替换语义。 */
const DEFAULT_MAX_REPLACE_ATTEMPTS = 3;

/** 重试间隔。 */
const DEFAULT_REPLACE_DELAY_MS = 40;

/** 可重试的占用类错误码。 */
const RETRYABLE_FS_CODES = Object.freeze(['EBUSY', 'EPERM', 'EACCES']);

/**
 * @param {Buffer} buffer 字节。
 * @returns {string} SHA-256。
 */
function sha256Hex(buffer) {
    return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 把文本整理成本项目约定的落盘字节：LF、UTF-8、末尾单个换行。
 * @param {string} text 文本。
 * @returns {Buffer} 字节。
 */
function toExportBytes(text) {
    const normalized = String(text).replace(/\r\n|\r/g, '\n');
    return Buffer.from(normalized.endsWith('\n') ? normalized : `${normalized}\n`, 'utf8');
}

/**
 * 把缓冲区完整写入句柄，处理短写。
 * @param {Object} fs 文件系统门面。
 * @param {number} handle 已打开的写句柄。
 * @param {Buffer} buffer 待写字节。
 * @returns {void}
 */
function writeAll(fs, handle, buffer) {
    let offset = 0;
    while (offset < buffer.length) {
        offset += fs.writeSync(handle, buffer, offset, buffer.length - offset, offset);
    }
}

/**
 * 尽力删除临时文件；不存在或删除失败都不覆盖原始错误。
 * @param {Object} fs 文件系统门面。
 * @param {string} target 临时文件。
 * @returns {void}
 */
function removeQuietly(fs, target) {
    try {
        fs.rmSync(target, { force: true });
    } catch {
        // 清理失败不遮蔽原始错误，残留临时文件是可见但无害的。
    }
}

/**
 * 读取目标指纹；不存在返回 `{exists: false}`。
 * @param {Object} fs 文件系统门面。
 * @param {string} target 目标绝对路径。
 * @returns {{exists: false}|{exists: true, bytes: number, sha256: string, mtimeMs: number, ino: number}} 指纹。
 */
function readFingerprint(fs, target) {
    let stats;
    try {
        stats = fs.lstatSync(target);
    } catch (error) {
        if (error?.code === 'ENOENT') return { exists: false };
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '无法读取导出目标状态。', {
            reason: error?.code || 'unknown',
        });
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目标不是普通文件，拒绝写入。', {
            reason: stats.isSymbolicLink() ? 'reparse-point' : 'not-regular-file',
        });
    }
    const bytes = fs.readFileSync(target);
    return { exists: true, bytes: bytes.length, sha256: sha256Hex(bytes), mtimeMs: stats.mtimeMs, ino: stats.ino };
}

/**
 * 比较两个指纹是否描述同一份文件内容。
 * @param {Object} expected 确认时的指纹。
 * @param {Object} actual 当前指纹。
 * @returns {boolean} 是否一致。
 */
function sameFingerprint(expected, actual) {
    if (!expected || expected.exists !== actual.exists) return false;
    if (!actual.exists) return true;
    return expected.sha256 === actual.sha256 && expected.bytes === actual.bytes && expected.ino === actual.ino;
}

/**
 * 创建导出落盘器。
 * @param {{fs?: Object, sleep?: Function, maxReplaceAttempts?: number, replaceDelayMs?: number}} [options] 依赖。
 * @returns {Readonly<Object>} 落盘器。
 */
function createExportWriter({
    fs = nodeFs,
    sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    maxReplaceAttempts = DEFAULT_MAX_REPLACE_ATTEMPTS,
    replaceDelayMs = DEFAULT_REPLACE_DELAY_MS,
} = {}) {
    /**
     * 独占写新文件；已存在即返回冲突而不覆盖。
     * @param {{directory: string, fileName: string, text: string}} options 写入参数。
     * @returns {{outcome: 'written'|'conflict', path: string, fingerprint?: Object}} 结果。
     */
    function writeNew({ directory, fileName, text }) {
        const target = path.join(directory, fileName);
        const data = toExportBytes(text);
        let handle;
        try {
            handle = fs.openSync(target, 'wx');
        } catch (error) {
            if (error?.code === 'EEXIST') {
                return { outcome: 'conflict', path: target, fingerprint: readFingerprint(fs, target) };
            }
            throw createVaultError(VAULT_ERROR_CODES.STAGING_FAILED, '导出目标创建失败。', {
                reason: error?.code || 'unknown',
            });
        }
        try {
            writeAll(fs, handle, data);
            fs.fsyncSync(handle);
        } catch (error) {
            fs.closeSync(handle);
            handle = undefined;
            removeQuietly(fs, target);
            throw createVaultError(VAULT_ERROR_CODES.WRITE_VERIFY_FAILED, '导出写入失败，已清理半成品。', {
                reason: error?.code || 'unknown',
            });
        } finally {
            if (handle !== undefined) fs.closeSync(handle);
        }
        return { outcome: 'written', path: target, fingerprint: readFingerprint(fs, target) };
    }

    /**
     * 覆盖既有文件；调用方必须携带确认时的指纹，指纹不符即拒绝且不动目标。
     * @param {{directory: string, fileName: string, text: string, expectedFingerprint: Object}} options 覆盖参数。
     * @returns {Promise<{outcome: 'written', path: string, fingerprint: Object}>} 结果。
     * @throws {Error} 目标已变化抛 `export-target-changed`；替换失败抛 `write-verify-failed`。
     */
    async function overwrite({ directory, fileName, text, expectedFingerprint }) {
        const target = path.join(directory, fileName);
        const actual = readFingerprint(fs, target);
        if (!actual.exists) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '覆盖目标已不存在，请重新确认导出。', {
                reason: 'export-target-missing',
            });
        }
        if (!sameFingerprint(expectedFingerprint, actual)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目标在确认后已变化，未覆盖任何内容。', {
                reason: 'export-target-changed',
            });
        }

        const data = toExportBytes(text);
        const tempName = `.${fileName}.${process.pid}.${Date.now()}.tmp`;
        const tempPath = path.join(directory, tempName);
        let handle;
        try {
            handle = fs.openSync(tempPath, 'wx');
            writeAll(fs, handle, data);
            fs.fsyncSync(handle);
            fs.closeSync(handle);
            handle = undefined;
            const staged = fs.readFileSync(tempPath);
            if (sha256Hex(staged) !== sha256Hex(data) || staged.length !== data.length) {
                throw createVaultError(VAULT_ERROR_CODES.WRITE_VERIFY_FAILED, '导出临时文件摘要不符，未覆盖目标。', {
                    reason: 'temp-verify-failed',
                });
            }
            await renameWithRetry(tempPath, target);
        } catch (error) {
            if (handle !== undefined) fs.closeSync(handle);
            removeQuietly(fs, tempPath);
            throw error;
        }
        return { outcome: 'written', path: target, fingerprint: readFingerprint(fs, target) };
    }

    /**
     * 另存：在文件名后追加 `(n)`，独占创建，绝不覆盖。
     * @param {{directory: string, baseName: string, text: string, maxAttempts?: number}} options 参数。
     * @returns {{outcome: 'written', path: string, fingerprint: Object}} 结果。
     */
    function writeUnique({ directory, baseName, text, maxAttempts = 500 }) {
        const suffix = EXPORT_ASSET_SUFFIX;
        const stem = baseName.endsWith(suffix) ? baseName.slice(0, -suffix.length) : baseName;
        for (let index = 2; index <= maxAttempts; index += 1) {
            const candidate = path.join(directory, `${stem} (${index})${suffix}`);
            const result = writeNew({ directory, fileName: path.basename(candidate), text });
            if (result.outcome === 'written') return result;
        }
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '同名另存候选已用尽，请手动指定短名。', {
            reason: 'export-names-exhausted',
        });
    }

    /**
     * 同卷替换，占用类错误有限重试。
     * @param {string} from 临时文件。
     * @param {string} to 目标文件。
     * @returns {Promise<void>} 完成。
     */
    async function renameWithRetry(from, to) {
        for (let attempt = 1; attempt <= maxReplaceAttempts; attempt += 1) {
            try {
                fs.renameSync(from, to);
                return;
            } catch (error) {
                const retryable = RETRYABLE_FS_CODES.includes(error?.code);
                if (!retryable || attempt === maxReplaceAttempts) {
                    throw createVaultError(VAULT_ERROR_CODES.WRITE_VERIFY_FAILED, '导出替换失败，旧文件未改动。', {
                        reason: error?.code || 'unknown',
                        attempt,
                    });
                }
                await sleep(replaceDelayMs);
            }
        }
    }

    /**
     * 读取目标指纹，供预览阶段判定同名冲突与覆盖前比对。
     * @param {string} directory 导出目录。
     * @param {string} fileName 目标文件名。
     * @returns {{exists: false}|{exists: true, bytes: number, sha256: string, mtimeMs: number, ino: number}} 指纹。
     */
    function fingerprint(directory, fileName) {
        return readFingerprint(fs, path.join(directory, fileName));
    }

    return Object.freeze({ writeNew, overwrite, writeUnique, fingerprint });
}

module.exports = {
    DEFAULT_MAX_REPLACE_ATTEMPTS,
    RETRYABLE_FS_CODES,
    sha256Hex,
    toExportBytes,
    readFingerprint,
    sameFingerprint,
    createExportWriter,
};
