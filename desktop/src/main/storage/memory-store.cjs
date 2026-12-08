/**
 * @module desktop/main/storage/memory-store
 * @description 阶段 1 的临时/内存存储适配器：Main 是唯一写者，写入串行化。
 *
 * 输入：`createMemoryStore({ maxValueBytes })`；`read(key)` / `write(key, value)`。
 * 输出：`read` 返回值的 JSON 快照或 `null`（未写过）；`write` 返回 `{ bytes }`。
 * 副作用：仅改进程内 Map，不落盘、不碰金库、不碰浏览器旧数据。
 * 边界：键必须在白名单内；值必须是可 JSON 序列化的对象或数组，二进制与 Blob 本轮一律拒绝
 * （大正文仍由网页侧 IndexedDB 承担，阶段 2 才换金库阅读副本）。
 * 写入前用 JSON 往返生成快照，等价于在 Main 边界做一次递归脱敏，避免调用方后续改动影响已存事实。
 */

'use strict';

/** 桌面首版暴露的对象键；生词本按 §2.7 第 3 项裁剪，不在此列。 */
const ALLOWED_KEYS = Object.freeze(['books', 'reading_logs', 'settings']);

/** 单值字节上限，防止误用把整库正文塞进内存适配器。 */
const DEFAULT_MAX_VALUE_BYTES = 8 * 1024 * 1024;

/** 适配器稳定错误码。 */
const STORE_ERRORS = Object.freeze({
    INVALID_KEY: 'invalid-key',
    INVALID_VALUE: 'invalid-value',
    VALUE_TOO_LARGE: 'value-too-large',
});

/**
 * @param {string} code 稳定错误码。
 * @param {string} message 可展示文案。
 * @returns {Error} 带 `code` 的错误实例。
 */
function createStoreError(code, message) {
    const error = new Error(message);
    error.name = 'DesktopMemoryStoreError';
    error.code = code;
    return error;
}

/**
 * @param {unknown} key 待校验键。
 * @returns {string} 合法键。
 * @throws {Error} 键不在白名单时抛出 `invalid-key`。
 */
function assertKey(key) {
    if (typeof key !== 'string' || !ALLOWED_KEYS.includes(key)) {
        throw createStoreError(STORE_ERRORS.INVALID_KEY, `未登记的存储键：${String(key)}`);
    }
    return key;
}

/**
 * @param {unknown} value 待存值。
 * @param {number} maxValueBytes 单值上限。
 * @returns {{text: string, bytes: number}} JSON 快照文本与字节数。
 * @throws {Error} 非 JSON 对象、超限或无法序列化时抛出。
 */
function toJsonSnapshot(value, maxValueBytes) {
    if (value === null || typeof value !== 'object') {
        throw createStoreError(STORE_ERRORS.INVALID_VALUE, '仅接受 JSON 对象或数组。');
    }
    let text;
    try {
        text = JSON.stringify(value);
    } catch (error) {
        throw createStoreError(STORE_ERRORS.INVALID_VALUE, `值无法序列化为 JSON：${error?.message || error}`);
    }
    if (typeof text !== 'string') {
        throw createStoreError(STORE_ERRORS.INVALID_VALUE, '值无法序列化为 JSON。');
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxValueBytes) {
        throw createStoreError(STORE_ERRORS.VALUE_TOO_LARGE, `值超过上限 ${maxValueBytes} 字节。`);
    }
    return { text, bytes };
}

/**
 * 创建内存适配器。
 * @param {{maxValueBytes?: number}} [options] 单值字节上限。
 * @returns {Readonly<{id: string, allowedKeys: readonly string[], read: Function, write: Function, listKeys: Function}>} 适配器实例。
 */
function createMemoryStore({ maxValueBytes = DEFAULT_MAX_VALUE_BYTES } = {}) {
    const snapshots = new Map();
    let queue = Promise.resolve();

    /**
     * @param {string} key 对象键。
     * @returns {Object|null} 已存快照的解析副本；未写过返回 null。
     */
    function read(key) {
        const snapshot = snapshots.get(assertKey(key));
        return snapshot ? JSON.parse(snapshot.text) : null;
    }

    /**
     * @param {string} key 对象键。
     * @param {Object} value 待存值。
     * @returns {Promise<{bytes: number}>} 串行写入完成后的字节数。
     */
    function write(key, value) {
        const task = queue.then(() => {
            const { text, bytes } = toJsonSnapshot(value, maxValueBytes);
            snapshots.set(assertKey(key), { text, bytes });
            return { bytes };
        });
        queue = task.catch(() => undefined);
        return task;
    }

    /**
     * @returns {string[]} 当前已写入的键。
     */
    function listKeys() {
        return [...snapshots.keys()];
    }

    return Object.freeze({
        id: 'desktop-memory',
        allowedKeys: ALLOWED_KEYS,
        read,
        write,
        listKeys,
    });
}

module.exports = {
    ALLOWED_KEYS,
    DEFAULT_MAX_VALUE_BYTES,
    STORE_ERRORS,
    createMemoryStore,
};
