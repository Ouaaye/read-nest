/**
 * @module desktop/renderer/vault-bookshelf
 * @description 桌面普通导入与书架投影。待导入源字节只在解析所需的内存范围内保留。
 */

import { resolveTocChapterTitle } from '../../../js/core/foliate-adapter.js';
import { sha256BookBlob } from '../../../js/core/file-importer.js';

const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/** 内嵌封面允许过桥的图片类型；与 Main 侧白名单一致。 */
const COVER_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

/** 单个封面字节上限；超限明确拒绝导入，不截断伪装成可用封面。 */
const MAX_COVER_BYTES = 8 * 1024 * 1024;

/** 限制并行封面 IPC 数，避免滚动或打开文件夹时挤占首屏渲染。 */
const MAX_CONCURRENT_COVER_READS = 4;
const coverCaches = new WeakMap();
const coverQueue = [];
const observedCovers = new WeakMap();
let activeCoverReads = 0;
let coverObserver;

/**
 * 把解析器产出的 DataURL 封面解码为可结构化克隆的字节载荷。
 * 不支持的图片类型（如 avif）按无封面导入；超过上限则明确报错终止导入。
 * @param {string|undefined} coverImage 解析结果封面 DataURL。
 * @returns {{mimeType: string, bytes: Uint8Array}|undefined} 过桥载荷。
 * @throws {Error} 封面字节超过上限时抛可展示错误，不截断。
 */
export function decodeCoverPayload(coverImage) {
    if (typeof coverImage !== 'string' || !coverImage.startsWith('data:')) return undefined;
    const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(coverImage);
    if (!match) return undefined;
    const mimeType = match[1].trim().toLowerCase();
    if (!COVER_MIME_TYPES.includes(mimeType)) return undefined;
    let bytes;
    try {
        bytes = Uint8Array.from(atob(match[2]), character => character.charCodeAt(0));
    } catch {
        return undefined;
    }
    if (!bytes.length) return undefined;
    if (bytes.length > MAX_COVER_BYTES) {
        throw new Error(`内嵌封面超过 ${MAX_COVER_BYTES / 1024 / 1024} MB 上限，已拒绝导入；请压缩或移除封面后重试。`);
    }
    return { mimeType, bytes };
}

/**
 * 为桌面导入生成可过 IPC 的解析快照。EPUB 阅读副本绑定到实际参与解析的原书字节。
 * @param {Object} parsed 解析结果。
 * @param {Blob} sourceFile 参与本次解析的原书。
 * @param {Function} deepToRaw 递归脱 Proxy 快照。
 * @returns {Promise<Object>} 解析载荷，带可选的净化 EPUB 字节及原书摘要。
 */
export async function buildVaultParsePayload(parsed, sourceFile, deepToRaw) {
    const { title, author, format, chapters, coverImage, readerFile } = parsed;
    const payload = { title, author, format, chapters, cover: decodeCoverPayload(coverImage) };
    if (format === 'epub' && readerFile) {
        payload.sourceSha256 = await sha256BookBlob(sourceFile);
        payload.readerFile = new Uint8Array(await readerFile.arrayBuffer());
    }
    return deepToRaw(payload);
}

function unwrap(envelope) {
    if (envelope?.ok !== true) {
        throw new Error(envelope?.message || envelope?.code || '桌面金库未返回有效结果。');
    }
    return envelope.value;
}

/**
 * 按投影里的 coverObject 走窄读通道取封面字节；失败只降级为无封面，不影响书架加载。
 * @param {Object} vault 桌面金库桥。
 * @param {Object} book 书架投影条目。
 * @returns {Promise<string|null>} 可直接给 img.src 的 DataURL；无封面或读取失败返回 null。
 */
async function readCoverDataUrl(vault, book) {
    if (!book?.coverObject || typeof vault?.readCover !== 'function') return null;
    try {
        const cover = unwrap(await vault.readCover({ recordId: book.recordId, versionId: book.versionId }));
        if (typeof cover?.base64 !== 'string' || !cover.base64) return null;
        const mimeType = typeof cover.mimeType === 'string' && /^image\//.test(cover.mimeType)
            ? cover.mimeType
            : 'image/jpeg';
        return `data:${mimeType};base64,${cover.base64}`;
    } catch (error) {
        console.warn(`[vault-bookshelf] 封面读取失败，按无封面显示：${book.recordId} ${error?.message || error}`);
        return null;
    }
}

function drainCoverQueue() {
    while (activeCoverReads < MAX_CONCURRENT_COVER_READS && coverQueue.length) {
        activeCoverReads += 1;
        const { vault, book, complete } = coverQueue.shift();
        void readCoverDataUrl(vault, book).then(complete).finally(() => {
            activeCoverReads -= 1;
            drainCoverQueue();
        });
    }
}

function enqueueCover(vault, key, book) {
    if (!coverCaches.has(vault)) coverCaches.set(vault, new Map());
    const cache = coverCaches.get(vault);
    if (!cache.has(key)) {
        const pending = new Promise(resolve => {
            coverQueue.push({ vault, book, complete: resolve });
        });
        cache.set(key, pending);
        drainCoverQueue();
        void pending.then(dataUrl => { if (!dataUrl) cache.delete(key); });
    }
    return cache.get(key);
}

