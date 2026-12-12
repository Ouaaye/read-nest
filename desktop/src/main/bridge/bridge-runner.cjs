/**
 * @module desktop/main/bridge/bridge-runner
 * @description bridge-v1 单次唤醒驱动：枚举 `requests/`、按文件名排序逐件认领、分发动作并发布终态回执。
 *
 * 输入：`hasBridgeWakeFlag(argv)`；`createBridgeRunner({ mailbox, dispatchAction, fs, logger })`；
 * `createBridgeWakeController({ mailbox, runner, logger })`。
 * 输出：唤醒入口与单次扫描报告；报告只含请求 ID、阶段与错误码，不含源根绝对路径或凭据。
 * 副作用：wake 入口显式 `ensureLayout()` 后扫描；runner 只经 `bridge-mailbox` 认领与发布回执，不旁路写盘。
 * 边界：单次唤醒扫一遍，无常驻定时器；`requests/` 只读不删；过期与畸形件由 mailbox 既有稳定码拒绝，
 * runner 只如实记入报告，不为它们伪造回执；`addWish` 在本轮以 `rejected` 终态拒绝，不假执行；
 * 未注册执行器的动作只记失败，不发布回执。`open` 的源根只在 Main 侧认领视图里出现，
 * 换令牌后交给渲染侧开书宿主；绝对路径不进入回执、报告或渲染侧载荷。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');

const { BRIDGE_ERROR_CODES, createBridgeError } = require('./bridge-errors.cjs');
const { VAULT_ERROR_CODES } = require('../vault/vault-errors.cjs');
const { parseVersionId } = require('../identity/book-identity.cjs');

/** 固定唤醒开关；命令行只带此 flag，不载书路径或内容。 */
const BRIDGE_WAKE_FLAG = '--bridge-wake';

/** 请求信封文件后缀。 */
const REQUEST_SUFFIX = '.json';

/**
 * `addWish` 在本轮尚未实现；用现有稳定码给出显式终态拒绝，绝不假成功。
 * 选择 `bridge-request-malformed` 的理由见 R022 §3：现有枚举中没有「动作未支持」码，
 * 而版本不兼容码会误导对端认为协议版本不符。
 */
const ADD_WISH_UNSUPPORTED_RECEIPT = Object.freeze({
    status: 'rejected',
    code: BRIDGE_ERROR_CODES.REQUEST_MALFORMED,
    committed: 'uncommitted',
});

/**
 * @param {unknown} argv 进程参数表。
 * @returns {boolean} 是否含固定 `--bridge-wake`。
 */
function hasBridgeWakeFlag(argv) {
    return Array.isArray(argv) && argv.includes(BRIDGE_WAKE_FLAG);
}

/**
 * @param {unknown} error 失败值。
 * @returns {{code: string, message: string}} 供报告使用的稳定错误描述。
 */
function describeFailure(error) {
    return {
        code: typeof error?.code === 'string' ? error.code : 'bridge-runner-error',
        message: error?.message || String(error),
    };
}

/**
 * @param {string} action 未接线的动作名。
 * @returns {Error} 带内部码的失败，仅供报告，不写成回执。
 */
function unwiredActionError(action) {
    const error = new Error(`[bridge] 动作 ${action} 的执行器未接线。`);
    error.code = 'action-not-wired';
    return error;
}

/**
 * @param {string} root 根目录绝对路径。
 * @param {string} target 目标绝对路径。
 * @returns {boolean} 目标是否等于根或在根之下（按解析后的路径段判定）。
 */
