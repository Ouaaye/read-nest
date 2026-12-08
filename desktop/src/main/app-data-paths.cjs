/**
 * @module desktop/main/app-data-paths
 * @description 私有应用资料目录（`%LOCALAPPDATA%/ReadNest/` 语义）的目录骨架与机器配置读写边界。
 *
 * 输入：`resolveAppDataRoot(env)` 使用进程环境解析根目录；`ensureAppDataSkeleton(root)` 建目录；
 * `readMachineConfig(root)` / `writeMachineConfig(root, config)` 只读写 `config/app-config.json`。
 * 输出：根路径、已建目录清单，或带 `reason` 的失败结果。
 * 副作用：仅在显式调用时创建目录与写文件；模块导入不触碰磁盘。
 * 边界：本轮不接金库、不写绑定、不存凭据、不读浏览器旧数据。机器配置是进程外的应用资料，
 * 与金库提交时序无关，这里只做同目录临时文件 + 重命名，不代表金库的原子提交语义。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** 应用资料目录名；与方案 §1 的 `%LOCALAPPDATA%/ReadNest/` 一致。 */
const APP_DATA_DIR_NAME = 'ReadNest';

/** 阶段 1 只建骨架，子目录用途见 README。 */
const SKELETON_DIRS = Object.freeze(['config', 'logs', 'cache']);

/** 机器配置文件相对路径。 */
const MACHINE_CONFIG_RELATIVE_PATH = path.join('config', 'app-config.json');

/** 机器配置 schema 版本；未知版本必须拒绝写入。 */
const MACHINE_CONFIG_SCHEMA_VERSION = 1;

/**
 * @param {Object} [env] 进程环境变量。
 * @returns {string} 应用资料根目录绝对路径。
 * @throws {Error} `%LOCALAPPDATA%` 缺失或不是绝对路径时抛出，拒绝启动。
 */
function resolveAppDataRoot(env = process.env) {
    const base = env?.LOCALAPPDATA;
    if (typeof base !== 'string' || !base || !path.isAbsolute(base)) {
        throw new Error('[desktop] 无法解析 %LOCALAPPDATA%，拒绝启动桌面壳。');
    }
    return path.join(base, APP_DATA_DIR_NAME);
}

/**
 * @param {string} [root] 应用资料根目录；缺省时按环境解析。
 * @returns {{root: string, dirs: string[]}} 已确保存在的目录绝对路径。
 */
function ensureAppDataSkeleton(root = resolveAppDataRoot()) {
    const dirs = [root, ...SKELETON_DIRS.map((name) => path.join(root, name))];
    for (const dir of dirs) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return { root, dirs };
}

/**
 * @param {string} root 应用资料根目录。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 配置内容或失败原因。
 * 缺失与损坏分开记账：损坏不得当成空配置继续写。
 */
function readMachineConfig(root) {
    const file = path.join(root, MACHINE_CONFIG_RELATIVE_PATH);
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        if (error?.code === 'ENOENT') return { ok: false, reason: 'missing' };
        return { ok: false, reason: `unreadable:${error?.code || 'unknown'}` };
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { ok: false, reason: 'corrupt' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, reason: 'corrupt' };
    }
    return { ok: true, value: parsed };
}

/**
 * @param {string} root 应用资料根目录。
 * @param {Object} config 机器配置；必须是 `schemaVersion === 1` 的普通对象。
 * @returns {{ok: true, path: string}|{ok: false, reason: string}} 写入结果。
 */
function writeMachineConfig(root, config) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return { ok: false, reason: 'invalid-config' };
    }
    if (config.schemaVersion !== MACHINE_CONFIG_SCHEMA_VERSION) {
        return { ok: false, reason: 'unsupported-schema-version' };
    }
    const file = path.join(root, MACHINE_CONFIG_RELATIVE_PATH);
    const temporary = `${file}.tmp`;
    try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
        fs.renameSync(temporary, file);
    } catch (error) {
        return { ok: false, reason: `write-failed:${error?.code || 'unknown'}` };
    }
    return { ok: true, path: file };
}

module.exports = {
    APP_DATA_DIR_NAME,
    SKELETON_DIRS,
    MACHINE_CONFIG_RELATIVE_PATH,
    MACHINE_CONFIG_SCHEMA_VERSION,
    resolveAppDataRoot,
    ensureAppDataSkeleton,
    readMachineConfig,
    writeMachineConfig,
};
