/**
 * @module desktop/preload
 * @description 沙箱化预加载脚本：只向渲染进程暴露固定的窄 IPC 方法。
 *
 * 输入：渲染进程调用 `window.readnestDesktop` 上的方法。
 * 输出：`{ ok: true, value }` 或 `{ ok: false, code, message }` 信封（由 Main 产生）。
 * 副作用：只在渲染进程全局挂一个只读对象。
 * 边界：不暴露 `ipcRenderer`、不暴露通用 invoke、不接受调用方自选通道、不暴露文件或命令接口。
 * 通道常量与 `src/main/ipc-registry.cjs` 必须保持一致；沙箱化 preload 不能 require 本地模块，只能内联。
 *
 * 调用方注意：`storage.write` 的值会跨 IPC 结构化克隆，Vue 响应式代理必须先 `deepToRaw()` 再传入，
 * 否则会直接 `DataCloneError`；本轮渲染侧尚未接线，接线在后续轮完成。
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = Object.freeze({
    RUNTIME_INFO: 'readnest:runtime:info',
    STORAGE_READ: 'readnest:storage:read',
    STORAGE_WRITE: 'readnest:storage:write',
});

/** 金库通道；与 `src/main/vault/vault-ipc.cjs` 的 `VAULT_CHANNELS` 逐字一致。 */
const VAULT_CHANNELS = Object.freeze({
    CHOOSE: 'readnest:vault:choose',
    CLOSE: 'readnest:vault:close',
    STATUS: 'readnest:vault:status',
    SHELF: 'readnest:vault:shelf',
    SELECT_SOURCE: 'readnest:vault:select-source',
    IMPORT: 'readnest:vault:import',
    CONFIRM_OVERWRITE: 'readnest:vault:confirm-overwrite',
    REMOVE_BOOK: 'readnest:vault:remove-book',
    RESCAN_CHAPTERS: 'readnest:vault:rescan-chapters',
    OPEN_OUTCOME: 'readnest:vault:open-outcome',
    SAVE_PROGRESS: 'readnest:vault:save-progress',
    FLUSH_PROGRESS: 'readnest:vault:flush-progress',
    APPEND_LOG: 'readnest:vault:append-log',
    WRITE_NOTE: 'readnest:vault:write-note',
    CONFIRM_OPEN: 'readnest:vault:confirm-open',
    SET_FINISHED: 'readnest:vault:set-finished',
    READ_NOTES: 'readnest:vault:read-notes',
    READ_SOURCE: 'readnest:vault:read-source',
    READ_COVER: 'readnest:vault:read-cover',
});

/** 备份通道；与 `src/main/backup/backup-ipc.cjs` 的 `BACKUP_CHANNELS` 逐字一致。 */
const BACKUP_CHANNELS = Object.freeze({
    CHOOSE_DESTINATION: 'readnest:backup:choose-destination',
    CREATE: 'readnest:backup:create',
    CHOOSE_PACKAGE: 'readnest:backup:choose-package',
    PREVIEW_RESTORE: 'readnest:backup:preview-restore',
    RESTORE: 'readnest:backup:restore',
});

/** 笔记通道；与 `src/main/notes/notes-ipc.cjs` 的 `NOTES_CHANNELS` 逐字一致。 */
const NOTES_CHANNELS = Object.freeze({
    SAVE: 'readnest:notes:save',
    DELETE: 'readnest:notes:delete',
    LIST: 'readnest:notes:list',
});

/** 导出通道；与 `src/main/export/export-ipc.cjs` 的 `EXPORT_CHANNELS` 逐字一致。 */
const EXPORT_CHANNELS = Object.freeze({
    CHOOSE_DESTINATION: 'readnest:export:choose-destination',
    PREPARE: 'readnest:export:prepare',
    CONFIRM: 'readnest:export:confirm',
});

/** 信箱通道；与 `src/main/bridge/bridge-ipc.cjs` 的 `BRIDGE_CHANNELS` 逐字一致。 */
const BRIDGE_CHANNELS = Object.freeze({
    STATUS: 'readnest:bridge:status',
    CLAIM: 'readnest:bridge:claim',
    COMPLETE: 'readnest:bridge:complete',
    SWEEP: 'readnest:bridge:sweep',
});

/** 书架快捷入口通道；与 `src/main/ipc-registry.cjs` 的 `LAUNCHER_CHANNELS` 逐字一致。 */
const LAUNCHER_CHANNELS = Object.freeze({
    STATUS: 'readnest:launcher:status',
    BIND: 'readnest:launcher:bind',
    UNBIND: 'readnest:launcher:unbind',
    OPEN: 'readnest:launcher:open',
});

