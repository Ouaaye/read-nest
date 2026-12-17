/**
 * @module core/file-importer
 * @description 电子书文件解析门面。本模块不依赖 Vue 状态，也不挂载或修改宿主 DOM。
 *
 * 数据流：
 *   File/Blob -> detectFileFormat -> 格式专用解析器 -> 统一书籍元数据
 *
 * EPUB/TXT 为本地结构化解析；PDF 仅通过 PDF.js 读取元信息与目录；
 * MOBI/AZW3/MD/FB2 通过 Foliate-js 的 makeBook() 读取书籍元数据。
 */

import { detectFileFormat, ENGINE_TYPES } from './engine-router.js';
import { generateBookFingerprint } from '../storage/fingerprint.js';
import { loadPdfJs, PDFJS_CDN_CANDIDATES } from './pdf-adapter.js';
import { DEFAULT_FOLIATE_CDN } from './foliate-adapter.js';

let zipLibraryPromise;
const EPUB_ZIP_ENTRY_DATE = new Date('1980-01-01T00:00:00.000Z');

/** 获取 JSZip 构造器；允许调用方注入，便于离线或单元测试。 */
async function getZipConstructor(Zip = globalThis.JSZip) {
  if (!Zip) {
    zipLibraryPromise ||= import('https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm')
      .catch((error) => {
        zipLibraryPromise = null;
        throw error;
      });
    Zip = (await zipLibraryPromise).default;
  }
  return Zip;
}

function xmlDocument(text) {
  if (typeof DOMParser !== 'function') throw new Error('当前环境缺少 XML 解析能力');
  return new DOMParser().parseFromString(text, 'application/xml');
}

function htmlDocument(text) {
  if (typeof DOMParser !== 'function') throw new Error('当前环境缺少 HTML 解析能力');
  return new DOMParser().parseFromString(text, 'text/html');
}

function sanitizeHtmlText(text) {
  return String(text)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>|<\/script\s*>/gi, '')
    .replace(/<[^>]*>/g, (tag) => tag
      .replace(/\son\w+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, ''))
    .replace(/<(?=script)/gi, '&lt;');
}

/**
 * 对原书或阅读副本的完整字节计算摘要，供桌面导入与重开核对。
 * @param {Blob} file 待核对字节
 * @returns {Promise<string>} 小写十六进制 SHA-256
 */
export async function sha256BookBlob(file) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * 复制 EPUB 并仅净化 XHTML/HTML 条目的脚本与事件属性。以固定顺序和元数据重打包，供桌面重开复算摘要。
 * @param {File|Blob} file EPUB 原文件
 * @param {*} [Zip] 可选 JSZip 构造器
 * @returns {Promise<Blob>} Foliate 使用的净化 EPUB 阅读副本
 */
export async function sanitizeEpubBook(file, Zip) {
  Zip = await getZipConstructor(Zip);
  const sourceZip = await Zip.loadAsync(await file.arrayBuffer());
  const rootEntry = sourceZip.file('META-INF/container.xml');
  const rootDoc = rootEntry ? xmlDocument(await rootEntry.async('string')) : null;
  const opfPath = rootDoc && !xmlElements(rootDoc, 'parsererror').length
    ? xmlElements(rootDoc, 'rootfile')[0]?.getAttribute('full-path')
    : Object.keys(sourceZip.files).find((path) => /(^|\/)content\.opf$/i.test(path));
  const opfEntry = opfPath && sourceZip.file(opfPath);
  const htmlPaths = new Set();
  if (opfEntry) {
    const opf = xmlDocument(await opfEntry.async('string'));
    for (const item of xmlElements(opf, 'item')) {
      const mediaType = item.getAttribute('media-type') || '';
      const href = item.getAttribute('href') || '';
      if (/^(application\/xhtml\+xml|text\/html)$/i.test(mediaType)
        || /\.x?html?$/i.test(href)) {
        const path = resolveZipEntryPath(opfPath, href);
        if (path) htmlPaths.add(path);
      }
    }
  }
  for (const path of Object.keys(sourceZip.files)) {
    if (/\.(?:xhtml?|html?)$/i.test(path)) htmlPaths.add(path);
  }
  const sanitizedZip = new Zip();
  const paths = Object.keys(sourceZip.files).filter((path) => path !== 'mimetype').sort();
  if (sourceZip.file('mimetype')) {
    paths.unshift('mimetype');
  }
  for (const path of paths) {
    const entry = sourceZip.files[path];
    const options = { date: EPUB_ZIP_ENTRY_DATE, createFolders: false, dir: entry.dir };
    if (entry.dir) {
      sanitizedZip.file(path, null, options);
    } else {
      const bytes = htmlPaths.has(path)
        ? new TextEncoder().encode(sanitizeHtmlText(await entry.async('string')))
        : await entry.async('uint8array');
      sanitizedZip.file(path, bytes, { ...options, compression: path === 'mimetype' ? 'STORE' : 'DEFLATE' });
    }
  }
  return sanitizedZip.generateAsync({
    type: 'blob',
    mimeType: 'application/epub+zip',
    platform: 'DOS',
  });
}

