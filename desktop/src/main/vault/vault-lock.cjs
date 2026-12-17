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
const { createHash, randomUUID } = require('node:crypto');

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
 * 独占移走已检查的锁实例。旧 owner 内容决定首个接管位，含令牌的新 owner 有独立接管位。
 * 已死接管者的记录决定下一个接管位，进程中途退出后可继续接管。
 * @param {{fs: Object, lockDir: string, observedOwner: string, isProcessAlive: Function, token: string}} options 接管依赖。
 * @returns {void} 成功后原锁路径可重新竞争创建。
 * @throws {Error} 实例变化、接管位被占或文件系统操作失败时拒绝接管。
 */
function isolateStaleLock({ fs, lockDir, observedOwner, isProcessAlive, token }) {
    const ownerPath = path.join(lockDir, OWNER_FILE);
    const candidate = `${lockDir}.claim-${token}`;
    const isolatedDir = `${lockDir}.stale-${token}`;
    const claim = JSON.stringify({ pid: process.pid, token });
    const assertObservedOwner = () => {
        if (fs.readFileSync(ownerPath, 'utf8') !== observedOwner) {
            throw Object.assign(new Error('金库锁实例已变化。'), { code: 'EEXIST' });
        }
    };
    fs.writeFileSync(candidate, claim, { encoding: 'utf8', flag: 'wx' });
    let claimPath;
    let claimed = false;
    let isolated = false;
    try {
        let predecessor = observedOwner;
        while (!claimed) {
            assertObservedOwner();
            const key = createHash('sha256').update(predecessor).digest('hex');
            claimPath = path.join(lockDir, `takeover-${key}`);
            try {
                fs.linkSync(candidate, claimPath);
                claimed = true;
            } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
                predecessor = fs.readFileSync(claimPath, 'utf8');
                const previousClaim = JSON.parse(predecessor);
                if (!Number.isSafeInteger(previousClaim?.pid) || previousClaim.pid <= 0
                    || previousClaim.pid === process.pid || isProcessAlive(previousClaim.pid)) throw error;
            }
        }
        assertObservedOwner();
        fs.renameSync(lockDir, isolatedDir);
        isolated = true;
    } finally {
        try {
            fs.unlinkSync(candidate);
            if (isolated) {
                fs.rmSync(isolatedDir, { recursive: true, force: true });
            } else if (claimed && fs.readFileSync(claimPath, 'utf8') === claim) {
                fs.unlinkSync(claimPath);
            }
        } catch (error) {
            console.error(`[vault-lock] 清理接管临时项失败：${lockDir}`, error);
        }
    }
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
    const token = randomUUID();
    let staleRecovered = false;

    try {
        fs.mkdirSync(lockDir, { recursive: false });
    } catch (error) {
        if (error?.code !== 'EEXIST') {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '无法创建金库锁。', { fsCode: error?.code || null });
        }
        const ownerPath = path.join(lockDir, OWNER_FILE);
        let observedOwner;
        let owner;
        try {
            observedOwner = fs.readFileSync(ownerPath, 'utf8');
            owner = JSON.parse(observedOwner);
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
        try {
            isolateStaleLock({ fs, lockDir, observedOwner, isProcessAlive, token });
            fs.mkdirSync(lockDir, { recursive: false });
            staleRecovered = true;
            console.error(`[vault-lock] 接管已死进程 ${owner?.pid} 留下的锁：${lockDir}`);
        } catch (retryError) {
            return reject(VAULT_ERROR_CODES.VAULT_LOCKED, '接管陈旧金库锁失败。', { lockDir, fsCode: retryError?.code || null });
        }
    }

    const ownerPath = path.join(lockDir, OWNER_FILE);
    const owner = { pid: process.pid, vaultRoot, acquiredAt: now(), token };
    try {
        fs.writeFileSync(ownerPath, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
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
                if (JSON.parse(fs.readFileSync(ownerPath, 'utf8'))?.token !== token) return 'failed:owner-mismatch';
                fs.rmSync(lockDir, { recursive: true, force: true });
                return 'released';
            } catch (error) {
                if (error?.code === 'ENOENT' && !fs.existsSync(lockDir)) return 'released';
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