contextBridge.exposeInMainWorld('readnestDesktop', {
    getRuntimeInfo: () => ipcRenderer.invoke(CHANNELS.RUNTIME_INFO),
    storage: {
        read: (key) => ipcRenderer.invoke(CHANNELS.STORAGE_READ, { key }),
        write: (key, value) => ipcRenderer.invoke(CHANNELS.STORAGE_WRITE, { key, value }),
    },
    vault: {
        choose: () => ipcRenderer.invoke(VAULT_CHANNELS.CHOOSE),
        close: () => ipcRenderer.invoke(VAULT_CHANNELS.CLOSE),
        status: () => ipcRenderer.invoke(VAULT_CHANNELS.STATUS),
        shelf: () => ipcRenderer.invoke(VAULT_CHANNELS.SHELF),
        selectSource: () => ipcRenderer.invoke(VAULT_CHANNELS.SELECT_SOURCE),
        import: (request) => ipcRenderer.invoke(VAULT_CHANNELS.IMPORT, request),
        confirmOverwrite: (request) => ipcRenderer.invoke(VAULT_CHANNELS.CONFIRM_OVERWRITE, request),
        removeBook: (request) => ipcRenderer.invoke(VAULT_CHANNELS.REMOVE_BOOK, request),
        rescanChapters: (request) => ipcRenderer.invoke(VAULT_CHANNELS.RESCAN_CHAPTERS, request),
        reportOpenOutcome: (request) => ipcRenderer.invoke(VAULT_CHANNELS.OPEN_OUTCOME, request),
        saveProgress: (request) => ipcRenderer.invoke(VAULT_CHANNELS.SAVE_PROGRESS, request),
        flushProgress: () => ipcRenderer.invoke(VAULT_CHANNELS.FLUSH_PROGRESS),
        appendLog: (request) => ipcRenderer.invoke(VAULT_CHANNELS.APPEND_LOG, request),
        writeNote: (request) => ipcRenderer.invoke(VAULT_CHANNELS.WRITE_NOTE, request),
        confirmOpen: (request) => ipcRenderer.invoke(VAULT_CHANNELS.CONFIRM_OPEN, request),
        setFinished: (request) => ipcRenderer.invoke(VAULT_CHANNELS.SET_FINISHED, request),
        readNotes: (request) => ipcRenderer.invoke(VAULT_CHANNELS.READ_NOTES, request),
        readSource: (request) => ipcRenderer.invoke(VAULT_CHANNELS.READ_SOURCE, request),
        readCover: (request) => ipcRenderer.invoke(VAULT_CHANNELS.READ_COVER, request),
    },
    backup: {
        chooseDestination: () => ipcRenderer.invoke(BACKUP_CHANNELS.CHOOSE_DESTINATION),
        create: (request) => ipcRenderer.invoke(BACKUP_CHANNELS.CREATE, request),
        choosePackage: () => ipcRenderer.invoke(BACKUP_CHANNELS.CHOOSE_PACKAGE),
        previewRestore: (request) => ipcRenderer.invoke(BACKUP_CHANNELS.PREVIEW_RESTORE, request),
        restore: (request) => ipcRenderer.invoke(BACKUP_CHANNELS.RESTORE, request),
    },
    notes: {
        save: (request) => ipcRenderer.invoke(NOTES_CHANNELS.SAVE, request),
        remove: (request) => ipcRenderer.invoke(NOTES_CHANNELS.DELETE, request),
        list: (request) => ipcRenderer.invoke(NOTES_CHANNELS.LIST, request),
    },
    export: {
        chooseDestination: (request) => ipcRenderer.invoke(EXPORT_CHANNELS.CHOOSE_DESTINATION, request),
        prepare: (request) => ipcRenderer.invoke(EXPORT_CHANNELS.PREPARE, request),
        confirm: (request) => ipcRenderer.invoke(EXPORT_CHANNELS.CONFIRM, request),
    },
    bridge: {
        status: () => ipcRenderer.invoke(BRIDGE_CHANNELS.STATUS),
        claim: (request) => ipcRenderer.invoke(BRIDGE_CHANNELS.CLAIM, request),
        complete: (request) => ipcRenderer.invoke(BRIDGE_CHANNELS.COMPLETE, request),
        sweep: () => ipcRenderer.invoke(BRIDGE_CHANNELS.SWEEP),
    },
    launcher: {
        status: () => ipcRenderer.invoke(LAUNCHER_CHANNELS.STATUS),
        bind: () => ipcRenderer.invoke(LAUNCHER_CHANNELS.BIND),
        unbind: () => ipcRenderer.invoke(LAUNCHER_CHANNELS.UNBIND),
        open: () => ipcRenderer.invoke(LAUNCHER_CHANNELS.OPEN),
    },
});
