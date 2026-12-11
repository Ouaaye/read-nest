/**
 * @module services/export-service
 * @description
 * 将书籍基础元数据与 book.notes 序列化为通用 Markdown：
 * YAML Frontmatter + 按章节分组的笔记 + 可返回阅读器的 Deep Link。
 *
 * generateBookMarkdown 与 buildDeepLink 为纯函数：
 * 不读取 DOM、当前时间、IndexedDB 或 book.chapters，不修改输入对象。
 * 时间统一以 UTC 格式输出，确保相同输入在不同设备上得到相同文本。
 *
 * exportBookNotesAsFile 是唯一包含浏览器副作用的边界：
 * 使用 Blob、临时对象 URL 和下载链接触发文件下载。
 *
 * Deep Link 使用 book、ch、note 查询参数，其中 ch 为从 0 开始的章节索引。
 * 阅读器路由应在书籍加载完成后解析这些参数并定位笔记。
 * 未提供 domain 时，纯序列化函数使用根相对地址 "/"；跨应用回跳时，
 * 调用方应提供稳定的 HTTPS 阅读器地址。
 */

/** 当前支持的导出目标；后续可扩展，但不静默接受未知目标。 */
const SUPPORTED_TARGET = 'markdown';

/** 缺失或无效笔记时间的确定性展示值，不使用导出时间冒充创建时间。 */
const UNKNOWN_TIME = '时间未知';

/** 对象 URL 延迟释放时间，为浏览器启动下载保留窗口。 */
const DOWNLOAD_URL_LIFETIME_MS = 60_000;

/** 文件名书名部分最多保留 80 个 Unicode 码点，为扩展名和日期预留空间。 */
const MAX_FILENAME_TITLE_LENGTH = 80;

/** 冷备份格式版本；导入时只接受当前明确支持的版本。 */
const BACKUP_SCHEMA_VERSION = 2;

/** JSON 中二进制与 Date 的命名空间标记，避免与普通业务字段混淆。 */
const BACKUP_TYPE_KEY = '__wereadBackupType';

/** v2 备份允许出现的顶层字段。 */
const BACKUP_KEYS = new Set([
    'schemaVersion',
    'exportedAt',
    'books',
    'settings',
    'logs',
    'vocabulary',
]);

/** 冷备份书籍元数据白名单；大正文、原书文件、封面二进制与临时 UI 状态不在其中。 */
const BACKUP_BOOK_FIELDS = Object.freeze([
    'id', 'title', 'author', 'cover', 'format', 'engineType', 'mimeType', 'fileSize',
    'readingStatus', 'readingProgress', 'currentChapter', 'currentChapterTrusted',
    'sectionCount', 'numPages', 'progress', 'totalChapters', 'currentPage', 'totalPages',
    'readMinutes', 'readStart', 'readingEnd', 'readCount', 'createdAt', 'updatedAt',
    'lastReadAt', 'lastReadTime', 'lastLocation', 'lastCfi', 'lastPage',
    'lastChapterTitle', 'progressUpdatedAt', 'finishedAt', 'isFinished',
    'tags', 'categoryTags', 'isPinned', 'pinnedAt',
    'isDeleted', 'isPlaceholder', 'wishAddedAt', 'wishMerge', 'mergedIntoBookId',
    'mergedAt', 'folderId', 'folders', 'finishHistory', 'aiModel', 'noteCount',
]);

/** 冷备份笔记白名单；与文件金库 NOTE_FIELDS 保持兼容，但不读取章节正文。 */
const BACKUP_NOTE_FIELDS = Object.freeze([
    'id', 'chapterIndex', 'chapterIndexTrusted', 'chapterTitle', 'pIdx', 'startOffset',
    'endOffset', 'cfi', 'color', 'styleType', 'createdAt', 'updatedAt', 'isDeleted',
    'quote', 'comment', 'text', 'content', 'thought', 'note', 'style', 'chapter',
    'page', 'location', 'progress',
]);

/** 冷备份阅读日志白名单。 */
const BACKUP_LOG_FIELDS = Object.freeze([
    'date', 'readMinutes', 'notesCreated', 'updatedAt',
]);

/** 递归投影时永不读取的字段名，避免嵌套临时状态重新进入快照。 */
const PROJECTION_FORBIDDEN_KEYS = new Set([
    'chapters', 'file', 'coverImage', 'sections', 'readerFile', 'sourceFile',
    'bookFile', 'temp', 'tempState', 'selection',
]);

/**
 * @typedef {Object} ExportOptions
 * @property {string} [target='markdown'] 导出目标，目前仅支持 markdown。
 * @property {string} [domain='/'] HTTP(S) 阅读器地址，或以单个 "/" 开头的路径。
 * @property {string} [aiModel] Frontmatter 中的 AI 模型名称。
 */

/**
 * 判断是否为可读取的对象。
 *
 * @param {*} value 待检查值。
 * @returns {boolean} 是否为非数组对象。
 */
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 获取文本，拒绝隐式序列化对象或 Blob。
 *
 * @param {*} value 原始值。
 * @param {string} [fallback=''] 缺失时的默认值。
 * @returns {string} 文本。
 */
function stringValue(value, fallback = '') {
    return typeof value === 'string' ? value : fallback;
}

/**
 * 将用户文本转换为单行元数据。
 *
 * @param {*} value 原始值。
 * @param {string} [fallback=''] 空值默认值。
 * @returns {string} 无控制字符及换行的文本。
 */
function singleLine(value, fallback = '') {
    const result = stringValue(value)
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    return result || fallback;
}

/**
 * 标准化正文换行，移除不适合文本导出的控制字符。
 *
 * @param {*} value 原始正文。
 * @returns {string} 清理后的文本。
 */