function stopObservingCover({ el }) {
    if (observedCovers.delete(el)) coverObserver.unobserve(el);
}

function handleCoverVisibility(entries) {
    for (const { target, isIntersecting } of entries) {
        const request = observedCovers.get(target);
        if (!isIntersecting || !request || request.started || !target.getClientRects().length) continue;
        request.started = true;
        coverObserver.unobserve(target);
        const { vault, key, book, recordId, versionId } = request;
        void enqueueCover(vault, key, { recordId, versionId, coverObject: book.coverObject }).then(dataUrl => {
            if (dataUrl && observedCovers.get(target) === request && book.recordId === recordId && book.versionId === versionId) {
                book.coverImage = dataUrl;
            }
        });
    }
}

/**
 * 将 Vue 节点生命周期接到实际可见事件。节点复用/卸载后旧请求不能写回。
 * @param {Object} vault 桌面金库桥。
 * @param {string} vaultId 金库身份，用于隔离会话缓存。
 * @param {Object} book 当前模板持有的响应式投影。
 * @returns {Object|undefined} 有封面引用时的节点生命周期绑定。
 */
function bindCoverVisibility(vault, vaultId, book) {
    const { recordId, versionId, coverObject } = book;
    if (!coverObject || typeof vault.readCover !== 'function' || typeof IntersectionObserver !== 'function') return undefined;
    const key = JSON.stringify([vaultId, recordId, versionId, coverObject.sha256]);
    const observe = ({ el }) => {
        const previous = observedCovers.get(el);
        if (book.coverImage || (previous?.book === book && previous.key === key)) return;
        stopObservingCover({ el });
        coverObserver ??= new IntersectionObserver(handleCoverVisibility);
        observedCovers.set(el, { key, vault, book, recordId, versionId, started: false });
        coverObserver.observe(el);
    };
    return { onVnodeMounted: observe, onVnodeUpdated: observe, onVnodeBeforeUnmount: stopObservingCover };
}

/**
 * 读取金库书架快照。recordId 用于书架条目键，bookId 保留为内容指纹。
 * 有 coverObject 的条目由对应模板节点可见后挂入 coverImage；单本失败只降级本本。
 * @param {Object} [vault] 桌面金库桥。
 * @returns {Promise<{ok: boolean, status: Object, books: Object[], code?: string}>} 含 revision 的书架投影或未就绪状态。
 */
export async function loadVaultBooks(vault = globalThis.readnestDesktop.vault) {
    const envelope = await vault.shelf();
    if (envelope?.ok === false && envelope.status) {
        return { ok: false, status: envelope.status, books: [], code: envelope.code };
    }
    const { books, status } = unwrap(envelope);
    const projected = books.map((book) => {
        const position = book.position && typeof book.position === 'object' && !Array.isArray(book.position)
            ? book.position
            : null;
        const next = {
            ...book,
            id: book.recordId,
            readingStatus: { active: 'reading', imported: 'unread' }[book.status] || book.status,
        };
        // 读完是 record 附加字段（SPEC §28）：书架既有分区/统计按 readingStatus 过滤，
        // 置真的记录改写为 finished；finishedAt 从 ISO 换算成渲染层毫秒，供既有“读完于”与周期统计直接消费。
        if (book.isFinished === true) next.readingStatus = 'finished';
        const finishedMilliseconds = toEpochMilliseconds(book.finishedAt);
        if (finishedMilliseconds !== null) next.finishedAt = finishedMilliseconds;
        // 桌面记录的位置是阅读器继续阅读的唯一事实；打开前映射回既有阅读状态字段。
        if (position) {
            if (typeof position.cfi === 'string') next.lastCfi = position.cfi;
            if (Number.isSafeInteger(position.page) && position.page > 0) next.lastPage = position.page;
            if (Number.isInteger(position.index)) next.currentChapter = position.index;
            if (Number.isFinite(position.percent)) next.progress = position.percent;
        }
        if (book.coverObject) {
            Object.defineProperty(next, 'vaultCoverHooks', {
                value: reactiveBook => bindCoverVisibility(vault, status?.vaultId, reactiveBook),
            });
        }
        return next;
    });
    const ready = !['unbound', 'uninitialized', 'fault'].includes(status?.state);
    return { ok: ready, status, books: projected };
}

/**
 * 首屏读取书架。桥调用失败时提供可重试的状态，供页面继续挂载。
 * @param {Object} [vault] 桌面金库桥。
 * @returns {Promise<Object>} 书架投影或可展示的失败状态。
 */
export async function readVaultShelfForStartup(vault = globalThis.readnestDesktop.vault) {
    try {
        return await loadVaultBooks(vault);
    } catch {
        console.warn('[vault-bookshelf] 首屏书架请求失败。');
        return { ok: false, status: { state: 'unavailable' }, books: [] };
    }
}

/**
 * 生成首屏安全提示。
 * @param {Object} [projection] 书架调用结果，缺省表示首次请求尚未返回。
 * @param {boolean} [exhausted] 首屏重试窗口是否已用完。
 * @returns {string} 空串表示可展示书架正文。
 */
export function getVaultShelfMessage(projection, exhausted = false) {
    if (!projection) return '正在读取金库…';
    if (projection.ok) return '';
    const { state, recovery } = projection.status;
    if (recovery?.state === 'failed' || state === 'fault' || exhausted) {
        return '金库恢复失败，请在设置中检查金库绑定。';
    }
    if (state === 'unbound' && !recovery) return '金库未绑定，请在设置中绑定金库。';
    return '金库恢复中…';
}

