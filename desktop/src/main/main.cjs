/**
 * @module desktop/main
 * @description ReadNest 桌面壳主进程入口（阶段 1）：单实例锁、私有应用资料路径、
 * `app://readnest/` 协议、安全策略、窄 IPC 与主窗口的装配。本文件只装配，不含业务逻辑。
 *
 * 输入：进程启动参数（含固定 `--bridge-wake`）与环境变量（`%LOCALAPPDATA%`）。
 * 输出：一个 Electron 应用与唯一主窗口。
 * 副作用：覆盖 `userData` 路径、注册协议与 IPC、在 `whenReady` 后主动创建应用资料目录骨架与主窗口。
 * 边界：不安装依赖、不读写金库、不打开外部导航；`%LOCALAPPDATA%` 无法解析时直接失败退出。
 * 应用资料目录只由 `ensureAppDataSkeleton()` 显式创建；`app.setPath` 自身是否提前建目录由 Electron 决定，本模块不依赖该行为。
 */

'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { app, BrowserWindow, ipcMain, protocol, session, dialog, shell } = require('electron');

const { APP_ORIGIN, registerAppSchemePrivileges, registerAppSchemeHandler } = require('./app-scheme.cjs');
const { applySessionSecurityPolicy, attachWebContentsGuards } = require('./security-policy.cjs');
const {
    resolveAppDataRoot,
    ensureAppDataSkeleton,
    readMachineConfig,
} = require('./app-data-paths.cjs');
const { registerIpcHandlers, registerLauncherIpcHandlers } = require('./ipc-registry.cjs');
const { createMemoryStore } = require('./storage/memory-store.cjs');
const { createVaultStore } = require('./vault/vault-store.cjs');
const { createSourceRegistry } = require('./source-registry.cjs');
const { createProgressCoalescer } = require('./progress-coalescer.cjs');
const { createImportFlow } = require('./import/import-flow.cjs');
const { COMMAND_TYPES } = require('./vault/vault-reducer.cjs');
const { createVaultFs } = require('./vault/vault-fs.cjs');
const { registerVaultIpcHandlers, persistVaultBinding } = require('./vault/vault-ipc.cjs');
const { createBackupDestinations } = require('./backup/backup-destinations.cjs');
const { createBackupFlow } = require('./backup/backup-flow.cjs');
const { createRestoreFlow } = require('./backup/restore-flow.cjs');
const { registerBackupIpcHandlers } = require('./backup/backup-ipc.cjs');
const { createNoteFlow } = require('./notes/note-flow.cjs');
const { registerNotesIpcHandlers } = require('./notes/notes-ipc.cjs');
const { createExportDestinations } = require('./export/export-destination.cjs');
const { createExportWriter } = require('./export/export-writer.cjs');
const { createExportFlow } = require('./export/export-flow.cjs');
const { registerExportIpcHandlers } = require('./export/export-ipc.cjs');
const { resolveBridgeRoot } = require('./bridge/bridge-paths.cjs');
const { createBridgeMailbox } = require('./bridge/bridge-mailbox.cjs');
const { registerBridgeIpcHandlers } = require('./bridge/bridge-ipc.cjs');
const { BRIDGE_ERROR_CODES, createBridgeError } = require('./bridge/bridge-errors.cjs');
const {
    hasBridgeWakeFlag,
    createBridgeOpenAction,
    createBridgeWishAction,
    createBridgeDispatchAction,
    createBridgeRunner,
    createBridgeWakeController,
} = require('./bridge/bridge-runner.cjs');
const { createLauncherBindingStore } = require('./launcher/launcher-store.cjs');
const { createLauncherFlow } = require('./launcher/launcher-flow.cjs');
const { createHealthProbe } = require('./launcher/launcher-probe.cjs');
const { createLauncherRuntime } = require('./launcher/launcher-runtime.cjs');
const { shelfOpenUrl } = require('./launcher/launcher-health.cjs');

/** 桌面壳根目录（`desktop/`）。 */
const DESKTOP_ROOT = path.resolve(__dirname, '..', '..');

/** 仓库根目录；`js/`、`css/` 由此映射进 `app://readnest/`。 */
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

