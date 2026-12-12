/**
 * @module desktop/main/bridge/bridge-mailbox
 * @description bridge-v1 信箱：布局建立与 ACL fail-closed、请求认领、幂等去重、回执原子发布与孤儿治理。
 *
 * 输入：`createBridgeMailbox({ vaultFs, root, fs, now, readAcl, currentUser, maxEnvelopeBytes, tempGraceMs, resultRetentionMs, logger })`。
 * 输出：`paths()`、`status()`、`ensureLayout()`、`claimRequest()`、`completeRequest()`、`sweepOrphans()`。
 * 副作用：只在显式调用时建目录、写 `results/` 信封、删除本协议自己的残留；模块导入与 `status()` 不触碰磁盘写面。
 * 边界：
 *  - 全部写操作复用 `vault-fs` 的同目录临时文件 + fsync + 同卷替换 + 回读确认，不另起第二套写路径。
 *  - `requests/` 由书架写，本模块只读不删：任何对端在途件（含对端临时文件）都不会被回收。
 *  - 孤儿接管条件：只有命名匹配本模块产物（`<requestId>.json` 与 `<requestId>.json.<op>.tmp`）且超过阈值的条目才回收；
 *    未知条目、超阈值内的临时件、非普通文件一律保留并计入 `kept`。
 *  - 相同 `requestId` 同载荷查既有回执，不同载荷拒绝；同一 ID 的认领与回执发布在进程内串行。
 *  - 渲染侧视图不含 `source.root`：源根绝对路径只留在 Main。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { sha256Hex } = require('../vault/vault-fs.cjs');
const { BRIDGE_ERROR_CODES, createBridgeError } = require('./bridge-errors.cjs');
const { assertRequestId, resolveBridgePaths, envelopeFileName } = require('./bridge-paths.cjs');
const { BRIDGE_PROTOCOL_VERSION, validateRequestEnvelope, validateResultEnvelope, canonicalDigest } = require('./bridge-envelope.cjs');
const { verifyPrivateAcl } = require('./bridge-acl.cjs');

/** 单个信封字节上限；超过即拒绝读取，不把大文件读进内存。 */
const DEFAULT_MAX_ENVELOPE_BYTES = 64 * 1024;

/** 本模块临时件宽限期：与请求 TTL 同量级，未超宽限的一律视为在途。 */
const DEFAULT_TEMP_GRACE_MS = 10 * 60 * 1000;

/** 终态回执与去重索引保留期。 */
const DEFAULT_RESULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 本模块生成的临时件命名。 */
const TEMP_NAME_PATTERN = /^[A-Za-z0-9_-]{8,128}\.json\.[A-Za-z0-9_-]+\.tmp$/;

/** 本模块生成的回执命名。 */
const RESULT_NAME_PATTERN = /^[A-Za-z0-9_-]{8,128}\.json$/;

/**
 * @param {Object} options 依赖与阈值。
 * @returns {Readonly<Object>} 信箱实例。
 */