/**
 * 在首屏挂载后轮询恢复中的投影，成功后一次替换书单。
 * @param {Object|Promise<Object>} initial 初次调用结果或在途请求。
 * @param {{value: string}} message 首屏提示引用。
 * @param {{books: Object[]}} shelf 书架控制器；其他入口更新后本轮放弃接管。
 * @param {{read?: Function, wait?: Function}} [options] 可注入 IPC 读取与计时器。
 * @returns {Promise<void>} 成功、明确失败或重试窗口用尽后兑现。
 */
export async function recoverVaultShelf(initial, message, shelf, {
    read = readVaultShelfForStartup,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
    const initialBooks = shelf.books;
    let projection = await initial;
    if (shelf.books !== initialBooks) return;
    if (projection.ok) shelf.books = projection.books;
    message.value = getVaultShelfMessage(projection);
    if (!shouldRetryShelf(projection)) return;
    for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 32000, 32000]) {
        await wait(delay);
        if (shelf.books !== initialBooks) return;
        projection = await read();
        if (shelf.books !== initialBooks) return;
        if (projection.ok) shelf.books = projection.books;
        message.value = getVaultShelfMessage(projection);
        if (!shouldRetryShelf(projection)) return;
    }
    message.value = getVaultShelfMessage(projection, true);
}

function shouldRetryShelf({ ok, status }) {
    return !ok && status.recovery?.state !== 'failed'
        && (status.recovery?.state === 'pending' || ['uninitialized', 'unavailable'].includes(status.state));
}

/**
 * 在桌面首屏未就绪期间用实时提示替换书架正文，保留头部设置入口。
 * @param {string} template 应用原始模板。
 * @returns {string} 带书架恢复分支的桌面模板。
 */
export function withVaultShelfStatus(template) {
    const shelfBody = '<main class="max-w-7xl mx-auto px-6 py-6 space-y-6">';
    const status = '<p v-if="vaultShelfMessage" role="status" class="text-center py-16">{{ vaultShelfMessage }}</p>';
    return template.replace(shelfBody, `${status}\n    ${shelfBody.replace('<main ', '<main v-else ')}`);
}

/**
 * 按已入库记录读取原书字节并重建内存 File。
 * 书架投影不含字节数，先用 1 字节探针取得总长与格式，再按分段上限续读。
 * @param {Object} vault 桌面金库桥。
 * @param {{recordId: string, versionId: string}} selector 记录键与版本 ID。
 * @param {string} stem 文件名主干（不含扩展名）。
 * @returns {Promise<File>} 与金库阅读副本字节一致的文件对象。
 */
async function readRecordSource(vault, selector, stem) {
    const chunks = [];
    let offset = 0;
    let totalBytes = null;
    let format = '';
    while (totalBytes === null || offset < totalBytes) {
        const length = totalBytes === null ? 1 : Math.min(READ_CHUNK_BYTES, totalBytes - offset);
        const part = unwrap(await vault.readSource({ ...selector, offset, length }));
        const bytes = Uint8Array.from(atob(part.base64), (character) => character.charCodeAt(0));
        if (part.offset !== offset || part.length !== bytes.length || bytes.length !== length) {
            throw new Error('桌面书源分段不完整，请重新导入该书。');
        }
        if (totalBytes === null) {
            totalBytes = part.totalBytes;
            format = part.format;
            if (!Number.isSafeInteger(totalBytes) || totalBytes < 1) throw new Error('桌面书源大小无效。');
            if (typeof format !== 'string' || !format) throw new Error('桌面书源格式无效。');
        } else if (part.totalBytes !== totalBytes) {
            throw new Error('桌面书源在读取期间发生变化，请重新导入该书。');
        }
        chunks.push(bytes);
        offset += bytes.length;
    }
    return new File(chunks, `${stem}.${format}`);
}

/**
 * 给书架条目补齐打开链所需的内存文件；已带 file 的条目原样返回。
 * @param {Object} [vault] 桌面金库桥。
 * @param {Object} book 书架投影条目。
 * @returns {Promise<Object>} 可交给阅读引擎的条目。
 */
export async function hydrateVaultBook(vault = globalThis.readnestDesktop.vault, book) {
    if (book?.file) return book;
    const { recordId, versionId, title } = book || {};
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('桌面书架条目缺少记录键或版本 ID，无法打开。');
    }
    const file = await readRecordSource(vault, { recordId, versionId }, title || recordId);
    book.file = file;
    book.fileName = file.name;
    return book;
}

/** 渲染层笔记颜色令牌；与阅读器控制器、Main 侧笔记模型同一集合。 */
const NOTE_COLOR_TOKENS = Object.freeze(['yellow', 'blue', 'pink', 'green', 'purple']);

/**
 * 把金库条目里的段落数组（或旧字符串）还原成渲染层单串，段落之间保留空行。
 * @param {unknown} value 段落数组或字符串。
 * @returns {string} 已修剪的展示文本；无内容返回空串。
 */