/** 预加载脚本绝对路径。 */
const PRELOAD_PATH = path.join(DESKTOP_ROOT, 'src', 'preload', 'preload.cjs');

/** 主窗口入口 URL。 */
const ENTRY_URL = `${APP_ORIGIN}/index.html`;

/** 桌面壳的临时存储适配器；只存在于本进程内存（渲染侧尚未接线，见 desktop/README.md）。 */
const memoryStore = createMemoryStore();

/** 金库文件原语；可注入文件系统与重试参数。 */
const vaultFs = createVaultFs();

/** 金库会话：Main 唯一写者，命令串行，启动核验与只读故障态。 */
const vaultStore = createVaultStore({ vaultFs });

/** 只读书源登记表：把用户选择的路径换成进程内令牌。 */
const sourceRegistry = createSourceRegistry();

/** 导入/重复/覆盖流程。 */
const importFlow = createImportFlow({ store: vaultStore, vaultFs, sourceRegistry });

/** 进度合并器：频繁保存合并成一次提交，提交后才宣布持久化成功。 */
const progressCoalescer = createProgressCoalescer({
    commit: (updates) => vaultStore.runCommand({
        type: COMMAND_TYPES.SAVE_PROGRESS,
        operationId: `op_${randomUUID().replace(/-/g, '')}`,
        expectedRevision: vaultStore.currentRevision(),
        payload: { updates },
    }),
});

/** 备份目的地/备份包令牌表：只在进程内把用户选择换成不透明令牌。 */
const backupDestinationRegistry = createBackupDestinations();

/** 备份生成：固定一次已提交快照、流式复制闭包、核验后发布最终包名。 */
const backupFlow = createBackupFlow({ store: vaultStore, vaultFs });

/** 恢复：预检 → 预览 → 二次核验 → 以新提交纪元切换；切换前作废旧会话待提交进度与导入确认。 */
const restoreFlow = createRestoreFlow({
    store: vaultStore,
    vaultFs,
    coalescer: progressCoalescer,
    importFlow,
});

/** 笔记编辑：新建/编辑/删除全部走金库 `writeNote` 唯一写路径。 */
const noteFlow = createNoteFlow({ store: vaultStore });

/** 导出目的地令牌表：普通目录与显式配置的阅读伙伴目录都在这里换成不透明令牌。 */
const exportDestinationRegistry = createExportDestinations();

/** 导出落盘器：独占新建、覆盖前重校验、另存不覆盖。 */
const exportWriter = createExportWriter();

/** 单书导出流程：只导出当前书、显式确认、导出后不回写源笔记。 */
const exportFlow = createExportFlow({
    store: vaultStore,
    destinations: exportDestinationRegistry,
    writer: exportWriter,
});

/** @type {Object|null} 主窗口；第二个实例与 IPC 校验都依赖它。 */
let mainWindow = null;

/** @type {string|null} 解析一次并复用的应用资料根。 */
let appDataRoot = null;

/** @type {boolean} 退出清理是否已开始；防止 before-quit 重入。 */
let shutdownComplete = false;

/** @type {Object|null} 信箱唤醒控制器；冷启动与 second-instance 共用的幂等入口。 */
let bridgeWakeController = null;

/** @type {string|null} 装配完成前到达的唤醒来源；装配后按同一入口补跑一次。 */
let bridgeWakePending = hasBridgeWakeFlag(process.argv) ? 'cold-start' : null;

registerAppSchemePrivileges(protocol);

try {
    appDataRoot = resolveAppDataRoot();
    app.setPath('userData', appDataRoot);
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
        vault: vaultStore.status(),
    };
}

/**
 * 幂等唤醒入口：冷启动与 second-instance 都收敛到这里。
 * 信箱装配完成前只登记待办；装配完成后立即补扫一遍。
 * @param {string} source 触发来源，仅用于日志与报告。
 * @returns {Promise<Object>} 唤醒结果；未装配时返回 pending，不触碰磁盘。
 */
function wakeBridge(source) {
    bridgeWakePending = source;
    if (!bridgeWakeController) return Promise.resolve({ state: 'pending', source });
    bridgeWakePending = null;
    return bridgeWakeController.wake(source);
}

