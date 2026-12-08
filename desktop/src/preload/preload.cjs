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

contextBridge.exposeInMainWorld('readnestDesktop', {
    getRuntimeInfo: () => ipcRenderer.invoke(CHANNELS.RUNTIME_INFO),
    storage: {
        read: (key) => ipcRenderer.invoke(CHANNELS.STORAGE_READ, { key }),
        write: (key, value) => ipcRenderer.invoke(CHANNELS.STORAGE_WRITE, { key, value }),
    },
});