function joinNoteParagraphs(value) {
    const parts = Array.isArray(value) ? value : [value];
    return parts
        .filter((part) => typeof part === 'string')
        .map((part) => part.trim())
        .filter(Boolean)
        .join('\n\n');
}

/**
 * 把 Main 侧 ISO 时间戳换算成渲染层毫秒数值；已是毫秒数时原样返回。
 * @param {unknown} value ISO 字符串或毫秒数值。
 * @returns {number|null} 毫秒时间戳；不可解析返回 null。
 */
function toEpochMilliseconds(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value !== 'string' || !value.trim()) return null;
    const text = value.trim().replace(/\//g, '-');
    const milliseconds = Date.parse(text.includes('T') ? text : text.replace(' ', 'T'));
    return Number.isFinite(milliseconds) ? milliseconds : null;
}

/**
 * 把金库笔记记录适配成阅读器消费的笔记形状；墓碑条目返回 null 由调用方过滤。
 * 定位字段优先取 Main 统一容器的 `anchor`，同时兼容直接写入时携带的顶层旧字段。
 * @param {Object} record 金库 `notes[]` 记录。
 * @param {Object} [book] 已有的书籍目录；缺失时由阅读器显示章号。
 * @returns {Object|null} 渲染层笔记；已删除或缺少笔记 ID 时返回 null。
 */
export function adaptVaultNote(record, book) {
    if (!record || typeof record !== 'object') return null;
    if (record.isDeleted === true) return null;
    const id = typeof record.id === 'string' && record.id
        ? record.id
        : (typeof record.noteId === 'string' ? record.noteId : '');
    if (!id) return null;

    const entry = record.entry && typeof record.entry === 'object' && !Array.isArray(record.entry)
        ? record.entry
        : {};
    const anchor = record.anchor && typeof record.anchor === 'object' && !Array.isArray(record.anchor)
        ? record.anchor
        : {};
    const offsets = anchor.offsets && typeof anchor.offsets === 'object' ? anchor.offsets : {};

    const cfi = typeof anchor.cfi === 'string' && anchor.cfi
        ? anchor.cfi
        : (typeof record.cfi === 'string' ? record.cfi : '');
    const startOffset = Number.isSafeInteger(offsets.start) ? offsets.start : record.startOffset;
    const endOffset = Number.isSafeInteger(offsets.end) ? offsets.end : record.endOffset;
    const pageNumber = Number.isSafeInteger(anchor.page) ? anchor.page : record.pageNumber;
    const pIdx = Number.isSafeInteger(record.pIdx) ? record.pIdx : undefined;
    const chapterIndex = Number.isSafeInteger(anchor.chapterIndex)
        ? anchor.chapterIndex
        : (Number.isSafeInteger(record.chapterIndex) ? record.chapterIndex : 0);
    const chapter = String(entry.chapter || '');
    const chapterTitle = chapter === '定位未知' && Number.isSafeInteger(anchor.chapterIndex) && anchor.chapterIndex >= 0
        ? resolveTocChapterTitle(book, anchor.chapterIndex)
        : chapter;

    const createdMs = toEpochMilliseconds(record.createdAt);
    const updatedMs = toEpochMilliseconds(record.updatedAt);
    const note = {
        id,
        // 渲染层内部标记：有金库笔记 ID 的条目编辑/删除时必须沿用 Main 的 id，
        // 不能把渲染层随机 id 当金库主键。
        vaultNoteId: id,
        chapterIndex,
        chapterTitle: Number.isSafeInteger(pageNumber) && pageNumber > 0
            ? `第 ${pageNumber} 页`
            : chapterTitle,
        quote: joinNoteParagraphs(entry.quote) || joinNoteParagraphs(record.quote),
        styleType: String(record.styleType || record.style || 'marker'),
        color: NOTE_COLOR_TOKENS.includes(record.color) ? record.color : 'yellow',
        comment: joinNoteParagraphs(entry.thought) || joinNoteParagraphs(record.comment),
        createdAt: createdMs ?? updatedMs ?? 0,
        updatedAt: updatedMs ?? createdMs ?? 0,
    };
    if (cfi) note.cfi = cfi;
    if (Number.isSafeInteger(startOffset) && Number.isSafeInteger(endOffset) && endOffset >= startOffset) {
        note.startOffset = startOffset;
        note.endOffset = endOffset;
    }
    if (Number.isSafeInteger(pageNumber) && pageNumber > 0) note.pageNumber = pageNumber;
    if (Number.isSafeInteger(pIdx) && pIdx >= 0) note.pIdx = pIdx;
    if (Array.isArray(record.rects) && record.rects.length) note.rects = record.rects;
    return note;
}

/**
 * 构造结构化笔记读取降级结果；`notes` 恒为空数组，由调用方决定告警。
 * @param {string} code 降级码。
 * @param {string} message 可展示文案。
 * @returns {{ok: false, code: string, message: string, notes: Array}} 降级结果。
 */
function notesFailure(code, message) {
    return { ok: false, code, message, notes: [] };
}

/**
 * 读取一本书当前版本的金库笔记并适配成阅读器形状。
 * 不抛裸错：桥缺失、身份缺失、IPC 拒绝或响应畸形都返回 `{ok:false, notes:[]}`，
 * 不把失败伪装成「空笔记读取成功」。
 * @param {Object} [vault] 桌面金库桥。
 * @param {{recordId: string, versionId: string}} book 书架投影条目。
 * @returns {Promise<{ok: boolean, recordId?: string, versionId?: string, notes: Object[], code?: string, message?: string}>} 适配后的笔记或结构化降级。
 */
