/**
 * @module desktop/main/notes/note-model
 * @description 笔记领域模型：把渲染侧控制器输入规范成技术方案 §6 的统一容器，并映射到金库 `notes[]` 记录。
 *
 * 输入：`normalizeNoteDraft()` 接收 `quote/comment/cfi` 等控制器字段或已成形的 `entry/anchor`；
 * `readNoteRecord()` 接收金库已落盘的笔记记录。
 * 输出：纯数据笔记对象（不含函数、不含 Vue 代理），或经 `toVaultNote()` 得到的落盘记录。
 * 副作用：无；本模块不读写磁盘、不生成随机数、不取当前时间以外的外部状态。
 * 边界：
 *  - 统一容器严格为 `entry:{chapter, quote:string[], thought:string[], stamp, annotated, date}`；
 *    `stamp`/`date` 缺失一律为空字符串，不写 `null`。
 *  - 划线原文只从 `quote` 进入，绝不因编辑或归一化被搬进 `thought`（纯划线不得误投成想法）。
 *  - 多段原样保留：段落按空行切分，段内换行保留，不做去重、不合并旧文件。
 *  - `anchor.engine` 只接受首版两个引擎 `epub`（foliate，CFI）与 `pdf`（pdf.js，页码 + 偏移）。
 *  - `createdAt`/`updatedAt` 保留来源时间原值与它自己的时区；导出展示按本机保存时区表达。
 *  - 不做任何当前书判定、权限判定或路径判定，那些属于流程层。
 */

'use strict';

/** 首版锚点引擎：EPUB/foliate 与 PDF/pdf.js。 */
const NOTE_ENGINES = Object.freeze(['epub', 'pdf']);

/** 章节未知时的展示标签（技术方案 §6 逐字要求）。 */
const UNKNOWN_CHAPTER_LABEL = '定位未知';

/** 笔记记录里可用的颜色令牌；具体色值仍由渲染层 token 决定，这里只存令牌名。 */
const NOTE_COLORS = Object.freeze(['yellow', 'blue', 'pink', 'green', 'purple']);

/** 时间戳里的日期片段；与旧脚本的 `DATE` 语义对齐，但只用于展示时间，不参与去重。 */
const DATE_PATTERN = /\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?/;

/** 带时区偏移或 `Z` 的 ISO 时间；没有偏移的形式按本机时区解释。 */
const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})?$/;

/** 保留的 64 位小写十六进制摘要。 */
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非数组普通对象。
 */
function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 递归生成普通 JSON 快照，等价于 Main 边界的 `deepToRaw()`（AGENTS §3.4 红线）。
 * 结构化克隆已丢弃 Vue 代理，这里再做一次 JSON 往返，确保后续落盘只有普通数据。
 * @param {unknown} value 待快照值。
 * @returns {unknown} 普通 JSON 值。
 * @throws {Error} 值不可 JSON 序列化时抛 `invalid-json-value`。
 */
function toPlainSnapshot(value) {
    let text;
    try {
        text = JSON.stringify(value);
    } catch (error) {
        const failure = new Error(`笔记值无法序列化为 JSON：${error?.message || error}`);
        failure.name = 'DesktopVaultError';
        failure.code = 'invalid-json-value';
        throw failure;
    }
    if (typeof text !== 'string') {
        const failure = new Error('笔记值无法序列化为 JSON。');
        failure.name = 'DesktopVaultError';
        failure.code = 'invalid-json-value';
        throw failure;
    }
    return JSON.parse(text);
}

/**
 * 把任意空白折叠为单个空格并修剪；用于章节标题、时间戳这类单行文本。
 * @param {unknown} value 待规范化值。
 * @returns {string} 单行文本；非字符串返回空串。
 */
function normalizeInline(value) {
    if (typeof value !== 'string') return '';
    return value.replace(/\s+/g, ' ').trim();
}

/**
 * 段落规范化：接受字符串（按空行切段）或段落数组；段内换行保留，逐行折叠空白并丢弃空行。
 * 不做段落去重，也不把多段合成一段（技术方案 §6「保留多段内容」）。
 * @param {unknown} input 原文或想法内容。
 * @returns {string[]} 段落数组。
 */
