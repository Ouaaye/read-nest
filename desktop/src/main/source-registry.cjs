/**
 * @module desktop/main/source-registry
 * @description Main 侧只读书源登记表：把用户选定的原书路径换成不透明令牌，渲染进程永远拿不到可任意访问的路径。
 *
 * 输入：`createSourceRegistry({ fs, now, maxSourceBytes })`；`register({ filePath, displayName })` 由 Main 的文件选择器调用。
 * 输出：`{ ok: true, value: { sourceToken, displayName, bytes } }`、`{ ok: false, code, message }`，或 `resolve()` 的登记项。
 * 副作用：只在进程内 Map 登记，不复制、不改写、不删除源文件；模块导入不触碰磁盘。
 * 边界：源必须是存在的普通文件且大小在上限内；令牌不是权限凭证，只在本进程有效，进程退出即失效；
 * 渲染进程只能传令牌，不能传路径，路径校验与选择都由 Main 完成。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { VAULT_ERROR_CODES } = require('./vault/vault-errors.cjs');

/** 单本原书大小上限；超过即拒绝导入，避免无边界地把整库正文塞进内存与暂存。 */
const DEFAULT_MAX_SOURCE_BYTES = 512 * 1024 * 1024;

/**
 * 创建书源登记表。
 * @param {{fs?: Object, now?: Function, maxSourceBytes?: number}} [options] 依赖与大小上限。
 * @returns {Readonly<{register: Function, resolve: Function, forget: Function, clear: Function}>} 登记表。
 */
function createSourceRegistry({
    fs = nodeFs,
    now = () => new Date().toISOString(),
    maxSourceBytes = DEFAULT_MAX_SOURCE_BYTES,
} = {}) {
    const entries = new Map();

    /**
     * 登记一个只读书源。
     * @param {{filePath: string, displayName?: string}} options 源路径与展示名。
     * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string}} 登记结果。
     */
    function register({ filePath, displayName }) {
        if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
            return { ok: false, code: VAULT_ERROR_CODES.INVALID_ARGUMENT, message: '书源路径必须是绝对路径。' };
        }
        let realPath;
        let stats;
        try {
            realPath = fs.realpathSync(filePath);
            stats = fs.statSync(realPath);
        } catch (error) {
            return { ok: false, code: VAULT_ERROR_CODES.SOURCE_NOT_FOUND, message: '书源不存在或不可访问。', detail: { fsCode: error?.code || null } };
        }
        if (!stats.isFile()) {
            return { ok: false, code: VAULT_ERROR_CODES.SOURCE_NOT_FOUND, message: '书源不是普通文件。' };
        }
        if (stats.size <= 0) {
            return { ok: false, code: VAULT_ERROR_CODES.SOURCE_NOT_FOUND, message: '书源为空文件。' };
        }
        if (stats.size > maxSourceBytes) {
            return { ok: false, code: VAULT_ERROR_CODES.SOURCE_TOO_LARGE, message: '书源超过首版大小上限。', detail: { bytes: stats.size, maxSourceBytes } };
        }
        const sourceToken = `src_${randomBytes(16).toString('hex')}`;
        const entry = {
            sourceToken,
            realPath,
            fileName: path.basename(realPath),
            displayName: typeof displayName === 'string' && displayName ? displayName : path.basename(realPath),
            bytes: stats.size,
            registeredAt: now(),
        };
        entries.set(sourceToken, entry);
        return { ok: true, value: { sourceToken, displayName: entry.displayName, bytes: entry.bytes } };
    }

    /**
     * @param {unknown} sourceToken 令牌。
     * @returns {Object|null} 登记项；未登记返回 null。
     */
    function resolve(sourceToken) {
        if (typeof sourceToken !== 'string') return null;
        return entries.get(sourceToken) || null;
    }

    /**
     * @param {string} sourceToken 令牌。
     * @returns {boolean} 是否存在并已移除。
     */
    function forget(sourceToken) {
        return entries.delete(sourceToken);
    }

    /**
     * @returns {void}
     */
    function clear() {
        entries.clear();
    }

    return Object.freeze({ register, resolve, forget, clear });
}

module.exports = {
    DEFAULT_MAX_SOURCE_BYTES,
    createSourceRegistry,
};