function cleanText(value) {
    return stringValue(value)
        .replace(/\r\n?/g, '\n')
        .replace(/[\u2028\u2029]/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
        .trim();
}

/**
 * 将输入作为普通文本转义，防止笔记意外变为 HTML、标题、链接或引用块。
 *
 * @param {string} value 普通文本。
 * @returns {string} Markdown 安全文本。
 */
function escapeMarkdown(value) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\\/g, '\\\\')
        .replace(/([`*_{}\[\]()#!|~])/g, '\\$1')
        // 防止行首列表标记将纯文本变成列表。
        .replace(/^([ \t]*)([-+])(?=\s)/gm, '$1\\$2')
        .replace(/^([ \t]*\d+)([.)])(?=\s)/gm, '$1\\$2')
        .replace(/^([ \t]*)(=+)(?=\s*$)/gm, '$1\\$2');
}

/**
 * 生成 YAML 双引号标量。
 *
 * JSON 字符串转义与 YAML 双引号标量兼容；额外转义 YAML 特殊换行字符，
 * 防止读取器将 U+0085 / U+2028 / U+2029 解释为实际换行。
 *
 * @param {string} value 原始字符串。
 * @returns {string} 包含双引号的 YAML 标量。
 */
function yamlString(value) {
    return JSON.stringify(value).replace(
        /[\u007f-\u009f\u2028\u2029]/g,
        (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

/**
 * 获取非负整数坐标；缺失或无效值安全回退为 0。
 *
 * @param {*} value 原始坐标。
 * @returns {number} 非负安全整数。
 */
function indexValue(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * 解析明确时区的时间或 Unix 毫秒时间戳。
 *
 * 不接受依赖宿主区域设置的日期字符串；YYYY-MM-DD 按 UTC 零点解释。
 *
 * @param {*} value 时间值。
 * @returns {Date|null} 有效时间或 null。
 */
function parseDate(value) {
    if (typeof value === 'number') {
        if (!Number.isFinite(value) || value < 0) return null;
        const date = new Date(value);
        return Number.isFinite(date.getTime()) ? date : null;
    }

    if (typeof value !== 'string') return null;

    const input = value.trim();
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(input);
    const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input);
    if (!dateOnly && !timestamp) return null;

    // 先验证日期部分，避免 2 月 30 日被 Date 自动滚动为 3 月。
    const calendarDate = input.slice(0, 10);
    const calendarCheck = new Date(`${calendarDate}T00:00:00.000Z`);
    if (
        !Number.isFinite(calendarCheck.getTime()) ||
        calendarCheck.toISOString().slice(0, 10) !== calendarDate
    ) {
        return null;
    }

    const date = new Date(dateOnly ? `${input}T00:00:00.000Z` : input);
    return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * 格式化笔记时间，优先创建时间，其次更新时间。
 *
 * @param {Object} note 笔记。
 * @returns {string} UTC 时间 YYYY-MM-DD HH:mm:ss，或“时间未知”。
 */
function noteTimestamp(note) {
    const date = parseDate(note.createdAt) || parseDate(note.updatedAt);
    return date ? date.toISOString().slice(0, 19).replace('T', ' ') : UNKNOWN_TIME;
}

/**
 * 格式化元数据日期。
 *
 * @param {*} value 原始日期。
 * @returns {string} YYYY-MM-DD 或空字符串。
 */
function dateField(value) {
    const date = parseDate(value);
    return date ? date.toISOString().slice(0, 10) : '';
}

/**
 * 格式化阅读进度。
 *
 * 数字约定为 0–100 百分比，不猜测 0–1 比例；例如 0.85 表示 0.85%。
 * 缺失时，已读完状态返回 100%，其他状态返回 0%。
 *
 * @param {*} value readingProgress 字段。
 * @param {string} status 阅读状态。
 * @returns {string} 百分比字符串。
 */
function progressField(value, status) {
    let progress = value;

    if (typeof value === 'string' && /^\d+(?:\.\d+)?%?$/.test(value.trim())) {
        progress = Number(value.trim().replace(/%$/, ''));
    }

    if (typeof progress !== 'number' || !Number.isFinite(progress)) {
        progress = ['已读完', '已读', 'finished', 'completed'].includes(status) ? 100 : 0;
    }

    return `${Number(Math.min(100, Math.max(0, progress)).toFixed(2))}%`;
}

/**
 * 提取轻量封面引用。
 *
 * 只读取轻量 `cover` 字符串，永不读取 `coverImage` 二进制/DataURL 字段。
 * 不将 DataURL、Blob 对象、临时 blob: URL 或 javascript: URL 放进导出文件。
 * 缺失时返回空字符串；可以保留 HTTPS 路径、本地相对路径或颜色标记。
 *
 * @param {Object} book 书籍对象。
 * @returns {string} 封面引用。
 */
function coverField(book) {
    const cover = singleLine(book.cover);
    return cover && !/^(?:data|blob|javascript):/i.test(cover) ? cover : '';
}

/**
 * 复制有效笔记并稳定排序，不访问章节正文。
 *
 * @param {Object} book 书籍对象。
 * @returns {Array<Object>} 独立的规范化笔记。
 */
function collectNotes(book) {
    if (!Array.isArray(book.notes)) return [];

    return book.notes
        .map((note, order) => {
            if (!isObject(note) || note.isDeleted === true) return null;

            const quote = cleanText(note.quote);
            const comment = cleanText(note.comment);
            if (!quote && !comment) return null;

            return {
                id: stringValue(note.id),
                chapterIndex: indexValue(note.chapterIndex),
                chapterTitle: singleLine(note.chapterTitle),
                pIdx: indexValue(note.pIdx),
                startOffset: indexValue(note.startOffset),
                quote,
                comment,
                timestamp: noteTimestamp(note),
                order,
            };
        })
        .filter(Boolean)
        .sort((a, b) =>
            a.chapterIndex - b.chapterIndex ||
            a.pIdx - b.pIdx ||
            a.startOffset - b.startOffset ||
            a.order - b.order,
        );
}

/**
 * 生成一个笔记的 Markdown 块。
 *
 * @param {Object} note 已规范化的笔记。
 * @param {string} domain 阅读器地址。
 * @param {string} bookId 书籍 ID。
 * @returns {string} Markdown 笔记块。
 */
function renderNote(note, domain, bookId) {
    const url = buildDeepLink(domain, bookId, note.chapterIndex, note.id);
    const timestampLink = `[${note.timestamp}](${url})`;
    const quote = escapeMarkdown(note.quote);

    if (!note.comment) {
        return `${quote}\n\n*${timestampLink}*`;
    }

    // 想法采用硬换行；空行也加缩进，避免内容跳出当前笔记的视觉范围。
    const comment = escapeMarkdown(note.comment).replace(/\n/g, '  \n');
    const heading = `💡 **${timestampLink} 发表想法**：${comment}`;

    // 每一行都添加引用标记，包括原文中的空行，防止多行引用提前结束。
    const quoted = quote
        ? quote.split('\n').map((line) => line ? `> ${line}` : '>').join('\n')
        : '';

    // 引用块末尾保留一行独立 `>`，在 Obsidian 中形成向下延伸的卡片式竖线留白。
    return quoted ? `${heading}\n${quoted}\n>` : heading;
}

/**
 * 构造阅读器反向跳转 URL。
 *
 * 保留 domain 的路径和已有业务查询参数，覆盖 book/ch/note，移除旧 fragment。
 * 拒绝 javascript:、data: 及带账号密码的 URL；参数由 URLSearchParams 编码。
 * 额外编码括号，保证返回值可以安全放入 Markdown 链接目标。
 *
 * @param {string} domain HTTP(S) 阅读器地址，或根相对路径，如 "/"、"/reader/"。
 * @param {string} bookId 稳定书籍指纹；缺失时可传空字符串。
 * @param {number} chapterIndex 从 0 开始的非负安全整数。
 * @param {string} noteId 笔记 ID；历史笔记缺失时可传空字符串。
 * @returns {string} 含 book、ch、note 查询参数的 URL。
 * @throws {TypeError} 地址、标识类型或章节索引无效。
 * @example
 * buildDeepLink('https://reader.example/', 'bk_st_a1b2c3d4', 3, 'note-1');
 */
export function buildDeepLink(domain, bookId, chapterIndex, noteId) {
    if (
        typeof domain !== 'string' ||
        typeof bookId !== 'string' ||
        typeof noteId !== 'string'
    ) {
        throw new TypeError('domain、bookId 和 noteId 必须是字符串。');
    }

    if (!Number.isSafeInteger(chapterIndex) || chapterIndex < 0) {
        throw new TypeError('chapterIndex 必须是非负安全整数。');
    }

    const address = domain.trim();
    if (!address || /[\\\u0000-\u0020\u007f]/.test(address)) {
        throw new TypeError('domain 不能为空或包含空白、控制字符及反斜杠。');
    }

    const relative = address.startsWith('/') && !address.startsWith('//');
    if (!relative && !/^https?:\/\//i.test(address)) {
        throw new TypeError('domain 必须是 HTTP(S) 地址或根相对路径。');
    }

    const url = new URL(address, 'https://export.invalid');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
        throw new TypeError('不支持该阅读器地址。');
    }

    url.hash = '';
    url.searchParams.set('book', bookId);
    url.searchParams.set('ch', String(chapterIndex));
    url.searchParams.set('note', noteId);

    const result = relative ? `${url.pathname}${url.search}` : url.href;
    return result.replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/**
 * 解析 Deep Link 查询参数（Cut 20 迁入，原 app.js 顶层纯函数；与 buildDeepLink 成对闭环）。
 *
 * @param {string} search 形如 "?book=bk_st_x&&note=n1" 的查询串
 * @returns {{book: string, ch: number|null, note: string}|null} 无 book 参数时返回 null
 */
export function parseDeepLink(search) {
  const params = new URLSearchParams(search || '');
  const book = params.get('book');
  if (!book) return null;
  const chRaw = params.get('ch');
  const ch = chRaw !== null && /^\d+$/.test(chRaw) ? Number(chRaw) : null;
  return { book, ch, note: params.get('note') || '' };
}

/**
 * 生成通用 Markdown 笔记文档。
 *
 * 元数据约定：
 * - categoryTags：字符串数组，映射至 genre。
 * - readingProgress：0–100 数字或百分比字符串。
 * - readMinutes：非负分钟数。
 * - readStart / readingEnd：日期或时间戳。
 * - AIModel：优先 options.aiModel，其次 book.aiModel，缺失为空字符串。
 *
 * 缺失标题使用“未命名书籍”，作者使用“未知作者”；totalNotes 以本次实际导出
 * 的有效、非墓碑笔记数为准。AI 批注与普通想法统一从 note.comment 读取。
 *
 * @param {Object} book 书籍基础元数据及 notes，不需要 chapters。
 * @param {ExportOptions} [options={}] 导出配置。
 * @returns {string} 带 YAML Frontmatter 的完整 Markdown，以换行结尾。
 * @throws {TypeError|RangeError} book/options 无效、target 不支持或 domain 无效。
 * @example
 * const markdown = generateBookMarkdown(book, {
 *   domain: 'https://reader.example/',
 *   aiModel: 'DeepSeek-V3',
 * });
 */
export function generateBookMarkdown(book, options = {}) {
    if (!isObject(book)) throw new TypeError('book 必须是对象。');
    if (!isObject(options)) throw new TypeError('options 必须是对象。');

    const projected = projectBookForBackup(book);
    const target = options.target ?? SUPPORTED_TARGET;
    if (target !== SUPPORTED_TARGET) {
        throw new RangeError(`暂不支持导出目标：${String(target)}`);
    }

    const domain = options.domain ?? '/';
    const bookId = stringValue(projected.id);

    // 即使没有笔记，也校验地址，避免错误配置仅在有数据时才暴露。
    buildDeepLink(domain, bookId, 0, '');

    const notes = collectNotes(projected);
    const title = singleLine(projected.title, '未命名书籍');
    const status = singleLine(projected.readingStatus, '未开始');
    const genres = Array.isArray(projected.categoryTags)
        ? [...new Set(projected.categoryTags.map((tag) => singleLine(tag)).filter(Boolean))]
        : [];

    const readMinutes = typeof projected.readMinutes === 'number' &&
        Number.isFinite(projected.readMinutes) && projected.readMinutes >= 0
        ? projected.readMinutes
        : 0;

    const frontmatter = [
        '---',
        `title: ${yamlString(title)}`,
        `author: ${yamlString(singleLine(projected.author, '未知作者'))}`,
        `cover: ${yamlString(coverField(projected))}`,
        `genre: [${genres.map(yamlString).join(', ')}]`,
        `readingStatus: ${yamlString(status)}`,
        `readingProgress: ${yamlString(progressField(projected.readingProgress, status))}`,
        `totalNotes: ${notes.length}`,
        `readMinutes: ${readMinutes}`,
        `bookId: ${yamlString(bookId)}`,
        `readStart: ${yamlString(dateField(projected.readStart))}`,
        `readingEnd: ${yamlString(dateField(projected.readingEnd))}`,
        `source: ${yamlString('ReadNest')}`,
        'tags:',
        `  - ${yamlString('读书笔记')}`,
        `  - ${yamlString('深度阅读')}`,
        `AIModel: ${yamlString(singleLine(options.aiModel, singleLine(projected.aiModel)))}`,
        '---',
    ].join('\n');

    const blocks = [`# ${escapeMarkdown(title)} — 读书笔记`];

    if (notes.length === 0) {
        blocks.push('暂无有效读书笔记。');
    } else {
        // 按索引分组，不根据标题合并章节，以免同名章节发生错误归组。
        let index = 0;
        while (index < notes.length) {
            const chapterIndex = notes[index].chapterIndex;
            const chapterNotes = [];

            while (index < notes.length && notes[index].chapterIndex === chapterIndex) {
                chapterNotes.push(notes[index]);
                index += 1;
            }

            const chapterTitle = chapterNotes.find((note) => note.chapterTitle)?.chapterTitle;
            const heading = `### 第 ${chapterIndex + 1} 章${chapterTitle ? ` ${escapeMarkdown(chapterTitle)}` : ''
                }`;

            blocks.push(heading);
            for (const note of chapterNotes) {
                blocks.push(renderNote(note, domain, bookId));
            }
        }
    }

    // 每两个块间恰好一个空行；条目内部的原文换行保持其语义。
    return `${frontmatter}\n\n${blocks.join('\n\n')}\n`;
}

/**
 * 判断是否为可安全遍历的普通对象。
 *
 * @param {*} value 待检查值。
 * @returns {boolean} 原型为 Object.prototype 或 null 的非数组对象。
 */
function isPlainObject(value) {
    if (!isObject(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * 递归复制 JSON 可表达的普通数据，但不读取任何被剔除字段。
 *
 * Date 保留为 Date，交由冷备份编码层显式处理；Blob/File、TypedArray、
 * 非普通类实例、函数、Symbol、BigInt 与循环引用均降级为 undefined。
 *
 * @param {*} value 待复制值。
 * @param {WeakSet<object>} [ancestors] 当前递归祖先。
 * @returns {*} 独立普通对象、数组、Date 或标量；不可投影时为 undefined。
 */
function cloneProjectedValue(value, ancestors = new WeakSet()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : undefined;
    }
    if (value === undefined) return undefined;
    if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
        return undefined;
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? undefined : new Date(value.getTime());
    }
    if (typeof Blob !== 'undefined' && value instanceof Blob) return undefined;
    if (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer) return undefined;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView?.(value)) return undefined;

    if (ancestors.has(value)) return undefined;
    const isArray = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!isArray && prototype !== Object.prototype && prototype !== null) return undefined;

    ancestors.add(value);
    let output;
    if (isArray) {
        output = value.map((item) => {
            const safe = cloneProjectedValue(item, ancestors);
            return safe === undefined ? null : safe;
        });
    } else {
        output = {};
        for (const key of Object.keys(value)) {
            if (PROJECTION_FORBIDDEN_KEYS.has(key)) continue;
            const safe = cloneProjectedValue(value[key], ancestors);
            if (safe !== undefined) defineDataProperty(output, key, safe);
        }
    }
    ancestors.delete(value);
    return output;
}

/**
 * 复制白名单字段；未声明或值为 undefined 的字段不写入结果。
 *
 * @param {Object} source 源对象。
 * @param {string[]} fields 白名单字段。
 * @returns {Object} 独立普通对象。
 */
function copyProjectedFields(source, fields) {
    const output = {};
    for (const field of fields) {
        if (!Object.prototype.hasOwnProperty.call(source, field)) continue;
        const safe = cloneProjectedValue(source[field]);
        if (safe !== undefined) defineDataProperty(output, field, safe);
    }
    return output;
}

/**
 * 投影目录树，只保留 label/href/pageNumber/depth/subitems。
 *
 * @param {*} value 原始 toc 数组。
 * @returns {Array<Object>|undefined} 独立目录项数组。
 */
function projectBackupToc(value, ancestors = new WeakSet()) {
    if (!Array.isArray(value)) return undefined;
    const projectItem = (item) => {
        if (!isObject(item)) return null;
        if (ancestors.has(item)) return null;
        ancestors.add(item);
        const output = {};
        if (typeof item.label === 'string') output.label = item.label;
        if (typeof item.href === 'string') output.href = item.href;
        if (Number.isInteger(item.pageNumber)) output.pageNumber = item.pageNumber;
        if (Number.isInteger(item.depth)) output.depth = item.depth;
        if (Array.isArray(item.subitems) && item.subitems.length) {
            const subitems = item.subitems.map(projectItem).filter(Boolean);
            if (subitems.length) output.subitems = subitems;
        }
        ancestors.delete(item);
        return output;
    };
    return value.map(projectItem).filter(Boolean);
}

/**
 * 投影单书笔记，只复制笔记白名单字段。
 *
 * @param {*} notes 原始 notes 数组。
 * @returns {Array<Object>} 独立笔记数组。
 */
function projectBackupNotes(notes) {
    if (!Array.isArray(notes)) return [];
    return notes
        .filter((note) => isObject(note))
        .map((note) => copyProjectedFields(note, BACKUP_NOTE_FIELDS));
}

/**
 * 将书籍投影为冷备份/导出可用的独立普通对象。
 *
 * 该函数只读取 BACKUP_BOOK_FIELDS、notes、toc；`chapters`、`file`、
 * `coverImage`、`sections` 与临时 UI 状态即使被安装为抛错 getter 也不会被访问。
 *
 * @param {Object} book 原始书籍对象。
 * @returns {Object} 不含大正文、原书文件与封面二进制的白名单快照。
 * @throws {TypeError} 输入不是对象。
 */
export function projectBookForBackup(book) {
    if (!isObject(book)) throw new TypeError('book 必须是对象。');

    const output = copyProjectedFields(book, BACKUP_BOOK_FIELDS);

    if (Object.prototype.hasOwnProperty.call(output, 'cover')) {
        const cover = singleLine(output.cover);
        if (!cover || /^(?:data|blob|javascript):/i.test(cover)) delete output.cover;
        else output.cover = cover;
    }
    for (const field of ['tags', 'categoryTags']) {
        if (!Object.prototype.hasOwnProperty.call(output, field)) continue;
        const value = output[field];
        if (!Array.isArray(value)) {
            delete output[field];
            continue;
        }
        output[field] = value.filter((item) => typeof item === 'string');
    }

    const toc = projectBackupToc(book.toc);
    if (toc !== undefined) output.toc = toc;
    if (Object.prototype.hasOwnProperty.call(book, 'notes')) {
        output.notes = projectBackupNotes(book.notes);
    }
    return output;
}

/**
 * 投影阅读日志，只保留日期、时长、笔记数与更新时间。
 *
 * @param {Object} log 原始日志。
 * @returns {Object} 独立日志对象。
 */
function projectBackupLog(log) {
    if (!isObject(log)) return {};
    return copyProjectedFields(log, BACKUP_LOG_FIELDS);
}

/**
 * 对冷备份顶层数据执行统一白名单投影。
 *
 * books 与 logs 均返回独立普通对象数组；settings 逐层复制，
 * 但不接受 Blob、TypedArray、非普通类实例或临时 UI 字段。
 *
 * @param {Object} backupData 原始冷备份数据。
 * @returns {Object} 只含白名单字段的独立冷备份数据。
 * @throws {TypeError} 顶层结构或字段类型无效。
 */
export function projectBackupData(backupData) {
    if (!isPlainObject(backupData)) throw new TypeError('backupData 必须是对象。');
    if (!Array.isArray(backupData.books)) throw new TypeError('backupData.books 必须是数组。');

    const output = {
        books: backupData.books.map(projectBookForBackup),
    };

    if (backupData.settings !== undefined) {
        if (!isPlainObject(backupData.settings)) {
            throw new TypeError('backupData.settings 必须是对象。');
        }
        output.settings = cloneProjectedValue(backupData.settings) ?? {};
    }
    if (backupData.logs !== undefined) {
        if (!Array.isArray(backupData.logs)) {
            throw new TypeError('backupData.logs 必须是数组。');
        }
        output.logs = backupData.logs.map(projectBackupLog);
    }
    return output;
}

/**
 * 将字节数组转为 Base64，分块处理以避免超长参数列表。
 *
 * @param {Uint8Array} bytes 字节数据。
 * @returns {string} Base64 文本。
 */
function bytesToBase64(bytes) {
    const chunkSize = 0x8000;
    let binary = '';
    for (let index = 0; index < bytes.length; index += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
    }
    return btoa(binary);
}

/**
 * 从 Base64 恢复字节数组。
 *
 * @param {*} value Base64 文本。
 * @returns {Uint8Array} 字节数据。
 * @throws {TypeError} 编码无效。
 */
function base64ToBytes(value) {
    if (typeof value !== 'string') throw new TypeError('备份二进制数据缺少 Base64 文本。');

    try {
        const binary = atob(value);
        return Uint8Array.from(binary, (character) => character.charCodeAt(0));
    } catch {
        throw new TypeError('备份包含损坏的 Base64 二进制数据。');
    }
}

/**
 * 从显式白名单恢复 TypedArray 构造器，禁止执行备份中的任意全局名称。
 *
 * @param {*} name 备份记录的构造器名称。
 * @returns {Function} 受支持的 TypedArray 构造器。
 * @throws {TypeError} 构造器未在支持列表中。
 */
function typedArrayConstructor(name) {
    const constructors = [
        ['Int8Array', Int8Array],
        ['Uint8Array', Uint8Array],
        ['Uint8ClampedArray', Uint8ClampedArray],
        ['Int16Array', Int16Array],
        ['Uint16Array', Uint16Array],
        ['Int32Array', Int32Array],
        ['Uint32Array', Uint32Array],
        ['Float32Array', Float32Array],
        ['Float64Array', Float64Array],
    ];
    if (typeof BigInt64Array === 'function') constructors.push(['BigInt64Array', BigInt64Array]);
    if (typeof BigUint64Array === 'function') constructors.push(['BigUint64Array', BigUint64Array]);

    const match = constructors.find(([constructorName]) => constructorName === name);
    if (!match) throw new TypeError('备份包含不支持的 TypedArray 类型。');
    return match[1];
}

/**
 * 以自有数据属性写入键，避免 "__proto__" 等 JSON 键改写对象原型。
 *
 * @param {Object} target 目标对象。
 * @param {string} key 属性名。
 * @param {*} value 属性值。
 * @returns {void}
 */
function defineDataProperty(target, key, value) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
    });
}

