/**
 * @module desktop/main/notes/note-anchor
 * @description 锚点一致性校验：保证 EPUB CFI 与 PDF 页码/偏移在落盘与导出映射里是同一套结构。
 *
 * 输入：`validateStoredAnchor()` 接收已落盘笔记的 `anchor`。
 * 输出：`{ ok: true, value }` 或 `{ ok: false, reason }`；导出排序键的唯一口径在 `note-model.anchorSortKey()`。
 * 落盘与导出读同一份 `anchor` 结构，本模块只负责「写入前结构是否合法」，避免两处各写一套排序规则。
 * 副作用：无；不读写磁盘、不解析真实文档、不触发引擎加载。
 * 边界：本模块只做结构判定（EPUB 必须带合法 CFI 或章节序，PDF 必须带页码），不校验 CFI 在真实书里的可达性；
 * 真机标注行为属 NOT-RUN，由真机轮验证。
 */

'use strict';

const { normalizeAnchor } = require('./note-model.cjs');

/** EPUB CFI 的最外层形态；不在此处展开语法，避免与 foliate 内部实现耦合。 */
const EPUB_CFI_PATTERN = /^epubcfi\(.+\)$/;

/**
 * 校验已落盘锚点。
 * @param {unknown} anchor 笔记锚点。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 结果。
 */
function validateStoredAnchor(anchor) {
    const normalized = normalizeAnchor(anchor);
    if (!normalized.ok) return normalized;
    const value = normalized.value;
    if (value.engine === 'epub') {
        const hasCfi = typeof value.cfi === 'string' && EPUB_CFI_PATTERN.test(value.cfi);
        const hasChapter = Number.isSafeInteger(value.chapterIndex);
        if (!hasCfi && !hasChapter) return { ok: false, reason: 'anchor-epub-needs-cfi-or-chapter' };
    }
    return { ok: true, value };
}

module.exports = {
    EPUB_CFI_PATTERN,
    validateStoredAnchor,
};