/**
 * @param {number} milliseconds 等待时长。
 * @returns {Promise<void>} 单次有界等待。
 */
function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * 把 Main 换发后的 open 票据交给渲染侧宿主；冷启动时宿主可能仍在装配，按有界窗口重试。
 * 票据只含请求 ID、书源令牌与记录键，不含源根或凭据。
 * @param {Object} ticket 开书票据。
 * @returns {Promise<Object>} 渲染侧宿主结果。
 */
async function openBridgeInRenderer(ticket) {
    const window = mainWindow;
    if (!window || window.isDestroyed()) {
        throw createBridgeError(BRIDGE_ERROR_CODES.OPEN_HOST_UNAVAILABLE, '主窗口不可用，无法打开书源。');
    }
    bringMainWindowToFront(window);
    const payload = serializeBridgeTicket(ticket);
    await waitForBridgeHost(
        () => window.webContents.executeJavaScript(
            'typeof globalThis.__READNEST_BRIDGE_OPEN__ === "function"',
            true,
        ),
        BRIDGE_ERROR_CODES.OPEN_HOST_UNAVAILABLE,
        '渲染侧开书宿主未就绪。',
    );
    return window.webContents.executeJavaScript(`globalThis.__READNEST_BRIDGE_OPEN__(${payload})`, true);
}

/** @param {Object} window 由 open 路径传入的可用主窗口，支持注入窗口桩。 */
function bringMainWindowToFront(window) {
    if (window.isMinimized()) window.restore();
    if (!window.isVisible()) window.show();
    window.focus();
}

/**
 * @param {Object} ticket 只含令牌及书源元数据的票据。
 * @returns {string} 可作为渲染侧调用参数的 JSON。
 */