function createBridgeMailbox({
    vaultFs,
    root,
    fs = nodeFs,
    now = () => Date.now(),
    readAcl,
    currentUser,
    maxEnvelopeBytes = DEFAULT_MAX_ENVELOPE_BYTES,
    tempGraceMs = DEFAULT_TEMP_GRACE_MS,
    resultRetentionMs = DEFAULT_RESULT_RETENTION_MS,
    logger = console,
}) {
    if (!vaultFs) throw new Error('[bridge] 缺少 vault-fs 原语，拒绝创建信箱。');
    if (typeof root !== 'string' || !root) throw new Error('[bridge] 缺少信箱根目录。');

    const paths = resolveBridgePaths(root);

    /** 同一 requestId 的串行队列；保证认领与回执发布不交错。 */
    const chains = new Map();

    /** 最近一次 `ensureLayout()` 的 fail-closed 原因；成功后清空。 */
    let layoutFailure = null;

    /**
     * @param {string} key 串行键。
     * @param {() => (Promise<unknown>|unknown)} task 任务。
     * @returns {Promise<unknown>} 任务结果。
     */
    function serialize(key, task) {
        const previous = chains.get(key) || Promise.resolve();
        const run = previous.then(() => task());
        const settled = run.then(() => {}, () => {});
        chains.set(key, settled);
        settled.then(() => {
            if (chains.get(key) === settled) chains.delete(key);
        });
        return run;
    }

    /**
     * @returns {string|null} 最近的已存在祖先目录；一路到根都不存在时返回 `null`。
     */
    function existingAncestor() {
        let current = paths.root;
        for (;;) {
            if (vaultFs.pathExists(current)) return current;
            const parent = path.dirname(current);
            if (parent === current) return null;
            current = parent;
        }
    }

    /**
     * @param {string} dir 目录绝对路径。
     * @returns {number} 命名合法的信封条目数。
     */
    function countEnvelopes(dir) {
        return vaultFs.listEntries(dir).filter((name) => RESULT_NAME_PATTERN.test(name)).length;
    }

    /**
     * @returns {{state: string, code?: string, message?: string, pendingRequests?: number, results?: number}} 只读状态。
     */
    function status() {
        if (layoutFailure) return { state: 'rejected', code: layoutFailure.code, message: layoutFailure.message };
        if (!vaultFs.pathExists(paths.root)) return { state: 'absent' };
        const aclCheck = verifyPrivateAcl({ root: paths.root, fs, readAcl, currentUser });
        if (!aclCheck.ok) return { state: 'rejected', code: aclCheck.code, message: aclCheck.message };
        if (!vaultFs.pathExists(paths.requestsDir) || !vaultFs.pathExists(paths.resultsDir)) {
            return { state: 'incomplete' };
        }
        return {
            state: 'ready',
            pendingRequests: countEnvelopes(paths.requestsDir),
            results: countEnvelopes(paths.resultsDir),
        };
    }

    /**
     * 建立 `bridge-v1/requests/` 与 `bridge-v1/results/`。先校验已存在祖先目录的 ACL，通过后才建目录，
     * 建完再校验一次根目录；任何一次不通过都 fail-closed，目录可能已部分存在但信箱不可用。
     * @returns {{root: string, requestsDir: string, resultsDir: string}} 绝对路径表。
     * @throws {Error} ACL 被拒或不可验证时抛对应稳定码。
     */
    function ensureLayout() {
        try {
            const probe = existingAncestor();
            if (!probe) {
                throw createBridgeError(BRIDGE_ERROR_CODES.MAILBOX_LAYOUT_REJECTED, '找不到可校验的祖先目录，拒绝建立信箱。');
            }
            const before = verifyPrivateAcl({ root: probe, fs, readAcl, currentUser });
            if (!before.ok) throw createBridgeError(before.code, before.message);

            vaultFs.ensureDir(paths.root);
            vaultFs.ensureDir(paths.requestsDir);
            vaultFs.ensureDir(paths.resultsDir);

            const after = verifyPrivateAcl({ root: paths.root, fs, readAcl, currentUser });
            if (!after.ok) throw createBridgeError(after.code, after.message);
            layoutFailure = null;
            return paths;
        } catch (error) {
            layoutFailure = {
                code: typeof error?.code === 'string' ? error.code : BRIDGE_ERROR_CODES.MAILBOX_NOT_READY,
                message: error?.message || '信箱布局建立失败。',
            };
            throw error;
        }
    }

    /**
     * @param {string} target 信封文件绝对路径。
     * @param {string} missingCode 缺失时使用的稳定码。
     * @returns {void}
     * @throws {Error} 缺失、不可读或不是普通文件时抛出。
     */
    function assertRegularFile(target, missingCode) {
        let stats;
        try {
            stats = fs.lstatSync(target);
        } catch (error) {
            if (error?.code === 'ENOENT') throw createBridgeError(missingCode, '信封文件不存在。');
            throw createBridgeError(BRIDGE_ERROR_CODES.ENVELOPE_UNREADABLE, '信封文件不可读。');
        }
        if (stats.isSymbolicLink() || !stats.isFile()) {
            throw createBridgeError(BRIDGE_ERROR_CODES.ENVELOPE_NOT_FILE, '信封不是普通文件。');
        }
    }

    /**
     * 先算大小与摘要，超限即拒绝，再按同一摘要回读校验。
     * @param {string} target 信封文件绝对路径。
     * @returns {Buffer} 已校验字节。
     * @throws {Error} 超限抛 `bridge-envelope-too-large`，回读不符抛 `bridge-envelope-unreadable`。
     */
    function readEnvelopeBytes(target) {
        const digest = vaultFs.hashFile(target);
        if (digest.bytes > maxEnvelopeBytes) {
            throw createBridgeError(BRIDGE_ERROR_CODES.ENVELOPE_TOO_LARGE, '信封超过大小上限。', { bytes: digest.bytes });
        }
        return vaultFs.readVerified({
            target,
            expectedSha256: digest.sha256,
            expectedBytes: digest.bytes,
            code: BRIDGE_ERROR_CODES.ENVELOPE_UNREADABLE,
        });
    }

    /**
     * @param {string} requestId 已校验请求 ID。
     * @returns {{envelope: Object, requestSha256: string}} 请求信封与载荷摘要。
     * @throws {Error} 缺失、超限、畸形、版本不兼容或过期时抛对应稳定码。
     */
    function readRequest(requestId) {
        const target = path.join(paths.requestsDir, envelopeFileName(requestId));
        assertRegularFile(target, BRIDGE_ERROR_CODES.REQUEST_MISSING);
        const bytes = readEnvelopeBytes(target);
        let parsed;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        } catch {
            throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_MALFORMED, '请求信封不是合法 JSON。');
        }
        const checked = validateRequestEnvelope(parsed);
        if (!checked.ok) throw createBridgeError(checked.code, checked.message);
        if (Date.parse(parsed.expiresAt) <= now()) {
            throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_EXPIRED, '请求已过期。');
        }
        return { envelope: parsed, requestSha256: canonicalDigest(parsed) };
    }

    /**
     * @param {string} requestId 已校验请求 ID。
     * @returns {Object|null} 已校验回执；不存在时返回 `null`。
     * @throws {Error} 超限、畸形或版本不兼容时抛对应稳定码。
     */
    function readResult(requestId) {
        const target = path.join(paths.resultsDir, envelopeFileName(requestId));
        let stats;
        try {
            stats = fs.lstatSync(target);
        } catch (error) {
            if (error?.code === 'ENOENT') return null;
            throw createBridgeError(BRIDGE_ERROR_CODES.ENVELOPE_UNREADABLE, '回执不可读。');
        }
        if (stats.isSymbolicLink() || !stats.isFile()) {
            throw createBridgeError(BRIDGE_ERROR_CODES.ENVELOPE_NOT_FILE, '回执不是普通文件。');
        }
        const bytes = readEnvelopeBytes(target);
        let parsed;
        try {
            parsed = JSON.parse(bytes.toString('utf8'));
        } catch {
            throw createBridgeError(BRIDGE_ERROR_CODES.RESULT_MALFORMED, '回执不是合法 JSON。');
        }
        const checked = validateResultEnvelope(parsed);
        if (!checked.ok) throw createBridgeError(checked.code, checked.message);
        return parsed;
    }

    /**
     * 视图：默认去掉 `source.root`，绝对源路径不跨 IPC；Main 侧执行器可显式要求保留根路径。
     * @param {Object} envelope 已校验请求信封。
     * @param {boolean} [includeSourceRoot] 是否保留 `source.root`；仅 Main 侧执行器使用。
     * @returns {Object} 脱敏视图。
     */
    function toRendererView(envelope, includeSourceRoot = false) {
        const source = envelope.source;
        const view = {
            requestId: envelope.requestId,
            issuedAt: envelope.issuedAt,
            expiresAt: envelope.expiresAt,
            action: envelope.action,
            source: {
                catalogEntryId: source.catalogEntryId,
                relativePath: source.relativePath,
                format: source.format,
            },
        };
        if (includeSourceRoot) view.source.root = source.root;
        if (source.expectedSha256 !== undefined) view.source.expectedSha256 = source.expectedSha256;
        return view;
    }

    /**
     * 认领请求：同 ID 同载荷返回既有回执，不同载荷拒绝；过期件只拒收不删除。
     * @param {{requestId: string, includeSourceRoot?: boolean}} request 认领参数；默认不把源根交给渲染侧。
     * @returns {Promise<Object>} `{ state: 'claimed' | 'duplicate', ... }`。
     */
    function claimRequest({ requestId, includeSourceRoot = false }) {
        return serialize(requestId, () => {
            const id = assertRequestId(requestId);
            const { envelope, requestSha256 } = readRequest(id);
            const existing = readResult(id);
            if (existing) {
                if (existing.requestSha256 !== requestSha256) {
                    throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_CONFLICT, '同 ID 不同载荷，拒绝处理。');
                }
                return { state: 'duplicate', requestId: id, requestSha256, result: existing };
            }
            return { state: 'claimed', requestId: id, requestSha256, request: toRendererView(envelope, includeSourceRoot) };
        });
    }

    /**
     * 发布回执：同目录临时文件 + fsync + 同卷替换 + 回读确认；已有不同回执时拒绝覆盖。
     * 唯一例外：既有 `awaitingConfirmation` 非终态可被同载荷的终态回执替换（冲突确认后收口）。
     * @param {{requestId: string, status: string, code: string, committed?: string, result?: Object}} request 回执参数。
     * @returns {Promise<{outcome: 'published'|'replayed', requestId: string, bytes?: number}>} 发布结果。
     */
    function completeRequest({ requestId, status, code, committed, result }) {
        return serialize(requestId, async () => {
            const id = assertRequestId(requestId);
            const { requestSha256 } = readRequest(id);

            const envelope = { protocolVersion: BRIDGE_PROTOCOL_VERSION, requestId: id, status, code, requestSha256 };
            if (committed !== undefined) envelope.committed = committed;
            if (result !== undefined) envelope.result = result;
            const checked = validateResultEnvelope(envelope);
            if (!checked.ok) throw createBridgeError(checked.code, checked.message);

            const existing = readResult(id);
            if (existing) {
                if (canonicalDigest(existing) === canonicalDigest(envelope)) {
                    return { outcome: 'replayed', requestId: id };
                }
                if (existing.status === 'awaitingConfirmation' && existing.requestSha256 === requestSha256 && status !== 'awaitingConfirmation') {
                    // 非终态允许被同载荷终态替换；其余既有回执仍拒绝覆盖。
                } else {
                    throw createBridgeError(BRIDGE_ERROR_CODES.REQUEST_CONFLICT, '同 ID 已有不同回执，拒绝覆盖。');
                }
            }
            if (!vaultFs.pathExists(paths.resultsDir)) {
                throw createBridgeError(BRIDGE_ERROR_CODES.MAILBOX_NOT_READY, 'results/ 尚未建立，拒绝发布回执。');
            }

            const fileName = envelopeFileName(id);
            const target = path.join(paths.resultsDir, fileName);
            const data = Buffer.from(`${JSON.stringify(envelope, null, 2)}\n`, 'utf8');
            const expectedSha256 = sha256Hex(data);
            const tempName = `${fileName}.op_${randomUUID().replace(/-/g, '')}.tmp`;
            await vaultFs.replaceFileAtomically({
                target,
                tempName,
                data,
                expectedSha256,
                expectedBytes: data.length,
                code: BRIDGE_ERROR_CODES.RESULT_PUBLISH_FAILED,
            });
            vaultFs.readVerified({
                target,
                expectedSha256,
                expectedBytes: data.length,
                code: BRIDGE_ERROR_CODES.RESULT_PUBLISH_FAILED,
            });
            return { outcome: 'published', requestId: id, bytes: data.length };
        });
    }

    /**
     * 孤儿治理：只回收 `results/` 内本模块命名且超阈值的条目；`requests/` 一律不动。
     * @returns {{removedTemps: string[], removedResults: string[], kept: string[]}} 治理报告。
     */
    function sweepOrphans() {
        const report = { removedTemps: [], removedResults: [], kept: [] };
        if (!vaultFs.pathExists(paths.resultsDir)) return report;
        const current = now();
        for (const name of vaultFs.listEntries(paths.resultsDir)) {
            const isTemp = TEMP_NAME_PATTERN.test(name);
            const isResult = RESULT_NAME_PATTERN.test(name);
            if (!isTemp && !isResult) {
                report.kept.push(name);
                continue;
            }
            const target = path.join(paths.resultsDir, name);
            let stats;
            try {
                stats = fs.statSync(target);
            } catch {
                report.kept.push(name);
                continue;
            }
            if (!stats.isFile()) {
                report.kept.push(name);
                continue;
            }
            const age = current - stats.mtimeMs;
            if (age < (isTemp ? tempGraceMs : resultRetentionMs)) {
                report.kept.push(name);
                continue;
            }
            if (vaultFs.removeQuietly(target) !== 'removed') {
                report.kept.push(name);
                continue;
            }
            (isTemp ? report.removedTemps : report.removedResults).push(name);
        }
        logger.log(`[bridge] 孤儿治理：临时件 ${report.removedTemps.length}、回执 ${report.removedResults.length}、保留 ${report.kept.length}`);
        return report;
    }

    return Object.freeze({
        paths: () => paths,
        status,
        ensureLayout,
        claimRequest,
        completeRequest,
        sweepOrphans,
    });
}

module.exports = {
    DEFAULT_MAX_ENVELOPE_BYTES,
    DEFAULT_TEMP_GRACE_MS,
    DEFAULT_RESULT_RETENTION_MS,
    TEMP_NAME_PATTERN,
    RESULT_NAME_PATTERN,
    createBridgeMailbox,
};
