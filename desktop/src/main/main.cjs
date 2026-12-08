/**
 * @module desktop/main
 * @description ReadNest 桌面壳主进程入口（阶段 1）：单实例锁、私有应用资料路径、
 * `app://readnest/` 协议、安全策略、窄 IPC 与主窗口的装配。本文件只装配，不含业务逻辑。
 *
 * 输入：进程启动参数与环境变量（`%LOCALAPPDATA%`）。
 * 输出：一个 Electron 应用与唯一主窗口。
 * 副作用：覆盖 `userData` 路径、注册协议与 IPC、在 `whenReady` 后主动创建应用资料目录骨架与主窗口。
 * 边界：不安装依赖、不读写金库、不打开外部导航；`%LOCALAPPDATA%` 无法解析时直接失败退出。
 * 应用资料目录只由 `ensureAppDataSkeleton()` 显式创建；`app.setPath` 自身是否提前建目录由 Electron 决定，本模块不依赖该行为。
 */

'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');

const { APP_ORIGIN, registerAppSchemePrivileges, registerAppSchemeHandler } = require('./app-scheme.cjs');
const { applySessionSecurityPolicy, attachWebContentsGuards } = require('./security-policy.cjs');
const { resolveAppDataRoot, ensureAppDataSkeleton } = require('./app-data-paths.cjs');
const { registerIpcHandlers } = require('./ipc-registry.cjs');
const { createMemoryStore } = require('./storage/memory-store.cjs');

/** 桌面壳根目录（`desktop/`）。 */
const DESKTOP_ROOT = path.resolve(__dirname, '..', '..');

/** 仓库根目录；`js/`、`css/` 由此映射进 `app://readnest/`。 */
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

/** 预加载脚本绝对路径。 */
const PRELOAD_PATH = path.join(DESKTOP_ROOT, 'src', 'preload', 'preload.cjs');

/** 主窗口入口 URL。 */
const ENTRY_URL = `${APP_ORIGIN}/index.html`;

/** 阶段 1 的临时存储适配器；只存在于本进程内存。 */
const memoryStore = createMemoryStore();

/** @type {Object|null} 主窗口；第二个实例与 IPC 校验都依赖它。 */
let mainWindow = null;

registerAppSchemePrivileges(protocol);

try {
    app.setPath('userData', resolveAppDataRoot());
} catch (error) {
    console.error('[desktop] 应用资料路径不可用，退出。', error);
    app.exit(1);
}

/**
 * @returns {Object} 供渲染进程读取的运行时信息；不含机器绝对路径、金库信息与凭据。
 */
function getRuntimeInfo() {
    return {
        appVersion: app.getVersion(),
        electron: process.versions.electron,
        chrome: process.versions.chrome,
        node: process.versions.node,
        platform: process.platform,
        storageAdapter: memoryStore.id,
        storageKeys: [...memoryStore.allowedKeys],
    };
}

/**
 * @returns {Object} 已配置好隔离选项的主窗口。
 */
function createMainWindow() {
    const window = new BrowserWindow({
        width: 1280,
        height: 860,
        show: false,
        autoHideMenuBar: true,
        webPreferences: {
            preload: PRELOAD_PATH,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            experimentalFeatures: false,
            webviewTag: false,
            spellcheck: false,
        },
    });
    window.once('ready-to-show', () => window.show());
    return window;
}

/**
 * 应用资料骨架、协议、安全策略、IPC 与主窗口的一次性装配。
 * @returns {Promise<void>} 入口页加载完成后兑现。
 */
async function startDesktopShell() {
    const skeleton = ensureAppDataSkeleton();
    console.log(`[desktop] 应用资料目录：${skeleton.root}`);

    registerAppSchemeHandler({ protocol, repoRoot: REPO_ROOT, desktopRoot: DESKTOP_ROOT });
    applySessionSecurityPolicy(session.defaultSession);
    registerIpcHandlers({ ipcMain, getMainWindow: () => mainWindow, memoryStore, getRuntimeInfo });

    mainWindow = createMainWindow();
    mainWindow.on('closed', () => {
        mainWindow = null;
    });
    await mainWindow.loadURL(ENTRY_URL);
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    });
    app.on('web-contents-created', (_event, contents) => attachWebContentsGuards(contents));
    app.on('window-all-closed', () => app.quit());
    app.whenReady()
        .then(startDesktopShell)
        .catch((error) => {
            console.error('[desktop] 启动失败。', error);
            app.exit(1);
        });
}
