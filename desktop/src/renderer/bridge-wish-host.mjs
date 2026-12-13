/**
 * @module desktop/renderer/bridge-wish-host
 * @description 接收 Main 的书源令牌，读取并解析原书，经金库 IPC 提交想读导入。
 * 返回导入回执、冲突或分阶段错误。冲突时自动释放确认项，整个流程不触发 UI。
 */
import { decodeCoverPayload } from './vault-bookshelf.mjs';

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
            throw new Error('桌面书源分段不完整，请重新投递 addWish 请求。');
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
 * @param {Object} parsed 解析器产出。
 * @param {Function} deepToRaw 递归脱 Proxy 快照。
 * @returns {Object} 可跨 IPC 的解析载荷。
 */
function buildParsePayload(parsed, deepToRaw) {
    const { title, author, format, chapters, coverImage } = parsed || {};
    return deepToRaw({ title, author, format, chapters, cover: decodeCoverPayload(coverImage) });
}

/**
 * @param {{vault: Object, parseBookFile: Function, deepToRaw: Function}} options 金库桥、解析器与快照函数。
 * @returns {Readonly<{handle: Function}>} 想读宿主。通过令牌读取原书，提交或取消导入。
 */
export function createBridgeWishHost({ vault, parseBookFile, deepToRaw }) {
    if (!vault || typeof parseBookFile !== 'function' || typeof deepToRaw !== 'function') {
        throw new Error('[bridge-wish] 渲染侧宿主缺少金库桥、解析器或快照函数。');
    }

    /** @param {Object} ticket Main 票据。 @returns {Promise<Object>} 导入回执、冲突或错误。 */
    async function handle(ticket) {
        if (typeof ticket?.requestId !== 'string' || typeof ticket.sourceToken !== 'string') {
            return { error: { code: 'bridge-request-malformed', message: 'addWish 票据缺少请求 ID 或书源令牌。', stage: 'ticket', notCommitted: true } };
        }

        const fileName = ticket.displayName || `source.${ticket.format || 'epub'}`;
        let parse;
        try {
            const file = await readRegisteredSource(vault, ticket.sourceToken, fileName);
            const parsed = await parseBookFile(file);
            if (typeof parsed?.format !== 'string') throw new Error('解析器未给出受支持的格式。');
            parse = buildParsePayload(parsed, deepToRaw);
        } catch (error) {
            return { error: { code: error?.code || 'parse-failed', message: error?.message || '解析书源失败。', stage: 'parse', notCommitted: true } };
        }

        let receipt;
        try {
            receipt = unwrap(await vault.import({ sourceToken: ticket.sourceToken, intent: 'addWish', parse }));
        } catch (error) {
            return { error: { code: error?.code || 'import-failed', message: error?.message || '导入失败。', stage: 'import' } };
        }

        if (receipt?.result === 'conflict') {
            try {
                await vault.confirmOverwrite({
                    confirmationId: receipt.confirmationId,
                    decision: 'cancel',
                    expectedTargetVersionId: receipt.targetVersionId,
                    expectedNewSourceSha256: receipt.newSourceSha256,
                });
            } catch {
                // 取消调用失败时仍按已探明的版本冲突回执。
            }
            return { wishConflict: true, targetRecordId: receipt.targetRecordId, targetVersionId: receipt.targetVersionId };
        }
        if (receipt?.result === 'imported' || receipt?.result === 'already-exists') return { receipt };
        return { error: { code: 'import-failed', message: '金库返回了意外的导入结果。', stage: 'import' } };
    }

    return Object.freeze({ handle });
}

/**
 * @param {Object} options 与 `createBridgeWishHost` 相同。
 * @returns {Readonly<{handle: Function}>} 已挂到当前渲染窗口的宿主。
 */
export function installBridgeWishHost(options) {
    const host = createBridgeWishHost(options);
    globalThis.__READNEST_BRIDGE_WISH__ = host.handle;
    return host;
}
