/**
 * @module desktop/main/identity/book-identity
 * @description 桌面侧身份三层：`bookId`（内容特征）、`recordId`（记录键）、版本（当前 `sourceSha256 + format`）与冲突槽。
 *
 * 输入：解析出的书名、章节数组、格式名与原书 SHA-256。
 * 输出：`bk_st_*` 书标识、`recordId`、版本 ID、冲突槽字符串，以及版本 ID 的反解析。
 * 副作用：无；本模块不触碰磁盘、不生成随机或时间戳主键。
 * 边界：`generateBookId()` 与 `js/storage/fingerprint.js` 的异步路径算法一致（同一份种子 + SHA-256 前 8 字节），
 * 桌面固定走 SHA 路径、**禁用 FNV 降级**，因此桌面 `bookId` 恒为 `bk_st_` + 16 位十六进制；
 * 冲突槽只做 NFKC、空白折叠与大小写归一，不剥标点、不拿书名当身份；两处算法等价性尚未交叉验证（NOT-RUN）。
 */

'use strict';

const { createHash } = require('node:crypto');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const { assertFormat, assertSha256Hex } = require('../vault/vault-paths.cjs');

/** 与网页侧一致的书标识前缀。 */
const FINGERPRINT_PREFIX = 'bk_st_';

/** 正文样本取清洗后前 200 个 Unicode 码点。 */
const SAMPLE_CODE_POINT_LIMIT = 200;

/** 保留 SHA-256 前 8 字节，即 16 位十六进制。 */
const SHA256_PREFIX_BYTES = 8;

const WHITESPACE_PATTERN =
    /[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;
const INVISIBLE_PATTERN =
    /[\u00ad\u034f\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

const BOOK_ID_PATTERN = /^bk_st_[0-9a-f]{16}$/;

/**
 * @param {string} value 待规范化字符串。
 * @returns {string} 连续空白折叠为一个 ASCII 空格并去除首尾空格的结果。
 */
function normalizeWhitespace(value) {
    return value.replace(WHITESPACE_PATTERN, ' ').replace(/^ +| +$/g, '');
}

/**
 * @param {string|null|undefined} title 原始书名。
 * @returns {string} 小写书名；缺失或清洗为空时返回 `untitled`。
 */
function normalizeTitle(title) {
    if (typeof title !== 'string') return 'untitled';
    const compactTitle = normalizeWhitespace(title);
    const withoutExtension = compactTitle.replace(/\.(?:txt|epub|pdf|mobi|azw3|fb2)$/i, '');
    return normalizeWhitespace(withoutExtension).toLowerCase() || 'untitled';
}

/**
 * @param {string} content 原始正文。
 * @returns {string} 去除不可见字符与控制字符、折叠空白后的正文。
 */
function cleanContent(content) {
    return normalizeWhitespace(
        content
            .replace(INVISIBLE_PATTERN, '')
            .replace(WHITESPACE_PATTERN, ' ')
            .replace(CONTROL_PATTERN, ''),
    );
}

/**
 * @param {Array<Object>} chapters 章节数组。
 * @returns {string} 第一段清洗后非空正文的前 200 个码点；无正文返回空串。
 */
function extractSample(chapters) {
    for (const chapter of chapters) {
        if (chapter === null || typeof chapter !== 'object' || typeof chapter.content !== 'string') continue;
        const cleaned = cleanContent(chapter.content);
        if (!cleaned) continue;
        let sample = '';
        let count = 0;
        for (const character of cleaned) {
            sample += character;
            count += 1;
            if (count === SAMPLE_CODE_POINT_LIMIT) break;
        }
        return sample;
    }
    return '';
}

/**
 * @param {string|null|undefined} title 原始书名。
 * @param {Array<Object>|null|undefined} chapters 原始章节列表。
 * @returns {string} `书名___章节数___正文样本` 种子。
 */
function createSeed(title, chapters) {
    const validChapters = Array.isArray(chapters) ? chapters : [];
    return `${normalizeTitle(title)}___${validChapters.length}___${extractSample(validChapters)}`;
}

/**
 * 生成 `bookId`；固定 SHA-256 路径，不提供降级分支。
 * @param {string|null|undefined} title 解析出的书名。
 * @param {Array<Object>|null|undefined} chapters 解析出的章节数组。
 * @returns {string} `bk_st_` + 16 位十六进制。
 */
function generateBookId(title, chapters) {
    const digest = createHash('sha256').update(Buffer.from(createSeed(title, chapters), 'utf8')).digest();
    return FINGERPRINT_PREFIX + digest.subarray(0, SHA256_PREFIX_BYTES).toString('hex');
}

/**
 * @param {unknown} value 待校验书标识。
 * @returns {boolean} 是否为固定 SHA 路径产生的 `bk_st_` 标识。
 */
function isBookId(value) {
    return typeof value === 'string' && BOOK_ID_PATTERN.test(value);
}

/**
 * 生成确定性记录键；覆盖换版时保持不变。
 * @param {{bookId: string, format: string, initialSourceSha256: string}} options 初次导入时的身份要素。
 * @returns {string} `bookId:format:初次原书SHA256`。
 * @throws {Error} 要素非法时抛 `invalid-argument`。
 */
function createRecordId({ bookId, format, initialSourceSha256 }) {
    if (!isBookId(bookId)) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, 'bookId 必须是固定 SHA 路径产生的 bk_st_ 标识。', { bookId });
    }
    return `${bookId}:${assertFormat(format)}:${assertSha256Hex(initialSourceSha256, 'initialSourceSha256')}`;
}

