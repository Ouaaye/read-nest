/**
 * @module desktop/main/bridge/bridge-paths
 * @description 信箱目录布局与请求 ID 形态：`%LOCALAPPDATA%/ReadNest/bridge-v1/` 下 `requests/`、`results/`。
 *
 * 输入：`resolveBridgeRoot(env)` 用进程环境解析根目录；`assertRequestId(value)` 校验请求 ID 形态。
 * 输出：根路径、绝对路径表、信封文件名。
 * 副作用：无；模块导入不触碰磁盘，路径只做拼接。
 * 边界：请求 ID 直接参与文件名构造，因此只接受 8–128 位 `[A-Za-z0-9_-]`，路径分隔符、点段与空白一律拒绝；
 * `%LOCALAPPDATA%` 缺失或不是绝对路径时抛错，拒绝定位信箱。
 */

'use strict';

const path = require('node:path');

const { APP_DATA_DIR_NAME } = require('../app-data-paths.cjs');
const { BRIDGE_ERROR_CODES, createBridgeError } = require('./bridge-errors.cjs');

/** 信箱目录名；与技术方案 §5 的 `bridge-v1` 一致。 */
const BRIDGE_DIR_NAME = 'bridge-v1';

/** 信箱内相对布局；`requests/` 由书架写、`results/` 由本应用写。 */
const BRIDGE_LAYOUT = Object.freeze({
    REQUESTS_DIR: 'requests',
    RESULTS_DIR: 'results',
});

/** 请求 ID 形态：只作操作去重，不是图书身份。 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为合法请求 ID。
 */
function isRequestId(value) {
    return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

/**
 * @param {unknown} value 待校验请求 ID。
 * @returns {string} 合法请求 ID。
 * @throws {Error} 非法时抛 `bridge-request-id-invalid`。
 */
function assertRequestId(value) {
    if (!isRequestId(value)) {
        throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_ID_INVALID, '请求 ID 形态非法。', { value: String(value) });
    }
    return value;
}

/**
 * @param {Object} [env] 进程环境变量。
 * @returns {string} 信箱根目录绝对路径。
 * @throws {Error} `%LOCALAPPDATA%` 缺失或不是绝对路径时抛出。
 */
function resolveBridgeRoot(env = process.env) {
    const base = env?.LOCALAPPDATA;
    if (typeof base !== 'string' || !base || !path.isAbsolute(base)) {
        throw new Error('[bridge] 无法解析 %LOCALAPPDATA%，拒绝定位信箱。');
    }
    return path.join(base, APP_DATA_DIR_NAME, BRIDGE_DIR_NAME);
}

/**
 * @param {string} root 信箱根目录绝对路径。
 * @returns {{root: string, requestsDir: string, resultsDir: string}} 绝对路径表。
 */
function resolveBridgePaths(root) {
    return {
        root,
        requestsDir: path.join(root, BRIDGE_LAYOUT.REQUESTS_DIR),
        resultsDir: path.join(root, BRIDGE_LAYOUT.RESULTS_DIR),
    };
}

/**
 * @param {string} requestId 已校验的请求 ID。
 * @returns {string} 信封文件名；请求与回执同名，靠所在目录区分。
 */
function envelopeFileName(requestId) {
    return `${assertRequestId(requestId)}.json`;
}

module.exports = {
    BRIDGE_DIR_NAME,
    BRIDGE_LAYOUT,
    REQUEST_ID_PATTERN,
    isRequestId,
    assertRequestId,
    resolveBridgeRoot,
    resolveBridgePaths,
    envelopeFileName,
};
