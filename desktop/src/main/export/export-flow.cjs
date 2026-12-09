/**
 * @module desktop/main/export/export-flow
 * @description 单书导出的流程编排：只导出当前书、显式确认、同名三分支，导出后不回写源笔记。
 *
 * 输入：`createExportFlow({ store, destinations, writer, now })`；`prepareExport()` 生成预览与计划，
 * `confirmExport()` 执行用户确认后的落盘决定。
 * 输出：计划视图 `{ planId, bookName, fileName, counts, conflict }` 或落盘结果 `{ outcome, fileName }`。
 * 副作用：只读金库清单与已选定目的地；写盘只在 `confirmExport()` 的明确分支里发生。
 * 边界：
 *  - 必须绑定 `recordId` 与 `versionId`；版本不符即拒绝，避免导出旧版本笔记。
 *  - 只导出 `active` 记录的当前版本笔记；删除标记与空条目过滤，无可导出内容提示而不生成空文件。
 *  - 书名不合规返回 `needs-short-name` 与问题码，调用方必须让用户给合规短名，不自动伪造。
 *  - 无阅读伙伴目的地时普通导出照常可用；阅读伙伴目录只能由用户在系统选择器里显式给出，本模块不做默认路径推断。
 *  - 计划一次性消费；计划失效（金库 revision 变化、目标指纹变化）一律拒绝并要求重新预览。
 *  - 导出只写用户目录，不触碰金库、不写真实 `07-Highlights`、不运行任何 skill。
 *  - 计划视图只回文件名、书名、计数与冲突标志；绝对路径与正文留在 Main，不跨 IPC。
 */

'use strict';

