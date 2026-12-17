/**
 * @module desktop/tests/vault/vault-import-embedded-cover
 * @description 内嵌封面导入回归：渲染侧 DataURL 解码 → IPC 载荷 → Main 暂存 → 记录与回读。
 * 覆盖含封面 EPUB、无封面 EPUB、`.ts` sidecar 不读取、类型/体积白名单拒绝。
 *
 * 运行：`node --test desktop/tests/vault/vault-import-embedded-cover.test.mjs`
 * 边界：临时金库与临时 EPUB 夹具；真实书库只读不触碰；不启动 Electron。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { importVaultBook, decodeCoverPayload } from '../../src/renderer/vault-bookshelf.mjs';
import { deepToRaw } from '../../../js/utils/raw.js';
import { parseBookFile } from '../../../js/core/file-importer.js';

const require = createRequire(import.meta.url);
const JSZip = require('jszip');
const { DOMParser } = require('@xmldom/xmldom');
const { createVaultStore } = require('../../src/main/vault/vault-store.cjs');
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');
const { createImportFlow } = require('../../src/main/import/import-flow.cjs');

/** 1×1 PNG（zlib 合法的最小封面）。 */
const PNG_BYTES = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
);
const NOW = () => '2026-12-12T00:00:00.000Z';

// file-importer 只在浏览器里跑 DOM 解析；测试用 xmldom 补最小查询方法，不引入 jsdom。
const sampleDocument = new DOMParser().parseFromString('<a/>', 'application/xml');
const documentProto = Object.getPrototypeOf(sampleDocument);
documentProto.querySelectorAll = function querySelectorAll(selector) {
    const result = [];
    for (const tag of String(selector).split(',').map(part => part.trim()).filter(Boolean)) {
        result.push(...this.getElementsByTagNameNS('*', tag));
    }
    return result;
};
documentProto.querySelector = function querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
};
Object.getPrototypeOf(sampleDocument.documentElement).remove = function remove() {
    this.parentNode?.removeChild(this);
};
globalThis.DOMParser = DOMParser;
globalThis.JSZip = JSZip;

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

/**
 * 合成可被 file-importer 解析的 EPUB；withCover 控制 manifest 是否声明内嵌封面。
 * @param {{withCover: boolean}} options 夹具开关。
 * @returns {Promise<Buffer>} EPUB 字节。
 */