/**
 * 将数据递归转换为可写入 JSON 的 v2 备份表示。
 *
 * Blob、File、Date、ArrayBuffer 与 TypedArray 使用带命名空间的包装对象，
 * 防止 JSON.stringify 将二进制静默序列化为空对象。函数、Symbol、BigInt、
 * 非普通类实例及循环引用会明确拒绝。
 *
 * @param {*} value 待编码值。
 * @param {WeakSet<object>} [ancestors] 当前递归祖先，用于识别循环引用。
 * @returns {Promise<*>} JSON 安全副本。
 */
async function encodeBackupValue(value, ancestors = new WeakSet()) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
        return value;
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new TypeError('备份数据不能包含 NaN 或 Infinity。');
        return value;
    }
    if (typeof value === 'undefined') return undefined;
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
        throw new TypeError('备份数据不能包含函数、Symbol 或 BigInt。');
    }

    if (ancestors.has(value)) throw new TypeError('备份数据不能包含循环引用。');
    ancestors.add(value);

    try {
        if (value instanceof Date) {
            if (!Number.isFinite(value.getTime())) throw new TypeError('备份数据包含无效 Date。');
            return { [BACKUP_TYPE_KEY]: 'Date', value: value.getTime() };
        }

        if (typeof File !== 'undefined' && value instanceof File) {
            const bytes = new Uint8Array(await value.arrayBuffer());
            return {
                [BACKUP_TYPE_KEY]: 'File',
                name: value.name,
                mimeType: value.type || 'application/octet-stream',
                lastModified: value.lastModified,
                data: bytesToBase64(bytes),
            };
        }

        if (typeof Blob !== 'undefined' && value instanceof Blob) {
            const bytes = new Uint8Array(await value.arrayBuffer());
            return {
                [BACKUP_TYPE_KEY]: 'Blob',
                mimeType: value.type || 'application/octet-stream',
                data: bytesToBase64(bytes),
            };
        }

        if (value instanceof ArrayBuffer) {
            return {
                [BACKUP_TYPE_KEY]: 'ArrayBuffer',
                data: bytesToBase64(new Uint8Array(value)),
            };
        }

        if (ArrayBuffer.isView(value)) {
            const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
            return {
                [BACKUP_TYPE_KEY]: value instanceof DataView ? 'DataView' : 'TypedArray',
                constructor: value.constructor?.name || '',
                data: bytesToBase64(bytes),
            };
        }

        if (Array.isArray(value)) {
            const result = [];
            for (const item of value) {
                result.push((await encodeBackupValue(item, ancestors)) ?? null);
            }
            return result;
        }

        if (!isPlainObject(value)) {
            throw new TypeError('备份数据包含不支持的类实例。');
        }
        if (Object.prototype.hasOwnProperty.call(value, BACKUP_TYPE_KEY)) {
            throw new TypeError(`备份数据不能使用保留字段 ${BACKUP_TYPE_KEY}。`);
        }

        const result = {};
        for (const [key, item] of Object.entries(value)) {
            const encoded = await encodeBackupValue(item, ancestors);
            if (encoded !== undefined) defineDataProperty(result, key, encoded);
        }
        return result;
    } finally {
        ancestors.delete(value);
    }
}

