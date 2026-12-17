/**
 * @module desktop/tests/vault/vault-bookshelf-toc
 * @description 0-navPoint EPUB 目录回归：真实 ZIP 结构（toc.ncx 无 navPoint、OPF spine 有章节）
 * 走导入 → 书架投影 → hydrate，解析期 chapters 必须随记录透出，供引擎目录为空时兜底。
 *
 * 运行：`node --test desktop/tests/vault/vault-bookshelf-toc.test.mjs`
 * 边界：使用临时金库与合成 EPUB，不启动 Electron；真实书复验归 User。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import { hydrateVaultBook } from '../../src/renderer/vault-bookshelf.mjs';
import { sanitizeEpubBook } from '../../../js/core/file-importer.js';
import { resolveOpenToc } from '../../../js/ui/reader-actions.js';

const require = createRequire(import.meta.url);
const { DOMParser } = require('@xmldom/xmldom');
const { createVaultFs, sha256Hex } = require('../../src/main/vault/vault-fs.cjs');
const { createVaultStore } = require('../../src/main/vault/vault-store.cjs');
const { createSourceRegistry } = require('../../src/main/source-registry.cjs');
const { createImportFlow } = require('../../src/main/import/import-flow.cjs');
/**
 * 只桩掉 `electron.dialog` 以加载真实 vault-ipc；不启动 Electron。
 * @returns {Object} vault-ipc 导出。
 */
function loadVaultIpc() {
    const Module = require('node:module');
    const originalLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'electron') return { dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) } };
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        return require('../../src/main/vault/vault-ipc.cjs');
    } finally {
        Module._load = originalLoad;
    }
}

const { projectShelfEntry } = loadVaultIpc();
const NOW = () => '2026-12-11T00:00:00.000Z';
const ok = (value) => ({ ok: true, value });
const CHAPTERS = [
    { title: '第一章 世界', href: 'OPS/ch1.xhtml' },
    { title: '第二章 学习的本质', href: 'OPS/ch2.xhtml' },
];

function makeTempDir(t, prefix) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

async function buildZeroNavEpub() {
    const zip = new JSZip();
    zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
    zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    zip.file('OPS/content.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">readnest-r016</dc:identifier><dc:title>学习的本质</dc:title><dc:creator>安德烈·焦尔当</dc:creator><dc:language>zh</dc:language></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/></manifest><spine toc="ncx"><itemref idref="ch1"/><itemref idref="ch2"/></spine></package>`);
    zip.file('OPS/toc.ncx', '<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head/><docTitle><text>学习的本质</text></docTitle><navMap></navMap></ncx>');
    zip.file('OPS/ch1.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第一章</title></head><body><h1>第一章 世界</h1><p>正文一</p></body></html>');
    zip.file('OPS/ch2.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>第二章</title></head><body><h1>第二章 学习的本质</h1><p>正文二</p></body></html>');
    return { zip, bytes: await zip.generateAsync({ type: 'nodebuffer' }) };
}

/**
 * 按真实 OPF/spine 与 XHTML 标题推导解析器会产出的 chapters；
 * 测试文件自带结构，故只做最小只读提取，不复制生产解析器。
 */
async function readSpineChapters(zip) {
    const opf = await zip.file('OPS/content.opf').async('string');
    const manifest = new Map();
    for (const match of opf.matchAll(/<item\s+id="([^"]+)"\s+href="([^"]+)"/g)) {
        manifest.set(match[1], `OPS/${match[2]}`);
    }
    const chapters = [];
    for (const match of opf.matchAll(/<itemref\s+idref="([^"]+)"/g)) {
        const href = manifest.get(match[1]);
        const html = await zip.file(href).async('string');
        const title = /<h1[^>]*>([^<]+)<\/h1>/.exec(html)?.[1] || `第 ${chapters.length + 1} 章`;
        chapters.push({ title, href });
    }
    return chapters;
}