/**
 * @param {{sourceSha256: string, format: string}} options 当前版本要素。
 * @returns {string} `sourceSha256:format`。
 */
function createVersionId({ sourceSha256, format }) {
    return `${assertSha256Hex(sourceSha256, 'sourceSha256')}:${assertFormat(format)}`;
}

/**
 * @param {unknown} versionId 待反解析的版本 ID。
 * @returns {{sourceSha256: string, format: string}} 版本要素。
 * @throws {Error} 形态非法时抛 `invalid-argument`。
 */
function parseVersionId(versionId) {
    if (typeof versionId !== 'string') {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '版本 ID 必须是字符串。', { versionId });
    }
    const separator = versionId.lastIndexOf(':');
    if (separator <= 0) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '版本 ID 形态非法。', { versionId });
    }
    const sourceSha256 = versionId.slice(0, separator);
    const format = versionId.slice(separator + 1);
    return { sourceSha256: assertSha256Hex(sourceSha256, 'sourceSha256'), format: assertFormat(format) };
}

/**
 * @param {string} fileName 文件名。
 * @returns {string} 去掉最后一个扩展名的文件名。
 */
function stripExtension(fileName) {
    const dot = fileName.lastIndexOf('.');
    return dot > 0 ? fileName.slice(0, dot) : fileName;
}

/**
 * 计算冲突槽：解析出的书名（缺失才用无扩展名文件名）NFKC、折叠空白、大小写归一后加格式。
 * @param {{title?: string|null, format: string, fallbackFileName?: string|null}} options 槽要素。
 * @returns {string} `归一书名|格式`。
 * @throws {Error} 格式非法或书名与文件名都缺失时抛 `invalid-argument`。
 */
function createConflictSlot({ title, format, fallbackFileName }) {
    const candidate = typeof title === 'string' && title.trim() ? title : fallbackFileName;
    if (typeof candidate !== 'string' || !candidate.trim()) {
        throw createVaultError(VAULT_ERROR_CODES.INVALID_ARGUMENT, '冲突槽需要解析出的书名或文件名。', { title, fallbackFileName });
    }
    const resolved = typeof title === 'string' && title.trim() ? candidate : stripExtension(candidate);
    const normalized = normalizeWhitespace(resolved.normalize('NFKC')).toLowerCase();
    return `${normalized}|${assertFormat(format)}`;
}

module.exports = {
    FINGERPRINT_PREFIX,
    SAMPLE_CODE_POINT_LIMIT,
    SHA256_PREFIX_BYTES,
    normalizeTitle,
    cleanContent,
    extractSample,
    createSeed,
    generateBookId,
    isBookId,
    createRecordId,
    createVersionId,
    parseVersionId,
    stripExtension,
    createConflictSlot,
};