/**
 * 从 v2 备份表示恢复原生数据。
 *
 * @param {*} value JSON 解析后的值。
 * @returns {*} 恢复后的普通数据、Date 或二进制对象。
 * @throws {TypeError} 包装标记、类型或二进制内容无效。
 */
function reviveBackupValue(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(reviveBackupValue);
    if (!isPlainObject(value)) throw new TypeError('备份 JSON 包含非普通对象。');

    const type = value[BACKUP_TYPE_KEY];
    if (type !== undefined) {
        if (type === 'Date') {
            if (
                !Number.isFinite(value.value) ||
                !Number.isFinite(new Date(value.value).getTime())
            ) {
                throw new TypeError('备份包含无效 Date。');
            }
            return new Date(value.value);
        }

            const Constructor = type === 'TypedArray'
                ? typedArrayConstructor(value.constructor)
                : null;
        const bytes = base64ToBytes(value.data);
        const mimeType = typeof value.mimeType === 'string'
            ? value.mimeType
            : 'application/octet-stream';

        if (type === 'Blob') return new Blob([bytes], { type: mimeType });
        if (type === 'File') {
            if (typeof value.name !== 'string' || !value.name) {
                throw new TypeError('备份 File 缺少有效文件名。');
            }
            const options = {
                type: mimeType,
                lastModified: Number.isFinite(value.lastModified) ? value.lastModified : 0,
            };
            if (typeof File === 'function') return new File([bytes], value.name, options);
            return new Blob([bytes], { type: mimeType });
        }
        if (type === 'ArrayBuffer') return bytes.buffer;
        if (type === 'DataView') return new DataView(bytes.buffer);
            if (type === 'TypedArray') return new Constructor(bytes.buffer);
        throw new TypeError(`备份包含未知二进制类型：${String(type)}`);
    }

    const result = {};
    for (const [key, item] of Object.entries(value)) {
            defineDataProperty(result, key, reviveBackupValue(item));
    }
    return result;
}

