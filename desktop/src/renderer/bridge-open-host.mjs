/**
 * @module desktop/renderer/bridge-open-host
 * @description bridge-v1 `open` 的渲染侧宿主：只接收 Main 换发后的书源令牌，复用既有导入、书架与阅读器开书流程。
 *
 * 输入：`createBridgeOpenHost({ vault, parseBookFile, deepToRaw, openBook, confirm, setShelf, showToast })`；
 * `installBridgeOpenHost()` 把宿主挂到 `globalThis.__READNEST_BRIDGE_OPEN__`，供 Main 单次调用。
 * 输出：`{ receipt, openResult }`，或 `{ awaitingConfirmation }` / `{ cancelled }` / `{ error }`；不含绝对路径。
 * 副作用：读取已登记书源、解析并提交导入、打开阅读器、登记打开结果；只有用户确认覆盖时才替换旧版本。
 * 边界：不自己解析协议信封、不直写金库；渲染侧永远拿不到 `source.root`；开书失败不伪装成成功，
 * 导入已提交而引擎失败时仍返回 `openResult`，由 Main 生成 `OPEN_FAILED` 终态。
 */

import { loadVaultBooks, buildVaultParsePayload } from './vault-bookshelf.mjs';
import { sha256BookBlob } from '../../../js/core/file-importer.js';

const READ_CHUNK_BYTES = 8 * 1024 * 1024;

/**
 * @param {Object} envelope 桌面桥信封。
 * @returns {Object} 成功载荷。
 * @throws {Error} 桥返回失败时抛带 `code` 的错误。
 */
function unwrap(envelope) {
    if (envelope?.ok !== true) {
        const error = new Error(envelope?.message || envelope?.code || '桌面金库未返回有效结果。');
        if (typeof envelope?.code === 'string') error.code = envelope.code;
        throw error;
    }
    return envelope.value;
}

/**
 * 按书源令牌取回原书字节并重建内存 File；先探一字节取得总长，再按分段上限续读。
 * @param {Object} vault 桌面金库桥。
 * @param {string} sourceToken Main 侧登记的书源令牌。
 * @param {string} fileName 解析用文件名（含扩展名）。
 * @returns {Promise<File>} 与登记书源字节一致的文件对象。
 * @throws {Error} 令牌失效、分段不一致或大小无效时抛出。
 */
async function readRegisteredSource(vault, sourceToken, fileName) {
    const chunks = [];
    let offset = 0;
    let totalBytes = null;
    while (totalBytes === null || offset < totalBytes) {
        const length = totalBytes === null ? 1 : Math.min(READ_CHUNK_BYTES, totalBytes - offset);
        const part = unwrap(await vault.readSource({ sourceToken, offset, length }));
        const bytes = Uint8Array.from(atob(part.base64), (character) => character.charCodeAt(0));
        if (part.offset !== offset || part.length !== bytes.length || bytes.length !== length) {
            throw new Error('桌面书源分段不完整，请重新投递 open 请求。');
        }
        if (totalBytes === null) {
            totalBytes = part.totalBytes;
            if (!Number.isSafeInteger(totalBytes) || totalBytes < 1) throw new Error('桌面书源大小无效。');
        } else if (part.totalBytes !== totalBytes) {
            throw new Error('桌面书源在读取期间发生变化。');
        }
        chunks.push(bytes);
        offset += bytes.length;
    }
    return new File(chunks, fileName);
}

/**
 * 计算参与解析的原书摘要并绑定解析载荷。复用 EPUB 载荷中已针对同一 File 计算的摘要。
 * @param {Object} parsed 已完成的解析结果。
 * @param {File} file 实际参与解析的原书字节。
 * @param {string} expectedSha256 Main 探测后下发的摘要。
 * @param {Function} deepToRaw IPC 快照函数。
 * @returns {Promise<Object>} 带实算原书摘要的解析载荷。
 * @throws {Error} 摘要失配时拒绝导入。
 */
export async function buildBoundBridgeParse(parsed, file, expectedSha256, deepToRaw) {
    const parse = await buildVaultParsePayload(parsed, file, deepToRaw);
    const sourceSha256 = parse.sourceSha256 ?? await sha256BookBlob(file);
    if (sourceSha256 !== expectedSha256) {
        throw Object.assign(new Error('书源已变化，请重新从书架发送。'), { code: 'source-changed' });
    }
    return { ...parse, sourceSha256 };
}

/**
 * 创建渲染侧 open 宿主。
 * @param {{vault: Object, parseBookFile: Function, deepToRaw: Function, openBook: Function, confirm?: Function, setShelf?: Function, showToast?: Function}} options 依赖。
 * @returns {Readonly<{handle: Function}>} 宿主实例。
 */
