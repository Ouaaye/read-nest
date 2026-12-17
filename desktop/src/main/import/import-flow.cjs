/**
 * @module desktop/main/import/import-flow
 * @description 技术方案 §3 的导入、重复与覆盖流程：只读算 SHA → 命中/未命中分流 → 同名异格式独立记录 →
 * 同名同格式覆盖确认 → 归档旧数据并一次清单切换生效。
 *
 * 输入：`createImportFlow({ store, vaultFs, sourceRegistry, now })`；`startImport()` 与 `confirmOverwrite()`。
 * 输出：`{ result: 'already-exists' | 'needs-parse' | 'conflict' | 'imported' | 'replaced' | 'cancelled', ... }` 或稳定码错误。
 * 副作用：只读读取源文件；把新副本复制进金库暂存并核对摘要；提交清单；覆盖时写归档对象。
 * 边界：命中活动版本时 `addWish` 不开窗、不改进度、不写任何字节；`open` 也只返回已存记录，由渲染侧从已存位置恢复；
 * 解析与标题识别在渲染侧（引擎所在处）完成，Main 只接受解析结果，不自己解析电子书；
 * 确认绑定目标版本与所读新摘要，陈旧确认一律拒绝并要求重新核对；取消、提交前失败与并行冲突都保留旧条目；
 * 副本缺失或损坏不当作新书，也不自动覆盖。
 */

'use strict';

const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');
const { types } = require('node:util');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { SUPPORTED_FORMATS, sourceObjectSegments, resolveInsideVault } = require('../vault/vault-paths.cjs');
const { COMMAND_TYPES } = require('../vault/vault-reducer.cjs');
const {
    generateBookId,
    createRecordId,
    createVersionId,
    createConflictSlot,
    stripExtension,
} = require('../identity/book-identity.cjs');

/** 导入意图。 */
const IMPORT_INTENTS = Object.freeze(['addWish', 'open']);

/** 内嵌封面允许的图片类型；与渲染侧过桥白名单保持一致。 */
const COVER_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/** 单个封面过桥的字节上限；超限直接拒绝，不截断伪装成可用封面。 */
const MAX_COVER_BYTES = 8 * 1024 * 1024;

/**
 * @returns {string} 操作 ID。
 */
function createOperationId() {
    return `op_${randomBytes(16).toString('hex')}`;
}

/**
 * @returns {string} 覆盖确认 ID。
 */
function createConfirmationId() {
    return `cfm_${randomBytes(16).toString('hex')}`;
}

/**
 * 从文件名推断受支持格式；无法确认时返回 null（交给解析结果决定）。
 * @param {string} fileName 原文件名。
 * @returns {string|null} 小写格式名或 null。
 */
function formatHintOf(fileName) {
    if (typeof fileName !== 'string') return null;
    const match = /\.([A-Za-z0-9]+)$/.exec(fileName);
    if (!match) return null;
    const format = match[1].toLowerCase();
    return SUPPORTED_FORMATS.includes(format) ? format : null;
}

/**
 * 核对桥接探测或解析载荷绑定的原书摘要。普通非 EPUB 导入可以省略。
 * @param {string|undefined} expectedSha256 探测或解析绑定的摘要。
 * @param {string} actualSha256 Main 实读的摘要。
 * @throws {Error} 摘要无效或不相符时在任何导入写入前拒绝。
 */
function assertSourceDigest(expectedSha256, actualSha256) {
    if (expectedSha256 === undefined) return;
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
        throw createVaultError(VAULT_ERROR_CODES.PARSE_FAILED, '解析载荷的原书摘要无效。');
    }
    if (expectedSha256 !== actualSha256) {
        const error = createVaultError(VAULT_ERROR_CODES.SOURCE_CHANGED, '实读书源与绑定摘要不一致，拒绝导入。', {
            expectedSha256,
            actualSha256,
        });
        error.notCommitted = true;
        throw error;
    }
}

