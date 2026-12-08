/**
 * @module desktop/main/backup/backup-ipc
 * @description 备份/恢复的窄 IPC 通道：选择目的地、生成备份、预览恢复、确认恢复。
 *
 * 输入：`registerBackupIpcHandlers({ ipcMain, getMainWindow, services })`；`services` 提供 store、backupFlow、restoreFlow。
 * 输出：每个通道返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`；错误码不跨 IPC 丢失。
 * 副作用：注册 IPC 处理器；`choose` 打开系统目录选择器；拒绝与失败写一条不含绝对路径的可观测日志。
 * 边界：没有通用通道、没有任意路径参数——目的地只能由用户在系统选择器里指定，恢复包路径由 Main 记住的
 * 计划 ID 引用，渲染进程拿不到也难以构造文件系统路径；确认动作必须携带当前 revision 与计划 ID，
 * revision 变化即拒绝并重算预览（技术方案 §4「确认绑定当前 revision」）；机器配置与凭据不在任何通道载荷内。
 */

'use strict';

const { dialog } = require('electron');

const { createTrustedChannelRegistrar } = require('../ipc-registry.cjs');
const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { RESTORE_MODES } = require('./restore-flow.cjs');

/** 备份通道表；`src/preload/preload.cjs` 内联同一份常量。 */
const BACKUP_CHANNELS = Object.freeze({
    CHOOSE_DESTINATION: 'readnest:backup:choose-destination',
    CREATE: 'readnest:backup:create',
    CHOOSE_PACKAGE: 'readnest:backup:choose-package',
    PREVIEW_RESTORE: 'readnest:backup:preview-restore',
    RESTORE: 'readnest:backup:restore',
});

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为普通对象。
 */
function isPlainPayload(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} message 可展示文案。
 * @returns {Error} `invalid-argument` 错误。
 */
function invalid(message) {
    return createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, message);
}

/**
 * 注册备份通道。
 * @param {{ipcMain: Object, getMainWindow: Function, services: Object}} options 依赖。
 * @returns {void}
 */
function registerBackupIpcHandlers({ ipcMain, getMainWindow, services }) {
    const { store, backupFlow, restoreFlow } = services;
    if (!store || !backupFlow || !restoreFlow) {
        throw new Error('[ipc:backup] 缺少金库或备份服务，拒绝注册备份通道。');
    }
    const { handle } = createTrustedChannelRegistrar({ ipcMain, getMainWindow, logPrefix: '[ipc:backup]' });

    handle(BACKUP_CHANNELS.CHOOSE_DESTINATION, async () => {
        const window = getMainWindow();
        if (!window || window.isDestroyed()) throw invalid('主窗口不可用。');
        const picked = await dialog.showOpenDialog(window, {
            title: '选择备份目的地（金库之外）',
            properties: ['openDirectory', 'createDirectory'],
            buttonLabel: '选择此文件夹',
        });
        if (picked.canceled || picked.filePaths.length !== 1) return { canceled: true };
        const described = backupFlow.describeDestination({ destinationRoot: picked.filePaths[0] });
        // 只回展示用摘要与令牌；规范化后的绝对路径留在 Main，不跨 IPC。
        const destinationToken = services.destinationRegistry.register({
            target: described.destinationRoot,
            kind: 'destination',
            packageName: described.packageName,
        });
        return { canceled: false, destinationToken, packageName: described.packageName };
    });

    handle(BACKUP_CHANNELS.CREATE, async (payload) => {
        if (!isPlainPayload(payload)) throw invalid('备份载荷必须是对象。');
        if (typeof payload.destinationToken !== 'string' || !payload.destinationToken) {
            throw invalid('缺少备份目的地令牌。');
        }
        const entry = services.destinationRegistry.resolveEntry(payload.destinationToken);
        if (!entry) throw invalid('备份目的地令牌已失效，请重新选择。');
        // 用选定时的包名生成，界面展示的名字与最终落盘的名字一致；成功后才消费令牌，
        // 失败重试仍可复用同一次选择（同名目标已存在时由备份流程自己拒绝覆盖）。
        const created = await backupFlow.createBackup({ destinationRoot: entry.target, packageName: entry.packageName });
        services.destinationRegistry.forget(payload.destinationToken);
        return created;
    });

    handle(BACKUP_CHANNELS.CHOOSE_PACKAGE, async () => {
        const window = getMainWindow();
        if (!window || window.isDestroyed()) throw invalid('主窗口不可用。');
        const picked = await dialog.showOpenDialog(window, {
            title: '选择要恢复的备份包',
            properties: ['openDirectory'],
        });
        if (picked.canceled || picked.filePaths.length !== 1) return { canceled: true };
        const token = services.destinationRegistry.register({ target: picked.filePaths[0] });
        return { canceled: false, packageToken: token };
    });

    handle(BACKUP_CHANNELS.PREVIEW_RESTORE, (payload) => {
        if (!isPlainPayload(payload)) throw invalid('预览载荷必须是对象。');
        if (!RESTORE_MODES.includes(payload.mode)) throw invalid('恢复模式必须是 overwrite 或 merge-missing。');
        if (typeof payload.packageToken !== 'string' || !payload.packageToken) throw invalid('缺少备份包令牌。');
        const packageDir = services.destinationRegistry.resolve(payload.packageToken);
        if (!packageDir) throw invalid('备份包令牌已失效，请重新选择。');
        return restoreFlow.previewRestore({ mode: payload.mode, packageDir });
    });

    handle(BACKUP_CHANNELS.RESTORE, async (payload) => {
        if (!isPlainPayload(payload)) throw invalid('恢复载荷必须是对象。');
        if (typeof payload.planId !== 'string' || !payload.planId) throw invalid('缺少恢复计划 ID。');
        // 确认动作绑定当前 revision：渲染侧回传的 revision 必须与主进程现状一致，否则重算预览。
        if (!Number.isSafeInteger(payload.expectedRevision)) throw invalid('缺少确认绑定的 revision。');
        if (payload.expectedRevision !== store.currentRevision()) {
            throw createVaultError(VAULT_ERROR_CODES.BACKUP_PREVIEW_STALE, '确认绑定的 revision 已过期，请重新预览。', {
                expected: payload.expectedRevision,
                current: store.currentRevision(),
            });
        }
        return restoreFlow.executeRestore({ planId: payload.planId });
    });
}

module.exports = {
    BACKUP_CHANNELS,
    registerBackupIpcHandlers,
};