function xmlElements(doc, name) {
  return [...doc.getElementsByTagNameNS('*', name)];
}

function resolveZipEntryPath(basePath, href) {
  const base = basePath.split('/')
    .map((part) => encodeURIComponent(decodeURIComponent(part)))
    .join('/');
  const url = new URL(href, new URL(base, 'https://epub.local/'));
  if (url.origin !== 'https://epub.local') return '';
  return decodeURIComponent(url.pathname.slice(1));
}

function hrefWithFragment(basePath, href) {
  const path = resolveZipEntryPath(basePath, href);
  const fragment = href.includes('#') ? `#${href.split('#')[1]}` : '';
  return `${path}${fragment}`;
}

function pickText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(pickText).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    if (value.name) return pickText(value.name);
    return pickText(Object.values(value)[0]);
  }
  return String(value);
}

function normalizeToc(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => ({
    label: pickText(item?.label) || '(无标题)',
    href: item?.href || '',
    pageNumber: Number.isInteger(item?.pageNumber) ? item.pageNumber : null,
    subitems: normalizeToc(item?.subitems || item?.children),
  }));
}

function flattenToc(items, depth = 0, out = []) {
  for (const item of Array.isArray(items) ? items : []) {
    out.push({
      label: pickText(item.label) || '(无标题)',
      depth,
      href: item.href || '',
      pageNumber: Number.isInteger(item.pageNumber) ? item.pageNumber : null,
    });
    flattenToc(item.subitems || item.children, depth + 1, out);
  }
  return out;
}

function normalizeChapters(chapters, fallbackTitle) {
  const normalized = (Array.isArray(chapters) ? chapters : [])
    .filter((chapter) => String(chapter?.text ?? chapter?.content ?? '').trim()
      || String(chapter?.title ?? '').trim())
    .map((chapter, index) => {
      const text = String(chapter?.text ?? chapter?.content ?? '').trim();
      const title = String(chapter?.title || '').trim() || `第 ${index + 1} 章`;
      const normalized = {
        id: String(chapter?.id || `chapter-${index}`),
        title,
        text,
        content: text,
      };
      if (chapter?.href) normalized.href = String(chapter.href);
      if (chapter?.mediaType) normalized.mediaType = String(chapter.mediaType);
      if (Number.isInteger(chapter?.pageNumber)) normalized.pageNumber = chapter.pageNumber;
      return normalized;
    });
  return normalized.length
    ? normalized
    : [{
      id: 'chapter-0',
      title: String(fallbackTitle || '正文').trim() || '正文',
      text: '',
      content: '',
    }];
}

function fileBaseName(fileName, format = '') {
  const escaped = format.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = escaped ? new RegExp(`\\.${escaped}$`, 'i') : /\.[^.]+$/;
  return String(fileName || '').replace(pattern, '').trim();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);
}

/**
 * 按 EPUB container -> OPF manifest/spine 提取 XHTML 章节与内置封面。
 * @param {File|Blob} file EPUB 文件
 * @param {*} [Zip] 可选 JSZip 构造器
 * @returns {Promise<{title:string,author:string,chapters:Array<Object>,coverImage:string,sectionCount:number,toc:Array<Object>}>}
 */
