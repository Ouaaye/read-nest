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
 * 未注册执行器的动作只记失败，不发布回执。
 */

'use strict';

const nodeFs = require('node:fs');

const { BRIDGE_ERROR_CODES } = require('./bridge-errors.cjs');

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
                claim = await mailbox.claimRequest({ requestId });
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
    createBridgeRunner,
    createBridgeWakeController,
};
