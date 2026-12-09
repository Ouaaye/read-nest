/**
 * @module desktop/main/export/export-naming
 * @description 单书导出文件名清洗：对齐旧脚本 `norm_book` 的语义，但把「不合规就停下问用户」做成可判定的结果对象。
 *
 * 输入：原始书名与导出目录。
 * 输出：`{ ok: true, fileName, bookName, notes }` 或 `{ ok: false, reason, bookName, problems }`。
 * 副作用：无；本模块只做字符串判定，不读写磁盘、不探测路径是否存在。
 * 边界：
 *  - 只清首尾书括号《》【】[]，半角逗号改顿号；其余文字一字不改，绝不自动伪造短名。
 *  - `_` 是「书名」与「资产类型」的分隔符，出现即拒绝；Windows 保留字符、设备名、
 *    尾随点与尾随空格、控制字符、空名一律拒绝，并要求调用方让用户给合规短名。
 *  - 不覆盖已在磁盘上的同名文件判定归导出流程，这里只产出文件名。
 */

'use strict';

/** 导出资产后缀；与旧脚本 `ASSET_SUFFIX` 逐字一致。 */
const EXPORT_ASSET_SUFFIX = '_原始划线笔记.md';

/** Windows 保留字符；`_` 单独列出，因为它是本产品自己的分隔符。 */
const FORBIDDEN_CHARACTERS = Object.freeze(['/', '\\', ':', '*', '?', '"', '<', '>', '|', '_']);

/** Windows 设备名（大小写不敏感，带扩展名同样拒绝）。 */
const RESERVED_DEVICE_NAMES = Object.freeze([
    'CON', 'PRN', 'AUX', 'NUL',
    'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
    'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

/** 完整文件名（含目录）上限；NTFS 单段 255，留出后缀余量。 */
const MAX_BOOK_NAME_LENGTH = 120;

/** 控制字符（含 NUL）。 */
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * 清除首尾书括号；只认《》【】与半角方括号，且只剥一层。
 * @param {string} raw 原始书名。
 * @returns {{name: string, stripped: boolean}} 结果与是否发生剥离。
 */
function stripBookBrackets(raw) {
    let name = raw;
    let stripped = false;
    if (/^[《【\[]/.test(name)) {
        name = name.slice(1);
        stripped = true;
    }
    if (/[》】\]]$/.test(name)) {
        name = name.slice(0, -1);
        stripped = true;
    }
    return { name, stripped };
}

/**
 * 规范化书名（不做合规判定）。
 * @param {unknown} raw 原始书名。
 * @returns {{bookName: string, notes: string[]}} 结果。
 */
function normalizeBookName(raw) {
    // 不用 trim 抢先「修好」首尾空格：尾随点/空格是必须让用户给短名的不合规名，不能被清洗悄悄吞掉。
    const source = typeof raw === 'string' ? raw : '';
    const notes = [];
    const leadingTrimmed = source.replace(/^\s+/, '');
    if (leadingTrimmed !== source) notes.push('去首部空白');
    const { name: stripped, stripped: didStrip } = stripBookBrackets(leadingTrimmed);
    if (didStrip) notes.push('去书名号');
    let name = stripped;
    if (name.includes(',')) {
        name = name.replace(/,/g, '、');
        notes.push('半角逗号→顿号');
    }
    return { bookName: name, notes };
}

/**
 * 判定一个书名是否可安全用作文件名主体。
 * 去重口径：同一处不合规只报一个问题码，更具体的问题优先——命中 `trailing-dot-or-space` 时不再报
 * `surrounding-space`，避免尾随空格一次给出两条问题码。
 * @param {string} name 已规范化的书名。
 * @returns {string[]} 问题码列表；空数组表示合规。
 */
function inspectBookName(name) {
    const problems = [];
    if (!name) {
        problems.push('empty-name');
        return problems;
    }
    if (name === '.' || name === '..') problems.push('relative-name');
    if (CONTROL_CHARACTER_PATTERN.test(name)) problems.push('control-character');
    for (const character of FORBIDDEN_CHARACTERS) {
        if (name.includes(character)) {
            problems.push(character === '_' ? 'underscore-separator' : `forbidden-character:${character}`);
        }
    }
    if (/[. ]$/.test(name)) problems.push('trailing-dot-or-space');
    else if (name !== name.trim()) problems.push('surrounding-space');
    const base = name.split('.')[0].toUpperCase();
    if (RESERVED_DEVICE_NAMES.includes(base)) problems.push('reserved-device-name');
    if (name.length > MAX_BOOK_NAME_LENGTH) problems.push('name-too-long');
    return problems;
}

/**
 * 生成导出文件名。
 * @param {unknown} rawTitle 原始书名。
 * @returns {{ok: true, fileName: string, bookName: string, notes: string[]}
 *   |{ok: false, reason: 'invalid-book-name'|'missing-title', bookName: string, problems: string[], notes: string[]}} 结果。
 */
function buildExportFileName(rawTitle) {
    if (typeof rawTitle !== 'string' || !rawTitle.trim()) {
        return { ok: false, reason: 'missing-title', bookName: '', problems: ['missing-title'], notes: [] };
    }
    const { bookName, notes } = normalizeBookName(rawTitle);
    const problems = inspectBookName(bookName);
    if (problems.length > 0) {
        return { ok: false, reason: 'invalid-book-name', bookName, problems, notes };
    }
    return { ok: true, fileName: `${bookName}${EXPORT_ASSET_SUFFIX}`, bookName, notes };
}

/**
 * 把用户的「合规短名」也按同一规则校验，供「另存为」复用。
 * @param {unknown} rawTitle 用户提供的短名。
 * @param {{allowRename?: boolean}} [options] 是否允许再清洗一次。
 * @returns {{ok: true, fileName: string, bookName: string, notes: string[]}
 *   |{ok: false, reason: string, bookName: string, problems: string[], notes: string[]}} 结果。
 */
function buildShortName(rawTitle, { allowRename = true } = {}) {
    if (!allowRename) {
        const name = typeof rawTitle === 'string' ? rawTitle : '';
        const problems = inspectBookName(name);
        if (problems.length > 0) return { ok: false, reason: 'invalid-book-name', bookName: name, problems, notes: [] };
        return { ok: true, fileName: `${name}${EXPORT_ASSET_SUFFIX}`, bookName: name, notes: [] };
    }
    return buildExportFileName(rawTitle);
}

module.exports = {
    EXPORT_ASSET_SUFFIX,
    FORBIDDEN_CHARACTERS,
    RESERVED_DEVICE_NAMES,
    MAX_BOOK_NAME_LENGTH,
    normalizeBookName,
    inspectBookName,
    buildExportFileName,
    buildShortName,
};
