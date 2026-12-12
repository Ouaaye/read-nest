/**
 * @module desktop/main/vault/vault-store
 * @description 金库会话与桌面存储适配器：绑定、启动核验、序列化命令提交、固定 revision 读取与只读故障态。
 *
 * 输入：`createVaultStore({ fs, now, sleep, vaultFs, committer, inspectCandidate })`；`bind()` 接收候选目录与应用资料目录。
 * 输出：状态摘要、已固定 revision 的清单/记录/日志/副本字节，以及命令提交结果。
 * 副作用：加锁、读指针与清单、写暂存与不可变对象、原子替换指针、释放锁。
 * 边界：Main 是唯一写者，写命令经串行队列；每次提交前重读磁盘指针，外部改动即停写（不做热合并）；
 * 指针/清单/引用缺失或损坏进入只读故障态，不静默回滚、不自动新建空库；
 * 替换后回读失败一律停写并记 `commit-outcome-unknown`，不得改报「旧版肯定未改」；
 * 读者固定一次活动指针，以该清单读完，不混用两个 revision。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const { VAULT_ERROR_CODES, createVaultError, isVaultError } = require('./vault-errors.cjs');
const {
    VAULT_SCHEMA_VERSION,
    VAULT_LAYOUT,
    resolveVaultPaths,
    manifestSegments,
    jsonObjectSegments,
    sourceObjectSegments,
    assertSha256Hex,
    resolveInsideVault,
} = require('./vault-paths.cjs');
const { validatePointer, validateManifest } = require('./vault-schema.cjs');
const { createVaultFs, sha256Hex } = require('./vault-fs.cjs');
const { createVaultCommitter } = require('./vault-commit.cjs');
const { verifyManifestClosure } = require('./vault-closure.cjs');
const { applyCommand, COMMAND_TYPES } = require('./vault-reducer.cjs');
const { inspectVaultCandidate } = require('./vault-guard.cjs');
const { acquireVaultLock } = require('./vault-lock.cjs');

/** 单次范围读取的字节上限；原书以有大小边界的字节流交给引擎，不传可任意访问的路径。 */
const MAX_READ_CHUNK_BYTES = 8 * 1024 * 1024;

/** 封面对象允许回读的图片类型；旧记录缺字段时按 jpeg 兼容。 */
const COVER_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/**
 * 封面对象相对路径段：内容寻址的独立对象类，只接受 64 位摘要，
 * 不接受调用方路径或格式名，避免借封面读通道越出金库。
 * @param {string} sha256 封面字节摘要。
 * @returns {string[]} `objects/cover/<sha256>.jpg` 相对路径段。
 */
function coverObjectSegments(sha256) {
    return [...VAULT_LAYOUT.OBJECTS_DIR.split(path.sep), 'cover', `${assertSha256Hex(sha256, 'coverSha256')}.jpg`];
}

/**
 * @returns {string} 新建金库实例标识；不是书籍主键，书与记录的身份仍由内容指纹与 recordId 决定。
 */
function createVaultId() {
    return `vlt_${randomBytes(16).toString('hex')}`;
}

/**
 * 创建金库会话。
 * @param {{fs?: Object, now?: Function, sleep?: Function, vaultFs?: Object, committer?: Object, inspectCandidate?: Function, maxReplaceAttempts?: number, replaceDelayMs?: number}} [options] 依赖；测试可注入 `vaultFs`、`committer` 与卷准入判定。
 * @returns {Readonly<Object>} 金库适配器。
 */
