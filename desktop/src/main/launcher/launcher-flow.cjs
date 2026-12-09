/**
 * @module desktop/main/launcher/launcher-flow
 * @description 外部书架快捷入口流程：绑定核验 → health 探测 → 已就绪复用 / 按需启动 / 拒绝 → 唯一打开路径。
 *
 * 输入：`createLauncherFlow({ bindingStore, probe, spawnLauncher, openExternal, pickLauncherPath, ... })`。
 * 输出：`status()`、`bind()`、`unbind()`、`open()`；失败一律抛带稳定码的 `DesktopLauncherError`。
 * 副作用：只在显式调用时读绑定档案、探测端口、启动启动器、打开系统浏览器；模块导入不触碰任何外部状态。
 * 边界：
 *  - **系统浏览器只在身份与就绪契约全符合后打开**，且全模块只有 `openBrowser()` 一个调用点；
 *    契约不符、探测超时、端口被非约定服务占用时一律不打开。
 *  - 只有 `ECONNREFUSED`（端口空闲）才允许按需启动；其余失败一律不启动第二服务、不换端口、不杀进程。
 *  - **退出 ReadNest 不停止书架**：启动用脱离进程语义，本模块从不调用 `kill`，也不注册退出钩子。
 *  - 本入口不接收、不转发任何阅读数据或金库内容：`open()` 不接受参数，启动器不传任何 argv。
 *  - 渲染侧视图（`status()` / `bind()` 回执）不含启动器绝对路径。
 */

'use strict';

const nodeFs = require('node:fs');

const { LAUNCHER_ERROR_CODES, createLauncherError, isLauncherError } = require('./launcher-errors.cjs');
const { shelfOrigin, shelfOpenUrl, validateHealthPayload } = require('./launcher-health.cjs');
const { createBindingProfile, verifyBindingProfile } = require('./launcher-binding.cjs');

/** 按需启动后的就绪等待上限；超过即报稳定码，提示稍后重试。 */
const DEFAULT_START_TIMEOUT_MS = 15000;

/** 启动后轮询间隔。 */
const DEFAULT_POLL_INTERVAL_MS = 250;

/**
 * @param {{bindingStore: Object, probe: Function, spawnLauncher: Function, openExternal: Function,
 *          pickLauncherPath: Function, fs?: Object, origin?: string, openUrl?: string,
 *          validateHealth?: Function, verifyProfile?: Function, startTimeoutMs?: number,
 *          pollIntervalMs?: number, now?: Function, sleep?: Function, logger?: Object}} options 依赖与阈值。
 * @returns {Readonly<{status: Function, bind: Function, unbind: Function, open: Function}>} 流程实例。
 */
