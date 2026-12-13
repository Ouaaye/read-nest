/**
 * @module desktop/main/vault/vault-closure
 * @description 清单引用闭包：备份与启动核验共用的文件集合，启动可按种类核验。
 *
 * 输入：已通过 `validateManifest()` 结构校验的清单对象，以及可注入的文件系统门面。
 * 输出：`{ entries, sources, issues }`——每项的规范相对路径段、种类（`manifest`/`json`/`source`/`cover`）、摘要与字节数；
 * `verifyManifestClosure()` 在缺失/摘要不符/活动记录未登记副本引用时抛 `reference-broken`。
 * 副作用：`verifyManifestClosure()` 只读哈希既有文件；本模块不写任何字节。
 * 边界：闭包只由清单派生，**不从目录枚举推断**——金库里未被清单引用的对象不会进入备份，
 * 这正对应技术方案 §4「不含无引用对象」；`vault-store` 启动核验与备份导出共用同一次遍历，
 * 不另写第二套「哪些文件算在用」的判断，避免两处漂移后备份少拷或多拷。
 */

'use strict';

const path = require('node:path');

const { VAULT_ERROR_CODES, createVaultError } = require('../vault/vault-errors.cjs');
const {
    manifestSegments,
    jsonObjectSegments,
    sourceObjectSegments,
    coverSegments,
    isSha256Hex,
    resolveInsideVault,
} = require('../vault/vault-paths.cjs');

/** 闭包项种类。 */
const CLOSURE_KINDS = Object.freeze(['manifest', 'json', 'source', 'cover']);

/**
 * @param {string} sha256 摘要。
 * @param {number} bytes 字节数。
 * @param {string} kind 种类。
 * @param {string[]} segments 规范相对路径段。
 * @param {string} [format] 阅读副本格式。
 * @returns {{sha256: string, bytes: number, kind: string, segments: string[], format: (string|undefined)}} 闭包项。
 */
function closureEntry(sha256, bytes, kind, segments, format) {
    return { sha256, bytes, kind, segments, format };
}

/**
 * 展开清单引用闭包。
 * @param {Object} manifest 已通过结构校验的清单。
 * @param {{manifestSha256?: string}} [options] 清单自身的摘要（指针里记录的那份）。
 * @returns {{entries: Array<Object>, sources: Array<Object>, issues: string[]}} 闭包项与自洽性问题。
 */
function collectClosure(manifest, { manifestSha256 } = {}) {
    const entries = [];
    const issues = [];
    const seen = new Set();

    /**
     * @param {Object} item 闭包项。
     * @returns {void}
     */
    function push(item) {
        const key = item.segments.join('/');
        if (seen.has(key)) {
            if (item.kind !== 'cover') issues.push(`duplicate-closure-entry:${key}`);
            return;
        }
        seen.add(key);
        entries.push(item);
    }

    if (manifestSha256) {
        push(closureEntry(manifestSha256, null, 'manifest', manifestSegments(manifestSha256)));
    }
    for (const ref of manifest.logs) push(closureEntry(ref.sha256, ref.bytes, 'json', jsonObjectSegments(ref.sha256)));
    for (const ref of manifest.dedupe) push(closureEntry(ref.sha256, ref.bytes, 'json', jsonObjectSegments(ref.sha256)));
    if (manifest.settings) {
        push(closureEntry(manifest.settings.sha256, manifest.settings.bytes, 'json', jsonObjectSegments(manifest.settings.sha256)));
    }
    for (const entry of manifest.archives) {
        push(closureEntry(entry.record.sha256, entry.record.bytes, 'json', jsonObjectSegments(entry.record.sha256)));
    }
    for (const ref of manifest.sources) {
        push(closureEntry(ref.sha256, ref.bytes, 'source', sourceObjectSegments(ref.sha256, ref.format), ref.format));
    }
    for (const record of manifest.books) {
        const referenced = manifest.sources.some(
            (ref) => ref.sha256 === record.source.sha256 && ref.format === record.source.format,
        );
        if (!referenced) issues.push(`record-source-unregistered:${record.recordId}`);
        const cover = record.coverObject;
        if (cover == null) continue;
        if (!isSha256Hex(cover.sha256) || !Number.isSafeInteger(cover.bytes) || cover.bytes < 0) {
            issues.push(`record-cover-invalid:${record.recordId}`);
            continue;
        }
        push(closureEntry(cover.sha256, cover.bytes, 'cover', coverSegments(cover.sha256)));
    }
    return { entries, sources: manifest.sources, issues };
}

