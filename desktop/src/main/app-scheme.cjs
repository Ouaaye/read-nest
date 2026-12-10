/**
 * @module desktop/main/app-scheme
 * @description `app://readnest/` 自定义协议的白名单解析与拒绝分支。
 *
 * 输入：`resolveAppRequest(rawUrl, { repoRoot, desktopRoot })` 接收渲染进程请求的完整 URL。
 * 输出：命中白名单时返回 `{ ok: true, filePath, contentType }`；否则返回 `{ ok: false, status, reason }`。
 * 副作用：无（纯函数）；`registerAppSchemeHandler` 才真正读盘并回包。
 * 边界：默认拒绝。未命中挂载点、越界路径、非白名单扩展名、被显式拒绝的前缀一律不出内容。
 *
 * 挂载表是唯一入口表：仓库网页树 `js/`、`css/` 只读映射，桌面侧 `vendor/` 与 `src/renderer/` 各自映射，
 * 渲染进程无法借此读到仓库其它目录、桌面壳之外的文件或机器绝对路径。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

/** 自定义协议名；注册为 standard + secure 后才具备 origin 语义。 */
const APP_SCHEME = 'app';

/** 协议主机名；与方案 §1 的 `app://readnest/` 保持一致。 */
const APP_HOST = 'readnest';

/** 渲染进程唯一可信 origin。 */
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

/** 允许返回的扩展名 → MIME；未登记的扩展名（含 .map、.md、.ps1）一律拒绝。 */
const ALLOWED_EXTENSIONS = new Map([
    ['.html', 'text/html; charset=utf-8'],
    ['.js', 'text/javascript; charset=utf-8'],
    ['.mjs', 'text/javascript; charset=utf-8'],
    ['.css', 'text/css; charset=utf-8'],
    ['.json', 'application/json; charset=utf-8'],
    ['.svg', 'image/svg+xml'],
    ['.png', 'image/png'],
    ['.jpg', 'image/jpeg'],
    ['.jpeg', 'image/jpeg'],
    ['.gif', 'image/gif'],
    ['.webp', 'image/webp'],
    ['.ico', 'image/x-icon'],
    ['.woff', 'font/woff'],
    ['.woff2', 'font/woff2'],
    ['.ttf', 'font/ttf'],
    ['.otf', 'font/otf'],
    ['.wasm', 'application/wasm'],
    ['.txt', 'text/plain; charset=utf-8'],
]);

/**
 * 显式拒绝的 URL 前缀。
 * `js/testing/` 是网页时代的开发测试入口，桌面壳按「程序入口与开发测试入口分离」不暴露它；
 * 它只被 `js/app.js` 的控制台自测分支动态 import，被拒后该调试入口以可观测失败收场，不影响正常阅读。
 */
const DENIED_PREFIXES = Object.freeze(['/js/testing/']);

/**
 * @param {string} rawUrl 请求 URL。
 * @param {{repoRoot: string, desktopRoot: string}} roots 仓库根与桌面壳根的绝对路径。
 * @returns {{ok: true, filePath: string, contentType: string}|{ok: false, status: number, reason: string}} 解析结果。
 */
function resolveAppRequest(rawUrl, { repoRoot, desktopRoot }) {
    let url;
    try {
        url = new URL(String(rawUrl));
    } catch {
        return deny(400, 'invalid-url');
    }
    if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST) return deny(403, 'foreign-origin');

    let pathname;
    try {
        pathname = decodeURIComponent(url.pathname);
    } catch {
        return deny(400, 'invalid-encoding');
    }
    if (pathname === '/') pathname = '/index.html';
    if (pathname.includes('\0') || pathname.includes('\\')) return deny(403, 'illegal-path-character');

    const segments = pathname.split('/').filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === '.' || segment === '..')) return deny(403, 'path-traversal');
    for (const denied of DENIED_PREFIXES) {
        if (pathname.startsWith(denied)) return deny(403, 'denied-prefix');
    }

    const mount = selectMount(pathname, { repoRoot, desktopRoot });
    if (!mount) return deny(403, 'no-mount');

    const extension = path.extname(pathname).toLowerCase();
    const contentType = ALLOWED_EXTENSIONS.get(extension);
    if (!contentType) return deny(403, 'extension-not-allowed');

    const candidate = path.join(mount.root, pathname.slice(mount.prefix.length));
    let realPath;
    let realRoot;
    try {
        realPath = fs.realpathSync(candidate);
        realRoot = fs.realpathSync(mount.root);
    } catch {
        return deny(404, 'not-found');
    }
    if (!isInside(realRoot, realPath)) return deny(403, 'escaped-mount-root');

    let stats;
    try {
        stats = fs.statSync(realPath);
    } catch {
        return deny(404, 'not-found');
    }
    if (!stats.isFile()) return deny(403, 'not-a-regular-file');

    return { ok: true, filePath: realPath, contentType };
}

