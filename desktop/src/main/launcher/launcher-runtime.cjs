/**
 * @module desktop/main/launcher/launcher-runtime
 * @description 书架快捷入口的 Electron 适配层：脱离启动已绑定 `.exe`，以及只打开约定入口的系统浏览器。
 *
 * 输入：`createLauncherRuntime({ spawn, openExternal, openUrl })`，Main 装配时注入 `node:child_process.spawn`
 * 与 `electron.shell.openExternal`；测试可注入桩。
 * 输出：`{ spawnLauncher, openExternal }`。
 * 副作用：只在显式调用时创建子进程或唤起系统浏览器；模块导入不起进程、不开窗口。
 * 边界：
 *  - 启动器**固定调用方式**：`shell: false`、`detached: true`、`stdio: 'ignore'`、无 argv，
 *    并 `unref()`，退出 ReadNest 不终止书架；本模块从不调用 `kill`。
 *  - 子进程环境从父环境剥离 Electron/Node 注入项与代理、凭据类变量，避免把外壳运行态泄漏给对方。
 *  - 系统浏览器只接受等于约定入口的地址（本模块二次兜底，流程层已在契约全符合后才调用）；
 *    其他地址一律抛 `launcher-open-failed`，不打开。
 */

'use strict';

const { LAUNCHER_ERROR_CODES, createLauncherError } = require('./launcher-errors.cjs');

/** 冻结的启动器调用方式；不得由调用方改写。 */
const LAUNCHER_SPAWN_OPTIONS = Object.freeze({
    shell: false,
    detached: true,
    windowsHide: false,
    stdio: 'ignore',
});

/** 必须从子进程环境剥离的父环境键（含前缀规则见 `sanitizeLauncherEnv()`）。 */
const STRIPPED_ENV_KEYS = Object.freeze([
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_ENABLE_LOGGING',
    'NODE_OPTIONS',
    'NODE_PATH',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
]);

/** 按前缀剥离的父环境键（凭据与开发态注入）。 */
const STRIPPED_ENV_PREFIXES = Object.freeze(['QODER_', 'MAGPIE_', 'CODEX_']);

/**
 * @param {Object} [env] 父进程环境。
 * @returns {Object} 剥离敏感项后的子进程环境。
 */
function sanitizeLauncherEnv(env = process.env) {
    const next = {};
    for (const [key, value] of Object.entries(env || {})) {
        if (value === undefined) continue;
        if (STRIPPED_ENV_KEYS.includes(key)) continue;
        if (STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
        next[key] = value;
    }
    return next;
}

/**
 * @param {{spawn: Function, openExternal: Function, openUrl: string, env?: Object}} options 依赖。
 * @returns {Readonly<{spawnLauncher: Function, openExternal: Function}>} 适配层。
 */
function createLauncherRuntime({ spawn, openExternal, openUrl, env = process.env } = {}) {
    if (typeof spawn !== 'function') throw new Error('[launcher] 缺少 spawn，拒绝创建启动器适配层。');
    if (typeof openExternal !== 'function') throw new Error('[launcher] 缺少 openExternal，拒绝创建启动器适配层。');
    if (typeof openUrl !== 'string' || !openUrl) throw new Error('[launcher] 缺少约定入口地址 openUrl，拒绝创建启动器适配层。');

    /**
     * @param {string} launcherPath 已核验的启动器绝对路径。
     * @returns {Object|null} 子进程句柄；`spawn` 抛错原样上抛给流程层折码。
     */
    function spawnLauncher(launcherPath) {
        const child = spawn(launcherPath, [], {
            ...LAUNCHER_SPAWN_OPTIONS,
            env: sanitizeLauncherEnv(env),
        });
        if (child && typeof child.unref === 'function') child.unref();
        return child || null;
    }

    /**
     * @param {string} url 目标地址。
     * @returns {Promise<void>}
     * @throws {Error} 地址不是约定入口或系统浏览器打开失败时抛 `launcher-open-failed`。
     */
    async function openUrlExact(url) {
        if (url !== openUrl) {
            throw createLauncherError(
                LAUNCHER_ERROR_CODES.OPEN_FAILED,
                '只允许打开约定的书架入口。',
                { stage: 'open', reason: 'url-not-allowed' },
            );
        }
        await openExternal(url);
    }

    return Object.freeze({ spawnLauncher, openExternal: openUrlExact });
}

module.exports = {
    LAUNCHER_SPAWN_OPTIONS,
    STRIPPED_ENV_KEYS,
    STRIPPED_ENV_PREFIXES,
    sanitizeLauncherEnv,
    createLauncherRuntime,
};
