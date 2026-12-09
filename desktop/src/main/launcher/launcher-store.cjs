/**
 * @module desktop/main/launcher/launcher-store
 * @description 书架启动器绑定档案的机器配置持久化：只读写 `config/app-config.json` 的 `launcher` 段，
 * 不动金库绑定与其他配置键。
 *
 * 输入：`createLauncherBindingStore({ appDataRoot })` 返回 `{ read, write, clear }`。
 * 输出：`read()` 返回绑定档案或 `null`；`write(profile)` 与 `clear()` 无返回值。
 * 副作用：只在显式调用时读写机器配置；模块导入不触碰磁盘。
 * 边界：
 *  - 机器配置缺失视作「未绑定」；配置不可读、损坏或 schema 不符时抛
 *    `launcher-binding-store-unavailable`，绝不当成空配置整体覆盖（会静默丢掉金库绑定）。
 *  - 只合并 `launcher` 一个键；写入沿用 `writeMachineConfig()` 的临时文件 + 重命名语义。
 *  - 档案里的启动器绝对路径只留在 Main 侧机器配置，不进入渲染侧视图。
 */

'use strict';

const { readMachineConfig, writeMachineConfig, MACHINE_CONFIG_SCHEMA_VERSION } = require('../app-data-paths.cjs');
const { LAUNCHER_ERROR_CODES, createLauncherError } = require('./launcher-errors.cjs');

/** 机器配置里承载启动器绑定的键。 */
const LAUNCHER_CONFIG_KEY = 'launcher';

/**
 * @param {string} reason 失败原因。
 * @returns {Error} 带稳定码的异常。
 */
function storeUnavailable(reason) {
    return createLauncherError(
        LAUNCHER_ERROR_CODES.BINDING_STORE_UNAVAILABLE,
        '书架绑定档案所在的应用配置不可用，请检查应用资料目录。',
        { stage: 'binding', reason },
    );
}

/**
 * @param {{appDataRoot: string, readConfig?: Function, writeConfig?: Function}} options 应用资料根与可注入的配置读写。
 * @returns {Readonly<{read: Function, write: Function, clear: Function}>} 绑定档案存取。
 */
function createLauncherBindingStore({
    appDataRoot,
    readConfig = readMachineConfig,
    writeConfig = writeMachineConfig,
} = {}) {
    if (typeof appDataRoot !== 'string' || !appDataRoot) {
        throw new Error('[launcher] 缺少应用资料根，拒绝创建绑定档案存取。');
    }

    /**
     * @returns {{ok: true, value: Object}} 现存配置或空配置基底。
     * @throws {Error} 配置不可读或损坏时抛 `launcher-binding-store-unavailable`。
     */
    function readBase() {
        const current = readConfig(appDataRoot);
        if (!current.ok) {
            if (current.reason === 'missing') return { ok: true, value: {} };
            throw storeUnavailable(current.reason);
        }
        return { ok: true, value: current.value };
    }

    /**
     * @param {Object} config 待写入配置。
     * @returns {void}
     * @throws {Error} 写入失败时抛稳定码。
     */
    function persist(config) {
        const written = writeConfig(appDataRoot, config);
        if (!written.ok) throw storeUnavailable(written.reason);
    }

    /**
     * @returns {Object|null} 已保存的绑定档案。
     * @throws {Error} 配置不可读或损坏时抛 `launcher-binding-store-unavailable`。
     */
    function read() {
        const base = readBase();
        const profile = base.value[LAUNCHER_CONFIG_KEY];
        return profile && typeof profile === 'object' && !Array.isArray(profile) ? profile : null;
    }

    /**
     * @param {Object} profile 绑定档案。
     * @returns {void}
     * @throws {Error} 配置不可读或写入失败时抛稳定码。
     */
    function write(profile) {
        const base = readBase();
        persist({
            ...base.value,
            schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
            [LAUNCHER_CONFIG_KEY]: profile,
        });
    }

    /**
     * @returns {void}
     * @throws {Error} 配置不可读或写入失败时抛稳定码。
     */
    function clear() {
        const base = readBase();
        if (!(LAUNCHER_CONFIG_KEY in base.value)) return;
        const next = { ...base.value };
        delete next[LAUNCHER_CONFIG_KEY];
        persist(next);
    }

    return Object.freeze({ read, write, clear });
}

module.exports = {
    LAUNCHER_CONFIG_KEY,
    createLauncherBindingStore,
};