export async function readVaultNotes(vault = globalThis.readnestDesktop?.vault, book) {
    if (!vault || typeof vault.readNotes !== 'function') {
        return notesFailure('read-notes-unavailable', '当前环境没有桌面金库笔记桥，已跳过笔记回灌。');
    }
    const recordId = book?.recordId;
    const versionId = book?.versionId;
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        return notesFailure('notes-missing-identity', '桌面书架条目缺少记录键或版本 ID，无法读取笔记。');
    }
    let payload;
    try {
        payload = unwrap(await vault.readNotes({ recordId, versionId }));
    } catch (error) {
        return notesFailure('read-notes-failed', error?.message || String(error));
    }
    if (!payload || !Array.isArray(payload.notes)) {
        return notesFailure('read-notes-malformed', '金库笔记响应缺少 notes 数组。');
    }
    const notes = payload.notes.map(record => adaptVaultNote(record, book)).filter(Boolean);
    return { ok: true, recordId, versionId, notes };
}

/**
 * 把渲染层笔记适配成 Main `notes.save` 的草稿（`note-model.createNote` 输入）。
 *
 * 输入：阅读器笔记（quote/comment/cfi/pageNumber/offsets/color/styleType/毫秒时间戳）。
 * 输出：可结构克隆的纯数据草稿；锚点显式给出 engine，避免 Main 从旧字段猜测。
 * 副作用：无。
 * 边界：Main 的笔记 schema 只承接 entry/anchor/color/style/时间戳；`pIdx`/`rects`
 *   等 PDF 展示字段不在 schema 内（段3 schema ADR 处理），这里不伪装成已保存。
 *
 * @param {Object} note 渲染层笔记。
 * @returns {Object} `notes.save` 的 `draft`。
 */
export function toVaultNoteDraft(note) {
    const source = note && typeof note === 'object' ? note : {};
    const chapterTitle = String(source.chapterTitle ?? '').trim();
    const chapterIndex = source.chapterIndex;
    const hasChapterIndex = Number.isSafeInteger(chapterIndex) && chapterIndex >= 0;
    const draft = {
        // Main 会把空章名归一化为「定位未知」；有效索引可稳定生成章号。
        chapter: chapterTitle && chapterTitle !== '定位未知'
            ? chapterTitle
            : (hasChapterIndex ? `第 ${chapterIndex + 1} 章` : ''),
        quote: String(source.quote ?? ''),
        comment: String(source.comment ?? ''),
        color: NOTE_COLOR_TOKENS.includes(source.color) ? source.color : 'yellow',
        style: String(source.styleType || source.style || 'marker'),
    };

    const page = Number.isSafeInteger(source.pageNumber) && source.pageNumber > 0
        ? source.pageNumber
        : null;
    const cfi = typeof source.cfi === 'string' && /^epubcfi\(.+\)$/.test(source.cfi.trim())
        ? source.cfi.trim()
        : '';
    const anchor = page ? { engine: 'pdf', page } : { engine: 'epub' };
    if (cfi && !page) anchor.cfi = cfi;
    if (hasChapterIndex) {
        anchor.chapterIndex = chapterIndex;
    }
    const start = source.startOffset;
    const end = source.endOffset;
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end >= start) {
        anchor.offsets = { start, end };
    }
    draft.anchor = anchor;

    // 保留来源时间：Main 新建时用它写 createdAt，编辑时仍以 Main 已存的原值为准。
    const createdMs = Number(source.createdAt);
    const createdDate = new Date(createdMs);
    if (createdMs > 0 && Number.isFinite(createdDate.getTime())) {
        const iso = createdDate.toISOString();
        draft.createdAt = iso;
        draft.annotatedAt = iso;
    }
    return draft;
}

/**
 * 把一条渲染层笔记写入金库当前书当前版本。
 *
 * 新建：不带 `noteId`，由 Main 生成金库笔记 ID，回执的 `noteId` 回写到
 * `note.vaultNoteId`，后续编辑/删除沿用该 ID。编辑：带 `vaultNoteId`。
 * operationId 由 Main 笔记流程自行生成，渲染层不另造第二套。
 *
 * @param {Object} [bridge] 桌面桥（`globalThis.readnestDesktop`）。
 * @param {{recordId: string, versionId: string}} book 书架投影条目。
 * @param {Object} note 渲染层笔记。
 * @returns {Promise<Object>} Main 回执 `{noteId, created, isDeleted, revision, operationId}`。
 * @throws {Error} 桥缺失、身份缺失或 Main 拒绝时抛可展示错误。
 */
export async function saveVaultNote(bridge = globalThis.readnestDesktop, book, note) {
    const notes = bridge?.notes;
    if (!notes || typeof notes.save !== 'function') {
        throw new Error('桌面金库笔记写桥不可用，无法保存笔记。');
    }
    const recordId = book?.recordId;
    const versionId = book?.versionId;
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('桌面书架条目缺少记录键或版本 ID，无法保存笔记。');
    }
    const request = { recordId, versionId, draft: toVaultNoteDraft(note) };
    const vaultNoteId = typeof note?.vaultNoteId === 'string' ? note.vaultNoteId : '';
    if (vaultNoteId) request.noteId = vaultNoteId;
    const receipt = unwrap(await notes.save(request));
    if (note && typeof note === 'object' && typeof receipt?.noteId === 'string' && receipt.noteId) {
        note.vaultNoteId = receipt.noteId;
    }
    return receipt;
}

