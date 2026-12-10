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
 * 读取金库书架快照。recordId 用于书架条目键，bookId 保留为内容指纹。
 * @param {Object} [vault] 桌面金库桥。
 * @returns {Promise<{status: Object, books: Object[]}>} 含 revision 的书架投影。
 */
export async function loadVaultBooks(vault = globalThis.readnestDesktop.vault) {
    const { books, status } = unwrap(await vault.shelf());
    return {
        status,
        books: books.map((book) => ({
            ...book,
            id: book.recordId,
            readingStatus: { active: 'reading', imported: 'unread' }[book.status] || book.status,
        })),
    };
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
 * 从原生选择器读取待导入书源，解析并提交，完成后用金库快照核对回执。
 * @param {{vault: Object, parseBookFile: Function, deepToRaw: Function, confirm: Function}} options 桥、解析与确认依赖。
 * @returns {Promise<Object|null>} 已核对的回执和书架，取消返回 null。
 */
export async function importVaultBook({ vault, parseBookFile, deepToRaw, confirm }) {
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
