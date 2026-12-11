/**
 * @module desktop/main/backup/backup-copy
 * @description 备份/恢复共用的流式文件复制与「复制后重摘」原语。
 *
 * 输入：源与目标绝对路径、期望摘要与字节数，以及可注入的文件系统门面。
 * 输出：复制结果 `{ sha256, bytes }`；不符时抛带稳定码的 `DesktopVaultError`。
 * 副作用：在目标路径创建新文件并写入字节（目标已存在即失败，绝不覆盖）。
 * 边界：全部分块读写、不把大文件读进内存；复制完成后再独立复算目标摘要，作为「二次核验」的落点；
 * 本模块不决定目录布局，也不删除任何文件——清理由调用方按「可识别临时残留」处理。
 */

'use strict';

const nodeFs = require('node:fs');
const { createHash } = require('node:crypto');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { CHUNK_BYTES } = require('../vault/vault-fs.cjs');

/**
 * 把缓冲区完整写入句柄，处理短写。
 * @param {Object} fs 文件系统门面。
 * @param {number} handle 写句柄。
 * @param {Buffer} buffer 待写字节。
 * @param {number} position 本缓冲区在文件中的起始位置；调用方必须显式给出，分块写入时按累计字节数传入。
 * @returns {void}
 */
function writeAll(fs, handle, buffer, position) {
    let offset = 0;
    while (offset < buffer.length) {
        offset += fs.writeSync(handle, buffer, offset, buffer.length - offset, position + offset);
    }
}

/**
 * 分块复制并校验：源摘要 → 写入 → 刷新关闭 → 目标重摘。
 * @param {{fs?: Object, sourcePath: string, targetPath: string, expectedSha256: string, expectedBytes: number, code?: string}} options 参数。
 * @returns {{sha256: string, bytes: number}} 目标文件摘要与字节数。
 * @throws {Error} 源不可读、写入失败或摘要不符时抛出（默认码 `backup-verify-failed`）。
 */
function copyFileVerified({
    fs = nodeFs,
    sourcePath,
    targetPath,
    expectedSha256,
    expectedBytes,
    code = VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED,
}) {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let sourceHandle;
    let targetHandle;
    let total = 0;
    try {
        sourceHandle = fs.openSync(sourcePath, 'r');
        targetHandle = fs.openSync(targetPath, 'wx');
        for (;;) {
            const read = fs.readSync(sourceHandle, buffer, 0, CHUNK_BYTES, null);
            if (read === 0) break;
            writeAll(fs, targetHandle, buffer.subarray(0, read), total);
            hash.update(buffer.subarray(0, read));
            total += read;
        }
        fs.fsyncSync(targetHandle);
    } catch (error) {
        throw createVaultError(code, '复制备份文件失败。', {
            stage: 'backup-copy',
            fsCode: error?.code || null,
            sourcePath,
            targetPath,
        });
    } finally {
        if (sourceHandle !== undefined) fs.closeSync(sourceHandle);
        if (targetHandle !== undefined) fs.closeSync(targetHandle);
    }

    const digest = hash.digest('hex');
    const actual = hashFile(fs, targetPath);
    if (digest !== expectedSha256 || actual.sha256 !== expectedSha256 || actual.bytes !== expectedBytes) {
        throw createVaultError(code, '复制结果与清单摘要不符。', {
            stage: 'backup-copy-verify',
            expectedSha256,
            expectedBytes,
            actualSha256: actual.sha256,
            actualBytes: actual.bytes,
        });
    }
    return actual;
}

/**
 * 分块计算文件摘要。
 * @param {Object} fs 文件系统门面。
 * @param {string} filePath 绝对路径。
 * @returns {{sha256: string, bytes: number}} 摘要与字节数。
 */
function hashFile(fs, filePath) {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    const handle = fs.openSync(filePath, 'r');
    let total = 0;
    try {
        for (;;) {
            const read = fs.readSync(handle, buffer, 0, CHUNK_BYTES, null);
            if (read === 0) break;
            hash.update(buffer.subarray(0, read));
            total += read;
        }
    } finally {
        fs.closeSync(handle);
    }
    return { sha256: hash.digest('hex'), bytes: total };
}

/**
 * 读取并校验整个文件（只用于 JSON 对象与小文件；阅读副本走 `copyFileVerified`）。
 * @param {{fs?: Object, filePath: string, expectedSha256: string, expectedBytes: number, code?: string}} options 参数。
 * @returns {Buffer} 已校验字节。
 * @throws {Error} 缺失或摘要不符时抛稳定码错误。
 */
function readFileVerified({
    fs = nodeFs,
    filePath,
    expectedSha256,
    expectedBytes,
    code = VAULT_ERROR_CODES.BACKUP_VERIFY_FAILED,
}) {
    let data;
    try {
        data = fs.readFileSync(filePath);
    } catch (error) {
        throw createVaultError(code, '读取文件失败。', { stage: 'backup-read', fsCode: error?.code || null });
    }
    const digest = createHash('sha256').update(data).digest('hex');
    if (digest !== expectedSha256 || data.length !== expectedBytes) {
        throw createVaultError(code, '文件摘要或字节数与清单不符。', {
            stage: 'backup-read-verify',
            expectedSha256,
            expectedBytes,
            actualSha256: digest,
            actualBytes: data.length,
        });
    }
    return data;
}

/**
 * 把复制原语绑定到指定的文件系统门面，供流程默认注入。
 * @param {Object} fs 文件系统门面。
 * @returns {{copyFileVerified: Function, hashFileAt: Function, readFileVerified: Function}} 已绑定工具。
 */
function createCopyTools(fs = nodeFs) {
    return Object.freeze({
        /**
         * @param {{sourcePath: string, targetPath: string, expectedSha256: string, expectedBytes: number, code?: string}} options 参数。
         * @returns {{sha256: string, bytes: number}} 目标文件摘要与字节数。
         */
        copyFileVerified: (options) => copyFileVerified({ fs, ...options }),
        /**
         * @param {string} filePath 绝对路径。
         * @returns {{sha256: string, bytes: number}} 摘要与字节数。
         */
        hashFileAt: (filePath) => hashFile(fs, filePath),
        /**
         * @param {{filePath: string, expectedSha256: string, expectedBytes: number, code?: string}} options 参数。
         * @returns {Buffer} 已校验字节。
         */
        readFileVerified: (options) => readFileVerified({ fs, ...options }),
    });
}

module.exports = {
    copyFileVerified,
    hashFile,
    readFileVerified,
    createCopyTools,
};
