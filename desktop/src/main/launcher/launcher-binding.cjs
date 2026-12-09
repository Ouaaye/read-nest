/**
 * @module desktop/main/launcher/launcher-binding
 * @description 书架启动器绑定档案：候选准入、档案构造与失效重绑判定。
 *
 * 输入：`createBindingProfile({ launcherPath, fs, now })` 接收 Main 侧选择器给出的启动器绝对路径；
 * `verifyBindingProfile(profile, { fs })` 接收磁盘上的绑定档案。
 * 输出：`{ ok: true, value }` 或 `{ ok: false, code, message }`。
 * 副作用：只在显式调用时对候选文件做 `lstat` 与分块摘要；模块导入不触碰磁盘。
 * 边界：
 *  - 只接受明确的交付形态：绝对路径、`.exe`、非空常规文件；链接/重解析点、目录与相对路径一律拒绝。
 *  - 档案记录契约版本、路径、字节数与 SHA-256；打开时不重算摘要（避免每次打开读整文件），
 *    只核存在性、文件类型与字节数，任一不符即判失效。
 *  - **失效不自动降级**：失效一律给 `launcher-binding-invalid` 要求重新绑定，
 *    不回退成「未绑定直接启动」，也不忽略差异继续使用旧路径。
 *  - 档案只留在 Main（机器配置），渲染侧视图不含启动器绝对路径。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');

const { hashFileSync } = require('../vault/vault-fs.cjs');
const { LAUNCHER_ERROR_CODES } = require('./launcher-errors.cjs');

/** 绑定档案契约版本；升级后旧档案一律要求重绑。 */
const BINDING_CONTRACT_VERSION = 1;

/** 只接受的可执行交付形态。 */
const LAUNCHER_FILE_EXTENSION = '.exe';

/**
 * @param {string} message 可展示文案。
 * @returns {{ok: false, code: string, message: string}} 候选拒绝结果。
 */
function rejectCandidate(message) {
    return { ok: false, code: LAUNCHER_ERROR_CODES.BINDING_REJECTED, message };
}

/**
 * @param {string} message 可展示文案。
 * @returns {{ok: false, code: string, message: string}} 失效结果。
 */
function invalidProfile(message) {
    return { ok: false, code: LAUNCHER_ERROR_CODES.BINDING_INVALID, message };
}

/**
 * @param {unknown} launcherPath 待校验路径。
 * @returns {boolean} 是否为绝对路径的 `.exe`。
 */
function isLauncherPathShape(launcherPath) {
    return typeof launcherPath === 'string'
        && launcherPath.length > 0
        && path.isAbsolute(launcherPath)
        && path.extname(launcherPath).toLowerCase() === LAUNCHER_FILE_EXTENSION;
}

/**
 * @param {Object} stats `lstat` 结果。
 * @returns {boolean} 是否为非链接的常规文件。
 */
function isRegularFile(stats) {
    return !stats.isSymbolicLink() && stats.isFile();
}

/**
 * @param {{launcherPath: unknown, fs?: Object}} options 候选路径与文件系统门面。
 * @returns {{ok: true, value: {launcherPath: string, fileSize: number, sha256: string}}|{ok: false, code: string, message: string}} 准入结果。
 */
function validateLauncherCandidate({ launcherPath, fs = nodeFs }) {
    if (typeof launcherPath !== 'string' || !launcherPath) {
        return rejectCandidate('启动器路径必须是非空字符串。');
    }
    if (!path.isAbsolute(launcherPath)) {
        return rejectCandidate('启动器路径必须是绝对路径。');
    }
    if (path.extname(launcherPath).toLowerCase() !== LAUNCHER_FILE_EXTENSION) {
        return rejectCandidate('只接受 .exe 形式的书架启动器。');
    }

    let stats;
    try {
        stats = fs.lstatSync(launcherPath);
    } catch (error) {
        return rejectCandidate(`启动器不可读（${error?.code || 'unknown'}）。`);
    }
    if (stats.isSymbolicLink()) {
        return rejectCandidate('启动器不得是链接或重解析点。');
    }
    if (!stats.isFile()) {
        return rejectCandidate('启动器必须是常规文件。');
    }
    if (stats.size <= 0) {
        return rejectCandidate('启动器文件为空。');
    }

    let digest;
    try {
        digest = hashFileSync(fs, launcherPath);
    } catch (error) {
        return rejectCandidate(`启动器摘要计算失败（${error?.code || 'unknown'}）。`);
    }
    if (digest.bytes <= 0) {
        return rejectCandidate('启动器文件为空。');
    }
    return { ok: true, value: { launcherPath, fileSize: digest.bytes, sha256: digest.sha256 } };
}

/**
 * @param {{launcherPath: unknown, fs?: Object, now?: Function}} options 候选路径、文件系统与时钟。
 * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string}} 绑定档案或拒绝原因。
 */
function createBindingProfile({ launcherPath, fs = nodeFs, now = () => Date.now() }) {
    const candidate = validateLauncherCandidate({ launcherPath, fs });
    if (!candidate.ok) return candidate;
    return {
        ok: true,
        value: {
            contractVersion: BINDING_CONTRACT_VERSION,
            launcherPath: candidate.value.launcherPath,
            fileSize: candidate.value.fileSize,
            sha256: candidate.value.sha256,
            boundAt: new Date(now()).toISOString(),
        },
    };
}

/**
 * @param {unknown} profile 磁盘上的绑定档案。
 * @param {{fs?: Object}} [options] 文件系统门面。
 * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string}} 核验结果；失效一律要求重绑。
 */
function verifyBindingProfile(profile, { fs = nodeFs } = {}) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        return invalidProfile('绑定档案缺失或形态非法，请重新绑定书架入口。');
    }
    if (profile.contractVersion !== BINDING_CONTRACT_VERSION) {
        return invalidProfile('绑定档案契约版本不符，请重新绑定书架入口。');
    }
    if (!isLauncherPathShape(profile.launcherPath)) {
        return invalidProfile('绑定档案中的启动器路径非法，请重新绑定书架入口。');
    }

    let stats;
    try {
        stats = fs.lstatSync(profile.launcherPath);
    } catch {
        return invalidProfile('已绑定的启动器不可读，请重新绑定书架入口。');
    }
    if (!isRegularFile(stats)) {
        return invalidProfile('已绑定的启动器不再是常规文件，请重新绑定书架入口。');
    }
    if (!Number.isInteger(profile.fileSize) || stats.size !== profile.fileSize) {
        return invalidProfile('已绑定的启动器已变化，请重新绑定书架入口。');
    }
    return { ok: true, value: profile };
}

module.exports = {
    BINDING_CONTRACT_VERSION,
    LAUNCHER_FILE_EXTENSION,
    validateLauncherCandidate,
    createBindingProfile,
    verifyBindingProfile,
};