function isInside(root, target) {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * @param {unknown} value 失败值。
 * @param {string} stage 失败阶段。
 * @returns {{error: {code: string, message: string, stage: string}, committed: string}} 结构化失败。
 */
function describeActionResult(value, stage) {
    const code = typeof value?.code === 'string' ? value.code : 'bridge-open-failed';
    const message = value?.message || String(value);
    const committed = value?.notCommitted === true ? 'uncommitted' : 'pending-verification';
    return { error: { code, message, stage }, committed };
}

/**
 * @param {{store: Object, vaultFs: Object, sourceRegistry: Object, importFlow: Object, openInRenderer: Function, forbiddenRoots?: Array<string>|Function, fs?: Object}} options 依赖。
 * @returns {Function} `open` 动作执行器：认领视图 → 换令牌 → 探测/导入 → 渲染侧开书 → 终态回执。
 */
function createBridgeOpenAction({
    store,
    vaultFs,
    sourceRegistry,
    importFlow,
    openInRenderer,
    forbiddenRoots = [],
    fs = nodeFs,
}) {
    if (!store || !vaultFs || !sourceRegistry || !importFlow) {
        throw new Error('[bridge] open 执行器缺少金库、导入或书源依赖。');
    }
    if (typeof openInRenderer !== 'function') {
        throw new Error('[bridge] open 执行器缺少渲染侧开书宿主。');
    }

    /**
     * @returns {string[]} 禁止指向的真实根（金库、应用目录等）。
     */
    function resolveForbiddenRoots() {
        const roots = typeof forbiddenRoots === 'function' ? forbiddenRoots() : forbiddenRoots;
        return (Array.isArray(roots) ? roots : []).filter((root) => typeof root === 'string' && root);
    }

    /**
     * @param {Object} request 认领视图；`source.root` 仅 Main 侧可见。
     * @returns {{sourceToken: string, source: Object}} 已换令牌的只读书源。
     * @throws {Error} 路径越界、源不可用、源变化或指向禁止目录时抛出稳定码。
     */
    function registerOpenSource(request) {
        const source = request?.source;
        if (!source || typeof source.root !== 'string' || typeof source.relativePath !== 'string') {
            throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, 'open 请求缺少 source.root 或 relativePath。');
        }
        const root = path.resolve(source.root);
        const target = path.resolve(root, source.relativePath);
        if (!isInside(root, target)) {
            throw createBridgeError(VAULT_ERROR_CODES.PATH_ESCAPED_VAULT, '书源相对路径越出请求根目录。');
        }
        const registered = sourceRegistry.register({ filePath: target, displayName: path.basename(target) });
        if (!registered.ok) throw createBridgeError(registered.code, registered.message);
        const sourceToken = registered.value.sourceToken;
        const entry = sourceRegistry.resolve(sourceToken);
        const forgetAndThrow = (code, message) => {
            sourceRegistry.forget(sourceToken);
            throw createBridgeError(code, message);
        };
        let realRoot;
        try {
            realRoot = fs.realpathSync(root);
        } catch {
            forgetAndThrow(VAULT_ERROR_CODES.SOURCE_NOT_FOUND, '书源根目录不可访问。');
        }
        if (!entry || !isInside(realRoot, entry.realPath)) {
            forgetAndThrow(VAULT_ERROR_CODES.PATH_ESCAPED_VAULT, '书源真实路径越出请求根目录。');
        }
        for (const forbidden of resolveForbiddenRoots()) {
            let realForbidden;
            try {
                realForbidden = fs.realpathSync(forbidden);
            } catch {
                continue;
            }
            if (isInside(realForbidden, entry.realPath)) {
                forgetAndThrow(VAULT_ERROR_CODES.PATH_ESCAPED_VAULT, '书源不得指向金库或应用资产目录。');
            }
        }
        if (typeof source.expectedSha256 === 'string') {
            let actual;
            try {
                actual = vaultFs.hashFile(entry.realPath).sha256;
            } catch {
                forgetAndThrow(VAULT_ERROR_CODES.HASH_FAILED, '读取书源摘要失败。');
            }
            if (actual !== source.expectedSha256) {
                forgetAndThrow(VAULT_ERROR_CODES.SOURCE_CHANGED, '书源摘要与请求声明不一致。');
            }
        }
        return { sourceToken, source: entry };
    }

    /**
     * @param {Object} record 活动记录。
     * @param {string} outcome 数据副作用结果。
     * @param {number} revision 已提交 revision。
     * @returns {Object} 协议回执正文。
     */
    function resultBody(record, outcome, revision) {
        const version = parseVersionId(record.versionId);
        const status = store.status();
        if (typeof status.vaultId !== 'string' || !status.vaultId) {
            throw createBridgeError(BRIDGE_ERROR_CODES.MAILBOX_NOT_READY, '金库尚未绑定，无法生成 open 回执。');
        }
        return {
            vaultId: status.vaultId,
            revision,
            recordId: record.recordId,
            bookId: record.bookId,
            sourceSha256: version.sourceSha256,
            format: version.format,
            outcome,
        };
    }

    /**
     * @param {{requestId: string, request: Object}} claim 已认领请求。
     * @returns {Promise<Object>} `mailbox.completeRequest()` 可接受的回执参数。
     */
    async function open({ requestId, request }) {
        let registered;
        try {
            registered = registerOpenSource(request);
        } catch (error) {
            const failure = describeActionResult(error, 'source');
            return { status: 'rejected', code: failure.error.code, committed: 'uncommitted' };
        }

        let probe;
        try {
            probe = await importFlow.startImport({ sourceToken: registered.sourceToken, intent: 'open' });
        } catch (error) {
            const failure = describeActionResult(error, 'probe');
            return { status: 'failed', code: failure.error.code, committed: failure.committed };
        }

        const mode = probe.result === 'already-exists' ? 'openExisting' : 'importAndOpen';
        const ticket = {
            requestId,
            mode,
            sourceToken: registered.sourceToken,
            displayName: registered.source.fileName,
            format: request.source.format,
        };
        if (request.source.expectedSha256 !== undefined) ticket.expectedSha256 = request.source.expectedSha256;
        if (mode === 'openExisting') {
            ticket.recordId = probe.recordId;
            ticket.versionId = probe.versionId;
        }

        let hosted;
        try {
            hosted = await openInRenderer(ticket);
        } catch (error) {
            const failure = describeActionResult(error, 'open-host');
            return { status: 'failed', code: failure.error.code, committed: failure.committed };
        }
        if (hosted?.awaitingConfirmation) {
            return {
                status: 'awaitingConfirmation',
                code: BRIDGE_ERROR_CODES.OPEN_AWAITING_CONFIRMATION,
                committed: 'uncommitted',
            };
        }
        if (hosted?.cancelled) {
            return { status: 'cancelled', code: BRIDGE_ERROR_CODES.OPEN_CANCELLED, committed: 'uncommitted' };
        }
        if (hosted?.error) {
            const failure = describeActionResult(hosted.error, hosted.error.stage || 'open-host');
            return { status: 'failed', code: failure.error.code, committed: failure.committed };
        }

        const receipt = hosted?.receipt;
        const openResult = hosted?.openResult;
        if (!receipt || !openResult) {
            return { status: 'failed', code: 'bridge-open-failed', committed: 'pending-verification' };
        }
        let record;
        try {
            record = store.readRecord(receipt.recordId || probe.recordId);
        } catch (error) {
            return { status: 'failed', code: error?.code || VAULT_ERROR_CODES.RECORD_NOT_FOUND, committed: 'pending-verification' };
        }
        const dataOutcome = receipt.result === 'already-exists' ? 'alreadyPresent'
            : receipt.result === 'replaced' ? 'replaced' : 'imported';
        const revision = Number.isSafeInteger(openResult.revision) ? openResult.revision : store.currentRevision();
        if (openResult.result !== 'opened') {
            return {
                status: 'failed',
                code: openResult.code || VAULT_ERROR_CODES.OPEN_FAILED,
                committed: 'committed',
                result: resultBody(record, dataOutcome, revision),
            };
        }
        const outcome = dataOutcome === 'imported' ? 'opened' : dataOutcome;
        return {
            status: 'completed',
            code: 'ok',
            committed: 'committed',
            result: resultBody(record, outcome, revision),
        };
    }

    return open;
}

