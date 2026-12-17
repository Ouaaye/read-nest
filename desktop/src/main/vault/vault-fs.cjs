/**
 * @module desktop/main/vault/vault-fs
 * @description 金库底层文件原语：独占暂存写入、大小与摘要校验、句柄刷新关闭、不可变对象发布、
 * 同目录临时文件 + 同卷替换、以及受控回读。所有原语都接受可注入的文件系统门面，供故障注入测试使用。
 *
 * 输入：`createVaultFs({ fs, sleep, maxReplaceAttempts, replaceDelayMs })`；各方法接收绝对路径、字节与期望摘要。
 * 输出：暂存路径、已发布/复用标记、已校验字节，或带稳定码的 `DesktopVaultError`。
 * 副作用：在金库内创建目录、暂存文件、不可变对象与指针临时文件；绝不先删目标、绝不跨卷移动、
 * 绝不以截断方式原地改写既有文件。
 * 边界：对象发布遇到已存在目标时先重新校验摘要，一致则复用、不一致则报 `object-conflict`；
 * 目录句柄刷新在 Windows 上不受支持时返回状态字符串，不伪装成已刷新。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { VAULT_ERROR_CODES, createVaultError } = require('./vault-errors.cjs');

/** 流式读写分块；1 MiB 兼顾大文件内存边界与系统调用开销。 */
const CHUNK_BYTES = 1024 * 1024;

/** 同卷替换遇到共享锁/占用时的有限重试次数。 */
const DEFAULT_MAX_REPLACE_ATTEMPTS = 3;

/** 重试间隔（毫秒）。 */
const DEFAULT_REPLACE_DELAY_MS = 40;

/** 可重试的 Windows 占用类错误码。 */
const RETRYABLE_FS_CODES = Object.freeze(['EBUSY', 'EPERM', 'EACCES']);

/**
 * @param {Buffer} buffer 待摘要字节。
 * @returns {string} 64 位小写十六进制 SHA-256。
 */
function sha256Hex(buffer) {
    return createHash('sha256').update(buffer).digest('hex');
}

/**
 * 分块同步计算文件摘要，不把整文件读进内存。
 * @param {Object} fs 文件系统门面。
 * @param {string} filePath 绝对路径。
 * @returns {{sha256: string, bytes: number}} 摘要与字节数。
 */
