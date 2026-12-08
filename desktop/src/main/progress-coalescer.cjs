/**
 * @module desktop/main/progress-coalescer
 * @description 阅读进度写入合并器：把频繁的进度保存请求合并成一次提交，并且只在提交完成后才宣布持久化成功。
 *
 * 输入：`createProgressCoalescer({ commit, delayMs })`；`submit({ recordId, versionId, position })`。
 * 输出：`Promise<{revision, manifestSha256}>`，兑现时对应进度已经提交；失败时全部等待者收到同一个错误。
 * 副作用：进程内暂存待提交进度，并在延迟窗口结束时调用一次注入的 `commit(updates)`。
 * 边界：同一记录只保留最新一条进度；版本变化的旧待提交进度以 `version-mismatch` 拒绝，不静默丢弃；
 * 合并窗口内不产生任何提交；`flushNow()` 用于退出前刷新，失败明确回报，不伪装成已保存；
 * `discardAll()` 只用于恢复切换这类「旧会话必须失效」的场合：全部等待者收到明确失败，不得静默当作已保存。
 */

'use strict';

const { VAULT_ERROR_CODES, createVaultError } = require('./vault/vault-errors.cjs');

/** 默认合并窗口（毫秒）。 */
const DEFAULT_DELAY_MS = 400;

/**
 * 创建进度合并器。
 * @param {{commit: Function, delayMs?: number}} options `commit(updates)` 返回 `Promise<{revision, manifestSha256}>`。
 * @returns {Readonly<{submit: Function, flushNow: Function, pendingCount: Function}>} 合并器。
 */
function createProgressCoalescer({ commit, delayMs = DEFAULT_DELAY_MS }) {
    const pending = new Map();
    let timer = null;
    let inFlight = null;
    let lastFlushError = null;

    /**
     * @param {string} recordId 记录键。
     * @param {string} versionId 版本 ID。
     * @param {Object|null} position 位置。
     * @param {Array<{resolve: Function, reject: Function}>} waiters 等待者。
     * @returns {void}
     */
    function rejectWaiters(waiters, error) {
        for (const waiter of waiters) waiter.reject(error);
    }

    /**
     * @returns {void}
     */
    function schedule() {
        if (timer || inFlight) return;
        timer = setTimeout(() => {
            timer = null;
            flush();
        }, delayMs);
        if (typeof timer.unref === 'function') timer.unref();
    }

    /**
     * 提交当前全部待写进度。
     * @returns {Promise<void>} 本次提交结束。
     */
    function flush() {
        if (inFlight) return inFlight;
        if (pending.size === 0) return Promise.resolve();

        const batch = [...pending.values()];
        pending.clear();
        const updates = batch.map((entry) => ({
            recordId: entry.recordId,
            versionId: entry.versionId,
            position: entry.position,
        }));

        inFlight = Promise.resolve()
            .then(() => commit(updates))
            .then((committed) => {
                for (const entry of batch) {
                    for (const waiter of entry.waiters) waiter.resolve(committed);
                }
            })
            .catch((error) => {
                lastFlushError = error;
                for (const entry of batch) rejectWaiters(entry.waiters, error);
            })
            .finally(() => {
                inFlight = null;
                if (pending.size > 0) schedule();
            });
        return inFlight;
    }

    /**
     * 提交一条进度保存请求。
     * @param {{recordId: string, versionId: string, position: Object|null}} update 进度。
     * @returns {Promise<{revision: number, manifestSha256: string}>} 已提交结果。
     */
    function submit(update) {
        const existing = pending.get(update.recordId);
        if (existing && existing.versionId !== update.versionId) {
            pending.delete(update.recordId);
            rejectWaiters(existing.waiters, createVaultError(
                VAULT_ERROR_CODES.VERSION_MISMATCH,
                '待提交进度绑定的版本已变化，丢弃旧版本进度。',
                { recordId: update.recordId, staleVersionId: existing.versionId, currentVersionId: update.versionId },
            ));
        }

        return new Promise((resolve, reject) => {
            const entry = pending.get(update.recordId) || {
                recordId: update.recordId,
                versionId: update.versionId,
                position: null,
                waiters: [],
            };
            entry.versionId = update.versionId;
            entry.position = update.position;
            entry.waiters.push({ resolve, reject });
            pending.set(update.recordId, entry);
            schedule();
        });
    }

    /**
     * 立即刷新待提交进度（退出前调用）；排空期间新到达的进度也一并提交。
     * @returns {Promise<void>} 刷新结束。
     */
    async function flushNow() {
        lastFlushError = null;
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        while (pending.size > 0 || inFlight) {
            await flush();
        }
        // 排空结束时仍保留最后一次提交失败：调用方（退出流程）必须看到失败，不得宣布已保存。
        if (lastFlushError) throw lastFlushError;
    }

    /**
     * 丢弃全部待提交进度并使等待者失败（恢复切换时让旧会话失效）。
     * @param {Error} error 交给每个等待者的失败。
     * @returns {number} 被丢弃的等待者数量。
     */
    function discardAll(error) {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        let discarded = 0;
        for (const entry of pending.values()) {
            discarded += entry.waiters.length;
            rejectWaiters(entry.waiters, error);
        }
        pending.clear();
        return discarded;
    }

    /**
     * @returns {number} 待提交记录数。
     */
    function pendingCount() {
        return pending.size;
    }

    return Object.freeze({ submit, flushNow, pendingCount, discardAll });
}

module.exports = {
    DEFAULT_DELAY_MS,
    createProgressCoalescer,
};
