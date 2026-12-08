/**
 * @module desktop/main/backup/backup-destinations
 * @description Main 侧目的地/备份包令牌表：把用户在系统选择器里选的目录换成不透明令牌，渲染进程拿不到文件系统路径。
 *
 * 输入：`createBackupDestinations({ now, maxEntries })`；`register({ target, kind, packageName })` 由 Main 的目录选择器调用。
 * 输出：令牌字符串，或 `resolveEntry(token)` 的登记项（绝对路径 + 选定时的包名）。
 * 副作用：只在进程内 Map 登记，不创建、不改写任何目录；进程退出即失效。
 * 边界：令牌不是权限凭证，只用于避免把绝对路径下发到渲染进程；路径本身仍要经 `backup-paths` 准入判定。
 * 选定时的包名与目的地一起登记：生成备份时沿用同一个包名，避免「界面显示的名字」与「最终落盘的名字」因取时漂移。
 */

'use strict';

const { randomBytes } = require('node:crypto');

/** 令牌登记上限；超出淘汰最旧一条，避免长期运行无限增长。 */
const DEFAULT_MAX_ENTRIES = 32;

/**
 * 创建令牌表。
 * @param {{now?: Function, maxEntries?: number}} [options] 依赖。
 * @returns {Readonly<{register: Function, resolve: Function, resolveEntry: Function, clear: Function}>} 令牌表。
 */
function createBackupDestinations({ now = () => new Date().toISOString(), maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    const entries = new Map();

    /**
     * @param {{target: string, kind?: string, packageName?: string}} options 目标绝对路径与种类（`destination` / `package`）。
     * @returns {string} 令牌。
     */
    function register({ target, kind = 'destination', packageName }) {
        if (typeof target !== 'string' || !target) {
            throw new Error('目的地令牌必须登记非空绝对路径。');
        }
        const token = `bp_${randomBytes(16).toString('hex')}`;
        entries.set(token, {
            token,
            target,
            kind,
            packageName: typeof packageName === 'string' && packageName ? packageName : null,
            registeredAt: now(),
        });
        if (entries.size > maxEntries) {
            const oldest = [...entries.keys()][0];
            entries.delete(oldest);
        }
        return token;
    }

    /**
     * @param {unknown} token 令牌。
     * @returns {Object|null} 登记项；未知返回 null。
     */
    function resolveEntry(token) {
        if (typeof token !== 'string') return null;
        return entries.get(token) || null;
    }

    /**
     * @param {unknown} token 令牌。
     * @returns {string|null} 登记的绝对路径；未知返回 null。
     */
    function resolve(token) {
        const entry = resolveEntry(token);
        return entry ? entry.target : null;
    }

    /**
     * 移除单个令牌（一次性消费），不影响同进程内其它已选定的目的地/包。
     * @param {unknown} token 令牌。
     * @returns {boolean} 是否确实移除。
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
    createBackupDestinations,
};