async function buildEpub({ withCover }) {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    const coverItem = withCover
        ? '<item id="cover" href="Images/cover.png" media-type="image/png" properties="cover-image"/>'
        : '';
    zip.file('OPS/content.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">r021-cover</dc:identifier><dc:title>封面书</dc:title><dc:creator>测试作者</dc:creator><dc:language>zh</dc:language></metadata><manifest>${coverItem}<item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`);
    zip.file('OPS/ch1.xhtml', '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章</h1><p>正文内容。</p></body></html>');
    if (withCover) zip.file('OPS/Images/cover.png', PNG_BYTES);
    return zip.generateAsync({ type: 'nodebuffer' });
}

async function makeTempVault(t) {
    const root = makeTempDir(t, 'readnest-r021-cover-vault-');
    const appDataRoot = makeTempDir(t, 'readnest-r021-cover-app-');
    const store = createVaultStore({ now: NOW, inspectCandidate: candidate => ({ ok: true, state: 'empty', root: candidate }) });
    const bound = store.bind({ root, appDataRoot });
    if (!bound.ok) {
        t.skip(`临时金库初始化失败：${bound.code || bound.message}`);
        return null;
    }
    await store.initialize();
    return store;
}

/**
 * 用真实 import-flow 承接渲染侧载荷，模拟预加载桥的窄接口。
 * @param {{store: Object, sourcePath: string, bytes: Buffer, captured: Object[]}} options 夹具。
 * @returns {Object} 金库桥替身。
 */
function createVaultBridge({ store, sourcePath, bytes, captured }) {
    const registry = createSourceRegistry({ now: NOW });
    const registered = registry.register({ filePath: sourcePath });
    assert.equal(registered.ok, true);
    const flow = createImportFlow({ store, vaultFs: createVaultFs(), sourceRegistry: registry, now: NOW });
    return {
        status: async () => ({ ok: true, value: store.status() }),
        selectSource: async () => ({
            ok: true,
            value: {
                canceled: false,
                ok: true,
                value: { sourceToken: registered.value.sourceToken, displayName: path.basename(sourcePath), bytes: bytes.length },
            },
        }),
        readSource: async ({ offset, length }) => {
            const end = Math.min(offset + length, bytes.length);
            return {
                ok: true,
                value: { base64: bytes.subarray(offset, end).toString('base64'), offset, length: end - offset, totalBytes: bytes.length },
            };
        },
        import: async (payload) => {
            captured.push(payload);
            return { ok: true, value: await flow.startImport(payload) };
        },
        confirmOverwrite: async (payload) => ({ ok: true, value: await flow.confirmOverwrite(payload) }),
        shelf: async () => ({
            ok: true,
            value: { status: store.status(), books: store.readManifest().books.map(record => ({ ...record })) },
        }),
        readCover: async (request) => {
            const cover = store.readCover(request);
            return { ok: true, value: { base64: cover.bytes.toString('base64'), totalBytes: cover.totalBytes, mimeType: cover.mimeType } };
        },
    };
}

async function prepareBook(t, withCover, withSidecar = false) {
    const store = await makeTempVault(t);
    if (!store) return null;
    const sourceDir = makeTempDir(t, 'readnest-r021-cover-src-');
    const sourcePath = path.join(sourceDir, '封面书.epub');
    const bytes = await buildEpub({ withCover });
    fs.writeFileSync(sourcePath, bytes);
    if (withSidecar) {
        const sidecarDir = path.join(sourceDir, '.ts');
        fs.mkdirSync(sidecarDir);
        fs.writeFileSync(path.join(sidecarDir, `${path.basename(sourcePath)}.jpg`), PNG_BYTES);
    }
    const captured = [];
    const vault = createVaultBridge({ store, sourcePath, bytes, captured });
    const result = await importVaultBook({ vault, parseBookFile, deepToRaw, confirm: async () => true });
    return { store, captured, result };
}

test('含内嵌封面的 EPUB：解析载荷带字节过桥，记录与回读都保留 png 类型', async (t) => {
    const prepared = await prepareBook(t, true);
    if (!prepared) return;
    const { store, captured, result } = prepared;

    assert.equal(captured.length > 0, true);
    const cover = captured[0].parse?.cover;
    assert.equal(cover?.mimeType, 'image/png');
    assert.equal(cover.bytes instanceof Uint8Array || Buffer.isBuffer(cover.bytes), true);
    assert.deepEqual(Buffer.from(cover.bytes), PNG_BYTES);

    const record = store.readRecord(result.book.recordId);
    assert.deepEqual(record.coverObject, {
        sha256: sha256Hex(PNG_BYTES),
        bytes: PNG_BYTES.length,
        mimeType: 'image/png',
    });
    assert.equal(result.book.coverObject.mimeType, 'image/png');
    // R052 契约随动
    const originalObserver = globalThis.IntersectionObserver;
    t.after(() => {
        if (originalObserver === undefined) delete globalThis.IntersectionObserver;
        else globalThis.IntersectionObserver = originalObserver;
    });
    let intersect;
    globalThis.IntersectionObserver = class {
        constructor(callback) { intersect = callback; }
        observe() {}
        unobserve() {}
    };
    assert.equal(result.book.coverImage, undefined);
    const target = { getClientRects: () => [{}] };
    result.book.vaultCoverHooks(result.book).onVnodeMounted({ el: target });
    intersect([{ target, isIntersecting: true }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(result.book.coverImage, /^data:image\/png;base64,/);
    assert.equal(result.book.coverImage, `data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    store.close();
});

test('无内嵌封面的 EPUB：记录不写 coverObject，导入仍成功', async (t) => {
    const prepared = await prepareBook(t, false);
    if (!prepared) return;
    const { store, captured, result } = prepared;

    assert.equal(captured[0].parse?.cover, undefined);
    const record = store.readRecord(result.book.recordId);
    assert.equal(Object.hasOwn(record, 'coverObject'), false);
    assert.equal(result.book.coverImage, undefined);
    store.close();
});

test('无内嵌封面的 EPUB：存在旧 sidecar 时仍无封面', async (t) => {
    const prepared = await prepareBook(t, false, true);
    if (!prepared) return;
    const { store, result } = prepared;
    assert.equal(Object.hasOwn(store.readRecord(result.book.recordId), 'coverObject'), false);
    store.close();
});

test('DataURL 解码：不支持的图片类型按无封面，超限明确拒绝且不截断', () => {
    assert.equal(decodeCoverPayload('data:image/avif;base64,AAAA'), undefined);
    assert.equal(decodeCoverPayload('not-a-data-url'), undefined);
    const okCover = decodeCoverPayload(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    assert.equal(okCover.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(okCover.bytes), PNG_BYTES);

    const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 1).toString('base64');
    assert.throws(() => decodeCoverPayload(`data:image/png;base64,${oversized}`), /超过 8 MB 上限/);
});

test('IPC 白名单：未登记类型与超限封面都返回 invalid-argument', async (t) => {
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') return { dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } };
        return originalLoad.call(this, request, parent, isMain);
    };
    let vaultIpc;
    try {
        vaultIpc = require('../../src/main/vault/vault-ipc.cjs');
    } finally {
        Module._load = originalLoad;
    }
    const handlers = new Map();
    const frame = { url: 'app://readnest/index.html' };
    const event = { senderFrame: frame, sender: { id: 7, mainFrame: frame } };
    vaultIpc.registerVaultIpcHandlers({
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
        getMainWindow: () => ({ isDestroyed: () => false, webContents: { id: 7 } }),
        services: { appDataRoot: makeTempDir(t, 'readnest-r021-cover-ipc-'), store: {}, sourceRegistry: {}, importFlow: {} },
    });
    const invoke = payload => handlers.get(vaultIpc.VAULT_CHANNELS.IMPORT)(event, payload);
    const originalError = console.error;
    console.error = () => {};
    try {
        const badType = await invoke({
            sourceToken: 'tok', intent: 'open',
            parse: { format: 'epub', title: 'x', chapters: [], cover: { mimeType: 'image/svg+xml', bytes: Uint8Array.from([1]) } },
        });
        assert.equal(badType.ok, false);
        assert.equal(badType.code, 'invalid-argument');

        const oversized = await invoke({
            sourceToken: 'tok', intent: 'open',
            parse: { format: 'epub', title: 'x', chapters: [], cover: { mimeType: 'image/png', bytes: new Uint8Array(8 * 1024 * 1024 + 1) } },
        });
        assert.equal(oversized.ok, false);
        assert.equal(oversized.code, 'invalid-argument');
    } finally {
        console.error = originalError;
    }
});