export async function parseEpubBook(file, Zip) {
  Zip = await getZipConstructor(Zip);
  const zip = await Zip.loadAsync(await file.arrayBuffer());
  const container = zip.file('META-INF/container.xml');
  const rootDoc = container ? xmlDocument(await container.async('string')) : null;
  const root = rootDoc && !xmlElements(rootDoc, 'parsererror').length
    ? xmlElements(rootDoc, 'rootfile')[0]?.getAttribute('full-path')
    : '';
  const opfPath = root
    || Object.keys(zip.files).find((path) => /(^|\/)content\.opf$/i.test(path))
    || Object.keys(zip.files).find((path) => /\.opf$/i.test(path));
  if (!opfPath || !zip.file(opfPath)) throw new Error('EPUB 缺少有效的 OPF 书籍目录');

  const opf = xmlDocument(await zip.file(opfPath).async('string'));
  if (xmlElements(opf, 'parsererror').length) throw new Error('EPUB 的 OPF 目录格式无效');
  const items = xmlElements(opf, 'item');
  const metadata = xmlElements(opf, 'metadata')[0] || opf;
  const metadataText = (name) => xmlElements(metadata, name)
    .map((node) => node.textContent.trim())
    .find(Boolean) || '';
  const coverId = xmlElements(opf, 'meta')
    .find((node) => node.getAttribute('name') === 'cover')
    ?.getAttribute('content');
  const cover = items.find((node) => (node.getAttribute('properties') || '')
    .split(/\s+/)
    .includes('cover-image'))
    || items.find((node) => coverId && node.getAttribute('id') === coverId);

  let coverImage = '';
  if (cover?.getAttribute('href')) {
    const imagePath = resolveZipEntryPath(opfPath, cover.getAttribute('href'));
    const entry = imagePath && zip.file(imagePath);
    const mime = cover.getAttribute('media-type') || 'image/jpeg';
    if (entry && /^image\/(jpeg|png|gif|webp|avif)$/i.test(mime)) {
      coverImage = `data:${mime};base64,${await entry.async('base64')}`;
    }
  }

  const manifest = new Map(items.map((item) => [item.getAttribute('id'), item]));
  const toc = [];
  const navItem = items.find((item) => (item.getAttribute('properties') || '')
    .split(/\s+/)
    .includes('nav'));
  const ncxItem = items.find((item) => item.getAttribute('media-type') === 'application/x-dtbncx+xml');
  const navigation = navItem || ncxItem;
  if (navigation) {
    const navPath = resolveZipEntryPath(opfPath, navigation.getAttribute('href'));
    const entry = zip.file(navPath);
    if (entry) {
      const nav = xmlDocument(await entry.async('string'));
      if (navItem) {
        const node = xmlElements(nav, 'nav')
          .find((item) => (item.getAttribute('epub:type') || item.getAttribute('type') || '')
            .split(/\s+/)
            .includes('toc'))
          || xmlElements(nav, 'nav')[0];
        for (const anchor of node ? xmlElements(node, 'a') : []) {
          const href = anchor.getAttribute('href');
          if (href) {
            toc.push({
              label: anchor.textContent.trim(),
              href: hrefWithFragment(navPath, href),
            });
          }
        }
      } else {
        for (const point of xmlElements(nav, 'navPoint')) {
          const src = xmlElements(point, 'content')[0]?.getAttribute('src');
          if (src) {
            toc.push({
              label: xmlElements(point, 'text')[0]?.textContent?.trim() || '',
              href: hrefWithFragment(navPath, src),
            });
          }
        }
      }
    }
  }

  const spineRefs = xmlElements(opf, 'itemref');
  const ordered = spineRefs.map((ref) => manifest.get(ref.getAttribute('idref'))).filter(Boolean);
  const readingItems = ordered.length
    ? ordered
    : items.filter((item) => /application\/(xhtml\+xml|xml)/i.test(item.getAttribute('media-type') || ''));
  const chapters = [];
  for (const item of readingItems) {
    const href = item.getAttribute('href');
    const entryPath = href && resolveZipEntryPath(opfPath, href);
    const entry = entryPath && zip.file(entryPath);
    if (!entry || entry.dir) continue;
    const doc = htmlDocument(await entry.async('string'));
    const heading = [...doc.getElementsByTagName('*')]
      .find((node) => /^(h1|h2|h3)$/i.test(node.tagName));
    const titleNode = doc.getElementsByTagName('title')[0];
    const title = heading?.textContent?.trim()
      || titleNode?.textContent?.trim()
      || `第 ${chapters.length + 1} 章`;
    for (const name of ['script', 'style', 'svg', 'nav', 'head']) {
      [...doc.getElementsByTagName(name)].forEach((node) => node.parentNode?.removeChild(node));
    }
    const body = doc.getElementsByTagName('body')[0];
    const content = (body?.textContent || doc.documentElement?.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!content) continue;
    chapters.push({
      title,
      content,
      href: entryPath,
      mediaType: item.getAttribute('media-type') || 'application/xhtml+xml',
    });
  }
  if (!chapters.length) throw new Error('EPUB 没有可读取的章节正文');

  return {
    title: metadataText('title'),
    author: metadataText('creator'),
    chapters,
    coverImage,
    // chapters 会跳过空正文文件，spine/manifest 顺序项才是可靠的渲染 section 数。
    sectionCount: readingItems.length,
    toc: toc.length
      ? toc
      : chapters.map((chapter) => ({ label: chapter.title, href: chapter.href })),
  };
}