function createVaultStore({
    fs = nodeFs,
    now = () => new Date().toISOString(),
    sleep,
    vaultFs: injectedVaultFs,
    committer: injectedCommitter,
    inspectCandidate = inspectVaultCandidate,
    maxReplaceAttempts,
    replaceDelayMs,
} = {}) {
    const vaultFs = injectedVaultFs || createVaultFs({ fs, sleep, maxReplaceAttempts, replaceDelayMs });
    const committer = injectedCommitter || createVaultCommitter({ vaultFs });

    let root = null;
    let lock = null;
    let vaultId = null;
    let revision = 0;
    let manifestSha256 = null;
    let manifest = null;
    let pointer = null;
    let fault = null;
    let halted = false;
    let state = 'unbound';
    let queue = Promise.resolve();
    let initResidue = null;

    /**
     * @returns {Object} 当前状态摘要；目录只返回末级名，不含机器绝对路径。
     */
    function status() {
        return {
            state: fault ? 'fault' : state,
            displayName: root ? path.basename(root) : '',
            vaultId,
            revision,
            manifestSha256,
            readOnly: Boolean(fault) || halted,
            fault,
        };
    }

    /**
     * @returns {number} 当前已提交 revision。
     */
    function currentRevision() {
        return revision;
    }

    /**
     * 进入只读故障态。
     * @param {string} code 稳定错误码。
     * @param {Object} [detail] 结构化补充。
     * @returns {void}
     */
    function enterFault(code, detail = {}) {
        fault = { code, detail };
        halted = true;
        state = 'fault';
        console.error(`[vault] 进入只读故障态：${code}`, detail);
    }

    /**
     * @param {string} target 绝对路径。
     * @returns {boolean} 是否存在。
     */
    function exists(target) {
        return vaultFs.pathExists(target);
    }

    /**
     * 读取并校验一个不可变 JSON 对象。
     * @param {{sha256: string, bytes: number}} ref 对象引用。
     * @returns {Object} 已解析对象。
     * @throws {Error} 缺失或摘要不符时抛 `reference-broken`。
     */
    function readJsonObject(ref) {
        const target = resolveInsideVault(root, jsonObjectSegments(ref.sha256));
        if (!exists(target)) {
            throw createVaultError(VAULT_ERROR_CODES.REFERENCE_BROKEN, '引用的 JSON 对象缺失。', { sha256: ref.sha256, target });
        }
        const data = vaultFs.readVerified({
            target,
            expectedSha256: ref.sha256,
            expectedBytes: ref.bytes,
            code: VAULT_ERROR_CODES.REFERENCE_BROKEN,
        });
        return JSON.parse(data.toString('utf8'));
    }

    /**
     * 启动时核验清单引用的完整性；闭包遍历与备份共用 `vault-closure.cjs`，不在此另写一套。
     * @param {Object} checked 已通过结构校验的清单。
     * @returns {void}
     * @throws {Error} 任一引用缺失或摘要不符时抛 `reference-broken`。
     */
    function verifyReferences(checked) {
        for (const ref of checked.logs) readJsonObject(ref);
        for (const ref of checked.dedupe) readJsonObject(ref);
        if (checked.settings) readJsonObject(checked.settings);
        for (const entry of checked.archives) readJsonObject(entry.record);
        // JSON 对象已逐份解析校验；这里只补阅读副本的缺失/摘要核验，避免整份清单再哈希一遍。
        verifyManifestClosure({ root, manifest: checked, vaultFs, kinds: ['source'] });
    }

    /**
     * 读取磁盘指针。
     * @param {{missingCode: string, corruptCode: string}} codes 缺失与损坏时使用的稳定码。
     * @returns {Object} 已校验指针。
     * @throws {Error} 缺失、不可读、结构非法或 schema 不支持时抛出。
     */
    function readPointer({ missingCode, corruptCode }) {
        const paths = resolveVaultPaths(root);
        const text = vaultFs.readTextFile({ target: paths.pointer, missingCode, unreadableCode: corruptCode });
        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch (error) {
            throw createVaultError(corruptCode, '活动指针不是合法 JSON。', { reason: error?.message || String(error) });
        }
        const validated = validatePointer(parsed);
        if (!validated.ok) {
            const code = validated.reason === 'unsupported-schema-version'
                ? VAULT_ERROR_CODES.UNSUPPORTED_SCHEMA
                : corruptCode;
            throw createVaultError(code, '活动指针结构不合法。', { reason: validated.reason });
        }
        return validated.value;
    }

    /**
     * 打开已存在的本方案金库并做启动核验。
     * @returns {void}
     */
    function openExisting() {
        const loaded = readPointer({
            missingCode: VAULT_ERROR_CODES.POINTER_MISSING,
            corruptCode: VAULT_ERROR_CODES.POINTER_CORRUPT,
        });
        const manifestTarget = resolveInsideVault(root, manifestSegments(loaded.manifestSha256));
        if (!exists(manifestTarget)) {
            throw createVaultError(VAULT_ERROR_CODES.MANIFEST_MISSING, '活动清单缺失。', { manifestSha256: loaded.manifestSha256 });
        }
        const data = vaultFs.readVerified({
            target: manifestTarget,
            expectedSha256: loaded.manifestSha256,
            expectedBytes: loaded.manifestBytes,
            code: VAULT_ERROR_CODES.MANIFEST_CORRUPT,
        });
        let parsed;
        try {
            parsed = JSON.parse(data.toString('utf8'));
        } catch (error) {
            throw createVaultError(VAULT_ERROR_CODES.MANIFEST_CORRUPT, '活动清单不是合法 JSON。', { reason: error?.message || String(error) });
        }
        const validated = validateManifest(parsed);
        if (!validated.ok) {
            const code = validated.reason === 'unsupported-schema-version'
                ? VAULT_ERROR_CODES.UNSUPPORTED_SCHEMA
                : VAULT_ERROR_CODES.MANIFEST_CORRUPT;
            throw createVaultError(code, '活动清单结构不合法。', { reason: validated.reason });
        }
        if (validated.value.vaultId !== loaded.vaultId || validated.value.revision !== loaded.revision) {
            throw createVaultError(VAULT_ERROR_CODES.MANIFEST_CORRUPT, '活动清单与指针的标识或 revision 不一致。', {
                pointerRevision: loaded.revision,
                manifestRevision: validated.value.revision,
            });
        }
        verifyReferences(validated.value);
        pointer = loaded;
        vaultId = loaded.vaultId;
        revision = loaded.revision;
        manifestSha256 = loaded.manifestSha256;
        manifest = validated.value;
        state = 'ready';
    }

    /**
     * 绑定候选目录：准入判定 → 加锁 → 打开核验或停在未初始化。
     * @param {{root: string, appDataRoot: string, installRoots?: string[]}} options 绑定参数。
     * @returns {{ok: true, value: Object}|{ok: false, code: string, message: string, detail?: Object}} 绑定结果。
     */
    function bind({ root: candidate, appDataRoot, installRoots = [] }) {
        if (state !== 'unbound') {
            return { ok: false, code: VAULT_ERROR_CODES.INVALID_ARGUMENT, message: '金库已绑定。' };
        }
        const guard = inspectCandidate(candidate, { fs, appDataRoot, installRoots });
        if (!guard.ok) return guard;

        const acquired = acquireVaultLock({ appDataRoot, vaultRoot: guard.root, fs, now });
        if (!acquired.ok) return acquired;

        root = guard.root;
        lock = acquired;
        try {
            if (guard.state === 'empty' || guard.state === 'uninitialized') {
                // 上次初始化在指针落位前中断：重新发布 revision 1，不沿用任何半成品对象引用。
                const residue = vaultFs.cleanupResidue({
                    stagingRoot: resolveVaultPaths(root).stagingDir,
                    pointerDir: root,
                    pointerName: 'vault.json',
                    recoveryDir: resolveVaultPaths(root).recoveryDir,
                    recoveryName: 'previous.json',
                });
                state = 'uninitialized';
                vaultId = createVaultId();
                revision = 0;
                manifestSha256 = null;
                manifest = null;
                initResidue = residue;
            } else {
                openExisting();
            }
        } catch (error) {
            const code = isVaultError(error) ? error.code : VAULT_ERROR_CODES.VAULT_FAULT;
            enterFault(code, isVaultError(error) ? (error.detail || {}) : { reason: error?.message || String(error) });
        }
        return {
            ok: true,
            value: { ...status(), staleLockRecovered: acquired.staleRecovered, initResidue },
        };
    }

    /**
     * @param {string} operationId 操作 ID。
     * @returns {string} 本次操作的独占暂存目录。
     */
    function createOperationStaging(operationId) {
        const paths = resolveVaultPaths(root);
        vaultFs.ensureDir(paths.stagingDir);
        return vaultFs.createStagingArea(paths.stagingDir, operationId);
    }

    /**
     * 初始化已准入的空金库：发布 revision 1 空清单并落指针；已就绪时幂等返回当前状态。
     * @returns {Promise<{revision: number, manifestSha256: string, alreadyInitialized: boolean}>} 初始化结果。
     * @throws {Error} 未绑定或提交失败时抛稳定码错误。
     */
    async function initialize() {
        if (!root) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '尚未绑定金库。');
        if (state === 'ready') return { revision, manifestSha256, alreadyInitialized: true };
        if (state !== 'uninitialized') {
            throw createVaultError(VAULT_ERROR_CODES.VAULT_FAULT, '金库不在可初始化状态。', { state, fault });
        }
        const committed = await runCommand({
            type: COMMAND_TYPES.INIT,
            operationId: 'op_init_' + randomBytes(8).toString('hex'),
            expectedRevision: 0,
        });
        return { revision: committed.revision, manifestSha256: committed.manifestSha256, alreadyInitialized: false };
    }

    /**
     * 执行一条写命令（队列内串行）。
     * @param {{type: string, operationId: string, expectedRevision: number, payload?: Object, preStagedSources?: Array<Object>, stagingDir?: string}} command 命令。
     * @returns {Promise<{revision: number, manifestSha256: string, operationId: string, result: Object}>} 已提交结果。
     * @throws {Error} 冲突、故障、停写或提交失败时抛稳定码错误。
     */
    function runCommand(command) {
        const task = queue.then(() => executeCommand(command));
        queue = task.catch(() => undefined);
        return task;
    }

    /**
     * @param {{type: string, operationId: string, expectedRevision: number, payload?: Object, preStagedSources?: Array<Object>, stagingDir?: string}} command 命令。
     * @returns {Promise<Object>} 已提交结果。
     */
    async function executeCommand(command) {
        if (!root) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '尚未绑定金库。');
        if (fault) throw createVaultError(VAULT_ERROR_CODES.VAULT_FAULT, '金库处于只读故障态，拒绝写入。', { fault });
        if (halted) throw createVaultError(VAULT_ERROR_CODES.HALTED_WRITES, '金库已停写，等待重启核对。');

        const { type, operationId, expectedRevision, payload = {}, preStagedSources = [], preStagedCovers = [] } = command;
        if (typeof operationId !== 'string' || !operationId) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '命令缺少操作 ID。');
        }
        // 重复命令（同 operationId，且目标 revision 正好是已提交的下一版）回放上次结果：
        // IPC 超时重试或渲染侧重发不再造出第二个 revision；不同命令必须换 operationId。
        if (pointer && pointer.lastOperationId === operationId && expectedRevision + 1 === revision) {
            const replay = {
                revision,
                manifestSha256,
                operationId,
                result: { replayed: true },
                replayed: true,
                flush: {},
                stagingCleanup: 'skipped',
            };
            // 重发时调用方可能已重新暂存过同一份源；已发布对象可复用，残留暂存由这里清掉。
            if (command.stagingDir) replay.stagingCleanup = vaultFs.removeQuietly(command.stagingDir);
            return replay;
        }
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== revision) {
            throw createVaultError(VAULT_ERROR_CODES.REVISION_CONFLICT, '目标 revision 与活动 revision 不一致。', {
                expected: expectedRevision,
                current: revision,
            });
        }

        if (type !== COMMAND_TYPES.INIT) {
            const onDisk = readPointer({
                missingCode: VAULT_ERROR_CODES.POINTER_CHANGED_EXTERNALLY,
                corruptCode: VAULT_ERROR_CODES.POINTER_CHANGED_EXTERNALLY,
            });
            if (onDisk.revision !== revision || onDisk.manifestSha256 !== manifestSha256) {
                halted = true;
                throw createVaultError(VAULT_ERROR_CODES.POINTER_CHANGED_EXTERNALLY, '磁盘活动指针已被外部改动，停止写入。', {
                    diskRevision: onDisk.revision,
                    loadedRevision: revision,
                });
            }
        } else if (state === 'ready') {
            // 已在磁盘上的金库不能靠 INIT 再写一份 revision 1；重复初始化一律拒绝，避免覆盖既有指针。
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '金库已初始化，不能重复初始化。', {
                revision,
            });
        }

        const applied = applyCommand({ vaultId, revision, manifestSha256, manifest }, { type, operationId, payload }, { now });
        const manifestText = `${JSON.stringify(applied.manifest, null, 2)}\n`;
        const manifestData = Buffer.from(manifestText, 'utf8');
        const nextManifestSha256 = sha256Hex(manifestData);
        const nextPointer = {
            schemaVersion: VAULT_SCHEMA_VERSION,
            vaultId,
            revision: applied.manifest.revision,
            manifestSha256: nextManifestSha256,
            manifestBytes: manifestData.length,
            lastOperationId: operationId,
            committedAt: now(),
        };

        // 调用方（导入流）可能已为本次操作建好暂存；未提供时由提交层独占创建。
        const stagingDir = command.stagingDir || createOperationStaging(operationId);
        const outcome = await committer.commitTransaction({
            root,
            stagingDir,
            operationId,
            previousPointer: type === COMMAND_TYPES.INIT ? null : pointer,
            nextPointer,
            objects: applied.objects,
            preStagedObjects: [
                ...preStagedSources.map((source) => ({
                    stagedPath: source.stagedPath,
                    segments: sourceObjectSegments(source.sha256, source.format),
                    sha256: source.sha256,
                    bytes: source.bytes,
                })),
                ...preStagedCovers.map((cover) => ({
                    stagedPath: cover.stagedPath,
                    segments: coverObjectSegments(cover.sha256),
                    sha256: cover.sha256,
                    bytes: cover.bytes,
                })),
            ],
            manifest: {
                segments: manifestSegments(nextManifestSha256),
                data: manifestData,
                sha256: nextManifestSha256,
                bytes: manifestData.length,
            },
        });

        if (outcome.outcome === 'unknown') {
            enterFault(VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN, outcome.detail || {});
            throw createVaultError(VAULT_ERROR_CODES.COMMIT_OUTCOME_UNKNOWN, '提交结果未知，已停写，需重启核对活动 revision 与操作 ID。', outcome.detail);
        }
        if (outcome.outcome !== 'committed') {
            const failure = createVaultError(outcome.code, '提交未完成，活动指针未改动。', {
                stage: outcome.stage,
                ...(outcome.detail || {}),
                residue: outcome.residue || null,
            });
            failure.notCommitted = true;
            throw failure;
        }

        revision = nextPointer.revision;
        manifestSha256 = nextManifestSha256;
        manifest = applied.manifest;
        pointer = nextPointer;
        state = 'ready';
        return {
            revision,
            manifestSha256,
            operationId,
            result: applied.result,
            flush: outcome.flush,
            stagingCleanup: outcome.stagingCleanup,
        };
    }

    /**
     * @returns {Object|null} 已固定 revision 的清单深拷贝。
     */
    function readManifest() {
        if (!manifest) return null;
        return JSON.parse(JSON.stringify(manifest));
    }

    /**
     * @param {string} recordId 记录键。
     * @returns {Object} 活动记录深拷贝。
     * @throws {Error} 未命中时抛 `record-not-found`。
     */
    function readRecord(recordId) {
        if (!manifest) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '金库尚未初始化。');
        const record = manifest.books.find((book) => book.recordId === recordId);
        if (!record) throw createVaultError(VAULT_ERROR_CODES.RECORD_NOT_FOUND, '活动书架中没有该记录。', { recordId });
        return JSON.parse(JSON.stringify(record));
    }

    /**
     * 读取某记录某版本的日志条目；归档版本不再属于活动书架，因此只按活动记录过滤。
     * @param {{recordId: string, versionId: string}} filter 过滤条件。
     * @returns {Array<Object>} 日志条目。
     */
    function readLogEntries({ recordId, versionId }) {
        if (!manifest) throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '金库尚未初始化。');
        const entries = [];
        for (const ref of manifest.logs) {
            const segment = readJsonObject(ref);
            for (const entry of segment.entries || []) {
                if (entry.recordId === recordId && entry.versionId === versionId) entries.push(entry);
            }
        }
        return entries;
    }

    /**
     * 按固定 revision 的记录引用做范围读取。
     * @param {{recordId: string, versionId: string, offset: number, length: number}} request 读取请求。
     * @returns {{bytes: Buffer, offset: number, length: number, totalBytes: number, sha256: string, format: string}} 读取结果。
     * @throws {Error} 范围非法、副本缺失或版本不一致时抛稳定码错误。
     */
    function readSourceRange({ recordId, versionId, offset, length }) {
        const record = readRecord(recordId);
        if (record.versionId !== versionId) {
            throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '读取绑定的版本与记录当前版本不一致。', {
                recordId,
                expected: record.versionId,
                actual: versionId,
            });
        }
        const totalBytes = record.source.bytes;
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes) {
            throw createVaultError(VAULT_ERROR_CODES.READ_RANGE_INVALID, '读取起点越界。', { offset, totalBytes });
        }
        if (!Number.isSafeInteger(length) || length <= 0 || length > MAX_READ_CHUNK_BYTES || offset + length > totalBytes) {
            throw createVaultError(VAULT_ERROR_CODES.READ_RANGE_INVALID, '读取长度越界或超过单次上限。', {
                length,
                offset,
                totalBytes,
                maxChunkBytes: MAX_READ_CHUNK_BYTES,
            });
        }
        const target = resolveInsideVault(root, sourceObjectSegments(record.source.sha256, record.source.format));
        if (!exists(target)) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_OBJECT_MISSING, '阅读副本缺失。', { recordId, sha256: record.source.sha256 });
        }
        const buffer = Buffer.allocUnsafe(length);
        const handle = fs.openSync(target, 'r');
        let read = 0;
        try {
            read = fs.readSync(handle, buffer, 0, length, offset);
        } finally {
            fs.closeSync(handle);
        }
        return {
            bytes: buffer.subarray(0, read),
            offset,
            length: read,
            totalBytes,
            sha256: record.source.sha256,
            format: record.source.format,
        };
    }

    /**
     * 读取记录登记的封面对象；只按记录键与版本解析内部对象，不接受任意路径。
     * @param {{recordId: string, versionId: string}} request 读取请求。
     * @returns {{bytes: Buffer, totalBytes: number, sha256: string, mimeType: string}} 封面字节与摘要。
     * @throws {Error} 记录/版本不符、未登记封面、对象缺失或摘要不符时抛稳定码错误。
     */
    function readCover({ recordId, versionId }) {
        const record = readRecord(recordId);
        if (record.versionId !== versionId) {
            throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '封面读取绑定的版本与记录当前版本不一致。', {
                recordId,
                expected: record.versionId,
                actual: versionId,
            });
        }
        const cover = record.coverObject;
        if (!cover || typeof cover !== 'object') {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_OBJECT_MISSING, '该记录未登记封面对象。', { recordId });
        }
        const sha256 = assertSha256Hex(cover.sha256, 'coverObject.sha256');
        const target = resolveInsideVault(root, coverObjectSegments(sha256));
        if (!exists(target)) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_OBJECT_MISSING, '封面对象缺失。', { recordId, sha256 });
        }
        const bytes = fs.readFileSync(target);
        if (bytes.length !== cover.bytes || sha256Hex(bytes) !== sha256) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_OBJECT_MISSING, '封面对象字节数或摘要不符。', {
                recordId,
                sha256,
                expectedBytes: cover.bytes,
                actualBytes: bytes.length,
            });
        }
        const storedMime = typeof cover.mimeType === 'string' ? cover.mimeType.toLowerCase() : '';
        const mimeType = COVER_MIME_TYPES.includes(storedMime) ? storedMime : 'image/jpeg';
        return { bytes, totalBytes: bytes.length, sha256, mimeType };
    }

    /**
     * 释放锁并回到未绑定状态。
     * @returns {string} 锁释放结果。
     */
    function close() {
        const released = lock ? lock.release() : 'not-locked';
        lock = null;
        root = null;
        vaultId = null;
        revision = 0;
        manifestSha256 = null;
        manifest = null;
        pointer = null;
        fault = null;
        halted = false;
        initResidue = null;
        state = 'unbound';
        return released;
    }

    return Object.freeze({
        id: 'desktop-vault',
        status,
        currentRevision,
        vaultRoot: () => root,
        bind,
        initialize,
        createOperationStaging,
        runCommand,
        readManifest,
        readRecord,
        readLogEntries,
        readSourceRange,
        readCover,
        close,
    });
}

module.exports = {
    MAX_READ_CHUNK_BYTES,
    createVaultId,
    createVaultStore,
};