/**
 * 校验恢复后的书籍结构；保留现有书籍字段，只锁定备份恢复依赖的最小契约。
 *
 * @param {*} book 待校验书籍。
 * @param {number} index 数组下标。
 * @returns {void}
 */
function assertBackupBook(book, index) {
    if (!isObject(book)) throw new TypeError(`books[${index}] 必须是对象。`);
    if (typeof book.id !== 'string' || !book.id.trim()) {
        throw new TypeError(`books[${index}].id 必须是非空字符串。`);
    }
    if (typeof book.title !== 'string') {
        throw new TypeError(`books[${index}].title 必须是字符串。`);
    }
    if (book.notes !== undefined && !Array.isArray(book.notes)) {
        throw new TypeError(`books[${index}].notes 必须是数组。`);
    }
    for (const [noteIndex, note] of (book.notes || []).entries()) {
        if (!isObject(note)) {
            throw new TypeError(`books[${index}].notes[${noteIndex}] 必须是对象。`);
        }
    }
}

/**
 * 校验阅读日志；日期使用真实日历日期，计数使用非负有限值。
 *
 * @param {*} log 待校验日志。
 * @param {number} index 数组下标。
 * @returns {void}
 */
function assertBackupLog(log, index) {
    if (!isObject(log)) throw new TypeError(`logs[${index}] 必须是对象。`);
    if (typeof log.date !== 'string' || !parseDate(log.date)) {
        throw new TypeError(`logs[${index}].date 必须是有效 YYYY-MM-DD。`);
    }
    if (typeof log.readMinutes !== 'number' || !Number.isFinite(log.readMinutes) || log.readMinutes < 0) {
        throw new TypeError(`logs[${index}].readMinutes 必须是非负有限数值。`);
    }
    if (
        log.notesCreated !== undefined &&
        (!Number.isSafeInteger(log.notesCreated) || log.notesCreated < 0)
    ) {
        throw new TypeError(`logs[${index}].notesCreated 必须是非负整数。`);
    }
}