/**
 * @param {{openAction: Function, fallback?: Function}} options 动作执行器。
 * @returns {Function} `open` 交给金库流程，其余动作交给既有兜底（addWish 显式拒绝）。
 */
function createBridgeDispatchAction({ openAction, fallback = defaultDispatchAction }) {
    if (typeof openAction !== 'function') throw new Error('[bridge] 缺少 open 动作执行器。');
    return async ({ requestId, request }) => {
        if (request?.action === 'open') return openAction({ requestId, request });
        return fallback({ requestId, request });
    };
}

/**
 * @param {{request: Object}} context 已认领请求。
 * @returns {{status: string, code: string, committed: string}|never} `addWish` 的显式拒绝回执；其他动作抛错。
 */
function defaultDispatchAction({ request }) {
    if (request.action === 'addWish') return { ...ADD_WISH_UNSUPPORTED_RECEIPT };
    throw unwiredActionError(request.action);
}

/**
 * @param {string} requestsDir 请求目录绝对路径。
 * @param {Object} fs 文件系统实现。
 * @returns {string[]} 按文件名升序排列的请求信封文件名。
 * @throws {Error} 目录存在但不可读时向上抛出，由扫描报告记录。
 */
function listRequestNames(requestsDir, fs) {
    let entries;
    try {
        entries = fs.readdirSync(requestsDir, { withFileTypes: true });
    } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
    }
    return entries
        .map((entry) => entry.name)
        .filter((name) => name.endsWith(REQUEST_SUFFIX))
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

