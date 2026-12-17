/**
 * @module desktop/main/vault/vault-ipc
 * @description 金库相关的窄 IPC 通道：绑定、书架、只读副本范围读取、导入/覆盖、打开结果、进度、日志与笔记。
 *
 * 输入：`registerVaultIpcHandlers({ ipcMain, getMainWindow, services })`；`services` 由 Main 装配。
 * 输出：每个通道返回 `{ ok: true, value }` 或 `{ ok: false, code, message }`；错误码不跨 IPC 丢失。
 * 副作用：注册 IPC 处理器；`choose` 打开系统目录选择器；拒绝与失败写一条可观测日志（不含机器绝对路径）。
 * 边界：没有通用通道、没有文件路径参数；渲染进程只能拿书源令牌与记录键，路径校验与文件选择都在 Main；
 * 失败信封返回稳定码与可展示文案，确认打开另可返回固定的 `detail.status: 'active'`。
 * `detail` 里的绝对路径只留在 Main 日志，不跨进程外泄。
 */

'use strict';

const { dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const { assertTrustedSender } = require('../ipc-sender.cjs');
const {
    readMachineConfig,
    writeMachineConfig,
    MACHINE_CONFIG_SCHEMA_VERSION,
} = require('../app-data-paths.cjs');
const { VAULT_ERROR_CODES, isVaultError } = require('./vault-errors.cjs');
const { assertSha256Hex } = require('./vault-paths.cjs');
const { COMMAND_TYPES } = require('./vault-reducer.cjs');
const { MAX_READ_CHUNK_BYTES } = require('./vault-store.cjs');
const { IMPORT_INTENTS, COVER_MIME_TYPES, MAX_COVER_BYTES } = require('../import/import-flow.cjs');

/** 金库通道表；`src/preload/preload.cjs` 内联同一份常量。 */
const VAULT_CHANNELS = Object.freeze({
    CHOOSE: 'readnest:vault:choose',
    CLOSE: 'readnest:vault:close',
    STATUS: 'readnest:vault:status',
    SHELF: 'readnest:vault:shelf',
    SELECT_SOURCE: 'readnest:vault:select-source',
    IMPORT: 'readnest:vault:import',
    CONFIRM_OVERWRITE: 'readnest:vault:confirm-overwrite',
    REMOVE_BOOK: 'readnest:vault:remove-book',
    RESCAN_CHAPTERS: 'readnest:vault:rescan-chapters',
    OPEN_OUTCOME: 'readnest:vault:open-outcome',
    SAVE_PROGRESS: 'readnest:vault:save-progress',
    FLUSH_PROGRESS: 'readnest:vault:flush-progress',
    APPEND_LOG: 'readnest:vault:append-log',
    WRITE_NOTE: 'readnest:vault:write-note',
    CONFIRM_OPEN: 'readnest:vault:confirm-open',
    SET_FINISHED: 'readnest:vault:set-finished',
    READ_NOTES: 'readnest:vault:read-notes',
    READ_SOURCE: 'readnest:vault:read-source',
    READ_COVER: 'readnest:vault:read-cover',
});

/** 书源选择器只放行首版支持的格式；其余扩展名在 Main 就拒绝。 */
const SOURCE_FILTERS = Object.freeze([
    { name: '电子书', extensions: ['epub', 'mobi', 'azw3', 'txt', 'fb2', 'pdf'] },
]);

/** 书架投影字段；笔记正文不随书架列表下发，避免一次把整库笔记推过 IPC。 */
const SHELF_FIELDS = Object.freeze([
    'recordId',
    'bookId',
    'title',
    'author',
    'format',
    'versionId',
    'status',
    'position',
    // 读完是 record 附加字段（SPEC §28）；旧记录缺字段时投影为 null，由渲染层按 false 语义消费。
    'isFinished',
    'finishedAt',
    'createdAt',
    'updatedAt',
    'chapters',
    'coverObject',
    'readerCopy',
]);

/**
 * @param {string} code 稳定失败码。
 * @param {string} message 可展示文案。
 * @returns {{ok: false, code: string, message: string}} 失败信封。
 */
function failure(code, message) {
    return { ok: false, code, message };
}

/**
 * 把内部错误折成安全信封；绝对路径等诊断只写 Main 日志。
 * 状态类错误（停写/故障）不回显可展示文案之外的结构化 detail，避免把本机路径带出 Main。
 * @param {string} channel 通道名，用于日志定位。
 * @param {unknown} error 捕获的错误。
 * @returns {{ok: false, code: string, message: string}} 失败信封。
 */
function toFailure(channel, error) {
    const code = isVaultError(error) ? error.code : 'internal-error';
    const message = error?.message || '未知错误。';
    console.error(`[ipc:vault] ${channel} 失败：${code} ${message}`, isVaultError(error) ? error.detail : undefined);
    return failure(code, message);
}

/**
 * @param {unknown} payload 调用载荷。
 * @returns {boolean} 是否为普通对象。
 */
function isPlainPayload(payload) {
    return Boolean(payload) && typeof payload === 'object' && !Array.isArray(payload);
}

/**
 * 校验渲染侧随解析结果送来的内嵌封面字节；类型白名单与体积上限都在 Main 侧再守一次。
 * @param {unknown} cover 待校验封面载荷 `{ mimeType, bytes }`。
 * @returns {void}
 * @throws {Error} 类型不在白名单、字节不是 Uint8Array 或超过上限时抛 `invalid-argument`。
 */
function assertCoverPayload(cover) {
    if (!isPlainPayload(cover)) throw asVaultError('封面载荷必须是对象。');
    const mimeType = typeof cover.mimeType === 'string' ? cover.mimeType.toLowerCase() : '';
    if (!COVER_MIME_TYPES.includes(mimeType)) {
        throw asVaultError('未登记的封面图片类型：' + (mimeType || '缺失'));
    }
    const bytes = cover.bytes;
    if (!ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1) {
        throw asVaultError('封面字节必须是 Uint8Array。');
    }
    if (bytes.byteLength < 1) throw asVaultError('封面字节不能为空。');
    if (bytes.byteLength > MAX_COVER_BYTES) {
        throw asVaultError(`封面图片超过 ${MAX_COVER_BYTES} 字节上限。`);
    }
}

/**
 * @param {unknown} value 待校验记录键。
 * @returns {string} 记录键。
 * @throws {Error} 非法时抛 `invalid-argument`。
 */
function requireRecordId(value) {
    if (typeof value !== 'string' || !value) throw asVaultError('记录键必须是非空字符串。');
    return value;
}

/**
 * @param {unknown} value 待校验版本 ID。
 * @returns {string} 版本 ID。
 * @throws {Error} 非法时抛 `invalid-argument`。
 */
function requireVersionId(value) {
    if (typeof value !== 'string' || value.lastIndexOf(':') <= 0) throw asVaultError('版本 ID 形态非法。');
    return value;
}

/**
 * 把渲染侧解析出的章节压成清单允许的轻量骨架；正文 content 不进入金库真源。
 * @param {unknown} value 解析期章节数组。
 * @returns {Array<{title: string, href?: string}>} 去正文的章节列表。
 * @throws {Error} 空数组或异常大列表时抛 `invalid-argument`。
 */
function normalizeRescanChapters(value) {
    if (!Array.isArray(value) || value.length === 0) throw asVaultError('重扫目录缺少章节。');
    if (value.length > 20000) throw asVaultError('重扫目录的章节数量异常，拒绝写入。');
    return value.map((chapter, index) => {
        const title = typeof chapter?.title === 'string' && chapter.title.trim()
            ? chapter.title.trim().slice(0, 500)
            : `第 ${index + 1} 章`;
        const entry = { title };
        if (typeof chapter?.href === 'string' && chapter.href) entry.href = chapter.href.slice(0, 2000);
        return entry;
    });
}

/**
 * @param {string} message 可展示文案。
 * @returns {Error} 带 `invalid-argument` 的 `DesktopVaultError`。
 */
function asVaultError(message) {
    return vaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, message);
}