/**
 * 严格校验恢复后的 v2 冷备份。
 *
 * @param {*} payload JSON 解析并恢复后的对象。
 * @returns {Object} 原对象。
 */
function validateBackupPayload(payload) {
    if (!isPlainObject(payload)) throw new TypeError('备份根节点必须是对象。');

    for (const key of Object.keys(payload)) {
        if (!BACKUP_KEYS.has(key)) throw new TypeError(`备份包含未知字段：${key}`);
    }
    if (payload.schemaVersion !== BACKUP_SCHEMA_VERSION) {
        throw new TypeError(`仅支持 schemaVersion ${BACKUP_SCHEMA_VERSION} 的冷备份。`);
    }
    if (
        typeof payload.exportedAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(payload.exportedAt) ||
        !parseDate(payload.exportedAt)
    ) {
        throw new TypeError('备份 exportedAt 必须是有效的 ISO 时间字符串。');
    }
    if (!Array.isArray(payload.books)) throw new TypeError('备份 books 必须是数组。');
    payload.books.forEach(assertBackupBook);
    const bookIds = new Set();
    payload.books.forEach((book, index) => {
        if (bookIds.has(book.id)) throw new TypeError(`备份 books 包含重复 id：${book.id}`);
        bookIds.add(book.id);
    });

    if (payload.settings !== undefined && !isPlainObject(payload.settings)) {
        throw new TypeError('备份 settings 必须是对象。');
    }
    if (payload.logs !== undefined) {
        if (!Array.isArray(payload.logs)) throw new TypeError('备份 logs 必须是数组。');
        payload.logs.forEach(assertBackupLog);
        const dates = new Set();
        payload.logs.forEach((log) => {
            if (dates.has(log.date)) throw new TypeError(`备份 logs 包含重复日期：${log.date}`);
            dates.add(log.date);
        });
    }
    if (payload.vocabulary !== undefined) {
        if (!Array.isArray(payload.vocabulary)) throw new TypeError('备份 vocabulary 必须是数组。');
        payload.vocabulary.forEach((item, index) => {
            if (!isObject(item)) throw new TypeError(`vocabulary[${index}] 必须是对象。`);
        });
    }

    return payload;
}

/**
 * 构造 v2 冷备份 JSON-safe payload。
 *
 * @param {Object} backupData 原始备份数据。
 * @param {number} [now=Date.now()] 本次导出的 Unix 毫秒时间。
 * @returns {Promise<Object>} 可 JSON.stringify 的 payload。
 */
export async function buildBackupPayload(backupData, now = Date.now()) {
    if (!isPlainObject(backupData)) throw new TypeError('backupData 必须是对象。');
    if (!Array.isArray(backupData.books)) throw new TypeError('backupData.books 必须是数组。');
    if (!Number.isFinite(now) || now < 0) throw new TypeError('导出时间无效。');

    const projected = projectBackupData(backupData);
    projected.books.forEach(assertBackupBook);

    const payload = {
        schemaVersion: BACKUP_SCHEMA_VERSION,
        exportedAt: new Date(now).toISOString(),
        books: await encodeBackupValue(projected.books),
    };

    for (const key of ['settings', 'logs']) {
        if (projected[key] !== undefined) {
            payload[key] = await encodeBackupValue(projected[key]);
        }
    }
    return payload;
}

/**
 * 触发浏览器 Blob 下载，并保留对象 URL 60 秒。
 *
 * @param {Blob} blob 下载内容。
 * @param {string} filename 目标文件名。
 * @returns {boolean} 浏览器是否接受下载动作。
 */
