/**
 * @module desktop/renderer/vault-bookshelf
 * @description 桌面普通导入与书架投影。待导入源字节只在解析所需的内存范围内保留。
 */

const READ_CHUNK_BYTES = 8 * 1024 * 1024;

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

/**
 * 读取金库书架快照。recordId 用于书架条目键，bookId 保留为内容指纹。
 * 有 coverObject 的条目并行取回封面字节并挂成 coverImage；单本失败只降级本本。
 * @param {Object} [vault] 桌面金库桥。
 * @returns {Promise<{status: Object, books: Object[]}>} 含 revision 的书架投影。
 */
export async function loadVaultBooks(vault = globalThis.readnestDesktop.vault) {
    const { books, status } = unwrap(await vault.shelf());
    const projected = books.map((book) => ({
        ...book,
        id: book.recordId,
        readingStatus: { active: 'reading', imported: 'unread' }[book.status] || book.status,
    }));
    await Promise.all(projected.map(async (book) => {
        const coverImage = await readCoverDataUrl(vault, book);
        if (coverImage) book.coverImage = coverImage;
    }));
    return { status, books: projected };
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
 * @param {{vault: Object, parseBookFile: Function, deepToRaw: Function, confirm: Function}} options 桥、解析与确认依赖。
 * @returns {Promise<Object|null>} 已核对的回执和书架，取消返回 null。
 */
export async function importVaultBook({ vault, parseBookFile, deepToRaw, confirm }) {
    await assertVaultBound(vault);
    const selection = unwrap(await vault.selectSource());
    if (selection.canceled) return null;
    const { sourceToken, displayName, bytes } = unwrap(selection);
    const file = await readFile(vault, { sourceToken }, displayName, bytes);
    const { title, author, format, chapters } = await parseBookFile(file);
    const parse = deepToRaw({ title, author, format, chapters });
    let receipt = unwrap(await vault.import({ sourceToken, intent: 'open', parse }));
    if (receipt.result === 'conflict') {
        const { confirmationId, targetVersionId, targetTitle, newSourceSha256 } = receipt;
        const decision = await confirm(`金库已有同名同格式书籍《${targetTitle}》，要覆盖原书吗？`) ? 'confirm' : 'cancel';
        receipt = unwrap(await vault.confirmOverwrite({
            confirmationId, decision, expectedTargetVersionId: targetVersionId, expectedNewSourceSha256: newSourceSha256,
        }));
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
