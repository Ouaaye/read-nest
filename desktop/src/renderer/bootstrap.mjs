/**
 * @module desktop/renderer/bootstrap
 * @description 桌面渲染进程的本地运行资源装配：校验全局依赖、探测桌面桥、预置 pdf.js 与同版本 Worker。
 *
 * 输入：桌面入口 HTML 已加载的本地 `window.Vue`、`window.JSZip` 与预加载暴露的 `window.readnestDesktop`。
 * 输出：`ready`（装配完成的 Promise）与 `bootReport`（逐项装配结果）。
 * 副作用：写入 `globalThis.pdfjsLib` 及其 `GlobalWorkerOptions.workerSrc`。
 * 边界：Vue 与桌面桥缺失视为致命错误，直接让 `ready` 拒绝；
 * JSZip 与 pdf.js 缺失只记可观测错误并继续启动，EPUB/PDF 会在实际打开时以既有错误码失败，不阻塞本地阅读。
 *
 * 这里用的是 `js/` 既有接缝，不改网页树任何文件：
 * - `js/core/file-importer.js` 优先取 `globalThis.JSZip`；
 * - `js/core/pdf-adapter.js` 的 `loadPdfJs` 优先复用 `window.pdfjsLib`，且仅在 workerSrc 为空时才覆盖。
 */

const APP_ORIGIN = 'app://readnest';

/** 本地 pdf.js 模块；与 `js/core/pdf-adapter.js` 的 PDFJS_VERSION 4.4.168 同版本。 */
const PDFJS_MODULE_URL = `${APP_ORIGIN}/vendor/pdfjs/pdf.min.mjs`;

/** 本地 pdf.js Worker；必须是同版本文件。 */
const PDFJS_WORKER_URL = `${APP_ORIGIN}/vendor/pdfjs/pdf.worker.min.mjs`;

/** 装配结果；`errors` 只记录非致命缺失，供入口打印。 */
export const bootReport = {
    vue: false,
    bridge: false,
    jszip: false,
    pdfjs: false,
    errors: [],
};

/**
 * @param {string} name 缺失的全局名。
 * @param {string} consequence 缺失后果。
 * @returns {void}
 */
function recordMissing(name, consequence) {
    const message = `[desktop] 本地运行资源缺失：${name}。${consequence}`;
    bootReport.errors.push(message);
    console.error(message);
}

/**
 * @returns {Promise<void>} 装配完成后兑现；致命缺失时拒绝。
 */
async function prepareLocalRuntime() {
    if (!globalThis.Vue) {
        throw new Error('未检测到本地 vendor/vue/vue.global.prod.js，桌面壳无法启动。');
    }
    bootReport.vue = true;

    if (!globalThis.readnestDesktop) {
        throw new Error('未检测到桌面桥 window.readnestDesktop，预加载脚本未生效。');
    }
    bootReport.bridge = true;

    if (globalThis.JSZip) {
        bootReport.jszip = true;
    } else {
        recordMissing('vendor/jszip/jszip.min.js', 'EPUB 等压缩格式解析将在导入时失败。');
    }

    try {
        const pdfjsLib = await import(PDFJS_MODULE_URL);
        pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
        globalThis.pdfjsLib = pdfjsLib;
        bootReport.pdfjs = true;
    } catch (error) {
        recordMissing('vendor/pdfjs/pdf.min.mjs', `PDF 打开将失败（${error?.message || error}）。`);
    }
}

/** 装配完成的 Promise；入口必须等待它再加载 `js/app.js`。 */
export const ready = prepareLocalRuntime();