function triggerBlobDownload(blob, filename) {
    if (
        typeof document === 'undefined' ||
        !document.body ||
        typeof URL.createObjectURL !== 'function' ||
        typeof URL.revokeObjectURL !== 'function'
    ) {
        return false;
    }

    let objectUrl;
    let anchor;
    try {
        objectUrl = URL.createObjectURL(blob);
        anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.hidden = true;
        document.body.appendChild(anchor);
        anchor.click();

        const pendingUrl = objectUrl;
        setTimeout(() => URL.revokeObjectURL(pendingUrl), DOWNLOAD_URL_LIFETIME_MS);
        objectUrl = undefined;
        return true;
    } catch {
        return false;
    } finally {
        anchor?.remove();
        if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
}

/**
 * 构造跨平台安全文件名。
 *
 * @param {Object} book 书籍。
 * @param {Date} now 导出时刻，仅由下载边界传入。
 * @param {{ mirror?: boolean }} [options={}] mirror 为 true 时生成稳定的书名.md 镜像文件名。
 * @returns {string} 书名_读书笔记_YYYYMMDD.md，或镜像模式下的书名.md。
 */
export function buildFilename(book, now, options = {}) {
    let title = singleLine(book?.title, '未命名书籍')
        .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, '_')
        .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
        .replace(/[. ]+$/g, '');

    title = Array.from(title).slice(0, MAX_FILENAME_TITLE_LENGTH).join('') ||
        '未命名书籍';

    if (options?.mirror === true) return `${title}.md`;

    const day = [
        String(now.getFullYear()).padStart(4, '0'),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
    ].join('');

    return `${title}_读书笔记_${day}.md`;
}

/**
 * 在浏览器中触发 Markdown 文件下载。
 *
 * 未提供 domain 时使用当前页面的 origin + pathname，清除旧查询参数与 hash。
 * success 表示浏览器下载动作已触发，不代表用户已确认保存或磁盘写入完成。
 * 建议在用户点击事件中调用，避免被浏览器下载策略阻止。
 *
 * @param {Object} book 书籍基础元数据及 notes。
 * @param {ExportOptions} [options={}] 导出配置。
 * @returns {{success: boolean, filename: string}} 触发结果及目标文件名。
 * @throws {TypeError|RangeError} 输入或导出配置无效；浏览器能力缺失返回 success:false。
 * @example
 * const result = exportBookNotesAsFile(book, {
 *   domain: 'https://reader.example/',
 * });
 */
export function exportBookNotesAsFile(book, options = {}) {
    if (!isObject(book)) throw new TypeError('book 必须是对象。');
    if (!isObject(options)) throw new TypeError('options 必须是对象。');

    const filename = buildFilename(book, new Date());
    let domain = options.domain;

    if (domain === undefined && typeof location !== 'undefined') {
        if (location.protocol === 'https:' || location.protocol === 'http:') {
            domain = `${location.origin}${location.pathname}`;
        }
    }

    const markdown = generateBookMarkdown(book, {
        ...options,
        domain: domain ?? '/',
    });

    if (typeof Blob === 'undefined') {
        return { success: false, filename };
    }

    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    return { success: triggerBlobDownload(blob, filename), filename };
}

/**
 * 生成 v2 全站冷备份文件名。
 *
 * @param {Date} now 本地导出时刻。
 * @returns {string} weread_backup_v2_YYYYMMDD_HHmmss.json。
 */
function buildBackupFilename(now) {
    const date = [
        String(now.getFullYear()).padStart(4, '0'),
        String(now.getMonth() + 1).padStart(2, '0'),
        String(now.getDate()).padStart(2, '0'),
    ].join('');
    const time = [
        String(now.getHours()).padStart(2, '0'),
        String(now.getMinutes()).padStart(2, '0'),
        String(now.getSeconds()).padStart(2, '0'),
    ].join('');
    return `weread_backup_v2_${date}_${time}.json`;
}

/**
 * 导出 v2 全站冷备份。
 *
 * books、settings、logs 中的二进制会被显式编码而不是静默丢弃。
 * success 仅表示浏览器下载动作已触发，不代表磁盘已落盘。
 *
 * @param {{books: Array<Object>, settings?: Object, logs?: Array<Object>}} backupData
 * @returns {Promise<{success: boolean, filename: string}>} 导出结果。
 */
export async function exportAllBackup(backupData) {
    const now = Date.now();
    const filename = buildBackupFilename(new Date(now));
    const payload = await buildBackupPayload(backupData, now);

    if (typeof Blob === 'undefined') return { success: false, filename };

    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    return { success: triggerBlobDownload(blob, filename), filename };
}

/**
 * 使用 FileReader 读取并严格校验 v2 全站冷备份。
 *
 * @param {File|Blob} file 用户选择的 JSON 文件。
 * @returns {Promise<{schemaVersion: number, books: Array<Object>, settings?: Object, logs?: Array<Object>}>}
 * 恢复后的数据。
 * @throws {TypeError|Error} 文件、JSON、schemaVersion 或数据结构无效。
 */
export async function importAllBackup(file) {
    if (typeof Blob === 'undefined' || !(file instanceof Blob)) {
        throw new TypeError('请选择有效的冷备份 JSON 文件。');
    }
    if (typeof FileReader !== 'function') {
        throw new Error('当前浏览器不支持 FileReader，无法恢复冷备份。');
    }

    const text = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(reader.error || new Error('读取冷备份文件失败。'));
        reader.onabort = () => reject(new Error('冷备份读取已中止。'));
        reader.readAsText(file, 'utf-8');
    });

    let decoded;
    try {
        decoded = JSON.parse(text);
    } catch {
        throw new TypeError('冷备份不是有效 JSON。');
    }

    const payload = validateBackupPayload(reviveBackupValue(decoded));
    const projected = projectBackupData(payload);
    const result = {
        schemaVersion: BACKUP_SCHEMA_VERSION,
        books: projected.books,
    };
    for (const key of ['settings', 'logs']) {
        if (projected[key] !== undefined) result[key] = projected[key];
    }
    return result;
}

/**
 * 纯内存自测；不创建 DOM、Blob 下载或网络请求。
 *
 * 覆盖 YAML 字段与字符串转义、墓碑过滤、差异化排版、排序、
 * Deep Link 参数编码及输入不变性。模块导入时不会自动执行。
 *
 * @returns {Promise<boolean>} 所有断言通过时为 true，否则为 false。
 * @throws {never} 测试失败被捕获并返回 false。
 * @example
 * const passed = await __testExportServiceSuite();
 */