function serializeBridgeTicket(ticket) {
    return JSON.stringify(ticket).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/**
 * @param {Function} probe 探测当前渲染宿主。
 * @param {string} code 宿主不可用时的错误码。
 * @param {string} message 宿主不可用时的消息。
 * @returns {Promise<void>} 宿主就绪后兑现。
 */
async function waitForBridgeHost(probe, code, message) {
    const deadline = Date.now() + 15000;
    for (;;) {
        if (await probe().catch(() => false)) return;
        if (Date.now() >= deadline) {
            throw createBridgeError(code, message);
        }
        await delay(250);
    }
}

/**
 * @param {Object} ticket 想读票据，只有 Main 探测需解析时才发往渲染侧。
 * @returns {Promise<Object>} 可在隐藏窗口执行的宿主结果。
 */
async function openBridgeWishInRenderer(ticket) {
    const window = mainWindow;
    const code = 'bridge-wish-host-unavailable';
    if (!window || window.isDestroyed()) {
        const error = createBridgeError(code, '主窗口不可用，无法解析想读书源。');
        error.notCommitted = true;
        throw error;
    }
    await waitForBridgeHost(
        () => window.webContents.executeJavaScript('typeof globalThis.__READNEST_BRIDGE_WISH__ === "function"'),
        code,
        '渲染侧想读宿主未就绪。',
    ).catch((error) => {
        error.notCommitted = true;
        throw error;
    });
    const payload = serializeBridgeTicket(ticket);
    return window.webContents.executeJavaScript(`globalThis.__READNEST_BRIDGE_WISH__(${payload})`);
}

const TRANSIENT_BINDING_IO = new Set(['ETIMEDOUT', 'EBUSY', 'EAGAIN', 'EIO', 'EMFILE', 'ENFILE']);

/**
 * 核验机器配置中的金库绑定，通过 IPC 状态报告恢复进度与稳定错误码。
 * 卷查询执行失败、锁占用和已知瞬时 I/O 可重试；明确的准入拒绝和完整性故障保持 fail-closed。
 * @param {{status: Object|null}} recovery 主进程内恢复状态，由 IPC 读取。
 * @returns {Promise<void>} 恢复收敛或退出开始后兑现。
 */
async function restoreVaultBinding(recovery) {
    function fail(code) {
        recovery.status = { state: 'failed', code };
        console.error(`[desktop] 恢复金库绑定失败：${code}`);
    }

    const config = readMachineConfig(appDataRoot);
    if (!config.ok) {
        if (config.reason !== 'missing') fail('binding-config-unavailable');
        return;
    }
    const saved = config.value.vault;
    if (!saved) return;
    if (typeof saved.root !== 'string' || !saved.root) {
        fail('binding-config-invalid');
        return;
    }

    recovery.status = { state: 'pending' };
    const delays = [250, 750, 1500];
    for (const [index, delay] of delays.entries()) {
        await new Promise(resolve => setTimeout(resolve, delay));
        if (shutdownComplete) return;

        let result;
        try {
            result = vaultStore.bind({ root: saved.root, appDataRoot, installRoots: [DESKTOP_ROOT, appDataRoot] });
        } catch (error) {
            result = { ok: false, code: 'binding-restore-error', detail: { fsCode: error?.code } };
        }
        if (result.ok && result.value.state !== 'fault') {
            if (saved.vaultId && saved.vaultId !== result.value.vaultId) {
                vaultStore.close();
                fail('binding-vault-mismatch');
                return;
            }
            if (result.value.state === 'uninitialized') {
                try {
                    await vaultStore.initialize();
                } catch {
                    vaultStore.close();
                    fail('binding-init-failed');
                    return;
                }
            }
            recovery.status = null;
            console.log(`[desktop] 已恢复金库绑定，revision=${vaultStore.currentRevision()}`);
            return;
        }

        const fault = result.ok ? result.value.fault : result;
        const code = fault?.code || 'vault-fault';
        const detail = fault?.detail;
        const canRetry = TRANSIENT_BINDING_IO.has(detail?.fsCode)
            || (code === 'vault-locked' && !detail?.ownerRoot)
            || (code === 'layout-rejected-unsupported-volume' && detail?.probeExitStatus === 1);
        if (!canRetry || index === delays.length - 1) {
            fail(code);
            return;
        }
        if (result.ok) {
            const released = vaultStore.close();
            if (released !== 'released' && released !== 'not-locked') {
                fail('binding-lock-release-failed');
                return;
            }
        }
        console.warn(`[desktop] 金库恢复将重试，第 ${index + 1} 次尝试失败：${code}`);
    }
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
    if (!hasBridgeWakeFlag(process.argv)) {
        window.once('ready-to-show', () => window.show());
    }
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
    const bindingRecovery = { status: null };
    registerVaultIpcHandlers({
        ipcMain,
        getMainWindow: () => mainWindow,
        services: {
            appDataRoot,
            store: vaultStore,
            bindingRecovery,
            sourceRegistry,
            importFlow,
            coalescer: progressCoalescer,
            persistBinding: (status) => persistVaultBinding(appDataRoot, status),
            installRoots: [DESKTOP_ROOT, appDataRoot],
        },
    });
    registerBackupIpcHandlers({
        ipcMain,
        getMainWindow: () => mainWindow,
        services: {
            store: vaultStore,
            backupFlow,
            restoreFlow,
            destinationRegistry: backupDestinationRegistry,
        },
    });
    registerNotesIpcHandlers({
        ipcMain,
        getMainWindow: () => mainWindow,
        services: { noteFlow },
    });
    registerExportIpcHandlers({
        ipcMain,
        getMainWindow: () => mainWindow,
        services: {
            store: vaultStore,
            exportFlow,
            destinationRegistry: exportDestinationRegistry,
        },
    });
    // 本轮只接线信箱通道：不调用 ensureLayout()，正式位 `%LOCALAPPDATA%/ReadNest/bridge-v1` 不创建不写入。
    const bridgeMailbox = createBridgeMailbox({ vaultFs, root: resolveBridgeRoot() });
    registerBridgeIpcHandlers({
        ipcMain,
        getMainWindow: () => mainWindow,
        services: { mailbox: bridgeMailbox },
    });
    const bridgeImportDependencies = {
        store: vaultStore,
        vaultFs,
        sourceRegistry,
        importFlow,
        forbiddenRoots: () => [vaultStore.vaultRoot(), appDataRoot, DESKTOP_ROOT, REPO_ROOT].filter(Boolean),
    };
    const bridgeOpenAction = createBridgeOpenAction({
        ...bridgeImportDependencies,
        openInRenderer: openBridgeInRenderer,
    });
    const bridgeWishAction = createBridgeWishAction({
        ...bridgeImportDependencies,
        wishInRenderer: openBridgeWishInRenderer,
    });
    const bridgeRunner = createBridgeRunner({
        mailbox: bridgeMailbox,
        dispatchAction: createBridgeDispatchAction({ openAction: bridgeOpenAction, wishAction: bridgeWishAction }),
    });

    // 书架快捷入口：只认用户显式选定的 `.exe`；探测固定 `127.0.0.1:8752/api/health`，
    // 系统浏览器只在身份与就绪契约全符合后由流程层打开；本入口不读金库、不写阅读数据。
    const launcherFlow = createLauncherFlow({
        bindingStore: createLauncherBindingStore({ appDataRoot }),
        probe: createHealthProbe(),
        ...createLauncherRuntime({
            spawn,
            openExternal: (url) => shell.openExternal(url),
            openUrl: shelfOpenUrl(),
        }),
        pickLauncherPath: async () => {
            const window = mainWindow;
            if (!window || window.isDestroyed()) return null;
            const picked = await dialog.showOpenDialog(window, {
                title: '选择书架启动器',
                properties: ['openFile'],
                filters: [{ name: '书架启动器', extensions: ['exe'] }],
                buttonLabel: '绑定此启动器',
            });
            if (picked.canceled || picked.filePaths.length !== 1) return null;
            return picked.filePaths[0];
        },
    });
    registerLauncherIpcHandlers({
        ipcMain,
        getMainWindow: () => mainWindow,
        services: { launcher: launcherFlow },
    });

    mainWindow = createMainWindow();
    mainWindow.on('closed', () => {
        mainWindow = null;
    });
    const recovery = restoreVaultBinding(bindingRecovery);
    await Promise.all([mainWindow.loadURL(ENTRY_URL), recovery]);
    if (shutdownComplete) return;
    bridgeWakeController = createBridgeWakeController({ mailbox: bridgeMailbox, runner: bridgeRunner });
    // 冷启动加载入口后补扫信箱；需要渲染的动作各自等待宿主就绪。
    if (bridgeWakePending) {
        const source = bridgeWakePending;
        void wakeBridge(source).catch((error) => {
            console.error(`[desktop] bridge 冷启动唤醒失败：${error?.code || error?.message || error}`);
        });
    }
}

/**
 * @param {Object} _event Electron 二实例事件。
 * @param {string[]} argv 新实例参数。
 * @returns {Promise<Object|void>|undefined} 唤醒扫描；窗口动作由 open 执行器负责。
 */
function handleSecondInstance(_event, argv) {
    if (hasBridgeWakeFlag(argv)) {
        return wakeBridge('second-instance').catch((error) => {
            console.error(`[desktop] bridge 唤醒失败：${error?.code || error?.message || error}`);
        });
    }
}

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', handleSecondInstance);
    app.on('web-contents-created', (_event, contents) => attachWebContentsGuards(contents));
    app.on('window-all-closed', () => app.quit());
    // 退出前先刷新进度、再放锁：提交要在金库可写时完成，失败只记可观测日志，不伪装成已保存。
    app.on('before-quit', (event) => {
        if (shutdownComplete) return;
        event.preventDefault();
        shutdownComplete = true;
        progressCoalescer.flushNow()
            .catch((error) => {
                console.error(`[desktop] 退出前进度刷新失败：${error?.code || error?.message || error}`);
            })
            .then(() => {
                const released = vaultStore.close();
                if (released && released !== 'released' && released !== 'not-locked') {
                    console.error(`[desktop] 金库锁释放异常：${released}`);
                }
                app.quit();
            });
    });
    app.whenReady()
        .then(startDesktopShell)
        .catch((error) => {
            console.error('[desktop] 启动失败。', error);
            app.exit(1);
        });
}
