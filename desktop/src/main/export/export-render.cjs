/**
 * @module desktop/main/export/export-render
 * @description 单书导出的 Markdown 渲染：把统一容器条目渲染成技术方案 §6 的黄金格式（UTF-8 + LF）。
 *
 * 输入：`renderBookMarkdown({ title, notes, exportedAt })`。
 * 输出：`{ ok: true, text, counts }` 或 `{ ok: false, reason }`（无可导出内容时不生成空文件）。
 * 副作用：无；纯函数，不读写磁盘、不取系统时间（时间由调用方传入）。
 * 边界：
 *  - 章节未知一律输出「定位未知」；纯划线没有时间就不输出时间行；批注没有日期就只写「**发表想法**」。
 *  - 缺引文不输出空「原文：」行；删除标记的笔记直接过滤，不写墓碑。
 *  - 排序由 `note-model.sortNotes()` 提供：TOC 次序（无序号章节按首次出现）→ 章内锚点 → 稳定 ID。
 *  - 原文与想法里的 Markdown 结构字符在行首转义，防止原文伪造章节、列表、引用或围栏。
 *  - 落款固定为「来源：ReadNest 导出于 YYYY-MM-DD」，可被阅读伙伴忽略，不声称已清洗。
 */

'use strict';

const {
    UNKNOWN_CHAPTER_LABEL,
    isUsableNote,
    chapterLabel,
    chapterKey,
    sortNotes,
    formatLocalDate,
} = require('../notes/note-model.cjs');

/** 落款前缀；与阅读伙伴忽略规则对齐。 */
const SOURCE_FOOTER_PREFIX = '来源：ReadNest 导出于 ';

/** 行首可能开启块级结构的标记：标题、引用、列表、分隔线、围栏、表格分隔。 */
const BLOCK_MARKER_PATTERN = /^(\s{0,3})(#{1,6}\s|>|\+ |- |\* |\d+[.)]\s|```|~~~|={3,}\s*$|-{3,}\s*$)/;

/**
 * 转义可能伪造块级结构的行首；正文中间的字符一律不动。
 * @param {string} line 单行文本。
 * @returns {string} 需要时带反斜杠的行。
 */
function escapeBlockMarker(line) {
    const match = BLOCK_MARKER_PATTERN.exec(line);
    if (!match) return line;
    const indent = match[1];
    // 只转义结构标记本身，不碰后面的正文；`- ` 与 `* ` 只加一个反斜杠。
    return `${indent}\\${line.slice(indent.length)}`;
}

/**
 * 逐行转义段落，保留段内换行。
 * @param {string} paragraph 段落文本。
 * @returns {string[]} 转义后的行。
 */
function escapeParagraph(paragraph) {
    return paragraph.split('\n').map((line) => escapeBlockMarker(line));
}

/**
 * `emit(par, first, cont)`：首行用 `first` 前缀，后续行用 `cont` 前缀，与旧脚本同形。
 * @param {string} paragraph 段落。
 * @param {string} first 首行前缀。
 * @param {string} cont 续行前缀。
 * @returns {string[]} 渲染行。
 */
function emit(paragraph, first, cont) {
    const lines = escapeParagraph(paragraph);
    const out = [`${first}${lines[0]}`];
    for (const line of lines.slice(1)) out.push(`${cont}${line}`);
    return out;
}

/**
 * 渲染一条纯划线。
 * @param {Object} note 笔记。
 * @param {string[]} out 输出行累加器。
 * @returns {void}
 */
function renderHighlight(note, out) {
    const { quote, stamp } = note.entry;
    if (quote.length === 0) return;
    out.push(...emit(quote[0], '- ', '  '));
    for (const paragraph of quote.slice(1)) {
        out.push('');
        out.push(...emit(paragraph, '  ', '  '));
    }
    if (stamp) out.push('', `  ${stamp}`);
}

/**
 * 渲染一条批注（想法 + 可选原文 + 可选时间）。
 * @param {Object} note 笔记。
 * @param {string[]} out 输出行累加器。
 * @returns {void}
 */
function renderThought(note, out) {
    const { quote, thought, stamp, date } = note.entry;
    out.push(date ? `- **${date} 发表想法**` : '- **发表想法**');
    for (const paragraph of thought) {
        out.push('');
        out.push(...emit(paragraph, '  ', '  '));
    }
    if (quote.length > 0) {
        out.push('');
        out.push(...emit(quote[0], '  > 原文：', '  > '));
        for (const paragraph of quote.slice(1)) {
            out.push('');
            out.push(...emit(paragraph, '  > ', '  > '));
        }
    }
    if (stamp) out.push('', `  ${stamp}`);
}

/**
 * 渲染整本书。
 * @param {{title: string, notes: Object[], exportedAt?: Date}} input 书名、笔记与导出时刻。
 * @returns {{ok: true, text: string, counts: {notes: number, thoughts: number, chapters: number}}
 *   |{ok: false, reason: 'no-exportable-notes'|'invalid-title'}} 渲染结果。
 */
function renderBookMarkdown({ title, notes, exportedAt = new Date() }) {
    if (typeof title !== 'string' || !title.trim()) return { ok: false, reason: 'invalid-title' };
    const usable = sortNotes((Array.isArray(notes) ? notes : []).filter((note) => isUsableNote(note)));
    if (usable.length === 0) return { ok: false, reason: 'no-exportable-notes' };

    const out = [];
    let currentKey = null;
    let currentLabel = '';
    const chapters = new Set();

    for (const note of usable) {
        const key = chapterKey(note);
        const label = chapterLabel(note) || UNKNOWN_CHAPTER_LABEL;
        if (key !== currentKey || label !== currentLabel) {
            if (out.length > 0) out.push('');
            out.push(`## ${label}`);
            currentKey = key;
            currentLabel = label;
            chapters.add(key);
        }
        out.push('');
        if (note.entry.annotated) renderThought(note, out);
        else renderHighlight(note, out);
    }

    out.push('', `${SOURCE_FOOTER_PREFIX}${formatLocalDate(exportedAt)}`);
    return {
        ok: true,
        text: `${out.join('\n')}\n`,
        counts: {
            notes: usable.length,
            thoughts: usable.filter((note) => note.entry.thought.length > 0).length,
            chapters: chapters.size,
        },
    };
}

module.exports = {
    SOURCE_FOOTER_PREFIX,
    BLOCK_MARKER_PATTERN,
    escapeBlockMarker,
    escapeParagraph,
    renderBookMarkdown,
};