export async function __testExportServiceSuite() {
    /**
     * 输出并执行断言。
     *
     * @param {boolean} condition 断言条件。
     * @param {string} message 失败说明。
     * @returns {void}
     * @throws {Error} 断言失败。
     */
    function assert(condition, message) {
        if (typeof console !== 'undefined') {
            console.assert(condition, `[export-service] ${message}`);
        }
        if (!condition) throw new Error(message);
    }

    try {
        const book = {
            id: 'bk_st_a1b2c3d4',
            title: '书名 "引号": YAML \\ 测试',
            author: '作者',
            categoryTags: ['文学', '思想/随笔'],
            readingStatus: '在读',
            readingProgress: 85,
            readMinutes: 420,
            readStart: '2026-10-01',
            notes: [
                {
                    id: 'thought',
                    chapterIndex: 0,
                    chapterTitle: '开篇',
                    pIdx: 2,
                    startOffset: 0,
                    quote: '引用第一行\n引用第二行',
                    comment: '这是我的想法',
                    createdAt: '2026-10-17T02:03:04Z',
                },
                {
                    id: 'deleted',
                    chapterIndex: 0,
                    pIdx: 0,
                    quote: '墓碑内容不得出现',
                    isDeleted: true,
                },
                {
                    id: 'plain',
                    chapterIndex: 0,
                    chapterTitle: '开篇',
                    pIdx: 1,
                    startOffset: 3,
                    quote: '纯划线内容',
                    createdAt: '2026-10-17T01:02:03Z',
                },
            ],
        };

        // 若实现错误地访问全量章节，自测立即失败。
        Object.defineProperty(book, 'chapters', {
            get() { throw new Error('禁止读取 chapters'); },
            enumerable: false,
        });
        Object.defineProperty(book, 'coverImage', {
            get() { throw new Error('禁止读取 coverImage'); },
            enumerable: false,
        });

        const before = JSON.stringify(book);
        const markdown = generateBookMarkdown(book, {
            domain: 'https://reader.example/reader/',
            aiModel: 'DeepSeek-V3',
        });

        const frontmatter = markdown.split('\n---\n')[0];
        const titleLine = frontmatter.split('\n').find((line) => line.startsWith('title: '));

        assert(markdown.startsWith('---\n'), '文档应以 YAML Frontmatter 开始');
        assert(
            JSON.parse(titleLine.slice('title: '.length)) === book.title,
            'YAML 双引号、反斜杠应正确转义',
        );
        assert(frontmatter.includes('genre: ["文学", "思想/随笔"]'), '分类应输出为 YAML 数组');
        assert(frontmatter.includes('readingProgress: "85%"'), '应输出百分比进度');
        assert(frontmatter.includes('totalNotes: 2'), '笔记数量应排除墓碑');
        assert(frontmatter.includes('readMinutes: 420'), '阅读分钟数应为数值');
        assert(frontmatter.includes('AIModel: "DeepSeek-V3"'), '应保留 AI 模型信息');
        assert(!markdown.includes('墓碑内容不得出现'), '墓碑笔记不得导出');

        assert(
            markdown.includes('纯划线内容\n\n*[2026-10-17 01:02:03]('),
            '纯划线应直接输出原文，并在底部输出斜体时间链接',
        );
        assert(!markdown.includes('> 纯划线内容'), '纯划线不应使用引用块');
        assert(
            markdown.includes('💡 **[2026-10-17 02:03:04](') &&
            markdown.includes('发表想法**：这是我的想法'),
            '带想法笔记应使用加粗时间标题',
        );
        assert(
            markdown.includes('> 引用第一行\n> 引用第二行\n>'),
            '带想法笔记的每行原文都应进入引用块，并以独立空引用行收尾',
        );
        assert(
            markdown.includes('> 引用第二行\n>\n'),
            '引用块末尾应保留空引用行留白，避免下一条笔记贴边',
        );
        assert(
            markdown.indexOf('纯划线内容') < markdown.indexOf('这是我的想法'),
            '笔记应按段落位置升序排序',
        );
        assert(
            buildFilename({ title: '工作、消费主义和新穷人' }, new Date(), { mirror: true }) === '工作、消费主义和新穷人.md',
            '镜像文件名应直接使用安全书名，不带书名号',
        );
        assert(markdown.includes('### 第 1 章 开篇'), '应输出三级章节标题');
        assert(JSON.stringify(book) === before, '序列化不得修改输入对象');

        const link = buildDeepLink(
            'https://reader.example/reader/?mode=read#old',
            'bk_st_a1b2c3d4',
            3,
            '笔记 &(一)',
        );
        const parsed = new URL(link);

        assert(parsed.searchParams.get('book') === book.id, '链接应包含 book 参数');
        assert(parsed.searchParams.get('ch') === '3', '章节索引应保持从 0 开始');
        assert(parsed.searchParams.get('note') === '笔记 &(一)', '笔记 ID 应正确编码');
        assert(parsed.searchParams.get('mode') === 'read', '应保留已有业务参数');
        assert(parsed.hash === '', '应移除旧 fragment');
        assert(!link.includes('(') && !link.includes(')'), '链接括号应编码');

        const empty = generateBookMarkdown({});
        assert(empty.includes('title: "未命名书籍"'), '缺失书名应合理回退');
        assert(empty.includes('totalNotes: 0'), '缺失 notes 应输出零条笔记');
        assert(empty.includes('暂无有效读书笔记。'), '空书应输出明确提示');

        assert(
            generateBookMarkdown(book) === generateBookMarkdown(book),
            '相同输入应产生完全一致的 Markdown',
        );

        const originalDate = new Date('2026-10-17T02:03:04.000Z');
        const originalBytes = new Uint8Array([1, 2, 255]);
        const backupInput = {
            books: [{
                id: 'bk_st_feedface',
                title: '冷备份测试',
                updatedAt: originalDate,
                coverImage: new Blob(['cover'], { type: 'image/png' }),
                chapters: [{ bytes: originalBytes }],
            }],
            settings: { 'weread:reader:font-size': '22' },
            logs: [{ date: '2026-10-17', readMinutes: 12, notesCreated: 1 }],
        };
        const encodedBackup = await buildBackupPayload(backupInput, Date.UTC(2026, 9, 17, 3, 4, 5));
        const restoredBackup = reviveBackupValue(JSON.parse(JSON.stringify(encodedBackup)));

        validateBackupPayload(restoredBackup);
        assert(restoredBackup.books[0].updatedAt instanceof Date, 'Date 应完成备份往返');
        assert(
            restoredBackup.books[0].updatedAt.getTime() === originalDate.getTime(),
            'Date 时间值应保持不变',
        );
        assert(
            !Object.prototype.hasOwnProperty.call(restoredBackup.books[0], 'coverImage'),
            '封面 Blob 必须在投影阶段剔除',
        );
        assert(
            !Object.prototype.hasOwnProperty.call(restoredBackup.books[0], 'chapters'),
            '章节正文必须在投影阶段剔除',
        );
        assert(
            backupInput.books[0].updatedAt === originalDate &&
            backupInput.books[0].chapters[0].bytes === originalBytes,
            '备份编码不得替换或修改调用方对象',
        );

        let rejectedVersion = false;
        try {
            validateBackupPayload({ ...restoredBackup, schemaVersion: 1 });
        } catch {
            rejectedVersion = true;
        }
        assert(rejectedVersion, '必须拒绝非 v2 schemaVersion');

        let rejectedConstructor = false;
        try {
            reviveBackupValue({
                [BACKUP_TYPE_KEY]: 'TypedArray',
                constructor: 'Function',
                data: '',
            });
        } catch {
            rejectedConstructor = true;
        }
        assert(rejectedConstructor, '必须拒绝 TypedArray 白名单外的构造器');

        return true;
    } catch (error) {
        if (typeof console !== 'undefined') {
            console.error('[export-service] 自测失败：', error);
        }
        return false;
    }
}
