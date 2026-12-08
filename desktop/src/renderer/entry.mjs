/**
 * @module desktop/renderer/entry
 * @description 桌面入口模块：等待本地运行资源装配完成后，再加载网页树应用总装入口 `js/app.js`。
 *
 * 输入：`bootstrap.mjs` 的 `ready` 与 `bootReport`。
 * 输出：无；副作用是加载并运行 `js/app.js`。
 * 边界：致命装配失败时在页面顶部渲染可见错误并继续抛出，不静默降级；
 * 非致命缺失（JSZip / pdf.js）已由 bootstrap 打印可观测错误，这里不再重复渲染。
 */

import { ready, bootReport } from './bootstrap.mjs';

/**
 * @param {Error} error 致命错误。
 * @returns {void}
 */
function renderFatal(error) {
    const pre = document.createElement('pre');
    pre.className = 'p-4 text-sm text-red-600 whitespace-pre-wrap';
    pre.textContent = `桌面壳启动失败：${error?.message || error}`;
    document.body.appendChild(pre);
}

try {
    await ready;
} catch (error) {
    renderFatal(error);
    throw error;
}

if (bootReport.errors.length > 0) {
    console.error(`[desktop] 启动降级项 ${bootReport.errors.length} 个，见上文日志。`);
}

await import('/js/app.js');