/**
 * 把一条笔记写成金库墓碑（Main 只置 `isDeleted`，不物理移除）。
 *
 * @param {Object} [bridge] 桌面桥（`globalThis.readnestDesktop`）。
 * @param {{recordId: string, versionId: string}} book 书架投影条目。
 * @param {string} noteId 金库笔记 ID（渲染层 `vaultNoteId`）。
 * @returns {Promise<Object>} Main 回执。
 * @throws {Error} 桥缺失、身份缺失或 Main 拒绝时抛可展示错误。
 */
export async function removeVaultNote(bridge = globalThis.readnestDesktop, book, noteId) {
    const notes = bridge?.notes;
    if (!notes || typeof notes.remove !== 'function') {
        throw new Error('桌面金库笔记写桥不可用，无法删除笔记。');
    }
    const recordId = book?.recordId;
    const versionId = book?.versionId;
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('桌面书架条目缺少记录键或版本 ID，无法删除笔记。');
    }
    if (typeof noteId !== 'string' || !noteId) {
        throw new Error('要删除的笔记缺少金库笔记 ID。');
    }
    return unwrap(await notes.remove({ recordId, versionId, noteId }));
}

async function readFile(vault, selector, fileName, byteCount) {
    if (!Number.isSafeInteger(byteCount) || byteCount <= 0) throw new Error('桌面书源大小无效。');
    const chunks = [];
    let offset = 0;
    while (offset < byteCount) {
        const length = Math.min(READ_CHUNK_BYTES, byteCount - offset);
        const part = unwrap(await vault.readSource({ ...selector, offset, length }));
        const bytes = Uint8Array.from(atob(part.base64), (character) => character.charCodeAt(0));
        if (part.totalBytes !== byteCount || part.offset !== offset || part.length !== bytes.length
            || bytes.length !== length) {
            throw new Error('桌面书源分段不完整，请重新选择文件。');
        }
        chunks.push(bytes);
        offset += bytes.length;
    }
    return new File(chunks, fileName);
}

/**
 * 桌面金库是否处于已绑定可用态；桥未暴露 status 时不做前置判定。
 * 绑定态判定与设置页 `applyDesktopVaultStatus` 同一口径。
 * @param {Object} vault 桌面金库桥。
 * @returns {Promise<void>} 未绑定时抛出带绑定指引的错误。
 */
async function assertVaultBound(vault) {
    if (typeof vault?.status !== 'function') return;
    const status = unwrap(await vault.status());
    const bound = status?.bound === true || status?.state === 'ready' || status?.state === 'uninitialized';
    if (!bound) throw new Error('请先在「设置 → 本地工作区」绑定本地金库目录，再导入书籍。');
}

/**
 * 从原生选择器读取待导入书源，解析并提交，完成后用金库快照核对回执。
 * @param {{vault: Object, parseBookFile: Function, deepToRaw: Function, confirm: Function, trackCommit?: Function}} options 桥、解析、确认与提交跟踪依赖。
 * @returns {Promise<Object|null>} 已核对的回执和书架，取消返回 null。
 */
export async function importVaultBook({ vault, parseBookFile, deepToRaw, confirm, trackCommit = task => task() }) {
    await assertVaultBound(vault);
    const selection = unwrap(await vault.selectSource());
    if (selection.canceled) return null;
    const { sourceToken, displayName, bytes } = unwrap(selection);
    const file = await readFile(vault, { sourceToken }, displayName, bytes);
    const parsed = await parseBookFile(file);
    const parse = await buildVaultParsePayload(parsed, file, deepToRaw);
    let receipt = await trackCommit(async () => unwrap(await vault.import({ sourceToken, intent: 'open', parse })));
    if (receipt.result === 'conflict') {
        const { confirmationId, targetVersionId, targetTitle, newSourceSha256 } = receipt;
        const decision = await confirm(`金库已有同名同格式书籍《${targetTitle}》，要覆盖原书吗？`) ? 'confirm' : 'cancel';
        const confirmOverwrite = async () => unwrap(await vault.confirmOverwrite({
            confirmationId, decision, expectedTargetVersionId: targetVersionId, expectedNewSourceSha256: newSourceSha256,
        }));
        receipt = await (decision === 'cancel' ? confirmOverwrite() : trackCommit(confirmOverwrite));
        if (decision === 'cancel' && receipt.result === 'cancelled') return null;
    }
    if (!['imported', 'already-exists', 'replaced'].includes(receipt.result)) {
        throw new Error(`桌面金库未完成导入（${receipt.result || '未知结果'}）。`);
    }

    const shelf = await loadVaultBooks(vault);
    const book = shelf.books.find(({ recordId, versionId }) => recordId === receipt.recordId && versionId === receipt.versionId);
    if (!book || !Number.isSafeInteger(receipt.revision) || !(shelf.status.revision >= receipt.revision)) {
        throw new Error('金库已返回导入回执，但书架未读到对应记录。');
    }
    return { ...shelf, book, result: receipt.result };
}