const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { createVaultError, VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');
const { readNoteRecord } = require('../notes/note-model.cjs');
const { buildExportFileName, buildShortName } = require('./export-naming.cjs');
const { renderBookMarkdown } = require('./export-render.cjs');
const { assertExportDirectory } = require('./export-destination.cjs');

/** 同名冲突时可执行的决定。 */
const EXPORT_DECISIONS = Object.freeze(['overwrite', 'save-as', 'cancel']);

/**
 * @param {Object} record 书架记录。
 * @returns {Object[]} 当前版本、未删除且有内容的笔记对象。
 */
function collectExportableNotes(record) {
    const notes = Array.isArray(record?.notes) ? record.notes : [];
    return notes
        .map((note) => readNoteRecord(note))
        .filter((note) => note && note.versionId === record.versionId);
}

/**
 * 创建导出流程。
 * @param {{store: Object, destinations: Object, writer: Object, now?: Function, maxPlans?: number}} options 依赖。
 * @returns {Readonly<{prepareExport: Function, confirmExport: Function, pendingPlans: Function, invalidatePlans: Function}>} 流程实例。
 */
function createExportFlow({ store, destinations, writer, now = () => new Date(), maxPlans = 64 }) {
    if (!store || !destinations || !writer) {
        throw new Error('[export] 缺少金库、目的地或落盘器依赖，拒绝注册导出流程。');
    }
    const plans = new Map();

    /**
     * 生成一个一次性计划，只把展示字段回给渲染进程；目录、正文与目标指纹留在 Main。
     * @param {Object} value 计划内容。
     * @returns {Object} 带 `planId` 的展示视图。
     */
    function rememberPlan(value) {
        const planId = `xp_${randomBytes(12).toString('hex')}`;
        plans.set(planId, value);
        if (plans.size > maxPlans) plans.delete([...plans.keys()][0]);
        return toPlanView(planId, value);
    }

    /**
     * @param {string} planId 计划 ID。
     * @param {Object} plan 计划内容。
     * @returns {Object} 可跨 IPC 的展示视图。
     */
    function toPlanView(planId, plan) {
        return {
            outcome: 'ready',
            planId,
            bookName: plan.bookName,
            fileName: plan.fileName,
            counts: plan.counts,
            conflict: plan.conflict,
        };
    }

    /**
     * 预览导出：读当前书笔记、渲染正文、判定文件名与同名冲突，不写任何字节。
     * @param {{recordId: string, versionId: string, destinationToken: string, shortName?: string}} request 请求。
     * @returns {Object} 计划；不可导出时返回带 `reason` 的说明对象。
     */
    function prepareExport({ recordId, versionId, destinationToken, shortName }) {
        if (typeof recordId !== 'string' || !recordId) throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少记录键。');
        if (typeof versionId !== 'string' || !versionId) throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少版本 ID。');
        if (typeof destinationToken !== 'string' || !destinationToken) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少导出目的地令牌。');
        }
        const destination = destinations.resolveEntry(destinationToken);
        if (!destination) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出目的地令牌已失效，请重新选择目录。');
        }

        const record = store.readRecord(recordId);
        if (record.versionId !== versionId) {
            throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '导出请求绑定的版本与记录当前版本不一致。', {
                expected: record.versionId,
                actual: versionId,
            });
        }
        if (record.status !== 'active') {
            throw createVaultError(VAULT_ERROR_CODES.STATUS_NOT_ACTIVE, '只有进入阅读工作流的书才能导出笔记。', {
                status: record.status,
            });
        }

        // 目的地不得落在当前金库内：金库根由 Main 侧会话提供，渲染进程拿不到也不可伪造。
        const vaultRoot = typeof store.vaultRoot === 'function' ? store.vaultRoot() : null;
        const { directory } = assertExportDirectory({ directory: destination.target, vaultRoot });
        const naming = shortName === undefined || shortName === null
            ? buildExportFileName(record.title)
            : buildShortName(shortName);
        if (!naming.ok) {
            return {
                outcome: 'needs-short-name',
                reason: naming.reason,
                bookName: naming.bookName,
                problems: naming.problems,
            };
        }

        const notes = collectExportableNotes(record);
        const rendered = renderBookMarkdown({ title: record.title, notes, exportedAt: now() });
        if (!rendered.ok) {
            return { outcome: 'no-exportable-notes', reason: rendered.reason };
        }

        const targetFingerprint = writer.fingerprint(directory, naming.fileName);
        const conflict = Boolean(targetFingerprint && targetFingerprint.exists);
        // 预览结果只含展示字段，正文与目录留在 Main，避免渲染进程拿到任意写入位置。

        return rememberPlan({
            recordId,
            versionId,
            revision: store.currentRevision(),
            destinationToken,
            directory,
            bookName: naming.bookName,
            fileName: naming.fileName,
            text: rendered.text,
            counts: rendered.counts,
            targetFingerprint,
            conflict,
        });
    }

    /**
     * 执行确认后的落盘决定。
     * @param {{planId: string, decision: string}} request 决定。
     * @returns {Promise<Object>} 结果：`written` / `canceled` / `renamed`，或 `conflict` 让调用方再选。
     */
    async function confirmExport({ planId, decision }) {
        if (typeof planId !== 'string' || !planId) throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '缺少导出计划 ID。');
        if (!EXPORT_DECISIONS.includes(decision)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出决定必须是 overwrite / save-as / cancel。', { decision });
        }
        const plan = plans.get(planId);
        if (!plan) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '导出计划已失效，请重新预览。', { reason: 'plan-missing' });
        }
        if (decision === 'cancel') {
            plans.delete(planId);
            return { outcome: 'canceled' };
        }
        if (plan.revision !== store.currentRevision()) {
            plans.delete(planId);
            throw createVaultError(VAULT_ERROR_CODES.REVISION_CONFLICT, '导出计划生成后金库已变化，请重新预览。', {
                expected: plan.revision,
                current: store.currentRevision(),
            });
        }

        if (decision === 'save-as') {
            const saved = writer.writeUnique({ directory: plan.directory, baseName: plan.fileName, text: plan.text });
            plans.delete(planId);
            return { outcome: 'renamed', fileName: path.basename(saved.path) };
        }

        if (!plan.conflict) {
            const written = writer.writeNew({ directory: plan.directory, fileName: plan.fileName, text: plan.text });
            if (written.outcome === 'conflict') {
                // 预览后到落盘前被别人建出同名文件：不覆盖，回给调用方重新选择。
                const next = rememberPlan({ ...plan, conflict: true, targetFingerprint: written.fingerprint });
                plans.delete(planId);
                return { ...next, outcome: 'conflict' };
            }
            plans.delete(planId);
            return { outcome: 'written', fileName: plan.fileName };
        }

        // 覆盖：写入器会重读目标指纹并与确认时比对，变化则 `export-target-changed`，旧文件保持原样。
        const written = await writer.overwrite({
            directory: plan.directory,
            fileName: plan.fileName,
            text: plan.text,
            expectedFingerprint: plan.targetFingerprint,
        });
        plans.delete(planId);
        return { outcome: 'written', fileName: plan.fileName };
    }

    /**
     * @returns {number} 当前有效计划数（用于测试与日志，不含内容）。
     */
    function pendingPlans() {
        return plans.size;
    }

    /**
     * 作废旧计划；恢复或换书后调用，避免用过期内容覆盖新目标。
     * @returns {number} 作废数量。
     */
    function invalidatePlans() {
        const count = plans.size;
        plans.clear();
        return count;
    }

    return Object.freeze({ prepareExport, confirmExport, pendingPlans, invalidatePlans });
}

module.exports = {
    EXPORT_DECISIONS,
    collectExportableNotes,
    createExportFlow,
};