/**
 * @param {string} code 稳定错误码。
 * @param {string} message 可展示文案。
 * @returns {Error} 带指定稳定码的 `DesktopVaultError`。
 */
function vaultError(code, message) {
    const error = new Error(message);
    error.name = 'DesktopVaultError';
    error.code = code;
    return error;
}

/**
 * 把一条记录投影成书架条目。
 * @param {Object} record 活动记录。
 * @returns {Object} 只含 `SHELF_FIELDS` 的普通对象。
 */
function projectShelfEntry(record) {
    const entry = {};
    for (const field of SHELF_FIELDS) {
        if (field === 'readerCopy' && record[field] === undefined) continue;
        entry[field] = record[field] === undefined ? null : record[field];
    }
    entry.noteCount = Array.isArray(record.notes) ? record.notes.filter((note) => !note.isDeleted).length : 0;
    return entry;
}

/**
 * 读取待导入源的一段字节。复用注册校验，临时复核令牌只在本次同步调用内存活。
 * @param {Object} registry Main 书源登记表。
 * @param {Object} payload 待导入令牌和可选段范围。
 * @returns {Object} 与金库书源一致的段数据，待导入源尚无已提交摘要。
 */
function readPendingSourceRange(registry, payload) {
    const source = registry.resolve(payload.sourceToken);
    if (!source) throw vaultError(VAULT_ERROR_CODES.SOURCE_NOT_FOUND, '书源令牌无效或已失效。');

    const checked = registry.register({ filePath: source.realPath });
    if (!checked.ok) throw vaultError(checked.code, checked.message);
    const checkedToken = checked.value.sourceToken;
    const current = registry.resolve(checkedToken);
    registry.forget(checkedToken);
    const changed = () => vaultError(VAULT_ERROR_CODES.SOURCE_NOT_FOUND, '书源已变化或不可访问，请重新选择文件。');
    if (current.realPath !== source.realPath || current.bytes !== source.bytes) throw changed();

    const totalBytes = source.bytes;
    const offset = payload.offset === undefined ? 0 : payload.offset;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= totalBytes) {
        throw vaultError(VAULT_ERROR_CODES.READ_RANGE_INVALID, '读取起点越界。');
    }
    const length = payload.length === undefined ? Math.min(totalBytes - offset, MAX_READ_CHUNK_BYTES) : payload.length;
    if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_READ_CHUNK_BYTES || offset + length > totalBytes) {
        throw vaultError(VAULT_ERROR_CODES.READ_RANGE_INVALID, '读取长度越界或超过单次上限。');
    }

    const bytes = Buffer.allocUnsafe(length);
    try {
        const handle = fs.openSync(source.realPath, 'r');
        try {
            const stats = fs.fstatSync(handle);
            if (!stats.isFile() || stats.size !== totalBytes) throw changed();
            if (fs.readSync(handle, bytes, 0, length, offset) !== length) throw changed();
        } finally {
            fs.closeSync(handle);
        }
    } catch {
        throw changed();
    }
    return { offset, length, totalBytes, sha256: null, format: path.extname(source.fileName).slice(1).toLowerCase(), bytes };
}