function normalizeParagraphs(input) {
    let rawItems;
    if (Array.isArray(input)) {
        rawItems = input;
    } else if (typeof input === 'string') {
        rawItems = input.split(/\n[ \t]*\n/);
    } else if (input === undefined || input === null) {
        return [];
    } else {
        rawItems = [String(input)];
    }

    const paragraphs = [];
    for (const item of rawItems) {
        if (typeof item !== 'string') {
            const text = normalizeInline(item);
            if (text) paragraphs.push(text);
            continue;
        }
        const lines = item
            .split(/\r\n|\r|\n/)
            .map((line) => line.replace(/\s+/g, ' ').trim())
            .filter((line) => line.length > 0);
        if (lines.length > 0) paragraphs.push(lines.join('\n'));
    }
    return paragraphs;
}

/**
 * 解析一个时刻。
 * @param {unknown} value Date、带/不带时区的 ISO 字符串，或 `YYYY/MM/DD HH:mm`。
 * @returns {{ms: number, iso: string}|null} 解析结果；不可用返回 `null`。
 */
function parseInstant(value) {
    if (value instanceof Date) {
        const ms = value.getTime();
        if (!Number.isFinite(ms)) return null;
        return { ms, iso: formatLocalIso(value) };
    }
    if (typeof value !== 'string') return null;
    const text = value.trim().replace(/\//g, '-');
    if (!ISO_INSTANT_PATTERN.test(text)) return null;
    // ECMAScript 规定：带时间但不带偏移的形式按本机时区解释，正好满足「导出按保存的本地时间表达」。
    const normalized = text.includes('T') ? text : text.replace(' ', 'T');
    const ms = Date.parse(normalized);
    if (!Number.isFinite(ms)) return null;
    return { ms, iso: text };
}

/**
 * @param {Date} date 本地时间。
 * @returns {string} `+08:00` 形态的偏移。
 */
function localOffsetText(date = new Date()) {
    const minutes = -date.getTimezoneOffset();
    const sign = minutes >= 0 ? '+' : '-';
    const abs = Math.abs(minutes);
    return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/**
 * @param {Date} date 本地时间。
 * @returns {string} 保留本机时区的 ISO 时间，例如 `2026-12-09T18:40:05.120+08:00`。
 */
function formatLocalIso(date) {
    const pad = (value, width = 2) => String(value).padStart(width, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
        + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
        + `.${pad(date.getMilliseconds(), 3)}${localOffsetText(date)}`;
}

/**
 * @param {Date} date 本地时间。
 * @returns {string} `YYYY-MM-DD`。
 */
function formatLocalDate(date) {
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 把事务时刻转换成导出展示用的本地时间文本。
 * @param {number} ms 毫秒时间戳。
 * @param {boolean} [withTime=true] 是否包含时分。
 * @returns {string} `YYYY-MM-DD HH:mm` 或 `YYYY-MM-DD`。
 */
function formatLocalDisplay(ms, withTime = true) {
    const date = new Date(ms);
    const pad = (value) => String(value).padStart(2, '0');
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    if (!withTime) return day;
    return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 去平台导出的斜体包裹（`*[2026-10-12 10:56]*` → `[2026-10-12 10:56]`），只动样式不动文字。
 * @param {unknown} stamp 原始时间戳。
 * @returns {string} 规范化时间戳。
 */
function normalizeStamp(stamp) {
    const text = normalizeInline(stamp);
    if (/^\*[^*].*\*$/.test(text)) return text.slice(1, -1).trim();
    return text;
}

/**
 * 剥掉时间值的展示外壳（成对 `[...]` 或 `*...*`），口径与 `normalizeStamp()` 一致。
 * 控制器常把时间写成 `[2026-12-03 20:10]`；外壳只属展示包装，剥掉后仍按原值交给 `parseInstant()`，
 * 合法 ISO 字符串不含外壳，因此原样通过。
 * @param {unknown} value 原始时间值。
 * @returns {unknown} 剥壳后的值；非字符串（含 `null`、`Date`）原样返回。
 */
function stripInstantShell(value) {
    if (typeof value !== 'string') return value;
    let text = value.trim();
    if (/^\[[^[\]]*\]$/.test(text)) text = text.slice(1, -1).trim();
    if (/^\*[^*].*\*$/.test(text)) text = text.slice(1, -1).trim();
    return text;
}

/**
 * 从时间戳里抽出日期文本；没有可用日期返回空串。
 * @param {unknown} stamp 时间戳。
 * @returns {string} `YYYY-MM-DD HH:mm` 形态的日期文本。
 */
function dateFromStamp(stamp) {
    const text = normalizeStamp(stamp);
    const hit = DATE_PATTERN.exec(text);
    if (!hit) return '';
    return normalizeDateText(hit[0]);
}

/**
 * 把 `2026/12/3 20:00` 这类写法统一成 `2026-12-03 20:00`。
 * @param {unknown} value 日期文本。
 * @returns {string} 规范化日期文本；不可用返回空串。
 */
function normalizeDateText(value) {
    const text = normalizeInline(value).replace(/\//g, '-');
    const hit = DATE_PATTERN.exec(text);
    if (!hit) return '';
    const [dayPart, timePart] = hit[0].split(/[ T]/);
    const segments = dayPart.split('-');
    if (segments.length !== 3) return '';
    const [year, month, day] = segments;
    if (!/^\d{4}$/.test(year)) return '';
    const paddedDay = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
    if (!timePart) return paddedDay;
    const [hour, minute, second] = timePart.split(':');
    const paddedTime = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}${second ? `:${second.padStart(2, '0')}` : ''}`;
    return `${paddedDay} ${paddedTime}`;
}

/**
 * 批注块头里已经带了本条的时间，`stamp` 只保留头里装不下的信息（如页码）。
 * 该函数只影响展示，不改变已保存的原始 stamp。
 * @param {string} stamp 规范化时间戳。
 * @param {string} date 批注日期。
 * @returns {string} 去日期后的残留时间信息；只剩装饰时返回空串。
 */
function residualStamp(stamp, date) {
    if (!stamp || !date) return stamp;
    // 时间戳可能被平台包成 `[2026-12-03 20:10]`，方括号属于展示包装，不是头里装不下的信息。
    let text = stamp.split(date).join('');
    text = text.replace(/\[([\d\-: ]+)\]/g, '');
    text = text.replace(/[·｜|]?\s*时间[:：]\s*/g, '');
    text = text.replace(/\[\s*[·｜|,，]?\s*\]/g, '');
    text = text.replace(/\s+\*/g, '*');
    text = text.replace(/\s+/g, ' ').trim();
    const core = text.replace(/[*\[\]（）()\s·｜|,，、.。:：\-—]/g, '');
    return core ? text : '';
}

/**
 * 规范锚点。
 * @param {unknown} input 锚点输入。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 校验结果。
 */
function normalizeAnchor(input) {
    if (!isPlainObject(input)) return { ok: false, reason: 'anchor-not-object' };
    const engine = input.engine;
    if (!NOTE_ENGINES.includes(engine)) return { ok: false, reason: 'anchor-bad-engine' };

    const anchor = { engine };

    if (input.cfi !== undefined && input.cfi !== null && input.cfi !== '') {
        if (typeof input.cfi !== 'string' || !/^epubcfi\(.+\)$/.test(input.cfi.trim())) {
            return { ok: false, reason: 'anchor-bad-cfi' };
        }
        if (engine !== 'epub') return { ok: false, reason: 'anchor-cfi-engine-mismatch' };
        anchor.cfi = input.cfi.trim();
    }
    // EPUB 允许暂时没有 CFI（例如章节级锚点），此时只靠 chapterIndex 定位。

    if (input.chapterIndex !== undefined && input.chapterIndex !== null) {
        if (!Number.isSafeInteger(input.chapterIndex) || input.chapterIndex < 0) {
            return { ok: false, reason: 'anchor-bad-chapter-index' };
        }
        anchor.chapterIndex = input.chapterIndex;
    }

    if (input.page !== undefined && input.page !== null) {
        if (engine !== 'pdf') return { ok: false, reason: 'anchor-page-engine-mismatch' };
        if (!Number.isSafeInteger(input.page) || input.page < 1) return { ok: false, reason: 'anchor-bad-page' };
        anchor.page = input.page;
    }
    if (engine === 'pdf' && anchor.page === undefined) return { ok: false, reason: 'anchor-pdf-missing-page' };

    if (input.offsets !== undefined && input.offsets !== null) {
        const { start, end } = input.offsets;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
            return { ok: false, reason: 'anchor-bad-offsets' };
        }
        anchor.offsets = { start, end };
    }

    // 与其他引擎字段互斥的键不允许落盘，避免出现「pdf 锚点带 cfi」这类半套数据。
    return { ok: true, value: anchor };
}

/**
 * 从控制器输入推断锚点；优先用已成形 `anchor`，其次用 `cfi`/`page` 顶层字段（旧控制器契约）。
 * @param {Object} input 笔记输入。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 锚点或失败原因。
 */
function inferAnchor(input) {
    if (isPlainObject(input.anchor)) return normalizeAnchor(input.anchor);
    const hasCfi = typeof input.cfi === 'string' && input.cfi.length > 0;
    const hasPage = input.page !== undefined && input.page !== null;
    if (!hasCfi && !hasPage) return { ok: false, reason: 'anchor-missing' };
    // 旧控制器只带 PDF 页码时按 pdf 引擎处理；带 CFI 的一律按 foliate 的 epub 引擎处理。
    const engine = hasCfi ? 'epub' : 'pdf';
    return normalizeAnchor({
        engine,
        cfi: hasCfi ? input.cfi : undefined,
        page: hasPage ? input.page : undefined,
        chapterIndex: input.chapterIndex,
        offsets: input.offsets,
    });
}

/**
 * 规范化统一容器条目。
 * @param {{chapter?: unknown, quote?: unknown, thought?: unknown, stamp?: unknown, date?: unknown, annotated?: unknown, chapterIndex?: unknown}} input 条目输入。
 * @param {{now: Function, instant?: unknown}} options 时钟与来源时刻。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 条目或失败原因。
 */
function normalizeEntry(input, { now, instant } = {}) {
    const chapter = normalizeInline(input.chapter) || UNKNOWN_CHAPTER_LABEL;
    const quote = normalizeParagraphs(input.quote);
    const thought = normalizeParagraphs(input.thought);

    // 批注块必须有想法正文；只有原文的条目一律按纯划线处理，避免把划线误投成想法。
    if (input.annotated === true && thought.length === 0) return { ok: false, reason: 'entry-annotated-without-thought' };
    const annotated = thought.length > 0;

    const stamp = normalizeStamp(input.stamp);
    let date = normalizeDateText(input.date);
    if (!date && stamp) date = dateFromStamp(stamp);

    // 没有显式时间戳时，才用来源时刻派生展示时间；显式传 null 表示「这条没有可用时间」。
    let derivedStamp = '';
    let derivedDate = '';
    if (!stamp && !date) {
        const parsed = instant === null || instant === undefined ? null : parseInstant(instant);
        if (parsed) {
            const display = formatLocalDisplay(parsed.ms);
            derivedStamp = `[${display}]`;
            derivedDate = display;
        }
    }
    // 只给了日期、没给原始 stamp 时，用日期补出时间行；纯划线「无可用时间」由调用方传 `timestamp: null` 表达。
    const effectiveStamp = stamp || (date ? `[${date}]` : derivedStamp);
    const effectiveDate = date || derivedDate;

    return {
        ok: true,
        value: {
            chapter,
            quote,
            thought,
            stamp: annotated ? residualStamp(effectiveStamp, effectiveDate) : effectiveStamp,
            annotated,
            date: effectiveDate,
        },
    };
}

/**
 * 从控制器输入生成一条完整笔记对象。
 * @param {Object} input 控制器输入（`quote`/`comment`/`cfi` 或已成形的 `entry`/`anchor`）。
 * @param {{noteId: string, recordId: string, versionId: string, sourceSha256: string, now: Function,
 *   existingCreatedAt?: string, refreshUpdatedAt?: boolean}} context 记录上下文。
 * @returns {{ok: true, value: Object}|{ok: false, reason: string}} 笔记或失败原因。
 */
function createNote(input, context) {
    const draft = toPlainSnapshot(input || {});
    const { noteId, recordId, versionId, sourceSha256, now } = context;

    if (typeof noteId !== 'string' || !noteId) return { ok: false, reason: 'note-bad-id' };
    if (typeof recordId !== 'string' || !recordId) return { ok: false, reason: 'note-bad-record' };
    if (typeof versionId !== 'string' || !versionId) return { ok: false, reason: 'note-bad-version' };
    if (!SHA256_HEX_PATTERN.test(sourceSha256 || '')) return { ok: false, reason: 'note-bad-source-sha256' };

    // `comment` 是旧控制器的想法字段；`thought` 优先，二者都不存在时才是纯划线。
    const thoughtInput = draft.thought !== undefined ? draft.thought : draft.comment;
    const entryInput = isPlainObject(draft.entry)
        ? {
            chapter: draft.entry.chapter !== undefined ? draft.entry.chapter : draft.chapter,
            quote: draft.entry.quote !== undefined ? draft.entry.quote : draft.quote,
            thought: draft.entry.thought !== undefined ? draft.entry.thought : thoughtInput,
            stamp: draft.entry.stamp !== undefined ? draft.entry.stamp : draft.stamp,
            date: draft.entry.date !== undefined ? draft.entry.date : draft.date,
            annotated: draft.entry.annotated !== undefined ? draft.entry.annotated : draft.annotated,
        }
        : {
            chapter: draft.chapter,
            quote: draft.quote,
            thought: thoughtInput,
            stamp: draft.stamp,
            date: draft.date,
            annotated: draft.annotated,
        };

    const anchorResult = inferAnchor(draft);
    if (!anchorResult.ok) return anchorResult;
    const anchor = anchorResult.value;
    // 章节序以锚点为准：控制器只给顶层 chapterIndex 时在 inferAnchor 里已经带上。
    if (anchor.chapterIndex !== undefined) {
        entryInput.chapterIndex = anchor.chapterIndex;
    }

    // 只有调用方显式给出时间才展示时间；缺省为 `null`，纯划线因此自然省略时间行（技术方案 §6）。
    const instantInput = draft.annotatedAt !== undefined
        ? draft.annotatedAt
        : (Object.prototype.hasOwnProperty.call(draft, 'timestamp') ? draft.timestamp : null);
    const instant = stripInstantShell(instantInput);
    const entryResult = normalizeEntry(entryInput, { now, instant });
    if (!entryResult.ok) return entryResult;

    // 新建用来源时刻；编辑时 `context.existingCreatedAt` 保留首次创建的本机时间原值，`updatedAt` 用当前时刻。
    const explicitCreatedAt = typeof draft.createdAt === 'string' ? parseInstant(draft.createdAt) : null;
    const createdAt = explicitCreatedAt
        ? draft.createdAt.trim().replace(/\//g, '-')
        : (typeof context.existingCreatedAt === 'string' && context.existingCreatedAt
            ? context.existingCreatedAt
            : formatLocalIso(new Date(parseInstant(instant)?.ms ?? now().getTime())));
    const updatedAt = context.refreshUpdatedAt
        ? formatLocalIso(now())
        : createdAt;

    const color = NOTE_COLORS.includes(draft.color) ? draft.color : 'yellow';
    const style = normalizeInline(draft.style) || 'highlight';

    return {
        ok: true,
        value: {
            noteId,
            recordId,
            versionId,
            sourceSha256,
            entry: entryResult.value,
            anchor,
            color,
            style,
            isDeleted: draft.isDeleted === true,
            createdAt,
            updatedAt,
        },
    };
}

/**
 * 把笔记映射成金库 `notes[]` 记录：保留 `id`/`versionId`/`isDeleted` 三件套，其余字段不透明保存。
 * @param {Object} note 笔记对象。
 * @returns {Object} 可写入 `WRITE_NOTE` 命令的记录。
 */
function toVaultNote(note) {
    return {
        id: note.noteId,
        noteId: note.noteId,
        versionId: note.versionId,
        isDeleted: Boolean(note.isDeleted),
        recordId: note.recordId,
        sourceSha256: note.sourceSha256,
        entry: note.entry,
        anchor: note.anchor,
        color: note.color,
        style: note.style,
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
    };
}

/**
 * 把金库记录还原成笔记对象；缺字段的历史记录按空条目返回，不猜内容。
 * @param {Object} record 金库笔记记录。
 * @returns {Object|null} 笔记对象；完全不可识别时返回 `null`。
 */
function readNoteRecord(record) {
    if (!isPlainObject(record) || typeof record.id !== 'string' || !record.id) return null;
    const entry = isPlainObject(record.entry) ? record.entry : {};
    return {
        noteId: typeof record.noteId === 'string' && record.noteId ? record.noteId : record.id,
        recordId: typeof record.recordId === 'string' ? record.recordId : '',
        versionId: typeof record.versionId === 'string' ? record.versionId : '',
        sourceSha256: typeof record.sourceSha256 === 'string' ? record.sourceSha256 : '',
        entry: {
            chapter: normalizeInline(entry.chapter) || UNKNOWN_CHAPTER_LABEL,
            quote: normalizeParagraphs(entry.quote),
            thought: normalizeParagraphs(entry.thought),
            stamp: normalizeStamp(entry.stamp),
            annotated: entry.annotated === true,
            date: normalizeDateText(entry.date),
        },
        anchor: isPlainObject(record.anchor) ? record.anchor : { engine: 'epub' },
        color: NOTE_COLORS.includes(record.color) ? record.color : 'yellow',
        style: normalizeInline(record.style) || 'highlight',
        isDeleted: record.isDeleted === true,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
        updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : '',
    };
}

/**
 * @param {Object} note 笔记。
 * @returns {boolean} 是否有可导出内容（未删除且至少一段原文或想法）。
 */
function isUsableNote(note) {
    if (!note || note.isDeleted) return false;
    return note.entry.quote.length > 0 || note.entry.thought.length > 0;
}

/**
 * 章节展示标签。
 * @param {Object} note 笔记。
 * @returns {string} 章节标题。
 */
function chapterLabel(note) {
    return note.entry.chapter || UNKNOWN_CHAPTER_LABEL;
}

/**
 * 章节分组键：有 TOC 序号时按序号归组，否则按标题归组。
 * @param {Object} note 笔记。
 * @returns {string} 分组键。
 */
function chapterKey(note) {
    const index = note.anchor?.chapterIndex;
    return Number.isSafeInteger(index) ? `i:${index}` : `t:${chapterLabel(note)}`;
}

/**
 * 锚点排序键（导出映射的唯一口径）：把偏移、页码或 CFI 数字序列折成可比较的数字路径。
 * 没有可用锚点的条目按章内起点（0）处理，避免「缺锚点的划线」被排到同章批注之后。
 * @param {Object} note 笔记。
 * @returns {Array<number>} 可比较的数字数组。
 */
function anchorSortKey(note) {
    const anchor = note.anchor || {};
    if (anchor.offsets && Number.isSafeInteger(anchor.offsets.start)) return [0, anchor.offsets.start];
    if (Number.isSafeInteger(anchor.page)) return [0, anchor.page];
    if (typeof anchor.cfi === 'string') {
        const numbers = anchor.cfi.match(/\d+/g);
        if (numbers && numbers.length > 0) return [0, ...numbers.map(Number)];
    }
    return [0, 0];
}

/**
 * @param {Array<number>} left 左键。
 * @param {Array<number>} right 右键。
 * @returns {number} 比较结果。
 */
function compareNumericPath(left, right) {
    const length = Math.max(left.length, right.length);
    for (let index = 0; index < length; index += 1) {
        const a = left[index] ?? -1;
        const b = right[index] ?? -1;
        if (a !== b) return a - b;
    }
    return 0;
}

/**
 * 为章节确定导出次序：有 TOC 序号的按序号；没有序号的按首次出现次序排在已编号章节之后。
 * 这样既满足「按 TOC 次序」，也不会因为本地化拼音比较把「第一章」排到「定位未知」后面。
 * @param {Object[]} notes 笔记列表。
 * @returns {Map<string, number>} 章节分组键 → 排序权重。
 */
function chapterOrder(notes) {
    const order = new Map();
    let fallback = 0;
    for (const note of notes) {
        const key = chapterKey(note);
        if (order.has(key)) continue;
        const index = note.anchor?.chapterIndex;
        if (Number.isSafeInteger(index)) order.set(key, index);
        else {
            fallback += 1;
            order.set(key, 1000000 + fallback);
        }
    }
    return order;
}

/**
 * 导出排序：先 TOC 次序（有 chapterIndex 的按序号，其余按首次出现），再章内锚点，最后稳定 ID。
 * 该函数不修改入参，返回新数组。
 * @param {Object[]} notes 笔记列表。
 * @returns {Object[]} 已排序副本。
 */
function sortNotes(notes) {
    const source = Array.isArray(notes) ? notes : [];
    const order = chapterOrder(source);
    return [...source].sort((left, right) => {
        const leftOrder = order.get(chapterKey(left)) ?? 1000000;
        const rightOrder = order.get(chapterKey(right)) ?? 1000000;
        if (leftOrder !== rightOrder) return leftOrder - rightOrder;

        const byAnchor = compareNumericPath(anchorSortKey(left), anchorSortKey(right));
        if (byAnchor !== 0) return byAnchor;

        return String(left.noteId).localeCompare(String(right.noteId));
    });
}


module.exports = {
    NOTE_ENGINES,
    NOTE_COLORS,
    UNKNOWN_CHAPTER_LABEL,
    isPlainObject,
    toPlainSnapshot,
    normalizeInline,
    normalizeParagraphs,
    parseInstant,
    formatLocalIso,
    formatLocalDate,
    formatLocalDisplay,
    normalizeStamp,
    dateFromStamp,
    normalizeDateText,
    residualStamp,
    normalizeAnchor,
    normalizeEntry,
    createNote,
    toVaultNote,
    readNoteRecord,
    isUsableNote,
    chapterLabel,
    chapterKey,
    anchorSortKey,
    sortNotes,
};