function createLauncherFlow({
    bindingStore,
    probe,
    spawnLauncher,
    openExternal,
    pickLauncherPath,
    fs = nodeFs,
    origin = shelfOrigin(),
    openUrl = shelfOpenUrl(),
    validateHealth = (payload) => validateHealthPayload(payload, { origin }),
    verifyProfile = (profile) => verifyBindingProfile(profile, { fs }),
    startTimeoutMs = DEFAULT_START_TIMEOUT_MS,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    logger = console,
}) {
    if (!bindingStore || typeof bindingStore.read !== 'function' || typeof bindingStore.write !== 'function' || typeof bindingStore.clear !== 'function') {
        throw new Error('[launcher] 缺少绑定档案存取，拒绝创建书架快捷入口流程。');
    }
    for (const [name, value] of [['probe', probe], ['spawnLauncher', spawnLauncher], ['openExternal', openExternal], ['pickLauncherPath', pickLauncherPath]]) {
        if (typeof value !== 'function') throw new Error(`[launcher] 缺少 ${name}，拒绝创建书架快捷入口流程。`);
    }

    /**
     * 端口上有响应但不是约定服务时统一对外给「错误占用」；内部原因只留在 Main 日志。
     * @param {string} reason 内部原因码。
     * @returns {Error} 错误占用异常。
     */
    function occupied(reason) {
        return createLauncherError(
            LAUNCHER_ERROR_CODES.PORT_OCCUPIED,
            '端口上运行的不是已约定的书架服务，未启动第二服务。',
            { stage: 'health', reason },
        );
    }

    /**
     * @param {{ok: boolean, code?: string, message?: string}} health health 契约校验结果。
     * @returns {Error} 对应的稳定异常。
     */
    function rejectHealth(health) {
        if (health.code === LAUNCHER_ERROR_CODES.HEALTH_VERSION_MISMATCH) {
            return createLauncherError(health.code, health.message, { stage: 'health' });
        }
        if (health.code === LAUNCHER_ERROR_CODES.HEALTH_NOT_READY) {
            return createLauncherError(health.code, health.message, { stage: 'health' });
        }
        return occupied(health.code);
    }

    /**
     * @param {{ok: boolean, kind?: string, code?: string}} result 探测失败结果。
     * @returns {Error} 对应的稳定异常。
     */
    function rejectProbe(result) {
        if (result.kind === 'timeout') {
            return createLauncherError(LAUNCHER_ERROR_CODES.HEALTH_TIMEOUT, '书架健康探测超时，请稍后重试。', { stage: 'probe' });
        }
        return occupied(result.kind === 'unreachable' ? result.code : result.kind);
    }

    /**
     * 唯一打开路径：只有调用方已确认契约全符合时才走到这里。
     * @param {string} state `reused` 或 `started`。
     * @returns {Promise<{state: string, opened: boolean, url: string}>} 打开结果。
     * @throws {Error} 系统浏览器打开失败时抛 `launcher-open-failed`。
     */
    async function openBrowser(state) {
        try {
            await openExternal(openUrl);
        } catch (error) {
            throw createLauncherError(
                LAUNCHER_ERROR_CODES.OPEN_FAILED,
                '系统浏览器未能打开书架。',
                { stage: 'open', reason: error?.code || error?.message },
            );
        }
        return { state, opened: true, url: openUrl };
    }

    /**
     * @param {{ok: boolean, payload?: unknown, kind?: string, code?: string}} result 探测结果。
     * @returns {Promise<Object>} 打开结果。
     * @throws {Error} 契约不符时抛对应稳定码。
     */
    async function acceptProbe(result, state) {
        const health = validateHealth(result.payload);
        if (!health.ok) throw rejectHealth(health);
        return openBrowser(state);
    }

    /**
     * 端口空闲后的按需启动：脱离进程语义启动，轮询到就绪或到上限为止；全程不杀进程。
     * @param {Object} profile 已核验的绑定档案。
     * @returns {Promise<Object>} 打开结果。
     * @throws {Error} 启动失败、启动期间端口被占或超时时抛对应稳定码。
     */
    async function startAndWait(profile) {
        let child;
        try {
            child = spawnLauncher(profile.launcherPath);
        } catch (error) {
            throw createLauncherError(
                LAUNCHER_ERROR_CODES.START_FAILED,
                '书架启动器无法启动。',
                { stage: 'start', reason: error?.code || error?.message },
            );
        }
        if (!child) {
            throw createLauncherError(LAUNCHER_ERROR_CODES.START_FAILED, '书架启动器没有返回进程句柄。', { stage: 'start' });
        }
        logger.log('[launcher] 端口空闲，已按需启动书架启动器（脱离进程，退出 ReadNest 不终止）。');

        const deadline = now() + startTimeoutMs;
        for (;;) {
            await sleep(pollIntervalMs);
            const result = await probe();
            if (result.ok) return acceptProbe(result, 'started');
            if (result.kind !== 'refused' && result.kind !== 'timeout') throw rejectProbe(result);
            if (now() >= deadline) {
                throw createLauncherError(
                    LAUNCHER_ERROR_CODES.START_TIMEOUT,
                    '书架启动超时，请稍后重试。',
                    { stage: 'start' },
                );
            }
        }
    }

    /**
     * 读取绑定档案；存储层失败折成本子系统稳定码，不掉成通用 internal-error。
     * @returns {Object|null} 绑定档案或 `null`。
     * @throws {Error} 存储不可读时抛 `launcher-binding-store-unavailable`。
     */
    function readProfile() {
        try {
            return bindingStore.read();
        } catch (error) {
            if (isLauncherError(error)) throw error;
            throw createLauncherError(
                LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE,
                '书架绑定档案所在的应用配置不可用，请检查应用资料目录。',
                { stage: 'binding', reason: error?.code || error?.message },
            );
        }
    }

    /**
     * @returns {{state: string, code?: string, message?: string, boundAt?: string|null}} 只读状态；不含启动器绝对路径。
     */
    function status() {
        let profile;
        try {
            profile = readProfile();
        } catch (error) {
            return { state: 'unavailable', code: error.code, message: error.message };
        }
        if (!profile) return { state: 'unbound' };
        const verified = verifyProfile(profile);
        if (!verified.ok) return { state: 'invalid', code: verified.code, message: verified.message };
        return { state: 'bound', boundAt: typeof profile.boundAt === 'string' ? profile.boundAt : null };
    }

    /**
     * 显式绑定：路径只由 Main 侧选择器产生，渲染进程不传路径。
     * @returns {Promise<{state: string, boundAt?: string}>} 绑定结果；取消时回 `canceled`。
     * @throws {Error} 候选不合格时抛 `launcher-binding-rejected`。
     */
    async function bind() {
        const picked = await pickLauncherPath();
        if (typeof picked !== 'string' || !picked) return { state: 'canceled' };
        const created = createBindingProfile({ launcherPath: picked, fs, now });
        if (!created.ok) {
            throw createLauncherError(created.code, created.message, { stage: 'binding' });
        }
        try {
            bindingStore.write(created.value);
        } catch (error) {
            if (isLauncherError(error)) throw error;
            throw createLauncherError(
                LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE,
                '书架绑定档案无法写入应用配置，请检查应用资料目录。',
                { stage: 'binding', reason: error?.code || error?.message },
            );
        }
        logger.log('[launcher] 已绑定书架启动器。');
        return { state: 'bound', boundAt: created.value.boundAt };
    }

    /**
     * @returns {{state: string}} 解绑后的状态。
     */
    function unbind() {
        try {
            bindingStore.clear();
        } catch (error) {
            if (isLauncherError(error)) throw error;
            throw createLauncherError(
                LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE,
                '书架绑定档案无法从应用配置移除，请检查应用资料目录。',
                { stage: 'binding', reason: error?.code || error?.message },
            );
        }
        return { state: 'unbound' };
    }

    /**
     * 打开书架入口：先核绑定，再探测；只有端口空闲才按需启动，只有契约全符合才打开系统浏览器。
     * @returns {Promise<{state: string, opened: boolean, url: string}>} 打开结果。
     * @throws {Error} 未绑定、绑定失效、契约不符、端口占用、启动或打开失败时抛对应稳定码。
     */
    async function open() {
        const profile = readProfile();
        if (!profile) {
            throw createLauncherError(LAUNCHER_ERROR_CODES.NOT_BOUND, '尚未绑定书架入口，请先绑定启动器。', { stage: 'binding' });
        }
        const verified = verifyProfile(profile);
        if (!verified.ok) {
            throw createLauncherError(verified.code, verified.message, { stage: 'binding' });
        }

        const first = await probe();
        if (first.ok) return acceptProbe(first, 'reused');
        if (first.kind === 'refused') return startAndWait(profile);
        throw rejectProbe(first);
    }

    return Object.freeze({ status, bind, unbind, open });
}

module.exports = {
    DEFAULT_START_TIMEOUT_MS,
    DEFAULT_POLL_INTERVAL_MS,
    createLauncherFlow,
};