/** 机器配置里承载金库绑定的键；只此一个键由绑定流程写入或移除。 */
const VAULT_CONFIG_KEY = 'vault';

/**
 * 把已通过准入的金库绑定写进机器配置；写失败不阻断本次绑定，但要留可观测日志。
 * 机器配置只在应用资料目录，不随金库备份；真实书库路径只在本机配置里。
 * @param {string} appDataRoot 应用资料根目录。
 * @param {Object} status 绑定后的状态摘要，需含 `vaultId`、`revision` 与 `vaultRoot`。
 * @returns {{ok: boolean, reason?: string}} 持久化结果。
 */
function persistVaultBinding(appDataRoot, status) {
    const current = readMachineConfig(appDataRoot);
    // 事务性：损坏或不可读的机器配置不得当成空配置整体覆盖，否则会静默丢掉既有绑定与集成配置。
    if (!current.ok && current.reason !== 'missing') {
        console.error('[vault-ipc] 机器配置不可用（' + current.reason + '），本次绑定只保留在内存，未写入磁盘。');
        return { ok: false, reason: current.reason };
    }
    const base = current.ok ? current.value : {};
    const next = {
        ...base,
        schemaVersion: MACHINE_CONFIG_SCHEMA_VERSION,
        // 金库根属机器绑定，只在应用资料里；它不进金库、不随备份走。
        [VAULT_CONFIG_KEY]: {
            vaultId: status.vaultId,
            revision: status.revision,
            root: status.vaultRoot,
            boundAt: new Date().toISOString(),
        },
    };
    const written = writeMachineConfig(appDataRoot, next);
    if (!written.ok) {
        console.error(`[vault-ipc] 金库绑定未能写入机器配置：${written.reason}`);
    }
    return written;
}