/**
 * 对实收 EPUB 净化阅读字节计算摘要。
 * @param {Object|undefined} parse 渲染侧解析载荷。
 * @returns {{sha256: string}|undefined} 可选阅读副本摘要，仅用于净化副本重开校验。
 */
function digestReaderCopy(parse) {
    if (parse?.format !== 'epub') return undefined;
    if (!types.isUint8Array(parse.readerFile) || !parse.readerFile.byteLength || parse.sourceSha256 === undefined) {
        throw createVaultError(VAULT_ERROR_CODES.PARSE_FAILED, 'EPUB 解析缺少净化阅读副本或原书摘要。');
    }
    return { sha256: createHash('sha256').update(parse.readerFile).digest('hex') };
}

/**
 * 创建导入流程。
 * @param {{store: Object, vaultFs: Object, sourceRegistry: Object, now?: Function}} options 依赖。
 * @returns {Readonly<{startImport: Function, confirmOverwrite: Function, pendingConfirmations: Function}>} 流程实例。
 */
function createImportFlow({ store, vaultFs, sourceRegistry, now = () => new Date().toISOString() }) {
    const confirmations = new Map();
    // R052 契约随动：生产使用异步分块，既有 R051 内存门面可原样返回摘要。
    const hashFile = vaultFs.hashFileAsync ?? vaultFs.hashFile;
    let restoreGeneration = 0;

    function captureBinding() {
        return { root: store.vaultRoot(), vaultId: store.status().vaultId, restoreGeneration };
    }

    function assertBinding(binding) {
        const current = captureBinding();
        if (current.root !== binding.root || current.vaultId !== binding.vaultId
            || current.restoreGeneration !== binding.restoreGeneration) {
            throw createVaultError(VAULT_ERROR_CODES.CONFIRMATION_STALE, '导入期间金库绑定已变化，请重新导入。');
        }
    }

    function readCurrentTarget(targetRecordId, targetVersionId) {
        const current = store.readManifest()?.books.find(book => book.recordId === targetRecordId);
        if (!current || current.versionId !== targetVersionId) {
            throw createVaultError(VAULT_ERROR_CODES.CONFIRMATION_STALE, '目标记录版本已变化，拒绝继续导入。', {
                recordId: targetRecordId,
                expected: targetVersionId,
                actual: current?.versionId ?? null,
            });
        }
        return current;
    }

    /**
     * @param {Object} source 登记项。
     * @returns {Promise<string>} 源文件 SHA-256。
     * @throws {Error} 读取失败时抛 `hash-failed`。
     */
    async function hashSource(source) {
        try {
            return (await hashFile.call(vaultFs, source.realPath)).sha256;
        } catch (error) {
            throw createVaultError(VAULT_ERROR_CODES.HASH_FAILED, '读取源文件摘要失败。', {
                fsCode: error?.code || null,
                fileName: source.fileName,
            });
        }
    }

    /**
     * 校验某个已登记阅读副本是否可用（存在且摘要一致）。
     * @param {{sha256: string, bytes: number, format: string}} ref 副本引用。
     * @returns {Promise<void>}
     * @throws {Error} 缺失或摘要不符时抛 `source-object-missing`。
     */
    async function assertCopyAvailable(ref) {
        const target = resolveInsideVault(storeRoot(), sourceObjectSegments(ref.sha256, ref.format));
        if (!vaultFs.pathExists(target)) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_OBJECT_MISSING, '金库内的阅读副本缺失。', { sha256: ref.sha256, format: ref.format });
        }
        const actual = await hashFile.call(vaultFs, target);
        if (actual.sha256 !== ref.sha256 || actual.bytes !== ref.bytes) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_OBJECT_MISSING, '金库内的阅读副本已损坏。', {
                sha256: ref.sha256,
                actualSha256: actual.sha256,
            });
        }
    }

    /**
     * @returns {string} 当前金库根；未绑定时抛错。
     */
    function storeRoot() {
        const status = store.status();
        if (status.state === 'unbound') {
            throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '尚未绑定金库。');
        }
        return store.vaultRoot();
    }

    /**
     * @param {string} intent 导入意图。
     * @returns {string} 记录状态。
     */
    function statusForIntent(intent) {
        return intent === 'open' ? 'imported' : 'wish';
    }

    /**
     * 只保留目录兜底所需的章节骨架，避免把正文 content 写进清单真源。
     * @param {Array<Object>|undefined} chapters 解析期章节。
     * @returns {Array<{title: string, href?: string}>} 轻量章节列表。
     */
    function compactChapters(chapters) {
        if (!Array.isArray(chapters)) return [];
        return chapters.map((chapter, index) => {
            const title = typeof chapter?.title === 'string' && chapter.title.trim()
                ? chapter.title.trim()
                : `第 ${index + 1} 章`;
            const entry = { title };
            if (typeof chapter?.href === 'string' && chapter.href) entry.href = chapter.href;
            return entry;
        });
    }

    /**
     * 把渲染侧解析出的内嵌封面字节写入本次操作暂存。
     * 封面唯一来源是书文件内嵌数据，`.ts` sidecar 探测已按 2026-12-12 User 定案退役。
     * @param {{parse: Object, stagingDir: string}} options 解析结果与本次暂存目录。
     * @returns {{stagedPath: string, sha256: string, bytes: number, mimeType: string}|null} 封面暂存结果。
     * @throws {Error} 封面类型不在白名单或超过体积上限时抛 `invalid-argument`，不静默丢弃。
     */
    function stageCover({ parse, stagingDir }) {
        const cover = parse?.cover;
        if (cover === undefined || cover === null) return null;
        const mimeType = typeof cover.mimeType === 'string' ? cover.mimeType.toLowerCase() : '';
        if (!COVER_MIME_TYPES.includes(mimeType)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '未登记的封面图片类型：' + (mimeType || '缺失'));
        }
        const bytes = cover.bytes;
        if (!ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '封面字节必须是 Uint8Array。');
        }
        if (bytes.byteLength < 1) return null;
        if (bytes.byteLength > MAX_COVER_BYTES) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, `封面图片超过 ${MAX_COVER_BYTES} 字节上限。`);
        }
        const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const sha256 = createHash('sha256').update(data).digest('hex');
        const stagedPath = vaultFs.writeStagedFile({
            stagingDir,
            name: `cover-${sha256}.jpg`,
            data,
            expectedSha256: sha256,
            expectedBytes: data.length,
        });
        return { stagedPath, sha256, bytes: data.length, mimeType };
    }

    /**
     * 构造活动记录。source.sha256 始终指金库保存的原书，readerCopy.sha256 指净化后的阅读字节。
     * @param {{bookId: string, recordId: string, title: string, author: string, format: string, conflictSlot: string, sourceSha256: string, sourceBytes: number, status: string, createdAt: string, chapters?: Array<Object>, coverObject?: {sha256: string, bytes: number, mimeType: string}, readerCopy?: {sha256: string}}} options 记录要素。
     * @returns {Object} 记录对象。
     */
    function buildRecord(options) {
        const record = {
            recordId: options.recordId,
            bookId: options.bookId,
            title: options.title,
            author: options.author,
            format: options.format,
            versionId: createVersionId({ sourceSha256: options.sourceSha256, format: options.format }),
            source: { sha256: options.sourceSha256, bytes: options.sourceBytes, format: options.format },
            status: options.status,
            conflictSlot: options.conflictSlot,
            position: null,
            notes: [],
            createdAt: options.createdAt,
            updatedAt: now(),
        };
        const chapters = compactChapters(options.chapters);
        if (chapters.length) record.chapters = chapters;
        if (options.coverObject) record.coverObject = options.coverObject;
        if (options.readerCopy) record.readerCopy = options.readerCopy;
        return record;
    }

    /**
     * 把源复制进本次操作的独占暂存并复核源未变化。
     * @param {{operationId: string, source: Object, format: string, expectedSha256: string}} options 复制参数。
     * @returns {Promise<{stagingDir: string, stagedPath: string, sha256: string, bytes: number}>} 暂存结果。
     * @throws {Error} 复制期间源变化或复制失败时抛稳定码错误。
     */
    async function stageSource({ operationId, source, format, expectedSha256 }) {
        const stagingDir = store.createOperationStaging(operationId);
        const stagedPath = path.join(stagingDir, `source-${expectedSha256}.${format}`);
        try {
            const copied = await vaultFs.copySourceToStaging({ sourcePath: source.realPath, stagedPath, expectedSha256 });
            const rehashed = await hashSource(source);
            if (rehashed !== expectedSha256) {
                throw createVaultError(VAULT_ERROR_CODES.SOURCE_CHANGED, '源文件在导入期间发生变化，中止导入。', {
                    expectedSha256,
                    actualSha256: rehashed,
                });
            }
            return { stagingDir, stagedPath, sha256: copied.sha256, bytes: copied.bytes };
        } catch (error) {
            vaultFs.removeQuietly(stagingDir);
            throw error;
        }
    }

    function prepareStagedCover(staged, parse, validate) {
        try {
            validate();
            return stageCover({ parse, stagingDir: staged.stagingDir });
        } catch (error) {
            vaultFs.removeQuietly(staged.stagingDir);
            throw error;
        }
    }

    function cleanRejectedStaging(error, stagingDir) {
        // 队列中的 revision、版本与写入闸门错误发生于提交之前。
        const rejectedBeforeCommit = [
            VAULT_ERROR_CODES.REVISION_CONFLICT, VAULT_ERROR_CODES.SLOT_CONFLICT, VAULT_ERROR_CODES.RECORD_NOT_FOUND,
            VAULT_ERROR_CODES.VERSION_MISMATCH, VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, VAULT_ERROR_CODES.VAULT_FAULT,
            VAULT_ERROR_CODES.HALTED_WRITES, VAULT_ERROR_CODES.POINTER_CHANGED_EXTERNALLY,
        ].includes(error?.code);
        if (error?.notCommitted || rejectedBeforeCommit) vaultFs.removeQuietly(stagingDir);
        throw error;
    }

    /**
     * 发起一次导入。
     * @param {{sourceToken: string, intent: string, expectedSourceSha256?: string, parse?: {title?: string, author?: string, format?: string, chapters?: Array<Object>, readerFile?: Uint8Array, sourceSha256?: string}}} request 导入请求。`expectedSourceSha256` 仅供 Main 桥接探测使用。
     * @returns {Promise<Object>} 导入结果。
     * @throws {Error} 源不可用、哈希失败、解析结果非法或提交失败时抛稳定码错误。
     */
    async function startImport({ sourceToken, intent, expectedSourceSha256, parse, parseError }) {
        if (!IMPORT_INTENTS.includes(intent)) {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, `未登记的导入意图：${String(intent)}`, { intent });
        }
        const source = sourceRegistry.resolve(sourceToken);
        if (!source) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_NOT_FOUND, '书源令牌无效或已失效。', { sourceToken });
        }

        const binding = captureBinding();
        const newSourceSha256 = await hashSource(source);
        assertBinding(binding);
        const manifest = store.readManifest();
        if (!manifest) {
            throw createVaultError(VAULT_ERROR_CODES.VAULT_NOT_INITIALIZED, '金库尚未初始化，无法导入。');
        }
        assertSourceDigest(expectedSourceSha256, newSourceSha256);
        const readerCopy = digestReaderCopy(parse);
        assertSourceDigest(parse?.sourceSha256, newSourceSha256);
        // 命中按「活动版本 = 摘要 + 格式」判定：同字节不同格式是独立记录，不拿 SHA 单独当版本。
        // 扩展名无法确认格式时不猜版本：交给解析结果在下一步按「摘要 + 格式」精确命中。
        const sourceFormat = formatHintOf(source.fileName);
        const hit = sourceFormat === null
            ? null
            : manifest.books.find((book) => book.source.sha256 === newSourceSha256 && book.format === sourceFormat);

        if (hit) {
            await assertCopyAvailable(hit.source);
            assertBinding(binding);
            const current = readCurrentTarget(hit.recordId, hit.versionId);
            return {
                result: 'already-exists',
                recordId: hit.recordId,
                versionId: hit.versionId,
                status: current.status,
                revision: store.currentRevision(),
            };
        }

        if (parseError) {
            // 解析失败退出：不记进度、不写金库；源摘要保留给重试时对齐，避免拿半截解析结果建记录。
            throw createVaultError(VAULT_ERROR_CODES.PARSE_FAILED, '解析源文件失败，未导入、未记录进度。', {
                reason: String(parseError?.message || parseError),
                newSourceSha256,
            });
        }

        if (!parse) {
            return {
                result: 'needs-parse',
                newSourceSha256,
                fileName: source.fileName,
                bytes: source.bytes,
            };
        }
        if (!SUPPORTED_FORMATS.includes(parse.format)) {
            throw createVaultError(VAULT_ERROR_CODES.PARSE_FAILED, '解析结果未给出受支持的格式。', { format: parse.format });
        }
        const format = parse.format;
        const title = typeof parse.title === 'string' && parse.title.trim() ? parse.title.trim() : stripExtension(source.fileName);
        const author = typeof parse.author === 'string' ? parse.author : '';
        const bookId = generateBookId(title, parse.chapters);
        const conflictSlot = createConflictSlot({ title: parse.title, format, fallbackFileName: source.fileName });

        const versionHit = manifest.books.find((book) => book.versionId === createVersionId({ sourceSha256: newSourceSha256, format }));
        if (versionHit) {
            await assertCopyAvailable(versionHit.source);
            assertBinding(binding);
            const current = readCurrentTarget(versionHit.recordId, versionHit.versionId);
            return {
                result: 'already-exists',
                recordId: versionHit.recordId,
                versionId: versionHit.versionId,
                status: current.status,
                revision: store.currentRevision(),
            };
        }

        const conflict = manifest.books.find((book) => book.conflictSlot === conflictSlot);
        if (conflict) {
            await assertCopyAvailable(conflict.source);
            assertBinding(binding);
            readCurrentTarget(conflict.recordId, conflict.versionId);
            const confirmationId = createConfirmationId();
            confirmations.set(confirmationId, {
                confirmationId,
                sourceToken,
                intent,
                parse: { title: parse.title, author, format, chapters: parse.chapters, cover: parse.cover },
                readerCopy,
                targetRecordId: conflict.recordId,
                targetVersionId: conflict.versionId,
                targetTitle: conflict.title,
                newSourceSha256,
                binding,
                createdAt: now(),
            });
            return {
                result: 'conflict',
                confirmationId,
                targetRecordId: conflict.recordId,
                targetVersionId: conflict.versionId,
                targetTitle: conflict.title,
                newSourceSha256,
                revision: store.currentRevision(),
            };
        }

        const operationId = createOperationId();
        const versionId = createVersionId({ sourceSha256: newSourceSha256, format });
        const validate = () => {
            assertBinding(binding);
            if (store.readManifest()?.books.some(book => book.conflictSlot === conflictSlot || book.versionId === versionId)) {
                throw createVaultError(VAULT_ERROR_CODES.SLOT_CONFLICT, '导入期间目标版本或冲突槽已被占用，请重新核对。');
            }
        };
        const staged = await stageSource({ operationId, source, format, expectedSha256: newSourceSha256 });
        const cover = prepareStagedCover(staged, parse, validate);
        const record = buildRecord({
            bookId,
            recordId: createRecordId({ bookId, format, initialSourceSha256: newSourceSha256 }),
            title,
            author,
            format,
            conflictSlot,
            sourceSha256: staged.sha256,
            sourceBytes: staged.bytes,
            status: statusForIntent(intent),
            createdAt: now(),
            chapters: parse.chapters,
            readerCopy,
            coverObject: cover ? { sha256: cover.sha256, bytes: cover.bytes, mimeType: cover.mimeType } : undefined,
        });
        const committed = await store.runCommand({
            type: COMMAND_TYPES.IMPORT_RECORD,
            operationId,
            expectedRevision: store.currentRevision(),
            payload: { record },
            preStagedSources: [{ stagedPath: staged.stagedPath, sha256: staged.sha256, bytes: staged.bytes, format }],
            preStagedCovers: cover ? [{ stagedPath: cover.stagedPath, sha256: cover.sha256, bytes: cover.bytes }] : [],
            stagingDir: staged.stagingDir,
        }).catch(error => cleanRejectedStaging(error, staged.stagingDir));
        return {
            result: 'imported',
            recordId: record.recordId,
            versionId: record.versionId,
            status: record.status,
            revision: committed.revision,
            manifestSha256: committed.manifestSha256,
        };
    }

    /**
     * 处理同名同格式的覆盖/取消确认。
     * @param {{confirmationId: string, decision: string, expectedTargetVersionId: string, expectedNewSourceSha256: string}} request 确认请求。
     * @returns {Promise<Object>} 处理结果。
     * @throws {Error} 确认未知、陈旧、源已变化、旧副本不可用或提交失败时抛稳定码错误。
     */
    async function confirmOverwrite({ confirmationId, decision, expectedTargetVersionId, expectedNewSourceSha256 }) {
        const confirmation = confirmations.get(confirmationId);
        if (!confirmation) {
            throw createVaultError(VAULT_ERROR_CODES.CONFIRMATION_UNKNOWN, '覆盖确认不存在或已失效，需重新核对。', { confirmationId });
        }
        if (decision !== 'cancel' && decision !== 'confirm') {
            throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '未登记的确认决定：' + String(decision), { decision });
        }
        confirmations.delete(confirmationId);

        if (decision === 'cancel') {
            return {
                result: 'cancelled',
                recordId: confirmation.targetRecordId,
                versionId: confirmation.targetVersionId,
                revision: store.currentRevision(),
            };
        }
        if (expectedTargetVersionId !== confirmation.targetVersionId
            || expectedNewSourceSha256 !== confirmation.newSourceSha256) {
            throw createVaultError(VAULT_ERROR_CODES.CONFIRMATION_STALE, '确认绑定的目标版本或新摘要与核对时不一致，需重新核对。', {
                confirmationId,
                expectedTargetVersionId: confirmation.targetVersionId,
                expectedNewSourceSha256: confirmation.newSourceSha256,
            });
        }

        const source = sourceRegistry.resolve(confirmation.sourceToken);
        if (!source) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_NOT_FOUND, '书源令牌已失效，需重新选择。', { sourceToken: confirmation.sourceToken });
        }

        const validate = () => {
            assertBinding(confirmation.binding);
            return readCurrentTarget(confirmation.targetRecordId, confirmation.targetVersionId);
        };
        const target = validate();
        await assertCopyAvailable(target.source);

        const currentSha256 = await hashSource(source);
        validate();
        if (currentSha256 !== confirmation.newSourceSha256) {
            throw createVaultError(VAULT_ERROR_CODES.SOURCE_CHANGED, '源文件在确认期间发生变化，拒绝覆盖。', {
                expected: confirmation.newSourceSha256,
                actual: currentSha256,
            });
        }

        const parse = confirmation.parse;
        const format = parse.format;
        const title = typeof parse.title === 'string' && parse.title.trim() ? parse.title.trim() : stripExtension(source.fileName);
        const operationId = createOperationId();
        const staged = await stageSource({
            operationId, source, format, expectedSha256: confirmation.newSourceSha256,
        });
        const cover = prepareStagedCover(staged, parse, validate);
        const archivedLogs = store.readLogEntries({
            recordId: target.recordId,
            versionId: target.versionId,
        });
        const nextRecord = buildRecord({
            bookId: generateBookId(title, parse.chapters),
            recordId: target.recordId,
            title,
            author: typeof parse.author === 'string' ? parse.author : '',
            format,
            conflictSlot: createConflictSlot({ title: parse.title, format, fallbackFileName: source.fileName }),
            sourceSha256: staged.sha256,
            sourceBytes: staged.bytes,
            status: statusForIntent(confirmation.intent),
            createdAt: target.createdAt,
            chapters: parse.chapters,
            readerCopy: confirmation.readerCopy,
            coverObject: cover ? { sha256: cover.sha256, bytes: cover.bytes, mimeType: cover.mimeType } : undefined,
        });

        const committed = await store.runCommand({
            type: COMMAND_TYPES.REPLACE_VERSION,
            operationId,
            expectedRevision: store.currentRevision(),
            payload: {
                recordId: target.recordId,
                expectedVersionId: confirmation.targetVersionId,
                newRecord: nextRecord,
                archivedLogs,
            },
            preStagedSources: [{ stagedPath: staged.stagedPath, sha256: staged.sha256, bytes: staged.bytes, format }],
            preStagedCovers: cover ? [{ stagedPath: cover.stagedPath, sha256: cover.sha256, bytes: cover.bytes }] : [],
            stagingDir: staged.stagingDir,
        }).catch(error => cleanRejectedStaging(error, staged.stagingDir));

        return {
            result: 'replaced',
            recordId: nextRecord.recordId,
            versionId: nextRecord.versionId,
            archivedVersionId: confirmation.targetVersionId,
            status: nextRecord.status,
            revision: committed.revision,
            manifestSha256: committed.manifestSha256,
        };
    }

    /**
     * 登记引擎打开结果：只有真的打开成功才把记录推进到 `active`；失败时保留 `imported` 并回 `OPEN_FAILED`，
     * 带上已提交的 revision，调用方不得把导入成功说成阅读失败或反过来说成打开成功。
     * @param {{recordId: string, versionId: string, opened: boolean, operationId?: string}} report 打开结果。
     * @returns {Promise<{result: 'opened'|'open-failed', recordId: string, versionId: string, revision: number, status: string}>} 结果。
     * @throws {Error} 记录或版本不一致时抛稳定码错误。
     */
    async function reportOpenOutcome({ recordId, versionId, opened, operationId }) {
        const record = store.readRecord(recordId);
        if (record.versionId !== versionId) {
            throw createVaultError(VAULT_ERROR_CODES.VERSION_MISMATCH, '打开结果绑定的版本与记录当前版本不一致。', {
                recordId,
                expected: record.versionId,
                actual: versionId,
            });
        }
        if (!opened) {
            // 导入已提交、引擎打开失败：这不是双失败，也不需要回滚金库；记录停在 imported 供同版重试。
            return {
                result: 'open-failed',
                code: VAULT_ERROR_CODES.OPEN_FAILED,
                recordId,
                versionId,
                status: record.status,
                revision: store.currentRevision(),
            };
        }
        if (record.status === 'active') {
            return { result: 'opened', recordId, versionId, status: record.status, revision: store.currentRevision() };
        }
        const committed = await store.runCommand({
            type: COMMAND_TYPES.CONFIRM_OPEN,
            operationId: operationId || createOperationId(),
            expectedRevision: store.currentRevision(),
            payload: { recordId, versionId },
        });
        return {
            result: 'opened',
            recordId,
            versionId,
            status: 'active',
            revision: committed.revision,
            manifestSha256: committed.manifestSha256,
        };
    }

    /**
     * @returns {number} 尚未处理的确认数。
     */
    function pendingConfirmations() {
        return confirmations.size;
    }

    /**
     * 作废全部待处理覆盖确认（恢复切换后旧会话必须失效）；后续确认请求按 `confirmation-unknown` 拒绝。
     * @returns {number} 被作废的确认数。
     */
    function invalidatePending() {
        const discarded = confirmations.size;
        confirmations.clear();
        restoreGeneration += 1;
        return discarded;
    }

    return Object.freeze({ startImport, confirmOverwrite, reportOpenOutcome, pendingConfirmations, invalidatePending });
}

module.exports = {
    IMPORT_INTENTS,
    COVER_MIME_TYPES,
    MAX_COVER_BYTES,
    createOperationId,
    createConfirmationId,
    createImportFlow,
};