/** 兼容旧调用名。 */
export const parseEpubWithImages = parseEpubBook;

function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('gb18030').decode(bytes);
  }
}

function splitPlainText(content) {
  const heading = /^[ \t]*(?:(?:第[零〇一二三四五六七八九十百千万\d]+[章节回卷部篇集][^\n]*)|(?:chapter\s+\d+\b[^\n]*)|(?:part\s+\d+\b[^\n]*)|(?:#{1,6}[^\S\n]+[^\n]+))[ \t]*$/gim;
  const matches = [...content.matchAll(heading)];
  if (matches.length) {
    const chapters = [];
    if (matches[0].index > 0) {
      const prologue = content.slice(0, matches[0].index).trim();
      if (prologue) chapters.push({ title: '序言', content: prologue });
    }
    for (let index = 0; index < matches.length; index++) {
      const start = matches[index].index;
      const end = index + 1 < matches.length ? matches[index + 1].index : content.length;
      chapters.push({
        title: matches[index][0].trim().replace(/^#+\s*/, ''),
        content: content.slice(start, end).trim(),
      });
    }
    return chapters;
  }

  const paragraphs = content.split(/\n\s*\n/).map((text) => text.trim()).filter(Boolean);
  const chapters = [];
  let chunk = '';
  for (const paragraph of paragraphs) {
    if (chunk && chunk.length + paragraph.length > 12000) {
      chapters.push({ title: `第 ${chapters.length + 1} 节`, content: chunk });
      chunk = '';
    }
    chunk += `${chunk ? '\n\n' : ''}${paragraph}`;
  }
  if (chunk) chapters.push({ title: `第 ${chapters.length + 1} 节`, content: chunk });
  return chapters;
}

/**
 * 将纯文本切分为章节；没有稳定标题时按段落与长度分组。
 * @param {string} content 已解码正文
 * @returns {Array<{title:string,content:string}>}
 */
export function parsePlainTextChapters(content) {
  const normalized = String(content || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!normalized) throw new Error('TXT 文件中没有可读取的正文');
  return splitPlainText(normalized);
}

/** 解码并切分 TXT 文件。 */
export async function parseTextBook(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const content = decodeText(bytes);
  return { title: '', author: '', chapters: parsePlainTextChapters(content) };
}

/** 向后兼容的 EPUB 封面提取接口。 */
export async function extractEpubCover(file, Zip) {
  return (await parseEpubBook(file, Zip)).coverImage;
}

/** 将 TXT 章节打包成标准 EPUB，继续复用 Foliate 的真实 EPUB 渲染链路。 */
export async function textChaptersToEpub(title, chapters, Zip) {
  const Constructor = await getZipConstructor(Zip);
  const zip = new Constructor();
  const esc = (value) => escapeHtml(value).replaceAll('&#39;', '&apos;');
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const id = await generateBookFingerprint(title, chapters);
  const manifest = chapters.map((_, index) => `<item id="ch${index}" href="ch${index}.xhtml" media-type="application/xhtml+xml"/>`).join('');
  const spine = chapters.map((_, index) => `<itemref idref="ch${index}"/>`).join('');
  zip.file('OPS/content.opf', `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${id}</dc:identifier><dc:title>${esc(title)}</dc:title><dc:language>zh</dc:language><meta property="dcterms:modified">2000-01-01T00:00:00Z</meta></metadata><manifest>${manifest}<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/></manifest><spine>${spine}</spine></package>`);
  zip.file('OPS/nav.xhtml', `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>目录</title></head><body><nav epub:type="toc"><ol>${chapters.map((chapter, index) => `<li><a href="ch${index}.xhtml">${esc(chapter.title)}</a></li>`).join('')}</ol></nav></body></html>`);
  chapters.forEach((chapter, index) => zip.file(
    `OPS/ch${index}.xhtml`,
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>${esc(chapter.title)}</title></head><body><h1>${esc(chapter.title)}</h1>${chapter.content.split('\n').map((line) => `<p>${esc(line) || '&#160;'}</p>`).join('')}</body></html>`,
  ));
  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/epub+zip',
    compression: 'DEFLATE',
  });
}

async function buildPdfToc(pdf) {
  try {
    const outline = await pdf.getOutline();
    if (!outline) return [];
    const walk = async (items) => {
      const output = [];
      for (const item of items) {
        let pageNumber = null;
        try {
          let destination = item.dest;
          if (typeof destination === 'string') destination = await pdf.getDestination(destination);
          if (Array.isArray(destination)) {
            pageNumber = (await pdf.getPageIndex(destination[0])) + 1;
          }
        } catch {
          // 个别目录项可能指向已损坏或不存在的页面，保留标题即可。
        }
        output.push({
          label: item.title,
          pageNumber,
          children: await walk(item.items || []),
        });
      }
      return output;
    };
    return await walk(outline);
  } catch {
    return [];
  }
}

/**
 * 将 PDF 第 1 页栅格化为书架封面。
 *
 * Canvas 不挂载到文档，仅用于一次性离屏绘制；封面导出失败时静默回落为
 * 书脊渐变色块，不阻断 PDF 正文导入。
 *
 * @param {Object} pdf PDF.js document proxy
 * @param {{
 *   document?: Document,
 *   createCanvas?: Function,
 *   pdfCoverScale?: number,
 *   pdfCoverPixelRatio?: number
 * }} [options]
 * @returns {Promise<string>} JPEG DataURL，失败时为空字符串
 */
export async function renderPdfCover(pdf, options = {}) {
  const documentRef = options.document || globalThis.document;
  const createCanvas = options.createCanvas
    || (() => documentRef?.createElement?.('canvas'));
  let page;
  try {
    if (!pdf?.getPage || typeof createCanvas !== 'function') return '';
    page = await pdf.getPage(1);
    const requestedScale = Number(options.pdfCoverScale);
    const scale = Number.isFinite(requestedScale)
      ? Math.min(2, Math.max(0.1, requestedScale))
      : 0.45;
    const viewport = page.getViewport({ scale });
    const canvas = createCanvas();
    if (!canvas?.getContext) return '';
    const pixelRatio = Math.max(1, Number(options.pdfCoverPixelRatio) || 1);
    canvas.width = Math.max(1, Math.ceil(viewport.width * pixelRatio));
    canvas.height = Math.max(1, Math.ceil(viewport.height * pixelRatio));
    const context = canvas.getContext('2d');
    if (!context) return '';
    context.save();
    context.scale(pixelRatio, pixelRatio);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, viewport.width, viewport.height);
    const renderTask = page.render({ canvasContext: context, viewport });
    if (renderTask?.promise) await renderTask.promise;
    else await renderTask;
    context.restore();
    const dataUrl = canvas.toDataURL?.('image/jpeg', 0.8) || '';
    return dataUrl.startsWith('data:image/jpeg') ? dataUrl : '';
  } catch {
    return '';
  } finally {
    try {
      page?.cleanup?.();
    } catch {
      // 页面清理失败不影响已完成的导入事务。
    }
  }
}

/** 大端字节读取工具：PalmDB 与 MOBI/EXTH 头部均为大端序。 */
function readUint16BE(bytes, offset) {
  return ((bytes[offset] << 8) | bytes[offset + 1]) >>> 0;
}

function readUint32BE(bytes, offset) {
  return (
    ((bytes[offset] << 24)
      | (bytes[offset + 1] << 16)
      | (bytes[offset + 2] << 8)
      | bytes[offset + 3])
    >>> 0
  );
}

/** 按魔数嗅探封面图像 MIME；仅接受浏览器可直接渲染的位图格式。 */
function sniffImageMime(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50
    && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49
    && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return 'image/gif';
  }
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49
    && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp';
  }
  return '';
}

/** 分块转 Base64，避免 String.fromCharCode 一次性吃下超大参数列表。 */
function uint8ToBase64(bytes) {
  if (typeof btoa !== 'function') return '';
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

/**
 * 从 MOBI/AZW3 的 PalmDB 记录 0 中解析 EXTH Record 201（CoverOffset），
 * 并按 first_image_index 定位封面图像 Record 的二进制切片，转为 Base64 DataURL。
 *
 * 该管线独立于 Foliate makeBook()（后者只消费正文流，不暴露 MOBI 资源池）。
 * 任何一步失败——无 MOBI 头、无 EXTH、无 201 标签、记录越界或图像魔数不识别——
 * 一律返回 null，由调用方优雅回落到首字母书脊色块，绝不阻断整书导入。
 *
 * @param {File|Blob|ArrayBuffer} fileOrBuffer MOBI/AZW3 文件或其原始缓冲。
 * @returns {Promise<string|null>} JPEG/PNG/GIF/WebP DataURL；无封面或异常时为 null。
 */
export async function parseMobiCoverImage(fileOrBuffer) {
  try {
    const buffer = fileOrBuffer instanceof ArrayBuffer
      ? fileOrBuffer
      : await fileOrBuffer.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    // 76~77 为记录数，78 起为记录偏移表；不足则不可能是合法 PalmDB。
    if (bytes.length < 86) return null;
    const recordCount = readUint16BE(bytes, 76);
    if (recordCount < 1) return null;

    const recordSlots = Math.min(
      recordCount,
      Math.floor((bytes.length - 78) / 8),
    );
    const offsets = [];
    for (let index = 0; index < recordSlots; index += 1) {
      offsets.push(readUint32BE(bytes, 78 + index * 8));
    }
    const recordZero = offsets[0];
    if (recordZero === undefined || recordZero >= bytes.length) return null;

    // 记录 0 须携带 "MOBI" 魔数；纯 PalmDOC（TEXtREAd）无 MOBI 头时放弃。
    if (bytes.length < recordZero + 132) return null;
    if (!(bytes[recordZero + 16] === 0x4d && bytes[recordZero + 17] === 0x4f
      && bytes[recordZero + 18] === 0x42 && bytes[recordZero + 19] === 0x49)) {
      return null;
    }

    const mobiHeaderLength = readUint32BE(bytes, recordZero + 20);
    // first_image_index 在 MOBI 头相对偏移 92（记录 0 内 108）；exth_flags 相对偏移 112。
    if (mobiHeaderLength < 96) return null;
    const firstImageIndex = readUint32BE(bytes, recordZero + 108);
    if (mobiHeaderLength < 116 || !(readUint32BE(bytes, recordZero + 128) & 0x40)) {
      return null;
    }

    // EXTH 头紧跟 MOBI 头之后，记录区按 (type, length, data) 三元组线性排布。
    const exthStart = recordZero + 16 + mobiHeaderLength;
    if (bytes.length < exthStart + 12) return null;
    const exthSignature = 'EXTH';
    for (let index = 0; index < 4; index += 1) {
      if (bytes[exthStart + index] !== exthSignature.charCodeAt(index)) return null;
    }
    const exthLength = readUint32BE(bytes, exthStart + 4);
    const exthRecordCount = readUint32BE(bytes, exthStart + 8);
    const exthEnd = exthStart + exthLength;
    if (exthLength < 12 || exthEnd > bytes.length) return null;

    let coverOffset = -1;
    let cursor = exthStart + 12;
    for (let index = 0; index < exthRecordCount && cursor + 8 <= exthEnd; index += 1) {
      const tag = readUint32BE(bytes, cursor);
      const tagLength = readUint32BE(bytes, cursor + 4);
      if (tagLength < 8) return null;
      if (tag === 201 && tagLength >= 12 && coverOffset < 0) {
        coverOffset = readUint32BE(bytes, cursor + 8);
      }
      cursor += tagLength;
    }

    // 封面 Record 号 = first_image_index + CoverOffset，必须落在记录表内。
    const coverRecord = firstImageIndex + coverOffset;
    if (coverOffset < 0 || !offsets[coverRecord]) return null;
    const start = offsets[coverRecord];
    const end = coverRecord + 1 < offsets.length
      ? offsets[coverRecord + 1]
      : bytes.length;
    if (!Number.isSafeInteger(start) || start >= end || end > bytes.length) return null;

    // 个别制书工具会在图像记录前垫两个 0x00；魔数不匹配时跳过前导零再嗅探。
    let image = bytes.subarray(start, end);
    let mime = sniffImageMime(image);
    if (!mime && image.length >= 4 && image[0] === 0 && image[1] === 0) {
      mime = sniffImageMime(image.subarray(2));
      if (mime) image = image.subarray(2);
    }
    if (!mime) return null;

    const base64 = uint8ToBase64(image);
    return base64 ? `data:${mime};base64,${base64}` : null;
  } catch {
    return null;
  }
}

/**
 * 读取 PDF 基础元信息、书签目录与首屏封面，不创建 TextLayer 或宿主容器。
 * @param {File|Blob} file PDF 文件
 * @param {{pdfjsCdns?:string[],loadTimeout?:number,fileName?:string,pdfCoverScale?:number}} [options]
 */
export async function parsePdfFile(file, options = {}) {
  const cdns = Array.isArray(options.pdfjsCdns) && options.pdfjsCdns.length
    ? options.pdfjsCdns
    : PDFJS_CDN_CANDIDATES;
  const pdfjs = await loadPdfJs(cdns, options.loadTimeout);
  const buffer = await file.arrayBuffer();
  let pdf;
  try {
    pdf = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
    let info = {};
    try {
      info = (await pdf.getMetadata()).info || {};
    } catch {
      // 元数据不是打开 PDF 的必需条件。
    }
    const fileName = options.fileName || file.name || '';
    const coverImage = await renderPdfCover(pdf, options);
    return {
      title: String(info.Title || fileBaseName(fileName, 'pdf')).trim(),
      author: String(info.Author || '').trim(),
      cover: coverImage || null,
      coverImage,
      numPages: pdf.numPages,
      toc: await buildPdfToc(pdf),
    };
  } finally {
    await pdf?.destroy?.().catch?.(() => {});
  }
}

function materializeFile(file, fileName) {
  if (typeof File === 'undefined') return file;
  if (file instanceof File && (!fileName || file.name === fileName)) return file;
  return new File([file], fileName || 'book.bin', { type: file.type || '' });
}

async function parseWithFoliate(file, route, options = {}) {
  const base = String(options.foliateCdnBase || DEFAULT_FOLIATE_CDN).replace(/\/$/, '');
  const importer = options.importer || ((url) => import(/* @vite-ignore */ url));
  const viewModule = await importer(`${base}/view.js`);
  if (typeof viewModule.makeBook !== 'function') throw new Error('Foliate-js 未导出 makeBook()');
  const fileName = options.fileName || file.name || `book.${route.format}`;
  const book = await viewModule.makeBook(materializeFile(file, fileName));
  const metadata = book?.metadata || {};
  // MOBI/AZW3 的封面藏在 PalmDB EXTH 201 记录里，makeBook 只消费正文流不提供资源池；
  // 解析失败静默返回 null，书架自动回落首字母书脊色块，不阻断导入。
  const coverImage = (route.format === 'mobi' || route.format === 'azw3')
    ? await parseMobiCoverImage(file)
    : null;
  return {
    title: pickText(metadata.title),
    author: pickText(metadata.author),
    cover: coverImage || null,
    coverImage: coverImage || '',
    toc: normalizeToc(book?.toc),
    sectionCount: Array.isArray(book?.sections) ? book.sections.length : null,
  };
}

function totalSize(file) {
  const size = Number(file?.size);
  return Number.isFinite(size) && size >= 0 ? size : 0;
}

/**
 * 统一电子书解析入口。
 * @param {File|Blob} file 用户上传的文件对象
 * @param {{
 *   fileName?: string,
 *   Zip?: *,
 *   importer?: Function,
 *   foliateCdnBase?: string,
 *   pdfjsCdns?: string[],
 *   loadTimeout?: number
 * }} [options]
 * @returns {Promise<{
 *   title: string,
 *   author: string,
 *   cover: string|null,
 *   format: string,
 *   chapters: Array<{id:string,title:string,text:string,content:string,href?:string}>,
 *   totalSize: number,
 *   engineType: string,
 *   mimeType: string,
 *   toc: Array<Object>,
 *   coverImage: string,
 *   sectionCount?: number,
 *   numPages?: number,
 *   readerFile?: Blob,
 *   readerFileName?: string
 * }>}
 */
export async function parseBookFile(file, options = {}) {
  if (!file || typeof file.arrayBuffer !== 'function') {
    throw new Error('电子书解析失败：需要 File 或 Blob 对象');
  }
  const fileName = String(options.fileName || file.name || '');
  const route = await detectFileFormat(file, fileName);
  let parsed;
  if (route.format === 'epub') {
    const readerFile = await sanitizeEpubBook(file, options.Zip);
    parsed = await parseEpubBook(readerFile, options.Zip);
    parsed.readerFile = readerFile;
  } else if (route.format === 'txt') {
    parsed = await parseTextBook(file);
  } else if (route.format === 'pdf') {
    parsed = await parsePdfFile(file, { ...options, fileName });
  } else {
    parsed = await parseWithFoliate(file, route, { ...options, fileName });
  }

  const baseName = fileBaseName(fileName, route.format) || '未命名书籍';
  const title = String(parsed.title || baseName).trim() || '未命名书籍';
  const author = String(parsed.author || '').trim();
  let toc = flattenToc(normalizeToc(parsed.toc));
  const chapterSource = Array.isArray(parsed.chapters) && parsed.chapters.length
    ? parsed.chapters
    : toc.length
      ? toc.map((item) => ({ title: item.label, content: item.label, href: item.href }))
      : [{ title, content: `${title}|${totalSize(file)}` }];
  const chapters = normalizeChapters(chapterSource, title);
  if (!toc.length && route.format === 'txt') {
    toc = chapters.map((chapter, index) => ({ label: chapter.title, href: String(index) }));
  }
  const cover = parsed.coverImage || parsed.cover || null;
  const result = {
    title,
    author,
    cover: cover || null,
    coverImage: cover || '',
    format: route.format,
    engineType: route.engineType,
    mimeType: route.mimeType,
    chapters,
    toc,
    totalSize: totalSize(file),
  };

  if (Number.isSafeInteger(parsed.sectionCount) && parsed.sectionCount > 0) {
    result.sectionCount = parsed.sectionCount;
  }
  if (Number.isSafeInteger(parsed.numPages) && parsed.numPages > 0) {
    result.numPages = parsed.numPages;
  }
  if (route.format === 'txt') {
    result.readerFile = await textChaptersToEpub(title, chapters, options.Zip);
    result.readerFileName = `${baseName}.epub`;
  } else if (route.format === 'epub') {
    result.readerFile = parsed.readerFile;
    result.readerFileName = fileName || `${baseName}.epub`;
  }
  return result;
}