/**
 * 解除绑定时移除机器配置的 `vault` 键，保留其余节与 schemaVersion。
 * 配置缺失按「本来就没有绑定」处理且不新建文件；损坏或不可读时拒绝写入，
 * 绝不当成空配置覆盖（否则会静默丢掉其他节的配置）。重复调用幂等。
 * @param {string} appDataRoot 应用资料根目录。
 * @returns {{ok: boolean, removed: boolean, reason?: string}} 清除结果；`removed` 表示本次是否真的删掉键。
 */
function clearVaultBinding(appDataRoot) {
    const current = readMachineConfig(appDataRoot);
    if (!current.ok) {
        if (current.reason === 'missing') return { ok: true, removed: false, reason: 'missing' };
        console.error(`[vault-ipc] 机器配置不可用（${current.reason}），解绑未写入磁盘，保留原文件。`);
        return { ok: false, removed: false, reason: current.reason };
    }
    if (!(VAULT_CONFIG_KEY in current.value)) return { ok: true, removed: false };
    const next = { ...current.value };
    delete next[VAULT_CONFIG_KEY];
    const written = writeMachineConfig(appDataRoot, next);
    if (!written.ok) {
        console.error(`[vault-ipc] 解绑未能写入机器配置：${written.reason}`);
        return { ok: false, removed: false, reason: written.reason };
    }
    return { ok: true, removed: true };
}

/**
 * 注册金库通道。
 * @param {{ipcMain: Object, getMainWindow: Function, services: Object}} options 依赖。
 * @returns {void}
 */