/**
 * 核验清单引用闭包在磁盘上完整且摘要一致。
 * @param {{root: string, manifest: Object, vaultFs: Object, manifestSha256?: string, kinds?: string[], fs?: Object}} options 核验参数；
 * `kinds` 可限定只核验某几类（启动核验已单独解析过 JSON 对象，只需再核阅读副本）。
 * @returns {Array<Object>} 已核验的闭包项。
 * @throws {Error} 任一引用缺失、摘要不符、闭包自身重复或活动记录缺副本引用时抛 `reference-broken`。
 */
function verifyManifestClosure({ root, manifest, vaultFs, manifestSha256, kinds, fs }) {
    const { entries, issues } = collectClosure(manifest, { manifestSha256 });
    if (issues.length > 0) {
        throw createVaultError(VAULT_ERROR_CODES.REFERENCE_BROKEN, '清单引用闭包不自洽。', { issues });
    }
    const wanted = Array.isArray(kinds) ? entries.filter((entry) => kinds.includes(entry.kind)) : entries;
    for (const entry of wanted) {
        const target = resolveInsideVault(root, entry.segments, { fs });
        if (!vaultFs.pathExists(target)) {
            throw createVaultError(VAULT_ERROR_CODES.REFERENCE_BROKEN, '清单引用的文件缺失。', {
                kind: entry.kind,
                sha256: entry.sha256,
                format: entry.format,
            });
        }
        const actual = vaultFs.hashFile(target);
        if (actual.sha256 !== entry.sha256) {
            throw createVaultError(VAULT_ERROR_CODES.REFERENCE_BROKEN, '清单引用的文件摘要不符。', {
                kind: entry.kind,
                sha256: entry.sha256,
                actualSha256: actual.sha256,
            });
        }
        if (entry.bytes !== null && actual.bytes !== entry.bytes) {
            throw createVaultError(VAULT_ERROR_CODES.REFERENCE_BROKEN, '清单引用的文件字节数不符。', {
                kind: entry.kind,
                sha256: entry.sha256,
                expectedBytes: entry.bytes,
                actualBytes: actual.bytes,
            });
        }
    }
    return entries;
}

/**
 * @param {string[]} segments 路径段。
 * @returns {string} POSIX 风格的规范相对路径。
 */
function toPosixPath(segments) {
    return segments.join('/');
}

/**
 * @param {string} relativePath 规范相对路径。
 * @returns {string[]} 路径段。
 */
function fromPosixPath(relativePath) {
    return relativePath.split('/');
}

/**
 * 判定一段规范相对路径是否是闭包中允许的形态（不做磁盘探测，纯字符串规则）。
 * @param {string} relativePath 规范相对路径。
 * @returns {{ok: true, kind: string, segments: string[]}|{ok: false, reason: string}} 判定结果。
 */
function classifyClosedPath(relativePath) {
    if (typeof relativePath !== 'string' || !relativePath) return { ok: false, reason: 'empty-path' };
    if (relativePath.includes('\\') || relativePath.includes('\0')) return { ok: false, reason: 'illegal-character' };
    if (relativePath.startsWith('/') || /^[A-Za-z]:/.test(relativePath)) return { ok: false, reason: 'absolute-path' };
    const segments = relativePath.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
        return { ok: false, reason: 'path-segment-invalid' };
    }
    const [top, second, third] = segments;
    // 分段数与 `vault-paths.cjs` 的布局函数保持同一口径：清单 2 段、对象 3 段。
    if (segments.length === 2 && top === 'snapshots' && /^[0-9a-f]{64}\.json$/.test(second)) {
        return { ok: true, kind: 'manifest', segments };
    }
    if (segments.length === 3 && top === 'objects' && second === 'json' && /^[0-9a-f]{64}\.json$/.test(third)) {
        return { ok: true, kind: 'json', segments };
    }
    if (segments.length === 3 && top === 'objects' && second === 'source'
        && /^[0-9a-f]{64}\.(?:epub|mobi|azw3|txt|fb2|pdf)$/.test(third)) {
        return { ok: true, kind: 'source', segments };
    }
    if (segments.length === 3 && top === 'objects' && second === 'cover' && /^[0-9a-f]{64}\.jpg$/.test(third)) {
        return { ok: true, kind: 'cover', segments };
    }
    return { ok: false, reason: 'path-outside-closure' };
}

module.exports = {
    CLOSURE_KINDS,
    collectClosure,
    verifyManifestClosure,
    toPosixPath,
    fromPosixPath,
    classifyClosedPath,
};
