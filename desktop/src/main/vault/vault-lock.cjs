/**
 * @module desktop/main/vault/vault-lock
 * @description 金库写锁：保证同一金库只有一家写者。锁落在应用资料目录而不是金库内，随金库备份不带走。
 *
 * 输入：`acquireVaultLock({ appDataRoot, vaultRoot, fs, now, isProcessAlive })`。
 * 输出：`{ ok: true, lockDir, staleRecovered, release }` 或 `{ ok: false, code, message, detail }`。
 * 副作用：在 `<appDataRoot>/locks/` 下独占创建 `vault-<sha256(realRoot)>.lock/` 并写 `owner.json`；`release()` 删除该目录。
 * 边界：锁属机器性文件，不进金库、不进备份；持有者进程仍存活时一律拒绝，不抢占；
 * 只有确认持有者进程已死才接管，并记 `staleRecovered` 供审计；`owner.json` 不可读时按拒绝处理。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const { VAULT_ERROR_CODES } = require('./vault-errors.cjs');

/** 锁目录下记录持有者的文件名。 */
const OWNER_FILE = 'owner.json';

/**
 * @param {number} pid 进程号。
 * @returns {boolean} 进程是否仍存活；`EPERM` 视为存活。
 */
function defaultIsProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error?.code === 'EPERM';
    }
}

/**
 * @param {string} realRoot 金库真实路径。
 * @returns {string} 锁目录名。
 */
function lockDirName(realRoot) {
    const key = createHash('sha256').update(realRoot, 'utf8').digest('hex');
    return `vault-${key}.lock`;
}

/**
 * @param {string} code 稳定错误码。
 * @param {string} message 可展示文案。
 * @param {Object} [detail] 结构化补充。
 * @returns {{ok: false, code: string, message: string, detail: Object}} 拒绝结果。
 */
function reject(code, message, detail = {}) {
    return { ok: false, code, message, detail };
}

/**
 * 获取金库写锁。
 * @param {{appDataRoot: string, vaultRoot: string, fs?: Object, now?: Function, isProcessAlive?: Function}} options 依赖。
 * @returns {{ok: true, lockDir: string, staleRecovered: boolean, release: Function}|{ok: false, code: string, message: string, detail: Object}} 结果。
 */
function acquireVaultLock({
    appDataRoot,
    vaultRoot,
    fs = nodeFs,
    now = () => new Date().toISOString(),
    isProcessAlive = defaultIsProcessAlive,
}) {
    const locksDir = path.join(appDataRoot, 'locks');
    try {
        fs.mkdirSync(locksDir, { recursive: true });
    } catch (error) {
        return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '无法创建锁目录。', { fsCode: error?.code || null });
    }

    const lockDir = path.join(locksDir, lockDirName(vaultRoot));
    let staleRecovered = false;

    try {
        fs.mkdirSync(lockDir, { recursive: false });
    } catch (error) {
        if (error?.code !== 'EEXIST') {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '无法创建金库锁。', { fsCode: error?.code || null });
        }
        const ownerPath = path.join(lockDir, OWNER_FILE);
        let owner;
        try {
            owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
        } catch {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '金库锁持有者信息不可读，拒绝接管。', { lockDir });
        }
        // 比较解析后的真实路径：同一目录的 `C:\A` / `c:\a` / 尾随分隔符不应被当成另一把锁。
        if (typeof owner?.vaultRoot !== 'string' || path.resolve(owner.vaultRoot) !== path.resolve(vaultRoot)) {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '金库锁指向另一个目录，拒绝接管。', { lockDir, ownerRoot: owner?.vaultRoot });
        }
        if (isProcessAlive(owner?.pid)) {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '金库正被另一个进程写入。', { lockDir, pid: owner?.pid });
        }
        console.error(`[vault-lock] 接管已死进程 ${owner?.pid} 留下的锁：${lockDir}`);
        staleRecovered = true;
        try {
            fs.rmSync(lockDir, { recursive: true, force: true });
            fs.mkdirSync(lockDir, { recursive: false });
        } catch (retryError) {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '接管陈旧金库锁失败。', { lockDir, fsCode: retryError?.code || null });
        }
    }

    const owner = { pid: process.pid, vaultRoot, acquiredAt: now() };
    try {
        fs.writeFileSync(path.join(lockDir, OWNER_FILE), `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    } catch (error) {
        fs.rmSync(lockDir, { recursive: true, force: true });
        return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '无法写入金库锁持有者信息。', { fsCode: error?.code || null });
    }

    return {
        ok: true,
        lockDir,
        staleRecovered,
        release: () => {
            try {
                fs.rmSync(lockDir, { recursive: true, force: true });
                return 'released';
            } catch (error) {
                console.error(`[vault-lock] 释放锁失败：${lockDir}`, error);
                return `failed:${error?.code || 'unknown'}`;
            }
        },
    };
}

module.exports = {
    OWNER_FILE,
    defaultIsProcessAlive,
    lockDirName,
    acquireVaultLock,
};