export function createBridgeOpenHost({
    vault,
    parseBookFile,
    deepToRaw,
    openBook,
    confirm = typeof globalThis.confirm === 'function' ? (message) => globalThis.confirm(message) : null,
    setShelf = () => {},
    showToast = () => {},
}) {
    if (!vault || typeof parseBookFile !== 'function' || typeof deepToRaw !== 'function' || typeof openBook !== 'function') {
        throw new Error('[bridge-open] 渲染侧宿主缺少金库桥、解析器或开书入口。');
    }

    /**
     * @param {Object} book 书架投影条目。
     * @param {Object} receipt 导入回执。
     * @returns {Promise<Object>} 开书与登记结果。
     */
    async function openProjectedBook(book, receipt) {
        let opened = false;
        let openError = null;
        try {
            opened = (await openBook(book)) === true;
            if (!opened) openError = '阅读器未完成打开。';
        } catch (error) {
            openError = error?.message || String(error);
        }
        const openResult = unwrap(await vault.reportOpenOutcome({
            recordId: receipt.recordId,
            versionId: receipt.versionId,
            opened,
        }));
        return { receipt, openResult, openError };
    }

    /**
     * @param {Object} ticket Main 下发的开书票据；只含令牌与记录键。
     * @returns {Promise<Object>} 宿主结果。
     */
    async function handle(ticket) {
        if (!ticket || typeof ticket.requestId !== 'string' || typeof ticket.sourceToken !== 'string') {
            return { error: { code: 'bridge-request-malformed', message: 'open 票据缺少请求 ID 或书源令牌。', stage: 'ticket' } };
        }
        if (ticket.mode === 'openExisting') {
            const shelf = await loadVaultBooks(vault);
            setShelf(shelf.books);
            const book = shelf.books.find((item) => item.recordId === ticket.recordId && item.versionId === ticket.versionId);
            if (!book) {
                return { error: { code: 'record-not-found', message: '书架未找到待重开的记录版本。', stage: 'shelf' } };
            }
            return openProjectedBook(book, {
                result: 'already-exists',
                recordId: ticket.recordId,
                versionId: ticket.versionId,
                revision: shelf.status?.revision,
            });
        }

        const fileName = typeof ticket.displayName === 'string' && ticket.displayName
            ? ticket.displayName
            : `source.${ticket.format || 'epub'}`;
        let file;
        let parsed;
        try {
            file = await readRegisteredSource(vault, ticket.sourceToken, fileName);
            parsed = await parseBookFile(file);
            if (!parsed || typeof parsed.format !== 'string') throw new Error('解析器未给出受支持的格式。');
        } catch (error) {
            return { error: { code: error?.code || 'parse-failed', message: error?.message || '解析书源失败。', stage: 'parse' } };
        }

        let receipt;
        try {
            const parse = await buildBoundBridgeParse(parsed, file, ticket.expectedSha256, deepToRaw);
            receipt = unwrap(await vault.import({
                sourceToken: ticket.sourceToken,
                intent: 'open',
                parse,
            }));
        } catch (error) {
            return { error: { code: error?.code || 'import-failed', message: error?.message || '导入未提交。', stage: 'import', notCommitted: error?.code === 'source-changed' } };
        }

        if (receipt.result === 'conflict') {
            if (typeof confirm !== 'function') {
                return { awaitingConfirmation: true, conflict: receipt };
            }
            const decision = await confirm(`金库已有同名同格式书籍《${receipt.targetTitle}》，要覆盖原书吗？`) ? 'confirm' : 'cancel';
            try {
                receipt = unwrap(await vault.confirmOverwrite({
                    confirmationId: receipt.confirmationId,
                    decision,
                    expectedTargetVersionId: receipt.targetVersionId,
                    expectedNewSourceSha256: receipt.newSourceSha256,
                }));
            } catch (error) {
                return { error: { code: error?.code || 'confirmation-failed', message: error?.message || '覆盖确认未完成。', stage: 'confirm' } };
            }
            if (receipt.result === 'cancelled') return { cancelled: true, receipt };
        }
        if (!['imported', 'already-exists', 'replaced'].includes(receipt.result)) {
            return { error: { code: 'import-failed', message: `导入未完成（${receipt.result || '未知'}）。`, stage: 'import' } };
        }

        const shelf = await loadVaultBooks(vault);
        setShelf(shelf.books);
        const book = shelf.books.find((item) => item.recordId === receipt.recordId && item.versionId === receipt.versionId);
        if (!book) {
            return { error: { code: 'record-not-found', message: '导入回执已返回，但书架未读到对应记录。', stage: 'shelf' } };
        }
        showToast(`正在打开《${book.title || book.recordId}》`);
        return openProjectedBook(book, receipt);
    }

    return Object.freeze({ handle });
}

/**
 * 把宿主挂到当前渲染窗口；重复安装时以最后一次依赖为准。
 * @param {Object} options 与 `createBridgeOpenHost` 相同。
 * @returns {Readonly<{handle: Function}>} 已安装的宿主。
 */
export function installBridgeOpenHost(options) {
    const host = createBridgeOpenHost(options);
    globalThis.__READNEST_BRIDGE_OPEN__ = host.handle;
    return host;
}
