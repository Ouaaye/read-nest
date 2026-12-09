/**
 * @module desktop/main/export/export-destination
 * @description 导出目的地准入：把「临时目录语义 / 阅读伙伴目录」与「手工选定的目录」统一成 Main 侧不透明令牌。
 *
 * 输入：`createExportDestinations({ now, maxEntries })`；`register({ target, kind })` 由 Main 的目录选择器或
 * 显式目的地配置调用，令牌只在进程内有效。
 * 输出：令牌字符串，或 `resolveEntry(token)` 的登记项；`assertExportDirectory()` 对目标做安全判定。
 * 副作用：令牌表只占用进程内 Map；`assertExportDirectory()` 做只读探测，不创建目录、不改写字节。
 * 边界：
 *  - 本模块绝不写真实 `07-Highlights`、不写 `03/04/06`：调用方只能拿到「用户或配置明确给出」的目录，
 *    本模块不做任何默认金库镜像路径推断，也不枚举目录。
 *  - 目的地不得落在金库内、不得是符号链接/重解析点、不得含 NUL。
 *  - 目录不存在时不自动创建（首版导出不暗中写新目录）；由界面提示用户先建或改选。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { createVaultError, VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');

/** 令牌上限；与备份目的地同量级，避免长期运行无限增长。 */
const DEFAULT_MAX_ENTRIES = 32;

/** 目的地种类：`user`（手工选择）与 `reading-partner`（显式配置的阅读伙伴目录）。 */
const EXPORT_DESTINATION_KINDS = Object.freeze(['user', 'reading-partner']);

/**
 * 判定 `child` 是否等于 `parent` 或位于其内（大小写不敏感，匹配 Windows）。
 * @param {string} child 子路径。
 * @param {string} parent 父路径。
 * @returns {boolean} 判定结果。
 */
function isInside(child, parent) {
    const normalizedChild = path.resolve(child);
    const normalizedParent = path.resolve(parent);
    if (normalizedChild === normalizedParent) return true;
    const separator = normalizedParent.endsWith(path.sep) ? '' : path.sep;
    return normalizedChild.toLowerCase().startsWith((normalizedParent + separator).toLowerCase());
}

/**
 * 核验导出目录：存在、是目录、不是链接，且不与给定金库根重叠。
 * @param {{fs?: Object, vaultRoot?: string|null, directory: string}} options 判定参数。
 * @returns {{directory: string}} 规范化后的绝对路径。
 * @throws {Error} 目录缺失、不是目录、含链接或在金库内时抛稳定码。
 */
function assertExportDirectory({ fs = nodeFs, vaultRoot = null, directory }) {
    if (typeof directory !== 'string' || !directory.trim()) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目录不能为空。');
    }
    if (directory.includes('\0')) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目录含非法字符。');
    }
    let stats;
    try {
        stats = fs.lstatSync(directory);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目录不存在，请先创建或改选目录。', {
                reason: 'missing-directory',
            });
        }
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目录不可访问。', {
            reason: error?.code || 'unknown',
        });
    }
    if (stats.isSymbolicLink()) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '拒绝链接或重解析点作为导出目录。', {
            reason: 'reparse-point',
        });
    }
    if (!stats.isDirectory()) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目的地必须是目录。', { reason: 'not-directory' });
    }
    const realDirectory = fs.realpathSync(directory);
    if (vaultRoot) {
        const realVault = fs.realpathSync(vaultRoot);
        if (isInside(realDirectory, realVault)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目录不能位于金库之内。', {
                reason: 'inside-vault',
            });
        }
    }
    return { directory: realDirectory };
}

/**
 * 创建导出目的地令牌表。
 * @param {{now?: Function, maxEntries?: number}} [options] 依赖。
 * @returns {Readonly<{register: Function, resolve: Function, resolveEntry: Function, forget: Function, clear: Function}>} 令牌表。
 */
function createExportDestinations({ now = () => new Date().toISOString(), maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    const entries = new Map();

    /**
     * @param {{target: string, kind?: string}} options 目标与种类。
     * @returns {string} 令牌。
     */
    function register({ target, kind = 'user' }) {
        if (typeof target !== 'string' || !target) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目的地必须是非空路径。');
        }
        if (!EXPORT_DESTINATION_KINDS.includes(kind)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目的地种类不在白名单内。', { kind });
        }
        const token = `ep_${randomBytes(16).toString('hex')}`;
        entries.set(token, { token, target, kind, registeredAt: now() });
        if (entries.size > maxEntries) {
            const oldest = [...entries.keys()][0];
            entries.delete(oldest);
        }
        return token;
    }

    /**
     * @param {unknown} token 令牌。
     * @returns {Object|null} 登记项。
     */
    function resolveEntry(token) {
        if (typeof token !== 'string') return null;
        return entries.get(token) || null;
    }

    /**
     * @param {unknown} token 令牌。
     * @returns {string|null} 绝对路径。
     */
    function resolve(token) {
        const entry = resolveEntry(token);
        return entry ? entry.target : null;
    }

    /**
     * @param {unknown} token 令牌。
     * @returns {boolean} 是否移除。
     */
    function forget(token) {
        if (typeof token !== 'string') return false;
        return entries.delete(token);
    }

    /**
     * @returns {void}
     */
    function clear() {
        entries.clear();
    }

    return Object.freeze({ register, resolve, resolveEntry, forget, clear });
}

module.exports = {
    DEFAULT_MAX_ENTRIES,
    EXPORT_DESTINATION_KINDS,
    isInside,
    assertExportDirectory,
    createExportDestinations,
};