async function makeHarness(t) {
    const root = makeTempDir(t, 'readnest-r016-vault-');
    const appDataRoot = makeTempDir(t, 'readnest-r016-app-');
    const sourceDir = makeTempDir(t, 'readnest-r016-src-');
    const { zip, bytes } = await buildZeroNavEpub();
    const ncx = await zip.file('OPS/toc.ncx').async('string');
    assert.equal(/<navPoint\b/.test(ncx), false, '夹具必须保持 0 个 navPoint');
    const chapters = await readSpineChapters(zip);
    assert.deepEqual(chapters.map((chapter) => chapter.title), CHAPTERS.map((chapter) => chapter.title));

    const sourcePath = path.join(sourceDir, '学习的本质 (安德烈·焦尔当).epub');
    fs.writeFileSync(sourcePath, bytes);

    // 卷准入属部署真机前置；测试注入 empty 准入，只覆盖导入/提交/读取路径。
    const store = createVaultStore({
        now: NOW,
        inspectCandidate: (root) => ({ ok: true, state: 'empty', root }),
    });
    const bound = store.bind({ root, appDataRoot });
    if (!bound.ok && bound.code === 'layout-rejected-unsupported-volume') {
        t.diagnostic(`bind 被卷准入拒绝：code=${bound.code}`);
        t.skip(`环境无卷准入查询能力（${bound.code}）`);
        return null;
    }
    assert.equal(bound.ok, true);
    await store.runCommand({ type: 'init', operationId: 'op_init', expectedRevision: 0 });

    const registry = createSourceRegistry({ now: NOW });
    const registered = registry.register({ filePath: sourcePath });
    assert.equal(registered.ok, true);
    const flow = createImportFlow({ store, vaultFs: createVaultFs(), sourceRegistry: registry, now: NOW });
    return { store, registry, flow, registered, chapters, bytes };
}

test('0-navPoint EPUB 导入后投影透出 chapters，引擎目录为空时仍可取目录', async (t) => {
    const harness = await makeHarness(t);
    if (!harness) return;
    const { store, flow, registered, chapters, bytes } = harness;
    // R050 夹具随动：保留原始 0-navPoint EPUB，另生成净化载荷并绑定原书摘要。
    globalThis.DOMParser = DOMParser;
    const readerFile = await sanitizeEpubBook(new Blob([bytes]), JSZip);

    const imported = await flow.startImport({
        sourceToken: registered.value.sourceToken,
        intent: 'open',
        parse: {
            title: '学习的本质',
            author: '安德烈·焦尔当',
            format: 'epub',
            chapters,
            toc: chapters.map((chapter) => ({ label: chapter.title, href: chapter.href })),
            readerFile: new Uint8Array(await readerFile.arrayBuffer()),
            sourceSha256: sha256Hex(bytes),
        },
    });
    assert.equal(imported.result, 'imported');

    const record = store.readRecord(imported.recordId);
    assert.deepEqual(record.chapters, chapters);

    const shelfEntry = projectShelfEntry(record);
    assert.deepEqual(shelfEntry.chapters, chapters);

    const vault = {
        readSource: async ({ recordId, versionId, offset, length }) => ok((() => {
            const range = store.readSourceRange({ recordId, versionId, offset, length });
            return {
                offset: range.offset,
                length: range.length,
                totalBytes: range.totalBytes,
                sha256: range.sha256,
                format: range.format,
                base64: range.bytes.toString('base64'),
            };
        })()),
    };
    const hydrated = await hydrateVaultBook(vault, { ...shelfEntry });
    assert.equal(hydrated.file instanceof File, true);
    assert.deepEqual(hydrated.chapters, chapters);

    const toc = resolveOpenToc(hydrated, [], (items) => items);
    assert.deepEqual(toc.map((item) => item.label), chapters.map((chapter) => chapter.title));
    assert.deepEqual(toc.map((item) => item.href), chapters.map((chapter) => chapter.href));
    assert.deepEqual(resolveOpenToc(hydrated, [{ label: '引擎目录' }], (items) => items), [{ label: '引擎目录' }]);
    assert.deepEqual(resolveOpenToc(hydrated, [], (items) => items, { allowFallback: false }), [],
        '无桌面桥的网页线必须保持只认引擎目录');
    store.close();
});