/** 生成符合 Main 校验的 `op_` 操作 ID；只用于单次命令，不承担业务主键语义。 */
function createVaultOperationId(prefix) {
    return `op_${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 从金库活动记录移除一本书：命令走乐观锁与原子发布，记录连同笔记/进度归档。
 * @param {Object} vault 桌面金库桥。
 * @param {{recordId: string, versionId: string}} selector 记录键与当前版本 ID。
 * @returns {Promise<Object>} 已提交的命令结果。
 */
export async function removeVaultBook(vault = globalThis.readnestDesktop.vault, selector = {}) {
    const receipt = unwrap(await vault.removeBook({
        recordId: selector.recordId,
        expectedVersionId: selector.versionId,
        operationId: createVaultOperationId('remove'),
    }));
    return receipt;
}

/**
 * 用重新解析出的目录补写旧记录的 chapters；版本与源摘要不变，旧快照进归档。
 * @param {Object} vault 桌面金库桥。
 * @param {{recordId: string, versionId: string, chapters: Array<Object>}} request 记录、版本与章节。
 * @returns {Promise<Object>} 已提交的命令结果。
 */
export async function rescanVaultChapters(vault = globalThis.readnestDesktop.vault, request = {}) {
    const receipt = unwrap(await vault.rescanChapters({
        recordId: request.recordId,
        expectedVersionId: request.versionId,
        chapters: request.chapters,
        operationId: createVaultOperationId('rescan'),
    }));
    return receipt;
}

/**
 * 规整阅读位置对象，使其对齐 Main `SAVE_PROGRESS` 契约的 `position` 字段。
 * 输入为渲染层 book / location 投影出的位置对象（流式含 cfi/index/percent，PDF 含 page/index/percent）。
 * 无副作用；非对象且非 null 时抛错，禁止把非法位置写入金库。
 *
 * @param {Object|null|undefined} position 阅读位置对象
 * @returns {Object|null} 规整后的 `position`，输入为 null 时返回 null。
 */
export function normalizeVaultPosition(position) {
    if (position === null) return null;
    if (!position || typeof position !== 'object' || Array.isArray(position)) {
        throw new Error('阅读位置必须是对象或 null。');
    }
    const next = {};
    if (typeof position.cfi === 'string' && position.cfi.trim()) {
        next.cfi = position.cfi.trim();
    }
    const page = Number(position.page);
    if (Number.isSafeInteger(page) && page > 0) {
        next.page = page;
    }
    const index = Number(position.index);
    if (Number.isSafeInteger(index) && index >= 0) {
        next.index = index;
    }
    const percent = Number(position.percent);
    if (Number.isFinite(percent)) {
        next.percent = Math.min(100, Math.max(0, Math.round(percent * 10) / 10));
    }
    if (typeof position.title === 'string' && position.title.trim()) {
        next.title = position.title.trim();
    }
    return next;
}

/**
 * 提交阅读进度到 Main `SAVE_PROGRESS` 通道（Main 已内置 400ms coalescer，渲染层不再叠定时器）。
 * 输入为金库桥、含 `recordId/versionId` 的书籍对象及待提交 `position`。
 * 输出为 Main 返回的合并回执或 coalescer 提交结果。
 * 副作用：调用 `vault.saveProgress` IPC。
 * 边界：缺桥、缺身份、position 非法或 Main 返回失败时抛错，不伪装成功。
 *
 * @param {Object} [vault] 桌面金库桥
 * @param {{recordId: string, versionId: string}} book 桌面书架记录
 * @param {Object|null} position 规整前位置对象或 null
 * @returns {Promise<Object>} Main 回执
 */
export async function saveVaultProgress(vault = globalThis.readnestDesktop?.vault, book, position) {
    if (!vault || typeof vault.saveProgress !== 'function') {
        throw new Error('当前环境不支持桌面金库进度写入。');
    }
    const recordId = book?.recordId;
    const versionId = book?.versionId;
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('书籍缺少桌面记录键或版本 ID，无法写入进度。');
    }
    const normalizedPosition = normalizeVaultPosition(position);
    return unwrap(await vault.saveProgress({
        recordId,
        versionId,
        position: normalizedPosition,
    }));
}

/**
 * 立刻冲刷 Main 端阅读进度合并缓冲，确保退出/切书/关窗前进度落盘。
 * 输出为 Main 返回的冲刷回执（`{ flushed: true }`）。
 * 副作用：调用 `vault.flushProgress` IPC，触发未落盘的合并进度立刻提交。
 * 边界：缺桥或 Main 冲刷失败时抛错，交调用方按错误边界收口。
 *
 * @param {Object} [vault] 桌面金库桥
 * @returns {Promise<{flushed: boolean}>} Main 冲刷回执
 */
export async function flushVaultProgress(vault = globalThis.readnestDesktop?.vault) {
    if (!vault || typeof vault.flushProgress !== 'function') {
        throw new Error('当前环境不支持桌面金库进度冲刷。');
    }
    return unwrap(await vault.flushProgress());
}

/**
 * 追加阅读时长日志到 Main `APPEND_LOG`（自动生成幂等 `op_log_*`）。
 * 输入为金库桥、含 `recordId/versionId` 的书籍对象与本次会话 `{ seconds, endedAt, startedAt }`。
 * 输出为 Main 返回的回执（含 `revision` 与 `result.segment`）。
 * 副作用：调用 `vault.appendLog` IPC，向金库追加阅读日志分段。
 * 边界：缺桥、缺身份、非正有限秒数或 Main 返回失败时抛错，不伪装成功。
 *
 * @param {Object} [vault] 桌面金库桥
 * @param {{recordId: string, versionId: string}} book 桌面书架记录
 * @param {{seconds: number, endedAt?: number|string, startedAt?: number|string}} session 阅读会话时长
 * @returns {Promise<Object>} Main 回执
 */
export async function appendVaultLog(vault = globalThis.readnestDesktop?.vault, book, session = {}) {
    if (!vault || typeof vault.appendLog !== 'function') {
        throw new Error('当前环境不支持桌面金库阅读日志写入。');
    }
    const recordId = book?.recordId;
    const versionId = book?.versionId;
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('书籍缺少桌面记录键或版本 ID，无法写入阅读日志。');
    }
    const seconds = Math.round(Number(session?.seconds) * 1000) / 1000;
    if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new Error('阅读时长必须是正有限秒数。');
    }
    const rawEndedMs = typeof session?.endedAt === 'number'
        ? session.endedAt
        : Date.parse(String(session?.endedAt || ''));
    const endedMs = Number.isFinite(rawEndedMs) && rawEndedMs > 0 ? Math.trunc(rawEndedMs) : Date.now();
    const rawStartedMs = typeof session?.startedAt === 'number'
        ? session.startedAt
        : Date.parse(String(session?.startedAt || ''));
    const startedMs = Number.isFinite(rawStartedMs) && rawStartedMs > 0
        ? Math.trunc(rawStartedMs)
        : Math.max(0, Math.round(endedMs - seconds * 1000));
    const entry = {
        startedAt: new Date(startedMs).toISOString(),
        endedAt: new Date(endedMs).toISOString(),
        seconds,
    };
    return unwrap(await vault.appendLog({
        recordId,
        versionId,
        operationId: createVaultOperationId('log'),
        entries: [entry],
    }));
}

/**
 * 确认桌面书架记录已成功打开，并回填金库确认的状态和版本。
 * @param {{recordId: string, versionId: string, status?: string}} book 书架投影条目。
 * @param {Object} [vault] 桌面金库桥。
 * @returns {Promise<Object>} Main 提交回执，或同版本已 active 时无 revision 的 no-op 回执。
 * @throws {Error} 桥不可用、身份缺失或金库拒绝时抛出可观测错误。
 */
export async function confirmVaultOpen(book, vault = globalThis.readnestDesktop?.vault) {
    if (typeof vault?.confirmOpen !== 'function') {
        throw new Error('当前环境不支持桌面金库确认打开。');
    }
    const { recordId, versionId } = book || {};
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('书籍缺少桌面记录键或版本 ID，无法确认打开。');
    }
    const envelope = await vault.confirmOpen({
        recordId,
        versionId,
        operationId: createVaultOperationId('open'),
    });
    if (envelope?.ok !== true) {
        if (envelope?.code === 'status-not-active' && envelope.detail?.status === 'active') {
            book.status = 'active';
            return { skipped: true, result: { recordId, versionId, status: book.status } };
        }
        const error = new Error(envelope?.message || envelope?.code || '桌面金库未返回有效结果。');
        error.code = envelope?.code;
        throw error;
    }
    const receipt = envelope.value;
    if (receipt?.result?.status !== 'active' || typeof receipt.result.versionId !== 'string' || !receipt.result.versionId) {
        throw new Error('桌面金库未返回有效的确认打开回执。');
    }
    book.status = receipt.result.status;
    book.versionId = receipt.result.versionId;
    return receipt;
}

/**
 * 把读完标记写入 Main `SET_FINISHED` 通道（置真/取消两态同一入口）。
 * 输入为金库桥、含 `recordId/versionId` 的书籍对象与布尔读完态。
 * 输出为 Main 返回的回执（含 `revision` 与 `result.isFinished/finishedAt`）。
 * 副作用：调用 `vault.setFinished` IPC，改写金库 record 的附加字段。
 * 边界：缺桥、缺身份、非布尔入参或 Main 返回失败时抛错，不伪装成功。
 *
 * @param {Object} [vault] 桌面金库桥
 * @param {{recordId: string, versionId: string}} book 桌面书架记录
 * @param {boolean} isFinished 是否读完
 * @returns {Promise<Object>} Main 回执
 */
export async function setVaultFinished(vault = globalThis.readnestDesktop?.vault, book, isFinished) {
    if (!vault || typeof vault.setFinished !== 'function') {
        throw new Error('当前环境不支持桌面金库读完标记写入。');
    }
    const recordId = book?.recordId;
    const versionId = book?.versionId;
    if (typeof recordId !== 'string' || !recordId || typeof versionId !== 'string' || !versionId) {
        throw new Error('书籍缺少桌面记录键或版本 ID，无法写入读完标记。');
    }
    if (typeof isFinished !== 'boolean') {
        throw new Error('读完标记必须是布尔值。');
    }
    return unwrap(await vault.setFinished({
        recordId,
        versionId,
        isFinished,
        operationId: createVaultOperationId('finish'),
    }));
}