function hashFileSync(fs, filePath) {
    const hash = createHash('sha256');
    const handle = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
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
 * 分块读取已打开的文件，同时可将每块完整写入暂存句柄。
 * @param {import('node:fs/promises').FileHandle} source 读句柄。
 * @param {import('node:fs/promises').FileHandle} [target] 写句柄。
 * @returns {Promise<{sha256: string, bytes: number}>} 实读摘要与字节数。
 */
async function digestChunks(source, target) {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    let total = 0;
    for (;;) {
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
        if (bytesRead === 0) break;
        if (target) {
            let offset = 0;
            while (offset < bytesRead) {
                const { bytesWritten } = await target.write(buffer, offset, bytesRead - offset, total + offset);
                if (bytesWritten === 0) throw new Error('暂存文件写入未前进。');
                offset += bytesWritten;
            }
        }
        hash.update(buffer.subarray(0, bytesRead));
        total += bytesRead;
    }
    return { sha256: hash.digest('hex'), bytes: total };
}

/**
 * 把缓冲区完整写入句柄，处理短写。
 * @param {Object} fs 文件系统门面。
 * @param {number} handle 已打开的写句柄。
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
 * @param {unknown} error 底层错误。
 * @param {string} code 本子系统稳定码。
 * @param {string} stage 时序阶段标签。
 * @param {Object} [extra] 补充诊断。
 * @returns {Error} 带 `detail.fsCode` 的 `DesktopVaultError`。
 */
function wrapFsError(error, code, stage, extra = {}) {
    return createVaultError(code, `${stage} 失败：${error?.code || error?.message || error}`, {
        stage,
        fsCode: error?.code || null,
        ...extra,
    });
}

/**
 * 创建金库文件原语。
 * @param {{fs?: Object, sleep?: Function, maxReplaceAttempts?: number, replaceDelayMs?: number}} [options] 依赖与重试参数。
 * @returns {Readonly<Object>} 原语集合。
 */
function createVaultFs({
    fs = nodeFs,
    sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    maxReplaceAttempts = DEFAULT_MAX_REPLACE_ATTEMPTS,
    replaceDelayMs = DEFAULT_REPLACE_DELAY_MS,
} = {}) {
    /**
     * @param {string} dir 目录绝对路径。
     * @returns {void}
     */
    function ensureDir(dir) {
        fs.mkdirSync(dir, { recursive: true });
    }

    /**
     * 独占创建本次操作的暂存目录；已存在即失败，不复用他人暂存。
     * @param {string} stagingRoot `staging/` 绝对路径。
     * @param {string} operationId 操作 ID。
     * @returns {string} 暂存目录绝对路径。
     * @throws {Error} 已存在或创建失败时抛 `staging-failed`。
     */
    function createStagingArea(stagingRoot, operationId) {
        const dir = path.join(stagingRoot, operationId);
        // 调用方用 `wx`/占位文件判断是否已存在于自己的操作目录时，需要 `staging/` 本身先存在；
        // 这里只在缺失时建目录，不重置已存在的目录，也不复用他人暂存。
        fs.mkdirSync(stagingRoot, { recursive: true });
        try {
            fs.mkdirSync(dir, { recursive: false });
        } catch (error) {
            throw wrapFsError(error, VAULT_ERROR_CODES.STAGING_FAILED, 'staging', { operationId });
        }
        return dir;
    }

    /**
     * 写入暂存文件并校验大小与摘要。
     * @param {{stagingDir: string, name: string, data: Buffer, expectedSha256: string, expectedBytes: number}} options 写入参数。
     * @returns {string} 暂存文件绝对路径。
     * @throws {Error} 写入失败抛 `staging-failed`；校验不符抛 `write-verify-failed`。
     */
    function writeStagedFile({ stagingDir, name, data, expectedSha256, expectedBytes }) {
        const stagedPath = path.join(stagingDir, name);
        let handle;
        try {
            handle = fs.openSync(stagedPath, 'wx');
            writeAll(fs, handle, data, 0);
            fs.fsyncSync(handle);
        } catch (error) {
            throw wrapFsError(error, VAULT_ERROR_CODES.STAGING_FAILED, 'staging-write', { name });
        } finally {
            if (handle !== undefined) fs.closeSync(handle);
        }
        const actual = hashFileSync(fs, stagedPath);
        if (actual.sha256 !== expectedSha256 || actual.bytes !== expectedBytes) {
            throw createVaultError(VAULT_ERROR_CODES.WRITE_VERIFY_FAILED, '暂存文件大小或摘要不符。', {
                stage: 'staging-verify',
                name,
                expectedSha256,
                actualSha256: actual.sha256,
                expectedBytes,
                actualBytes: actual.bytes,
            });
        }
        return stagedPath;
    }

    /**
     * 异步实读文件，分块计算摘要并关闭源句柄。
     * @param {string} filePath 文件绝对路径。
     * @returns {Promise<{sha256: string, bytes: number}>} 摘要与字节数。
     */
    async function hashFileAsync(filePath) {
        const source = await fs.promises.open(filePath, 'r');
        try {
            return await digestChunks(source);
        } finally {
            await source.close();
        }
    }

    /**
     * 把只读源异步复制进独占暂存，刷新关闭后校验摘要。
     * @param {{sourcePath: string, stagedPath: string, expectedSha256: string}} options 复制参数。
     * @returns {Promise<{sha256: string, bytes: number}>} 暂存副本摘要与字节数。
     * @throws {Error} 复制失败抛 `staging-failed`；摘要不符抛 `source-changed`。
     */
    async function copySourceToStaging({ sourcePath, stagedPath, expectedSha256 }) {
        let copied;
        try {
            const source = await fs.promises.open(sourcePath, 'r');
            try {
                const target = await fs.promises.open(stagedPath, 'wx');
                try {
                    copied = await digestChunks(source, target);
                    await target.sync();
                } finally {
                    await target.close();
                }
            } finally {
                await source.close();
            }
        } catch (error) {
            throw wrapFsError(error, VAULT_ERROR_CODES.STAGING_FAILED, 'staging-copy', { sourcePath });
        }
        if (copied.sha256 !== expectedSha256) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_CHANGED, '复制期间源文件发生变化，中止导入。', {
                stage: 'staging-copy-verify',
                expectedSha256,
                actualSha256: copied.sha256,
            });
        }
        return copied;
    }

    /**
     * 同卷重命名，共享锁/占用时有限重试。
     * @param {string} from 源绝对路径。
     * @param {string} to 目标绝对路径。
     * @param {string} stage 阶段标签。
     * @param {string} code 失败时使用的稳定码。
     * @returns {Promise<void>} 重命名完成。
     * @throws {Error} 重试耗尽或遇到不可重试错误时抛出。
     */
    async function renameWithRetry(from, to, stage, code) {
        for (let attempt = 1; attempt <= maxReplaceAttempts; attempt += 1) {
            try {
                fs.renameSync(from, to);
                return;
            } catch (error) {
                const retryable = RETRYABLE_FS_CODES.includes(error?.code);
                if (!retryable || attempt === maxReplaceAttempts) {
                    throw wrapFsError(error, code, stage, { attempt, maxReplaceAttempts });
                }
                await sleep(replaceDelayMs);
            }
        }
    }

    /**
     * 发布不可变对象：目标已存在则先重新校验摘要，一致复用、不一致报冲突，绝不覆盖。
     * @param {{stagedPath: string, target: string, expectedSha256: string, expectedBytes: number, code: string}} options 发布参数。
     * @returns {Promise<{published: boolean}>} 是否真正落位（`false` 表示复用既有对象）。
     * @throws {Error} 冲突抛 `object-conflict`；落位或校验失败抛传入的 `code`。
     */
    async function publishImmutable({ stagedPath, target, expectedSha256, expectedBytes, code }) {
        let existing = null;
        try {
            existing = await hashFileAsync(target);
        } catch (error) {
            if (error?.code !== 'ENOENT') throw wrapFsError(error, code, 'object-probe', { target });
        }
        if (existing) {
            if (existing.sha256 !== expectedSha256 || existing.bytes !== expectedBytes) {
                throw createVaultError(VAULT_ERROR_CODES.OBJECT_CONFLICT, '目标对象已存在且内容不一致，拒绝覆盖。', {
                    stage: 'object-probe',
                    target,
                    expectedSha256,
                    actualSha256: existing.sha256,
                });
            }
            return { published: false };
        }
        ensureDir(path.dirname(target));
        await renameWithRetry(stagedPath, target, 'object-publish', code);
        const actual = await hashFileAsync(target);
        if (actual.sha256 !== expectedSha256 || actual.bytes !== expectedBytes) {
            // 目标由本次发布刚落位（探测阶段确认此前不存在），校验不符即移除，
            // 不让坏对象滞留在 objects/ 下被后续引用或误当已发布副本。
            const residue = removeQuietly(target);
            throw createVaultError(VAULT_ERROR_CODES.WRITE_VERIFY_FAILED, '已发布对象的大小或摘要不符。', {
                stage: 'object-verify',
                target,
                expectedSha256,
                actualSha256: actual.sha256,
                residue,
            });
        }
        return { published: true };
    }

    /**
     * 同目录临时文件 + 同卷替换：先写临时文件并刷新关闭，再原子替换目标；不做回读（回读由调用方分类）。
     * @param {{target: string, tempName: string, data: Buffer, expectedSha256: string, expectedBytes: number, code: string}} options 替换参数。
     * @returns {Promise<{tempPath: string}>} 已被替换掉的临时文件路径（替换成功后不再存在）。
     * @throws {Error} 临时文件写入、校验或替换失败时抛传入的 `code`。
     */
    async function replaceFileAtomically({ target, tempName, data, expectedSha256, expectedBytes, code }) {
        const tempPath = path.join(path.dirname(target), tempName);
        let handle;
        try {
            handle = fs.openSync(tempPath, 'wx');
            writeAll(fs, handle, data, 0);
            fs.fsyncSync(handle);
        } catch (error) {
            throw wrapFsError(error, code, 'replace-temp-write', { target });
        } finally {
            if (handle !== undefined) fs.closeSync(handle);
        }
        const staged = hashFileSync(fs, tempPath);
        if (staged.sha256 !== expectedSha256 || staged.bytes !== expectedBytes) {
            throw createVaultError(VAULT_ERROR_CODES.WRITE_VERIFY_FAILED, '指针临时文件大小或摘要不符。', {
                stage: 'replace-temp-verify',
                target,
                expectedSha256,
                actualSha256: staged.sha256,
            });
        }
        await renameWithRetry(tempPath, target, 'replace', code);
        return { tempPath };
    }

    /**
     * 读取并校验既有文件的大小与摘要。
     * @param {{target: string, expectedSha256: string, expectedBytes: number, code: string}} options 读取参数。
     * @returns {Buffer} 已校验字节。
     * @throws {Error} 缺失、不可读或校验不符时抛传入的 `code`。
     */
    function readVerified({ target, expectedSha256, expectedBytes, code }) {
        let actual;
        try {
            actual = hashFileSync(fs, target);
        } catch (error) {
            throw wrapFsError(error, code, 'read-verified', { target });
        }
        if (actual.sha256 !== expectedSha256 || actual.bytes !== expectedBytes) {
            throw createVaultError(code, '文件大小或摘要与引用不符。', {
                stage: 'read-verified',
                target,
                expectedSha256,
                actualSha256: actual.sha256,
                expectedBytes,
                actualBytes: actual.bytes,
            });
        }
        return fs.readFileSync(target);
    }

    /**
     * 读取文本文件。
     * @param {{target: string, missingCode: string, unreadableCode: string}} options 读取参数。
     * @returns {string} UTF-8 文本。
     * @throws {Error} 缺失抛 `missingCode`，其他读取失败抛 `unreadableCode`。
     */
    function readTextFile({ target, missingCode, unreadableCode }) {
        try {
            return fs.readFileSync(target, 'utf8');
        } catch (error) {
            if (error?.code === 'ENOENT') throw wrapFsError(error, missingCode, 'read', { target });
            throw wrapFsError(error, unreadableCode, 'read', { target });
        }
    }

    /**
     * 尽力刷新目录项；Windows 上目录句柄刷新不受支持，返回状态字符串而不是成功。
     * @param {string} dir 目录绝对路径。
     * @returns {string} `'flushed'` 或 `unsupported:<fsCode>`。
     */
    function flushDirectory(dir) {
        let handle;
        try {
            handle = fs.openSync(dir, 'r');
            fs.fsyncSync(handle);
            return 'flushed';
        } catch (error) {
            return `unsupported:${error?.code || 'unknown'}`;
        } finally {
            if (handle !== undefined) {
                try {
                    fs.closeSync(handle);
                } catch {
                    // 关闭失败不影响已记录的刷新状态。
                }
            }
        }
    }

    /**
     * @param {string} dir 目录绝对路径。
     * @returns {string[]} 目录内条目名；目录不存在时返回空数组。
     */
    function listEntries(dir) {
        try {
            return fs.readdirSync(dir);
        } catch (error) {
            if (error?.code === 'ENOENT') return [];
            throw error;
        }
    }

    /**
     * 清理本方案自己留下的暂存子目录与指针临时文件。只按本模块生成的命名匹配，不删未知条目。
     * `stagingNames` 给出时只清理这些暂存子目录（提交失败路径用它限定「本次操作」的暂存）；
     * 缺省时才扫描整个 `staging/`。并发导入会各自先建暂存再入队，跨操作清扫会误删他人未提交的副本。
     * @param {{stagingRoot: string, pointerDir: string, pointerName: string, recoveryDir?: string, recoveryName?: string, stagingNames?: string[]}} options 清理目标。
     * @returns {{staging: string[], pointerTemps: string[], recoveryTemps: string[]}} 逐项清理结果。
     */
    function cleanupResidue({ stagingRoot, pointerDir, pointerName, recoveryDir, recoveryName, stagingNames }) {
        const pointerTempPattern = new RegExp(`^${pointerName.replace(/\./g, '\\.')}\\.[A-Za-z0-9_-]+\\.tmp$`);
        const stagingCandidates = Array.isArray(stagingNames)
            ? stagingNames.filter((name) => /^op_[A-Za-z0-9_-]+$/.test(name))
            : listEntries(stagingRoot).filter((name) => /^op_[A-Za-z0-9_-]+$/.test(name));
        const staging = stagingCandidates
            .map((name) => `${name}:${removeQuietly(path.join(stagingRoot, name))}`);
        const pointerTemps = listEntries(pointerDir)
            .filter((name) => pointerTempPattern.test(name))
            .map((name) => `${name}:${removeQuietly(path.join(pointerDir, name))}`);
        let recoveryTemps = [];
        if (recoveryDir && recoveryName) {
            const recoveryTempPattern = new RegExp(`^${recoveryName.replace(/\./g, '\\.')}\\.[A-Za-z0-9_-]+\\.tmp$`);
            recoveryTemps = listEntries(recoveryDir)
                .filter((name) => recoveryTempPattern.test(name))
                .map((name) => `${name}:${removeQuietly(path.join(recoveryDir, name))}`);
        }
        return { staging, pointerTemps, recoveryTemps };
    }

    /**
     * @param {string} target 待删除路径。
     * @returns {string} `'removed'` 或 `failed:<fsCode>`；只用于暂存与临时文件清理。
     */
    function removeQuietly(target) {
        try {
            fs.rmSync(target, { recursive: true, force: true });
            return 'removed';
        } catch (error) {
            return `failed:${error?.code || 'unknown'}`;
        }
    }

    /**
     * @param {string} target 待探测路径。
     * @returns {boolean} 路径是否存在；其他错误照常抛出。
     */
    function pathExists(target) {
        try {
            fs.lstatSync(target);
            return true;
        } catch (error) {
            if (error?.code === 'ENOENT') return false;
            throw error;
        }
    }

    return Object.freeze({
        ensureDir,
        createStagingArea,
        writeStagedFile,
        copySourceToStaging,
        publishImmutable,
        replaceFileAtomically,
        readVerified,
        readTextFile,
        flushDirectory,
        listEntries,
        removeQuietly,
        pathExists,
        cleanupResidue,
        hashFileAsync,
        hashFile: (filePath) => hashFileSync(fs, filePath),
    });
}

module.exports = {
    CHUNK_BYTES,
    DEFAULT_MAX_REPLACE_ATTEMPTS,
    DEFAULT_REPLACE_DELAY_MS,
    RETRYABLE_FS_CODES,
    sha256Hex,
    hashFileSync,
    createVaultFs,
};