/**
 * @param {Object} report 扫描报告。
 * @param {string} stage `claim` / `dispatch` / `complete`。
 * @param {string} requestId 请求 ID。
 * @param {unknown} error 失败值。
 * @param {Object} logger 日志实现。
 * @returns {void}
 */
function recordFailure(report, stage, requestId, error, logger) {
    const failure = { requestId, stage, ...describeFailure(error) };
    report.failures.push(failure);
    logger?.error?.(`[bridge] ${stage} 失败 requestId=${requestId} code=${failure.code}：${failure.message}`);
}

/**
 * @param {{mailbox: Object, dispatchAction?: Function, fs?: Object, logger?: Object}} options 依赖。
 * @returns {Readonly<{scanOnce: Function}>} 单次扫描器；并发调用共用同一次扫描。
 */
function createBridgeRunner({
    mailbox,
    dispatchAction = defaultDispatchAction,
    fs = nodeFs,
    logger = console,
}) {
    if (!mailbox) throw new Error('[bridge] 缺少信箱实例，拒绝创建认领驱动。');

    let scanInFlight = null;

    /**
     * @returns {Promise<Object>} 扫描报告。
     */
    async function performScan() {
        const report = { scanned: 0, claimed: 0, duplicates: 0, completed: 0, rejected: 0, failures: [] };
        const names = listRequestNames(mailbox.paths().requestsDir, fs);
        report.scanned = names.length;

        for (const name of names) {
            const requestId = name.slice(0, -REQUEST_SUFFIX.length);
            let claim;
            try {
                claim = await mailbox.claimRequest({ requestId, includeSourceRoot: true });
            } catch (error) {
                recordFailure(report, 'claim', requestId, error, logger);
                continue;
            }
            if (claim.state === 'duplicate') {
                report.duplicates += 1;
                continue;
            }
            report.claimed += 1;

            let receipt;
            try {
                receipt = await dispatchAction({ requestId, request: claim.request });
            } catch (error) {
                recordFailure(report, 'dispatch', requestId, error, logger);
                continue;
            }

            try {
                await mailbox.completeRequest({ requestId, ...receipt });
                report.completed += 1;
                if (receipt.status === 'rejected') report.rejected += 1;
            } catch (error) {
                recordFailure(report, 'complete', requestId, error, logger);
            }
        }

        return report;
    }

    /**
     * @returns {Promise<Object>} 扫描报告；扫描进行中时返回同一 Promise。
     */
    function scanOnce() {
        if (scanInFlight) return scanInFlight;
        scanInFlight = performScan().finally(() => {
            scanInFlight = null;
        });
        return scanInFlight;
    }

    return Object.freeze({ scanOnce });
}

/**
 * @param {Object} mailbox 信箱实例。
 * @returns {Object} 只读状态；状态读取自身失败时返回 `unknown`。
 */
function readMailboxStatus(mailbox) {
    try {
        return mailbox.status();
    } catch {
        return { state: 'unknown' };
    }
}

/**
 * @param {{mailbox: Object, runner: Object, logger?: Object}} options 依赖。
 * @returns {Readonly<{wake: Function}>} 幂等唤醒入口：先 `ensureLayout()`，再单次扫描。
 */
function createBridgeWakeController({ mailbox, runner, logger = console }) {
    if (!mailbox || !runner) throw new Error('[bridge] 缺少信箱或扫描器，拒绝创建唤醒入口。');

    let inFlight = null;

    /**
     * @param {string} [source] 触发来源，仅用于报告与日志。
     * @returns {Promise<Object>} `{state:'scanned'|'layout-rejected', ...}`；并发调用共用同一 Promise。
     */
    function wake(source = 'manual') {
        if (inFlight) return inFlight;
        inFlight = (async () => {
            try {
                mailbox.ensureLayout();
            } catch (error) {
                const failure = describeFailure(error);
                logger?.error?.(`[bridge] 唤醒建立信箱布局失败 code=${failure.code}：${failure.message}`);
                return {
                    state: 'layout-rejected',
                    source,
                    code: failure.code,
                    message: failure.message,
                    status: readMailboxStatus(mailbox),
                };
            }
            const report = await runner.scanOnce();
            return { state: 'scanned', source, report };
        })().finally(() => {
            inFlight = null;
        });
        return inFlight;
    }

    return Object.freeze({ wake });
}

module.exports = {
    BRIDGE_WAKE_FLAG,
    ADD_WISH_UNSUPPORTED_RECEIPT,
    hasBridgeWakeFlag,
    createBridgeOpenAction,
    createBridgeDispatchAction,
    createBridgeRunner,
    createBridgeWakeController,
};
