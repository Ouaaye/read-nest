/**
 * @module desktop/tests/launcher/health-stub
 * @description 书架 health 契约的本地 stub 服务：随机端口、测毕自关，只供 `desktop/tests/launcher/` 使用。
 *
 * 输入：`startHealthStub(handler)` 接收 `(req, res)` 处理器。
 * 输出：`{ port, origin, requests, close }`；`requests` 记录每次请求的方法与路径。
 * 副作用：只在调用期间监听 `127.0.0.1` 的随机端口（`listen(0)`），`close()` 后不再持有监听。
 * 边界：不写磁盘、不发外部请求；**绝不监听 8752、不触碰真实书架目录**，
 * 真实对端联动属对端轮，本件不冒充已联测。
 */

import http from 'node:http';

/**
 * @param {(req: Object, res: Object) => void} handler 请求处理器。
 * @returns {Promise<{port: number, origin: string, requests: Array<{method: string, url: string}>, close: () => Promise<void>}>} stub 句柄。
 */
export async function startHealthStub(handler) {
    const requests = [];
    const server = http.createServer((req, res) => {
        requests.push({ method: req.method, url: req.url });
        handler(req, res);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    return {
        port,
        origin: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((resolve) => {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            server.close(() => resolve());
        }),
    };
}

/**
 * @param {Object} [overrides] 覆盖字段。
 * @returns {Object} 符合契约的 health 载荷。
 */
export function healthyPayload(overrides = {}) {
    return {
        serviceId: 'my-bookshelf',
        protocolVersion: 1,
        ready: true,
        appVersion: '0.0.0-stub',
        ...overrides,
    };
}

/**
 * @param {Object} res 响应对象。
 * @param {number} status 状态码。
 * @param {Object|string} body JSON 载荷或原始字符串。
 * @returns {void}
 */
export function respondJson(res, status, body) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(text);
}