/**
 * 按最长前缀选择挂载点。
 * @param {string} pathname 已解码的 URL 路径。
 * @param {{repoRoot: string, desktopRoot: string}} roots 根路径。
 * @returns {{prefix: string, root: string}|null} 命中的挂载点。
 */
function selectMount(pathname, { repoRoot, desktopRoot }) {
    const mounts = [
        { prefix: '/js/', root: path.join(repoRoot, 'js') },
        { prefix: '/css/', root: path.join(repoRoot, 'css') },
        { prefix: '/vendor/', root: path.join(desktopRoot, 'vendor') },
        { prefix: '/', root: path.join(desktopRoot, 'src', 'renderer') },
    ];
    let hit = null;
    for (const mount of mounts) {
        if (pathname.startsWith(mount.prefix) && (!hit || mount.prefix.length > hit.prefix.length)) {
            hit = mount;
        }
    }
    return hit;
}

/**
 * @param {string} root 目录绝对路径。
 * @param {string} target 待判定路径。
 * @returns {boolean} target 是否位于 root 之内。
 */
function isInside(root, target) {
    const relative = path.relative(root, target);
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * @param {number} status HTTP 状态码。
 * @param {string} reason 稳定拒绝原因。
 * @returns {{ok: false, status: number, reason: string}} 拒绝结果。
 */
function deny(status, reason) {
    return { ok: false, status, reason };
}

/**
 * 在 app ready 之前登记协议特权；standard + secure 才有 origin、`'self'` 与模块加载语义。
 * @param {Object} protocol Electron `protocol` 模块。
 * @returns {void}
 */
function registerAppSchemePrivileges(protocol) {
    protocol.registerSchemesAsPrivileged([
        {
            scheme: APP_SCHEME,
            privileges: {
                standard: true,
                secure: true,
                supportFetchAPI: true,
                corsEnabled: false,
                stream: true,
                allowServiceWorkers: false,
            },
        },
    ]);
}

/**
 * 注册协议处理器：命中白名单才读盘回包，拒绝分支只回状态码并留一条可观测日志。
 * @param {{protocol: Object, repoRoot: string, desktopRoot: string}} options 协议模块与根路径。
 * @returns {void}
 */
function registerAppSchemeHandler({ protocol, repoRoot, desktopRoot }) {
    protocol.handle(APP_SCHEME, async (request) => {
        const resolved = resolveAppRequest(request.url, { repoRoot, desktopRoot });
        if (!resolved.ok) {
            console.error(`[app-scheme] 拒绝 ${request.url}（${resolved.status} ${resolved.reason}）`);
            return new Response(null, { status: resolved.status });
        }
        const body = await fs.promises.readFile(resolved.filePath);
        return new Response(body, {
            status: 200,
            headers: {
                'content-type': resolved.contentType,
                'cache-control': 'no-store',
            },
        });
    });
}

module.exports = {
    APP_SCHEME,
    APP_HOST,
    APP_ORIGIN,
    ALLOWED_EXTENSIONS,
    DENIED_PREFIXES,
    resolveAppRequest,
    registerAppSchemePrivileges,
    registerAppSchemeHandler,
};
