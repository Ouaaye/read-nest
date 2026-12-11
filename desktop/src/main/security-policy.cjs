/**
 * @module desktop/main/security-policy
 * @description 桌面壳的默认拒绝策略：外部导航、新窗口、权限请求、webview 一律拒绝，
 * 并对 `app://readnest/` 响应注入 CSP，使远程可执行脚本在任何路径下都无法运行。
 *
 * 输入：`applySessionSecurityPolicy(session)` 与 `attachWebContentsGuards(contents)`。
 * 输出：无返回值；策略以事件拦截与响应头形式生效。
 * 副作用：注册 session 级与 webContents 级处理器；拒绝时打印一条可观测日志。
 * 边界：只放行 `app://readnest/` 主框架导航。阅读器正文由 foliate 在 iframe 内渲染，
 * iframe 导航不设事件级拦截，改由 CSP `frame-src` 约束，避免误伤正文加载；
 * 若真机验证发现 CSP 阻断阅读器，只允许在本文件内放宽对应指令，不得关闭沙箱或恢复远程脚本。
 */

'use strict';

const { APP_ORIGIN } = require('./app-scheme.cjs');

/** 本机 AI 网关可用的 loopback 主机；只补这两个，不放行任意 http。 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * 桌面壳 CSP。
 * - `script-src 'unsafe-eval'`：Vue 全局构建含运行时模板编译器，`js/app.js` 用字符串模板，需 `new Function`。
 * - `style-src 'unsafe-inline'`：`js/templates/app-style.js` 与适配器注入 `<style>` 与元素内联样式。
 * - `connect-src 'self' https:`：AI 伴读与查词的 baseUrl 由用户配置，无法静态枚举；另放行
 *   `http://127.0.0.1:*` 与 `http://localhost:*` 供本机 AI 网关，其余 http 一律拒绝。
 *   本轮仍为临时口径，收紧需后续轮按配置生成白名单。
 * - `img-src https:`：阅读榜封面来自远端图床，去掉会回退封面显示。
 * - `frame-src`/`worker-src` 的 blob: 与 data:：foliate 正文 iframe 与 pdf.js Worker 的加载形态，真机未验证。
 */
const CONTENT_SECURITY_POLICY = [
    "default-src 'none'",
    "script-src 'self' 'unsafe-eval' 'sha256-xlT7aixqbc5MWYtdwdYHRUaYWvyVbCc+iCs2kq+5yUw='",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "connect-src 'self' https: http://127.0.0.1:* http://localhost:*",
    "frame-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
].join('; ');

/**
 * @param {string} url 待判定 URL。
 * @returns {boolean} 是否为桌面壳自身的资源 URL。
 */
function isAppUrl(url) {
    return typeof url === 'string' && url.startsWith(`${APP_ORIGIN}/`);
}

/**
 * @param {string} url 待判定 URL。
 * @returns {boolean} 是否为 http loopback 地址（127.0.0.1 / localhost，端口不限）。
 */
function isLoopbackHttpUrl(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
    } catch {
        return false;
    }
}

/**
 * 请求发起页 URL：优先读发起 webContents，其次 frame 与 referrer。
 * 只用于本机网关 CORS 判定，不参与导航放行。
 * @param {Object} details Electron webRequest 详情。
 * @returns {string} 发起页 URL；无法取得时为空串。
 */
function requestInitiatorUrl(details) {
    const candidates = [
        details?.webContents?.getURL?.(),
        details?.frame?.url,
        details?.referrer,
        details?.initiator,
    ];
    return candidates.find((value) => typeof value === 'string' && value) || '';
}

/**
 * 大小写无关地覆盖响应头，避免网关自带 `*` 与本侧固定 origin 形成重复值。
 * @param {Object} headers 响应头表。
 * @param {string} name 头名。
 * @param {string[]} value 头值。
 * @returns {void}
 */
function setResponseHeader(headers, name, value) {
    const lowered = name.toLowerCase();
    for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === lowered) delete headers[key];
    }
    headers[name] = value;
}

/**
 * 应用 session 级策略：权限默认拒绝 + 为桌面壳响应追加 CSP，
 * 并为桌面壳发起、指向本机 loopback 网关的响应补 CORS 头。
 * 预检 OPTIONS 在网关返回非 2xx 时由本侧改写为 200（实测 3425 网关对 OPTIONS 回 404），
 * 否则 Chromium 会在预检阶段拒绝请求；只改状态行与 CORS 头，不改响应体。
 * @param {Object} session Electron session（通常是 `session.defaultSession`）。
 * @returns {void}
 */
function applySessionSecurityPolicy(session) {
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.webRequest.onHeadersReceived((details, callback) => {
        const responseHeaders = { ...details.responseHeaders };
        const response = { responseHeaders };
        if (isAppUrl(details.url)) {
            setResponseHeader(responseHeaders, 'Content-Security-Policy', [CONTENT_SECURITY_POLICY]);
        } else if (isLoopbackHttpUrl(details.url) && isAppUrl(requestInitiatorUrl(details))) {
            setResponseHeader(responseHeaders, 'Access-Control-Allow-Origin', [APP_ORIGIN]);
            setResponseHeader(responseHeaders, 'Vary', ['Origin']);
            if (String(details.method || '').toUpperCase() === 'OPTIONS') {
                setResponseHeader(responseHeaders, 'Access-Control-Allow-Methods', ['GET, POST, OPTIONS']);
                setResponseHeader(responseHeaders, 'Access-Control-Allow-Headers', ['Content-Type, Authorization']);
                setResponseHeader(responseHeaders, 'Access-Control-Max-Age', ['600']);
                const statusCode = Number(details.statusCode);
                if (!(statusCode >= 200 && statusCode < 300)) response.statusLine = 'HTTP/1.1 200 OK';
            }
        }
        callback(response);
    });
}

/**
 * 应用 webContents 级策略：拒绝新窗口、拒绝外部主框架导航、拒绝挂载 webview。
 * @param {Object} contents Electron webContents。
 * @returns {void}
 */
function attachWebContentsGuards(contents) {
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', (event, targetUrl) => {
        if (isAppUrl(targetUrl)) return;
        event.preventDefault();
        console.error(`[security-policy] 拒绝外部导航：${targetUrl}`);
    });
    contents.on('will-attach-webview', (event) => {
        event.preventDefault();
        console.error('[security-policy] 拒绝挂载 webview');
    });
}

module.exports = {
    CONTENT_SECURITY_POLICY,
    isAppUrl,
    isLoopbackHttpUrl,
    requestInitiatorUrl,
    applySessionSecurityPolicy,
    attachWebContentsGuards,
};
