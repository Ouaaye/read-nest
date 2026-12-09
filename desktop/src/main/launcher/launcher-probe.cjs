/**
 * @module desktop/main/launcher/launcher-probe
 * @description 书架 health 探测：短超时直连 `127.0.0.1:8752/api/health`，不走代理、不跟随重定向。
 *
 * 输入：`createHealthProbe({ host, port, path, timeoutMs, request })` 返回一个 `probe()` 函数。
 * 输出：`{ ok: true, payload }`（HTTP 200 且 body 为可解析 JSON）或
 * `{ ok: false, kind, code, message, status? }`，`kind` 取值 `refused` / `timeout` / `unreachable` /
 * `redirect` / `status` / `malformed`。
 * 副作用：只在调用时发起一次 GET；不写磁盘、不注册常驻句柄，响应体超过上限即中止读取。
 * 边界：
 *  - **只判定「端口上有没有可判读的 HTTP 响应」**，身份/版本/就绪的结构化判定交给 `launcher-health`；
 *    本模块从不因为状态码是 200 就认为对方是书架。
 *  - `ECONNREFUSED` 是唯一「端口空闲」证据（`kind: 'refused'`），只有它才允许按需启动；
 *    其余网络错误一律按「端口被非预期占用」处理，由流程层拒绝启动第二服务。
 *  - 3xx 一律不跟随，直接判重定向拒绝；响应体上限 `MAX_HEALTH_BYTES`，超限按畸形拒绝。
 *  - 探测端口可注入，默认 8752；测试只用随机端口，不触碰真实书架服务。
 */

'use strict';

const http = require('node:http');

const { SHELF_HOST, SHELF_PORT, SHELF_HEALTH_PATH } = require('./launcher-health.cjs');
const { LAUNCHER_ERROR_CODES } = require('./launcher-errors.cjs');

/** 单次探测超时：短超时直连，不让入口按钮挂住。 */
const DEFAULT_PROBE_TIMEOUT_MS = 1500;

/** health 响应体字节上限；超过即中止读取并判畸形。 */
const MAX_HEALTH_BYTES = 64 * 1024;

/**
 * @param {string} kind 失败类别。
 * @param {string} code 稳定失败码。
 * @param {string} message 可展示文案。
 * @param {Object} [extra] 附加字段（如 `status`）。
 * @returns {{ok: false, kind: string, code: string, message: string}} 失败结果。
 */
function fail(kind, code, message, extra = {}) {
    return { ok: false, kind, code, message, ...extra };
}

/**
 * @param {{host?: string, port?: number, path?: string, timeoutMs?: number, request?: Function}} [options] 探测参数。
 * @returns {() => Promise<Object>} 探测函数。
 */
function createHealthProbe({
    host = SHELF_HOST,
    port = SHELF_PORT,
    path = SHELF_HEALTH_PATH,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    request = http.request,
} = {}) {
    /**
     * @returns {Promise<Object>} 探测结果。
     */
    return function probe() {
        return new Promise((resolve) => {
            let settled = false;
            let timer = null;
            /**
             * @param {Object} result 探测结果。
             * @returns {void}
             */
            function finish(result) {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                resolve(result);
            }

            const req = request({
                host,
                port,
                path,
                method: 'GET',
                agent: false,
                headers: { Accept: 'application/json', Connection: 'close' },
            });

            timer = setTimeout(() => {
                req.destroy();
                finish(fail('timeout', LAUNCHER_ERROR_CODES.HEALTH_TIMEOUT, '书架健康探测超时，请稍后重试。'));
            }, timeoutMs);

            req.on('error', (error) => {
                if (error?.code === 'ECONNREFUSED') {
                    finish(fail('refused', LAUNCHER_ERROR_CODES.HEALTH_UNREACHABLE, '端口空闲，书架服务未启动。'));
                    return;
                }
                if (error?.code === 'ETIMEDOUT') {
                    finish(fail('timeout', LAUNCHER_ERROR_CODES.HEALTH_TIMEOUT, '书架健康探测超时，请稍后重试。'));
                    return;
                }
                finish(fail('unreachable', LAUNCHER_ERROR_CODES.HEALTH_UNREACHABLE, `书架健康探测失败（${error?.code || 'unknown'}）。`));
            });

            req.on('response', (res) => {
                const status = res.statusCode;
                if (status >= 300 && status < 400) {
                    res.resume();
                    finish(fail('redirect', LAUNCHER_ERROR_CODES.HEALTH_REDIRECT_REJECTED, 'health 响应是重定向，不跟随。', { status }));
                    return;
                }
                if (status !== 200) {
                    res.resume();
                    finish(fail('status', LAUNCHER_ERROR_CODES.HEALTH_UNEXPECTED_STATUS, `health 响应状态码非 200：${status}`, { status }));
                    return;
                }

                const chunks = [];
                let total = 0;
                res.on('data', (chunk) => {
                    total += chunk.length;
                    if (total > MAX_HEALTH_BYTES) {
                        res.destroy();
                        finish(fail('malformed', LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应体超过上限。'));
                        return;
                    }
                    chunks.push(chunk);
                });
                res.on('error', () => {
                    finish(fail('malformed', LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应读取失败。'));
                });
                res.on('end', () => {
                    let payload;
                    try {
                        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    } catch {
                        finish(fail('malformed', LAUNCHER_ERROR_CODES.HEALTH_MALFORMED, 'health 响应不是 JSON。'));
                        return;
                    }
                    finish({ ok: true, payload });
                });
            });

            req.end();
        });
    };
}

module.exports = {
    DEFAULT_PROBE_TIMEOUT_MS,
    MAX_HEALTH_BYTES,
    createHealthProbe,
};