function registerVaultIpcHandlers({ ipcMain, getMainWindow, services }) {
    const { store, sourceRegistry, importFlow, coalescer, installRoots = [], bindingRecovery = { status: null } } = services;
    // 应用资料根在 Main 启动时已解析一次；这里只复用，避免二次解析与启动路径不一致。
    const appDataRoot = services.appDataRoot;
    if (typeof appDataRoot !== 'string' || !appDataRoot) {
        throw new Error('[ipc:vault] 缺少应用资料根，拒绝注册金库通道。');
    }
    const persistBinding = services.persistBinding || (() => ({ ok: false, message: 'binding-not-configured' }));
    const readStatus = () => ({ ...store.status(), recovery: bindingRecovery.status });

    /**
     * @param {string} channel 通道名。
     * @param {Function} handler 处理函数。
     * @param {Function} [wrap] 将处理结果转换为通道信封。
     * @returns {void}
     */
    function handle(channel, handler, wrap = value => ({ ok: true, value })) {
        ipcMain.handle(channel, async (event, payload) => {
            const sender = assertTrustedSender(event, getMainWindow);
            if (!sender.ok) {
                console.error(`[ipc:vault] 拒绝 ${channel}：${sender.message}`);
                return sender;
            }
            try {
                return wrap(await handler(payload));
            } catch (error) {
                // 只透传幂等分支需要的固定状态值。门面据此把重开结算为 no-op。
                if (channel === VAULT_CHANNELS.CONFIRM_OPEN && isVaultError(error)
                    && error.code === VAULT_ERROR_CODES.STATUS_NOT_ACTIVE && error.detail?.status === 'active') {
                    return { ...failure(error.code, error.message), detail: { status: 'active' } };
                }
                return toFailure(channel, error);
            }
        });
    }

    handle(VAULT_CHANNELS.STATUS, readStatus);

    handle(VAULT_CHANNELS.CHOOSE, async () => {
        if (bindingRecovery.status?.state === 'pending') {
            return { state: 'rejected', bound: false, code: 'vault-recovering', message: '金库恢复中，请稍后重试。' };
        }
        const window = getMainWindow();
        if (!window || window.isDestroyed()) throw asVaultError('主窗口不可用。');
        const picked = await dialog.showOpenDialog(window, {
            title: '选择金库目录',
            properties: ['openDirectory', 'createDirectory'],
        });
        if (picked.canceled || picked.filePaths.length !== 1) {
            return { state: 'canceled', bound: false };
        }
        // 候选目录会先过 guard（空目录/已验证本方案金库/拒绝分支），只有准入通过才会绑定与落盘。
        const bound = store.bind({ root: picked.filePaths[0], appDataRoot, installRoots });
        if (!bound.ok) return { state: 'rejected', bound: false, code: bound.code, message: bound.message };
        if (bound.value.state === 'fault') {
            bindingRecovery.status = null;
            return { state: 'fault', bound: true, status: bound.value };
        }
        // 空目录/上次初始化中断：所有引用落盘后发布 revision 1 指针，随后才写机器绑定。
        const initialized = await store.initialize().catch((error) => {
            // 初始化没成立：不留下「已绑定但未初始化」的半开锁，交回未绑定，用户可重选目录。
            store.close();
            throw error;
        });
        const status = { ...store.status(), alreadyInitialized: initialized.alreadyInitialized };
        // 绑定记录含本机金库根，只写机器配置；回给渲染进程的 status 不含任何绝对路径。
        persistBinding({ ...status, vaultRoot: store.vaultRoot() });
        bindingRecovery.status = null;
        return { state: status.state, bound: true, status };
    });

    handle(VAULT_CHANNELS.CLOSE, () => {
        if (bindingRecovery.status?.state === 'pending') {
            return { released: 'vault-recovering', binding: { ok: false, removed: false, reason: 'vault-recovering' } };
        }
        const released = store.close();
        // 只有锁真正释放（或本就没锁）才清除机器绑定：释放异常时保留磁盘绑定，
        // 避免「界面已解绑、磁盘仍绑定」与「锁没放掉却先删了绑定」两种半开状态叠加。
        if (released !== 'released' && released !== 'not-locked') {
            console.error(`[ipc:vault] 解绑时金库锁释放异常：${released}；机器绑定保持原样。`);
            return { released, binding: { ok: false, removed: false, reason: 'lock-release-failed' } };
        }
        const binding = clearVaultBinding(appDataRoot);
        if (binding.ok) bindingRecovery.status = null;
        return { released, binding };
    });

    handle(VAULT_CHANNELS.SHELF, () => {
        const manifest = store.readManifest();
        const status = readStatus();
        if (manifest) return { ok: true, value: { status, books: manifest.books.map(projectShelfEntry) } };

        const { state, recovery, fault } = status;
        const code = recovery?.code || fault?.code
            || (recovery?.state === 'pending' ? 'vault-recovering' : VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED);
        return {
            ...failure(code, '金库书架尚未就绪。'),
            status: { state, recovery, fault: fault ? { code: fault.code } : null },
        };
    }, envelope => envelope);

    handle(VAULT_CHANNELS.SELECT_SOURCE, async () => {
        const window = getMainWindow();
        if (!window || window.isDestroyed()) throw asVaultError('主窗口不可用。');
        const picked = await dialog.showOpenDialog(window, {
            title: '选择要导入的书',
            properties: ['openFile'],
            filters: SOURCE_FILTERS,
        });
        if (picked.canceled || picked.filePaths.length !== 1) return { canceled: true };
        const registered = sourceRegistry.register({ filePath: picked.filePaths[0] });
        // 拒绝要带稳定码穿过信封，否则渲染侧只能看到「成功但没拿到令牌」。
        if (!registered.ok) throw vaultError(registered.code, registered.message);
        return { canceled: false, ok: true, value: registered.value };
    });

    handle(VAULT_CHANNELS.IMPORT, async (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('导入载荷必须是对象。');
        if (!IMPORT_INTENTS.includes(payload.intent)) throw asVaultError('未登记的导入意图。');
        if (typeof payload.sourceToken !== 'string' || !payload.sourceToken) throw asVaultError('缺少书源令牌。');
        if (payload.parse !== undefined && payload.parse !== null && typeof payload.parse !== 'object') {
            throw asVaultError('解析结果必须是对象。');
        }
        if (payload.parse?.cover !== undefined && payload.parse?.cover !== null) {
            assertCoverPayload(payload.parse.cover);
        }
        return importFlow.startImport({
            sourceToken: payload.sourceToken,
            intent: payload.intent,
            parse: payload.parse || undefined,
            parseError: payload.parseError || undefined,
        });
    });

    handle(VAULT_CHANNELS.CONFIRM_OVERWRITE, async (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('覆盖确认载荷必须是对象。');
        if (typeof payload.confirmationId !== 'string' || !payload.confirmationId) throw asVaultError('缺少确认 ID。');
        if (typeof payload.decision !== 'string' || !payload.decision) throw asVaultError('缺少确认决定。');
        return importFlow.confirmOverwrite({
            confirmationId: payload.confirmationId,
            decision: payload.decision,
            expectedTargetVersionId: requireVersionId(payload.expectedTargetVersionId),
            expectedNewSourceSha256: assertSha256Hex(payload.expectedNewSourceSha256, 'expectedNewSourceSha256'),
        });
    });

    handle(VAULT_CHANNELS.REMOVE_BOOK, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('移除图书载荷必须是对象。');
        const recordId = requireRecordId(payload.recordId);
        const expectedVersionId = requireVersionId(payload.expectedVersionId);
        // 日志随记录一起进归档对象，笔记与进度保留在 record 快照里；源对象不物理删除。
        return store.runCommand({
            type: COMMAND_TYPES.REMOVE_BOOK,
            operationId: requireOperationId(payload.operationId),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId,
                expectedVersionId,
                archivedLogs: store.readLogEntries({ recordId, versionId: expectedVersionId }),
            },
        });
    });

    handle(VAULT_CHANNELS.RESCAN_CHAPTERS, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('重扫目录载荷必须是对象。');
        const recordId = requireRecordId(payload.recordId);
        const expectedVersionId = requireVersionId(payload.expectedVersionId);
        const chapters = normalizeRescanChapters(payload.chapters);
        const record = store.readRecord(recordId);
        if (record.versionId !== expectedVersionId) {
            throw vaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '重扫目录绑定的版本与记录当前版本不一致。');
        }
        // 已有目录的记录不再重扫：既避免覆盖用户当前的目录，也避免重复归档同一版本。
        if (Array.isArray(record.chapters) && record.chapters.length > 0) {
            throw asVaultError('该记录已有目录，无需重扫。');
        }
        const nextRecord = {
            ...record,
            chapters,
            updatedAt: new Date().toISOString(),
        };
        // 只换 chapters，源摘要与版本 ID 不变；走既有覆盖换版提交链，旧快照进 archive。
        return store.runCommand({
            type: COMMAND_TYPES.REPLACE_VERSION,
            operationId: requireOperationId(payload.operationId),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId,
                expectedVersionId,
                newRecord: nextRecord,
                archivedLogs: store.readLogEntries({ recordId, versionId: expectedVersionId }),
            },
        });
    });

    handle(VAULT_CHANNELS.OPEN_OUTCOME, async (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('打开结果载荷必须是对象。');
        if (typeof payload.opened !== 'boolean') throw asVaultError('打开结果缺少布尔标志。');
        return importFlow.reportOpenOutcome({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            opened: payload.opened,
        });
    });

    handle(VAULT_CHANNELS.SAVE_PROGRESS, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('进度载荷必须是对象。');
        if (payload.position !== null && typeof payload.position !== 'object') throw asVaultError('位置必须是对象或 null。');
        return coalescer.submit({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            position: payload.position === undefined ? null : payload.position,
        });
    });

    handle(VAULT_CHANNELS.FLUSH_PROGRESS, () => coalescer.flushNow().then(() => ({ flushed: true })));

    handle(VAULT_CHANNELS.APPEND_LOG, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('日志载荷必须是对象。');
        if (!Array.isArray(payload.entries) || payload.entries.length === 0) throw asVaultError('日志条目不能为空。');
        return store.runCommand({
            type: COMMAND_TYPES.APPEND_LOG,
            operationId: requireOperationId(payload.operationId),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId: requireRecordId(payload.recordId),
                versionId: requireVersionId(payload.versionId),
                entries: payload.entries,
            },
        });
    });

    handle(VAULT_CHANNELS.WRITE_NOTE, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('笔记载荷必须是对象。');
        if (!isPlainPayload(payload.note)) throw asVaultError('笔记必须是对象。');
        return store.runCommand({
            type: COMMAND_TYPES.WRITE_NOTE,
            operationId: requireOperationId(payload.operationId),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId: requireRecordId(payload.recordId),
                versionId: requireVersionId(payload.versionId),
                note: payload.note,
            },
        });
    });

    handle(VAULT_CHANNELS.CONFIRM_OPEN, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('确认打开载荷必须是对象。');
        return store.runCommand({
            type: COMMAND_TYPES.CONFIRM_OPEN,
            operationId: requireOperationId(payload.operationId),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId: requireRecordId(payload.recordId),
                versionId: requireVersionId(payload.versionId),
            },
        });
    });

    handle(VAULT_CHANNELS.SET_FINISHED, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('读完载荷必须是对象。');
        // 布尔位在 Main 再守一次，避免字符串/缺省被当成一次「置真」写入。
        if (typeof payload.isFinished !== 'boolean') throw asVaultError('读完标记必须是布尔值。');
        return store.runCommand({
            type: COMMAND_TYPES.SET_FINISHED,
            operationId: requireOperationId(payload.operationId),
            expectedRevision: store.currentRevision(),
            payload: {
                recordId: requireRecordId(payload.recordId),
                versionId: requireVersionId(payload.versionId),
                isFinished: payload.isFinished,
            },
        });
    });

    handle(VAULT_CHANNELS.READ_NOTES, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('笔记查询载荷必须是对象。');
        const record = store.readRecord(requireRecordId(payload.recordId));
        const versionId = requireVersionId(payload.versionId);
        return {
            recordId: record.recordId,
            versionId,
            notes: record.notes.filter((note) => note.versionId === versionId),
        };
    });

    handle(VAULT_CHANNELS.READ_COVER, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('封面读取载荷必须是对象。');
        const cover = store.readCover({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
        });
        return {
            offset: 0,
            length: cover.bytes.length,
            totalBytes: cover.totalBytes,
            sha256: cover.sha256,
            mimeType: cover.mimeType,
            base64: cover.bytes.toString('base64'),
        };
    });

    handle(VAULT_CHANNELS.READ_SOURCE, (payload) => {
        if (!isPlainPayload(payload)) throw asVaultError('读取载荷必须是对象。');
        const pending = Object.hasOwn(payload, 'sourceToken');
        if (pending && (Object.hasOwn(payload, 'recordId') || Object.hasOwn(payload, 'versionId'))) {
            throw asVaultError('待导入书源令牌与金库记录只能选择一种。');
        }
        const range = pending ? readPendingSourceRange(sourceRegistry, payload) : store.readSourceRange({
            recordId: requireRecordId(payload.recordId),
            versionId: requireVersionId(payload.versionId),
            offset: payload.offset,
            length: payload.length,
        });
        return {
            offset: range.offset,
            length: range.length,
            totalBytes: range.totalBytes,
            sha256: range.sha256,
            format: range.format,
            base64: range.bytes.toString('base64'),
        };
    });
}

/**
 * @param {unknown} value 待校验操作 ID。
 * @returns {string} 操作 ID。
 * @throws {Error} 非法时抛 `invalid-argument`。
 */
function requireOperationId(value) {
    if (typeof value !== 'string' || !/^op_[A-Za-z0-9_-]+$/.test(value)) throw asVaultError('操作 ID 形态非法。');
    return value;
}

module.exports = {
    VAULT_CHANNELS,
    SOURCE_FILTERS,
    SHELF_FIELDS,
    VAULT_CONFIG_KEY,
    projectShelfEntry,
    persistVaultBinding,
    clearVaultBinding,
    registerVaultIpcHandlers,
};
