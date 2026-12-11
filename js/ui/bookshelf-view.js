/**
 * @module ui/bookshelf-view
 * @description 书架视图的纯计算门面：四层排序、穿透检索、文件夹聚合、
 * 阅读热力图数据与批量操作裁决。本模块不读取 DOM，也不持有 Vue 状态。
 */

import {
    TIER,
} from './bookshelf-controller.js';
import { ENGINE_TYPES } from '../core/engine-router.js';
import {
    computeCategoryDistribution,
    generateHeatmapGrid,
    minutesToLevel,
} from './heatmap-renderer.js';
import { readingPeriodRange } from '../core/format-utils.js';
import { compareTieBreakerKey, compareTimestampWithTieBreaker } from '../utils/sort.js';

const SORT_KEYS = new Set(['activity', 'duration', 'notes', 'progress', 'title']);
const DEFAULT_WEEK_COUNT = 14;

const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
const text = (value) => String(value ?? '');
const lower = (value) => text(value).toLowerCase();
const alive = (book) => Boolean(book) && book.isDeleted !== true;
/** 本地可读：网页条目带内存 file；桌面金库投影条目带记录键，原书字节在打开时按记录取回。 */
const hasReadableSource = (book) => Boolean(book?.file || book?.recordId);
const BOOK_ADDED_DAY_MS = 86400000;
const pad2 = (value) => String(value).padStart(2, '0');

// ── Cut 20 迁入：原 app.js 顶层书架域纯函数（liveNotes 与本地同名私有函数合并，
//    取「数组守卫 + 严格 isDeleted === true」的并集语义，其余函数字节级原样搬移） ──

/** 「想读」占位书的 ID 前缀（非指纹，因此不参与云同步） */
const WISH_PREFIX = 'wish_';

/**
 * 提取书籍中未被软删除的有效笔记（严格数组防御与严格墓碑过滤）。
 *
 * Cut 20 共享化约定：同时保留原 bookshelf-view 的 `Array.isArray` 守卫与
 * 原 app.js 的 `!== true` 判定——仅 `isDeleted === true` 视为墓碑，
 * 非数组 notes 一律退化为空数组，绝不在检索/排序路径抛 TypeError。
 *
 * @param {{notes?: Array<Object>}} book
 * @returns {Array<Object>} 有效笔记数组（永不为 null / undefined）
 */
export const liveNotes = (book) =>
  (Array.isArray(book?.notes) ? book.notes : []).filter((n) => n && n.isDeleted !== true);

/** @param {Object} book @returns {number} 有效笔记数 */
export const noteCount = (book) => liveNotes(book).length;

/**
 * 解析书籍入架时间：`addedAt` 优先，其次 `createdAt` / `importedAt`。
 * 全部缺失或非法时返回 0，调用方按「入架 0 天」兜底。
 *
 * @param {Object} book
 * @returns {number} 毫秒时间戳；无有效时间时为 0
 */
export const bookAddedAt = (book) =>
  num(book?.addedAt) || num(book?.createdAt) || num(book?.importedAt);

/**
 * 计算已入架天数：按 24h 向下取整，未来时间与无时间戳均收敛到 0。
 *
 * @param {Object} book
 * @param {number|Date} [now=Date.now()] 计算基准
 * @returns {number} 非负整数天数
 */
export function bookAddedDays(book, now = Date.now()) {
  const addedAt = bookAddedAt(book);
  if (!addedAt) return 0;
  return Math.max(0, Math.floor((Number(now) - addedAt) / BOOK_ADDED_DAY_MS));
}

/**
 * 将入架毫秒时间格式化为本地 `YYYY/MM/DD`。
 *
 * @param {number|Date} ts
 * @returns {string} 合法日期字符串；非法时为空串
 */
export function bookAddedYmd(ts) {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`;
}

/**
 * 书架卡片入架微标的统一数据源。
 *
 * 文案契约：0 天为「今天」，≥1 天为「入架 X天」；
 * tooltip 契约：`《书名》· 于 YYYY/MM/DD 加入，已入架 X 天`。
 *
 * @param {Object} book
 * @param {number|Date} [now=Date.now()]
 * @returns {{addedAt:number, days:number, label:string, tooltip:string}}
 */
export function bookAddedInfo(book, now = Date.now()) {
  const addedAt = bookAddedAt(book);
  const days = bookAddedDays(book, now);
  const title = text(book?.title).trim() || '未命名书籍';
  return {
    addedAt,
    days,
    label: days === 0 ? '今天' : `入架 ${days}天`,
    tooltip: `《${title}》· 于 ${bookAddedYmd(addedAt || now)} 加入，已入架 ${days} 天`,
  };
}

/** @param {Object} book @param {number|Date} [now] @returns {string} */
export const bookAddedLabel = (book, now) => bookAddedInfo(book, now).label;

/** @param {Object} book @param {number|Date} [now] @returns {string} */
export const bookAddedTooltip = (book, now) => bookAddedInfo(book, now).tooltip;
/**
 * 解析书籍最后阅读时间：兼容 lastReadTime / lastReadAt / progressUpdatedAt。
 * 不读取 updatedAt，避免标签编辑等非阅读操作把书误判为最近阅读。
 *
 * @param {Object} book
 * @returns {number} 毫秒时间戳；从未阅读时为 0
 */
export function bookLastReadTime(book) {
  return num(book?.lastReadTime) || num(book?.lastReadAt) || num(book?.progressUpdatedAt);
}

/**
 * 最近阅读相对时间标签：今天 / 昨天 / N 天前 / YYYY/MM/DD。
 *
 * @param {number|Date} timestamp
 * @param {number|Date} [now=Date.now()]
 * @returns {string}
 */
export function formatLastReadLabel(timestamp, now = Date.now()) {
  const ts = num(timestamp);
  if (!ts || ts <= 0) return '';
  const then = new Date(ts);
  const current = new Date(now);
  if (Number.isNaN(then.getTime()) || Number.isNaN(current.getTime())) return '';
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.max(0, Math.round((startOfDay(current) - startOfDay(then)) / BOOK_ADDED_DAY_MS));
  if (days === 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 7) return `${days} 天前`;
  return `${then.getFullYear()}/${pad2(then.getMonth() + 1)}/${pad2(then.getDate())}`;
}

/** @param {Object} book @returns {boolean} 是否为「想读」占位书（区别于云同步产生的占位书） */
export const isWish = (book) => String(book?.id ?? '').startsWith(WISH_PREFIX);

/**
 * 由书名稳定地推导封面色相（0~359），同一本书在任意设备上颜色一致。
 *
 * @param {string} title 书名
 * @returns {number} 色相角度
 */
export function coverHue(title) {
  let sum = 0;
  for (const ch of String(title ?? '')) sum = (sum * 31 + ch.codePointAt(0)) % 360;
  return sum;
}

/**
 * 由书名稳定生成的封面渐变样式。
 *
 * @param {Object} book 书籍
 * @returns {Object} 可绑定到 :style 的样式对象
 */
export function coverStyle(book) {
  const h = coverHue(book?.title);
  return { background: `linear-gradient(135deg, hsl(${h} 42% 52%), hsl(${(h + 24) % 360} 45% 34%))` };
}

/**
 * 榜单名次徽标的 Tailwind 类：前三名金/银/铜，其余为淡色数字。
 *
 * @param {number} rank 名次（从 1 起）
 * @returns {string} class 字符串
 */
export function medalClass(rank) {
  if (rank === 1) return 'bg-yellow-400 text-white';
  if (rank === 2) return 'bg-slate-400 text-white';
  if (rank === 3) return 'bg-orange-500 text-white';
  return 'opacity-60';
}

/**
 * 当前章节展示文案：优先用阅读时记录的章节标题。
 *
 * @param {Object} book 书籍
 * @returns {string} 如 "第三章" / "第 12 页" / "尚未开始"
 */
export function chapterLabel(book) {
  if (book?.lastChapterTitle) return book.lastChapterTitle;
  if (!book?.progressUpdatedAt) return '尚未开始';
  const n = (book.currentChapter || 0) + 1;
  return book.engineType === ENGINE_TYPES.PDF ? `第 ${n} 页` : `第 ${n} 节`;
}

/** 纯净标签统计：多标签均分，超过四类合并为其他，保证堆叠条总量完整。 */
export function bookshelfTagDistribution(books) {
  const totals = new Map();
  for (const book of books || []) {
    const minutes = Number(book.readMinutes);
    if (book.isDeleted || book.isPlaceholder || !Number.isFinite(minutes) || minutes <= 0) continue;
    let tags = Array.isArray(book.tags) ? [...new Set(book.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()))] : [];
    if (!tags.length) tags = [typeof book.groupTag === 'string' && book.groupTag.trim() || '未分类'];
    for (const tag of tags) totals.set(tag, (totals.get(tag) || 0) + minutes / tags.length);
  }
  const rows = [...totals].sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((sum, r) => sum + r[1], 0);
  if (rows.length > 4) rows.splice(3, rows.length - 3, ['其他标签', rows.slice(3).reduce((sum, r) => sum + r[1], 0)]);
  const colors = ['bg-blue-500', 'bg-emerald-500', 'bg-amber-500', 'bg-purple-500'];
  return rows.map(([tag, minutes], i) => ({ tag, minutes, percent: Math.round(minutes / total * 1000) / 10, colorClass: colors[i], dotColor: colors[i] }));
}

/**
/**
 * 「拾遗重温」候选：未读完，且未开读超过 14 天或搁置超过 7 天。
 * 纯函数，便于阈值与排序的独立自测。
 *
 * @param {Array<object>} books 书架原始书籍（允许含墓碑/占位）
 * @param {number} [now=Date.now()] 基准时间戳
 * @returns {Array<{book:object, days:number, kind:'unread'|'stale'}>} 按沉睡天数降序
 */
export function selectStaleBooks(books, now = Date.now()) {
  const DAY = 86400000;
  const at = Number(now) || Date.now();
  return (Array.isArray(books) ? books : [])
    .filter(book => book
      && book.isDeleted !== true
      && book.isPlaceholder !== true
      && book.readingStatus !== 'finished'
      && book.readingStatus !== 'wish')
    .map((book) => {
      const importedAt = num(book.importedAt) || num(book.createdAt);
      const lastReadAt = Math.max(num(book.lastReadAt), num(book.progressUpdatedAt));
      const started = book.readingStatus === 'reading'
        || num(book.readMinutes) > 0
        || num(book.progress) > 0
        || lastReadAt > 0;
      const anchor = started ? (lastReadAt || importedAt) : importedAt;
      if (!anchor) return null;
      const days = Math.max(0, Math.floor((at - anchor) / DAY));
      if (started ? days <= 7 : days <= 14) return null;
      return { book, days, kind: started ? 'stale' : 'unread' };
    })
    .filter(Boolean)
    .sort((a, b) => b.days - a.days || String(a.book.title).localeCompare(String(b.book.title), 'zh-CN'));
}

/**
 * 书架统计与筛选派生群工厂。
 * 只做纯计算，不持有 Vue 状态；`computed` 与 `shelf` 由宿主注入。
 *
 * @param {Object} state 宿主响应式状态
 * @param {{computed: Function, shelf: Object}} deps
 * @returns {Object} 与原 setup() 同名同值的 computed 字典
 */
export function createBookshelfMetrics(state, deps = {}) {
  const { computed, shelf } = deps;
  const getBookTags = (book) => {
    if (!book) return [];
    const raw = [];
    if (Array.isArray(book.tags)) raw.push(...book.tags);
    if (Array.isArray(book.categoryTags)) raw.push(...book.categoryTags);
    if (typeof book.groupTag === 'string' && book.groupTag.trim()) raw.push(book.groupTag.trim());
    if (typeof book.category === 'string' && book.category.trim()) raw.push(book.category.trim());
    return [...new Set(raw.map(t => String(t).trim()).filter(Boolean))];
  };

  const liveBooks = computed(() => shelf.books.filter((b) => !b.isDeleted));
  const allAvailableTags = computed(() => {
    const tagMap = {};
    shelf.books.forEach(b => {
      if (!b || b.isDeleted) return;
      getBookTags(b).forEach(tag => {
        if (tag === '未分类' || tag === 'Uncategorized') return;
        tagMap[tag] = (tagMap[tag] || 0) + 1;
      });
    });
    return Object.entries(tagMap)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
  });

  const categoryDistribution = computed(() => {
    const validBooks = shelf.books.filter(
      b => b && !b.isDeleted && !b.isPlaceholder && (Number(b.readMinutes || b.readingMinutes || b.totalMinutes) || 0) > 0
    );
    if (validBooks.length === 0) return [];

    const minutesMap = {};
    let totalMinutes = 0;

    validBooks.forEach(b => {
      const mins = Number(b.readMinutes || b.readingMinutes || b.totalMinutes) || 0;
      const tags = getBookTags(b).filter(t => t !== '未分类' && t !== 'Uncategorized');
      const finalTags = tags.length > 0 ? tags : ['未分类'];
      const share = mins / finalTags.length;
      finalTags.forEach(t => { minutesMap[t] = (minutesMap[t] || 0) + share; });
      totalMinutes += mins;
    });

    if (totalMinutes <= 0) return [];

    return Object.entries(minutesMap)
      .map(([tag, mins]) => ({
        tag,
        minutes: Math.round(mins),
        percentage: Math.round((mins / totalMinutes) * 100)
      }))
      .sort((a, b) => b.minutes - a.minutes);
  });

  const localBooksCount = computed(() => liveBooks.value.filter((b) => !b.isPlaceholder && hasReadableSource(b)).length);
  const readingBooksCount = computed(() => liveBooks.value.filter((b) => !b.isPlaceholder && b.readingStatus === 'reading').length);
  const placeholderCount = computed(() => liveBooks.value.filter((b) => b.isPlaceholder).length);
  const finishedCount = computed(() => liveBooks.value.filter((b) => !b.isPlaceholder && b.readingStatus === 'finished').length);
  const totalNotes = computed(() => liveBooks.value.reduce((sum, b) => sum + noteCount(b), 0));
  const totalHours = computed(() => (liveBooks.value.reduce((sum, b) => sum + (Number(b.readMinutes) || 0), 0) / 60).toFixed(1));
  const periodRange = computed(() => readingPeriodRange(state.readingPeriod, new Date(state.periodToday)));
  const periodMetrics = computed(() => {
    if (state.readingPeriod === 'all') return { hours: totalHours.value, notes: totalNotes.value, finished: finishedCount.value, books: localBooksCount.value };
    const range = periodRange.value;
    const within = timestamp => Number(timestamp) >= range.start && Number(timestamp) < range.end;
    const minutes = state.readingLogs.filter(log => log.date >= range.startDate && log.date <= range.endDate).reduce((sum, log) => sum + (Number(log.readMinutes) || 0), 0);
    return {
      hours: (minutes / 60).toFixed(1),
      notes: liveBooks.value.reduce((sum, book) => sum + liveNotes(book).filter(note => within(note.createdAt)).length, 0),
      finished: liveBooks.value.filter(book => !book.isPlaceholder && book.readingStatus === 'finished' && within(book.finishedAt)).length,
      books: liveBooks.value.filter(book => !book.isPlaceholder && hasReadableSource(book) && within(book.importedAt || book.createdAt)).length,
    };
  });

  const wishBooks = computed(() => liveBooks.value.filter(b => b.readingStatus === 'wish').sort((a, b) => (state.wishSort === 'asc' ? 1 : -1) * ((a.wishAddedAt || a.createdAt || 0) - (b.wishAddedAt || b.createdAt || 0))));
  const staleBookIndex = (typeof deps.ref === 'function' ? deps.ref : (value) => ({ value }))(0);
  const rediscoverNow = () => Number(state.periodToday) || Date.now();
  const makeRediscoverCandidate = (book, kind, extra = {}) => {
    const now = rediscoverNow();
    const addedAt = bookAddedAt(book);
    const addedDays = bookAddedDays(book, now);
    const progress = Math.round(num(extra.progress ?? book.progress));
    const staleDays = Math.max(0, Math.round(num(extra.days)));
    let tipText;
    let tipTitle;
    if (kind === 'stale') {
      tipText = `⏳ 搁置 ${staleDays} 天未翻`;
      tipTitle = `当前进度 ${progress}%，已搁置 ${staleDays} 天未翻开`;
    } else if (kind === 'finished') {
      tipText = '✅ 已读完';
      tipTitle = '本书已读完，可随时重温';
    } else if (kind === 'reading' && progress > 0) {
      tipText = `📖 进度仅 ${progress}%`;
      tipTitle = `当前进度 ${progress}%，最近仍在阅读`;
    } else {
      tipText = !addedAt ? '🌟 待开启阅读' : addedDays === 0 ? '🌟 今天刚加入' : `🌟 已入架 ${addedDays} 天`;
      tipTitle = addedAt
        ? `本书于 ${bookAddedYmd(addedAt)} 加入书架，已静候 ${addedDays} 天未开启阅读`
        : '本书尚未开启阅读';
    }
    return { book, kind, days: staleDays, progress, addedDays, addedAt, tipText, tipTitle };
  };
  const staleBooks = computed(() => selectStaleBooks(liveBooks.value, rediscoverNow()));
  const rediscoverPool = computed(() => {
    if (staleBooks.value.length) {
      return staleBooks.value.map(entry => makeRediscoverCandidate(entry.book, entry.kind, {
        days: entry.days,
        progress: entry.book.progress,
      }));
    }
    const live = liveBooks.value.filter(b => b && !b.isDeleted);
    const wish = live
      .filter(b => b.readingStatus === 'wish')
      .sort((a, b) => (a.wishAddedAt || a.createdAt || 0) - (b.wishAddedAt || b.createdAt || 0));
    if (wish.length) return wish.map(book => makeRediscoverCandidate(book, 'wish'));
    const reading = live
      .filter(b => !b.isPlaceholder && b.readingStatus !== 'finished' && b.readingStatus !== 'wish')
      .sort((a, b) => num(a.progress) - num(b.progress) || num(a.readMinutes) - num(b.readMinutes));
    if (reading.length) return reading.map(book => makeRediscoverCandidate(book, 'reading', { progress: num(book.progress) }));
    const finished = live
      .filter(b => b.readingStatus === 'finished')
      .sort((a, b) => (num(b.finishedAt) || num(b.progressUpdatedAt)) - (num(a.finishedAt) || num(a.progressUpdatedAt)));
    if (finished.length) return finished.map(book => makeRediscoverCandidate(book, 'finished'));
    return live.map(book => makeRediscoverCandidate(book, 'reading', { progress: num(book.progress) }));
  });
  const currentStaleBook = computed(() => {
    const list = rediscoverPool.value;
    if (!list.length) return null;
    const index = ((staleBookIndex.value % list.length) + list.length) % list.length;
    return list[index];
  });
  function rotateNextStaleBook() {
    const list = rediscoverPool.value;
    if (!list.length) return null;
    staleBookIndex.value = (staleBookIndex.value + 1) % list.length;
    return currentStaleBook.value;
  }
  const nextStaleBook = rotateNextStaleBook;
  const bentoPulse = computed(() => {
    const logs = Array.isArray(state.readingLogs) ? state.readingLogs : [];
    const byDate = new Map();
    for (const log of logs) {
      if (!log || typeof log.date !== 'string') continue;
      byDate.set(log.date, (byDate.get(log.date) || 0) + (Number(log.readMinutes) || 0));
    }
    const base = new Date(rediscoverNow());
    base.setHours(12, 0, 0, 0);
    const cells = [];
    for (let i = 0; i < 48; i++) {
      const date = new Date(base);
      date.setDate(base.getDate() - (47 - i));
      const key = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
      const minutes = byDate.get(key) || 0;
      cells.push({ date: key, minutes, level: minutesToLevel(minutes) });
    }
    return cells;
  });

  const barRows = computed(() => {
    const tag = state.selectedTagFilter || shelf.currentTag || '';
    const query = String(shelf.query || '').trim();

    const matchesFilter = book =>
      state.currentFilter === 'all' ||
      (state.currentFilter === 'noted'
        ? noteCount(book) > 0
        : !book.isPlaceholder && book.readingStatus === state.currentFilter);

    const searchIds = query || tag
      ? new Set(searchBookshelf(liveBooks.value, query, { currentTag: tag }).map(book => book.id))
      : null;

    const folderByBook = new Map();
    for (const folder of shelf.folders || []) {
      for (const id of folder.bookIds || []) {
        folderByBook.set(id, folder.name);
      }
    }

    return sortBookshelf(
      liveBooks.value.filter(book => (!searchIds || searchIds.has(book.id)) && matchesFilter(book)),
      { folders: [], flattenFolders: true, sort: shelf.sort },
    ).filter(entry => entry.type === 'book').map(entry => ({
      book: entry.book,
      folder: folderByBook.get(entry.book.id) || '',
    }));
  });
  const barMax = computed(() => ({
    minutes: Math.max(1, ...barRows.value.map((r) => Number(r.book.readMinutes) || 0)),
    notes: Math.max(1, ...barRows.value.map((r) => noteCount(r.book))),
  }));

  const detailBook = computed(() => shelf.books.find((b) => b.id === state.detailBookId && !b.isDeleted) || null);
  const finishedBooks = computed(() => liveBooks.value.filter(b => !b.isPlaceholder && b.readingStatus === 'finished').sort((a, b) => compareTimestampWithTieBreaker(
    { id: a?.id, ts: num(a.finishedAt) || num(a.progressUpdatedAt) || num(a.updatedAt) },
    { id: b?.id, ts: num(b.finishedAt) || num(b.progressUpdatedAt) || num(b.updatedAt) },
    'ts', 'id', true)));
  const recentReadLabel = (book, now = Date.now()) => formatLastReadLabel(bookLastReadTime(book), now);
  const recentReadBooks = computed(() => liveBooks.value
    .filter(book => bookLastReadTime(book) > 0)
    .sort((a, b) => {
      const delta = num(bookLastReadTime(b)) - num(bookLastReadTime(a));
      if (delta) return delta;
      return text(a?.title).localeCompare(text(b?.title), 'zh-Hans-CN')
        || compareTimestampWithTieBreaker({ id: a?.id }, { id: b?.id }, 'ts', 'id', true);
    }));
  const showArchiveFolderCard = computed(() => state.enableArchiveFolder && finishedBooks.value.length > 0 && !shelf.query.trim() && !shelf.currentTag && ['all', 'finished'].includes(state.currentFilter));
  const filterTabs = computed(() => [
    { id: 'all', name: '全部', count: liveBooks.value.length },
    { id: 'reading', name: '在读', count: readingBooksCount.value },
    { id: 'finished', name: '已读完', count: finishedCount.value },
    { id: 'noted', name: '有笔记', count: liveBooks.value.filter(b => noteCount(b) > 0).length },
  ]);
  const tagDistributions = computed(() => bookshelfTagDistribution(liveBooks.value));
  const tagGroups = computed(() => [...new Set(liveBooks.value.flatMap(book => Array.isArray(book.tags) ? book.tags : (book.groupTag ? [book.groupTag] : [])))].sort((a, b) => a.localeCompare(b, 'zh-CN')));
  const sidebarSections = computed(() => [
    { key: 'finished', title: '🏆 最近读完', books: finishedBooks.value, limit: 5 },
    { key: 'recentRead', title: '🕒 最近阅读', books: recentReadBooks.value, limit: 8 },
    { key: 'wish', title: '🌟 想读书籍', books: wishBooks.value, limit: 5 },
  ]);

  return {
    getBookTags,
    allAvailableTags,
    categoryDistribution,
    tagDistributions,
    tagGroups,
    liveBooks,
    localBooksCount,
    readingBooksCount,
    placeholderCount,
    finishedCount,
    totalNotes,
    totalHours,
    periodRange,
    periodMetrics,
    barRows,
    barMax,
    wishBooks,
    staleBooks,
    currentStaleBook,
    staleBookIndex,
    nextStaleBook,
    rotateNextStaleBook,
    bentoPulse,
    detailBook,
    finishedBooks,
    recentReadBooks,
    recentReadLabel,
    showArchiveFolderCard,
    filterTabs,
    sidebarSections,
  };
}

/**
 * 汇总 tags / categoryTags / groupTag / category，去空去重。
 * @param {object} book
 * @returns {string[]}
 */
export function bookTags(book) {
    const raw = [];
    if (Array.isArray(book?.tags)) raw.push(...book.tags);
    if (Array.isArray(book?.categoryTags)) raw.push(...book.categoryTags);
    if (typeof book?.groupTag === 'string') raw.push(book.groupTag);
    if (typeof book?.category === 'string') raw.push(book.category);
    return [...new Set(raw.map((tag) => text(tag).trim()).filter(Boolean))];
}

function normalizeSortOption(options = {}) {
    let sortKey = options.sortKey;
    let sortOrder = options.sortOrder;

    if (typeof options.sort === 'string') {
        const [key, order] = options.sort.split(':');
        sortKey ??= key;
        sortOrder ??= order;
    } else if (options.sort && typeof options.sort === 'object') {
        sortKey ??= options.sort.by;
        sortOrder ??= options.sort.order;
    }

    if (!SORT_KEYS.has(sortKey)) {
        if (sortKey === 'updatedAt' || sortKey === 'recent') sortKey = 'activity';
        else if (sortKey === 'readMinutes') sortKey = 'duration';
        else if (sortKey === 'noteCount') sortKey = 'notes';
        else sortKey = 'activity';
    }

    const order = sortOrder === 'asc' ? 'asc' : sortOrder === 'desc' ? 'desc' : null;
    return {
        sortKey,
        sortOrder: order || (sortKey === 'title' ? 'asc' : 'desc'),
    };
}

function sortValue(book, sortKey) {
    if (sortKey === 'title') return lower(book?.title);
    if (sortKey === 'duration') return num(book?.readMinutes ?? book?.readingMinutes ?? book?.totalMinutes);
    if (sortKey === 'notes') return liveNotes(book).length;
    if (sortKey === 'progress') return num(book?.progress);
    return Math.max(
        num(book?.lastReadAt),
        num(book?.progressUpdatedAt),
        num(book?.updatedAt),
        num(book?.createdAt),
    );
}

function compareBySort(a, b, options) {
    const descending = options.sortOrder !== 'asc';
    if (options.sortKey === 'title') {
        const result = text(a?.title).localeCompare(text(b?.title), 'zh-Hans-CN');
        return (descending ? -result : result)
            || compareTimestampWithTieBreaker({ id: a?.id }, { id: b?.id }, 'ts', 'id', descending);
    }
    return compareTimestampWithTieBreaker(
        { id: a?.id, ts: sortValue(a, options.sortKey) },
        { id: b?.id, ts: sortValue(b, options.sortKey) },
        'ts', 'id', descending);
}

function comparePinned(a, b) {
    return compareTimestampWithTieBreaker(
        { id: a?.id, pinnedTime: num(a?.pinnedAt) || num(a?.updatedAt) },
        { id: b?.id, pinnedTime: num(b?.pinnedAt) || num(b?.updatedAt) },
        'pinnedTime', 'id', true);
}

/**
 * 文件夹引用聚合。显式传入 folders 时以 folder.bookIds 为准；否则兼容
 * book.folderId / book.collectionId 的扁平字段。
 *
 * @param {object[]} books
 * @param {Array<{id:string,name?:string,bookIds?:string[]}>} [folders]
 * @returns {{folders: Map<string, object[]>, standalone: object[]}}
 */
export function groupBooksByFolder(books, folders = []) {
    const live = (Array.isArray(books) ? books : []).filter(alive);
    const unique = [...new Map(live.map((book) => [book.id, book])).values()];
    const byId = new Map(unique.map((book) => [book.id, book]));
    const groups = new Map();
    const groupedIds = new Set();

    if (Array.isArray(folders) && folders.length) {
        for (const folder of folders) {
            if (!folder || folder.id == null) continue;
            const key = String(folder.id);
            const items = [];
            for (const id of [...new Set(Array.isArray(folder.bookIds) ? folder.bookIds : [])]) {
                const book = byId.get(id);
                if (!book || groupedIds.has(book.id)) continue;
                items.push(book);
                groupedIds.add(book.id);
            }
            groups.set(key, items);
        }
    } else {
        for (const book of unique) {
            const folderId = book.folderId ?? book.collectionId ?? book.folder?.id ?? book.folder;
            if (folderId == null || text(folderId).trim() === '') continue;
            const key = String(folderId);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key).push(book);
            groupedIds.add(book.id);
        }
    }

    return {
        folders: groups,
        standalone: unique.filter((book) => !groupedIds.has(book.id)),
    };
}

/**
 * 四层书架排序。返回条目对象，图书本身保持原引用。
 *
 * @param {object[]} books
 * @param {{sortKey?:string,sortOrder?:string,sort?:string|object,folders?:object[],flattenFolders?:boolean}} [options]
 * @returns {Array<object>}
 */
export function sortBookshelf(books, options = {}) {
    const live = (Array.isArray(books) ? books : []).filter(alive);
    const sortOptions = normalizeSortOption(options);
    const folders = Array.isArray(options.folders) ? options.folders : [];
    const grouped = groupBooksByFolder(live, folders);
    const folderById = new Map(folders.map((folder) => [String(folder.id), folder]));
    const entries = [];

    const pinned = live.filter((book) => book.isPinned === true).sort(comparePinned);
    const pinnedIds = new Set(pinned.map((book) => book.id));
    const folderFolders = [];

    if (!options.flattenFolders) {
        for (const [folderId, folderBooks] of grouped.folders) {
            if (!folderById.has(folderId)) continue;
            const inner = folderBooks
                .filter((book) => !pinnedIds.has(book.id))
                .sort((a, b) => Number(b.isPinned === true) - Number(a.isPinned === true)
                    || compareBySort(a, b, sortOptions));
            if (!inner.length) continue;
            const folder = folderById.get(folderId);
            folderFolders.push({
                type: 'folder',
                tier: TIER.FOLDER,
                folder,
                books: inner,
                updatedAt: num(folder.updatedAt),
            });
        }
        // D-12：updatedAt 已在入列时归一为有限数值，时间层直接做降序减法，
        // 剔除 { id: '' } 占位借道（其平局层恒为 0），末层平局改用纯 id 码元序。
        folderFolders.sort((a, b) => (b.updatedAt - a.updatedAt)
            || text(a.folder.name).localeCompare(text(b.folder.name), 'zh-Hans-CN')
            || compareTieBreakerKey(a.folder?.id, b.folder?.id, true));
    }

    const folderedIds = options.flattenFolders
        ? new Set()
        : new Set(folderFolders.flatMap((entry) => entry.books.map((book) => book.id)));
    const top = live.filter((book) => !pinnedIds.has(book.id) && !folderedIds.has(book.id));
    const dormant = top
        .filter((book) => book.isPlaceholder === true || book.readingStatus === 'wish')
        .sort((a, b) => compareBySort(a, b, sortOptions));
    const dormantIds = new Set(dormant.map((book) => book.id));
    const normal = top
        .filter((book) => !dormantIds.has(book.id))
        .sort((a, b) => compareBySort(a, b, sortOptions));

    entries.push(...pinned.map((book) => ({ type: 'book', tier: TIER.PINNED, book })));
    entries.push(...folderFolders);
    entries.push(...normal.map((book) => ({ type: 'book', tier: TIER.NORMAL, book })));
    entries.push(...dormant.map((book) => ({ type: 'book', tier: TIER.DORMANT, book })));
    return entries;
}

function makeSnippet(source, query, radius = 28) {
    const value = text(source);
    const index = lower(value).indexOf(lower(query));
    if (index < 0) return '';
    const start = Math.max(0, index - radius);
    const end = Math.min(value.length, index + query.length + radius);
    return `${start ? '…' : ''}${value.slice(start, index)}<mark>${value.slice(index, index + query.length)}</mark>${value.slice(index + query.length, end)}${end < value.length ? '…' : ''}`;
}

function noteFields(note) {
    return [
        note?.quote,
        note?.text,
        note?.content,
        note?.comment,
        note?.thought,
        note?.note,
    ].map(text);
}

/**
 * 全局穿透检索。匹配项为不可变浅拷贝，原书对象不会被写入匹配字段。
 *
 * @param {object[]} books
 * @param {string} query
 * @param {{currentTag?:string|null}} [options]
 * @returns {object[]}
 */
export function searchBookshelf(books, query, options = {}) {
    const raw = text(query).trim();
    const q = lower(raw);
    const tagQuery = q.startsWith('#') ? q.slice(1) : q;
    const currentTag = text(options.currentTag).trim();
    const candidates = (Array.isArray(books) ? books : [])
        .filter(alive)
        .filter((book) => !currentTag || bookTags(book).some((tag) => lower(tag) === lower(currentTag)));

    if (!raw) {
        return candidates.map((book) => ({ ...book, matchedNoteCount: 0, matchedBy: [], snippets: [] }));
    }

    const results = [];
    for (const book of candidates) {
        const matchedBy = [];
        if (lower(book.title).includes(q)) matchedBy.push('title');
        if (lower(book.author).includes(q)) matchedBy.push('author');
        if (tagQuery && bookTags(book).some((tag) => lower(tag).includes(tagQuery))) matchedBy.push('tag');

        let matchedNoteCount = 0;
        const snippets = [];
        for (const note of liveNotes(book)) {
            const fields = noteFields(note);
            const hit = fields.find((field) => lower(field).includes(q));
            if (hit === undefined) continue;
            matchedNoteCount++;
            snippets.push(makeSnippet(hit, raw));
        }
        if (matchedNoteCount) matchedBy.push('note');
        if (matchedBy.length) {
            results.push({
                ...book,
                matchedNoteCount,
                matchedBy,
                snippets,
            });
        }
    }
    return results;
}

function matchesFilter(book, filter) {
    if (!filter || filter === 'all') return true;
    if (filter === 'noted') return liveNotes(book).length > 0;
    return book.isPlaceholder !== true && book.readingStatus === filter;
}

/**
 * 书架主视图编排：过滤、标签、检索拉平、文件夹折叠与四层排序。
 *
 * @param {object[]} books
 * @param {{folders?:object[],query?:string,currentTag?:string|null,sort?:string|object,
 *   sortKey?:string,sortOrder?:string,filter?:string,excludeFinished?:boolean}} [options]
 * @returns {Array<object>}
 */
export function buildBookshelfView(books, options = {}) {
    const query = text(options.query).trim();
    const currentTag = text(options.currentTag).trim();
    const filter = text(options.filter || 'all');
    const matches = (book) => alive(book)
        && matchesFilter(book, filter)
        && (!currentTag || bookTags(book).some((tag) => lower(tag) === lower(currentTag)))
        && !(options.excludeFinished && book.isPlaceholder !== true && book.readingStatus === 'finished');

    if (query) {
        const hits = searchBookshelf(books, query, { currentTag });
        const matchMap = new Map(hits.map((hit) => [hit.id, hit]));
        const scoped = (Array.isArray(books) ? books : []).filter((book) => matches(book) && matchMap.has(book.id));
        return sortBookshelf(scoped, {
            folders: [],
            flattenFolders: true,
            sort: options.sort,
            sortKey: options.sortKey,
            sortOrder: options.sortOrder,
        }).map((entry) => ({
            ...entry,
            match: matchMap.get(entry.book.id),
        }));
    }

    const scoped = (Array.isArray(books) ? books : []).filter(matches);
    return sortBookshelf(scoped, {
        folders: options.folders,
        sort: options.sort,
        sortKey: options.sortKey,
        sortOrder: options.sortOrder,
    });
}

function countStreaks(grid) {
    const active = grid.filter((cell) => cell.inRange).map((cell) => cell.count > 0);
    let longest = 0;
    let running = 0;
    for (const hit of active) {
        running = hit ? running + 1 : 0;
        longest = Math.max(longest, running);
    }
    let current = 0;
    for (let i = active.length - 1; i >= 0 && active[i]; i--) current++;
    return { current, longest };
}

/**
 * 计算本地自然周对齐的阅读热力图。
 *
 * @param {Array<{date:string,readMinutes:number,notesCreated?:number,bookId?:string}>} readingLogs
 * @param {{weeksCount?:number,today?:Date,books?:object[],dateRange?:{startDate?:string,endDate?:string}}} [options]
 * @returns {{grid:Array<object>,summary:object}}
 */
export function computeReadingHeatmap(readingLogs, options = {}) {
    const books = Array.isArray(options.books) ? options.books : [];
    const booksById = new Map(books.map((book) => [book.id, book]));
    const dateRange = options.dateRange || null;
    const eligibleBook = (book) => alive(book)
        && book.isPlaceholder !== true
        && num(book.readMinutes ?? book.readingMinutes ?? book.totalMinutes) > 0;

    const logs = (Array.isArray(readingLogs) ? readingLogs : []).filter((log) => {
        if (!log || typeof log.date !== 'string' || num(log.readMinutes) <= 0) return false;
        if (dateRange?.startDate && log.date < dateRange.startDate) return false;
        if (dateRange?.endDate && log.date > dateRange.endDate) return false;
        if (log.bookId == null) return true;
        const book = booksById.get(log.bookId);
        return books.length ? Boolean(book && eligibleBook(book)) : true;
    });

    const weeksCount = Math.max(1, Math.floor(num(options.weeksCount) || DEFAULT_WEEK_COUNT));
    const today = options.today instanceof Date ? options.today : new Date();
    const grid = generateHeatmapGrid(logs, weeksCount, today);
    const visible = grid.filter((cell) => cell.inRange);
    const totalMinutes = visible.reduce((sum, cell) => sum + cell.count, 0);
    const notesCreated = visible.reduce((sum, cell) => sum + cell.notes, 0);
    const levelCounts = [0, 0, 0, 0, 0];
    for (const cell of visible) levelCounts[cell.level]++;
    const streaks = countStreaks(grid);
    const categoryDistribution = computeCategoryDistribution(books.filter(eligibleBook));

    return {
        grid,
        summary: {
            weeksCount,
            totalMinutes: Math.round(totalMinutes * 10) / 10,
            activeDays: visible.filter((cell) => cell.count > 0).length,
            currentStreak: streaks.current,
            longestStreak: streaks.longest,
            notesCreated,
            levelCounts,
            categoryDistribution,
        },
    };
}

/**
 * 批量操作纯裁决。只返回执行计划，不修改 selectedIds 或任何图书。
 *
 * @param {string[]} selectedIds
 * @param {'delete'|'markRead'|'moveToFolder'} action
 * @param {any} [payload]
 * @returns {object}
 */
export function resolveBatchOperation(selectedIds, action, payload) {
    const ids = [...new Set((Array.isArray(selectedIds) ? selectedIds : [])
        .map((id) => text(id).trim())
        .filter(Boolean))];
    if (!ids.length) return { ok: false, error: 'EMPTY_SELECTION', selectedIds: [] };

    if (action === 'delete') {
        return {
            ok: true,
            action,
            selectedIds: ids,
            updates: { isDeleted: true },
            removeFromFolders: true,
            clearSelection: true,
        };
    }
    if (action === 'markRead') {
        return {
            ok: true,
            action,
            selectedIds: ids,
            updates: { readingStatus: 'finished', isFinished: true, progress: 100 },
            clearSelection: true,
        };
    }
    if (action === 'moveToFolder') {
        const folderId = text(payload?.folderId ?? payload).trim();
        if (!folderId) return { ok: false, error: 'FOLDER_REQUIRED', selectedIds: ids };
        return {
            ok: true,
            action,
            selectedIds: ids,
            folderId,
            clearSelection: true,
        };
    }
    return { ok: false, error: 'UNSUPPORTED_ACTION', selectedIds: ids };
}

/**
 * 纯内存自测套件。
 * @returns {Promise<boolean>}
 */
export async function __testBookshelfViewSuite() {
    const assert = (condition, message) => {
        if (!condition) throw new Error(`[bookshelf-view] ${message}`);
    };
    const makeBook = (id, extra = {}) => ({
        id,
        title: id,
        author: '',
        tags: [],
        notes: [],
        progress: 0,
        readingStatus: 'reading',
        updatedAt: 1,
        ...extra,
    });

    const books = [
        makeBook('reading-old', { updatedAt: 10 }),
        makeBook('reading-new', { title: '活着', author: '余华', tags: ['文学'], updatedAt: 50 }),
        makeBook('pinned', { isPinned: true, pinnedAt: 20 }),
        makeBook('folder-book', { folderId: 'folder-a', updatedAt: 30 }),
        makeBook('placeholder', { isPlaceholder: true, updatedAt: 100 }),
        makeBook('wish', { readingStatus: 'wish', updatedAt: 90 }),
        makeBook('notes', {
            categoryTags: ['思想'],
            notes: [
                { id: 'n1', quote: 'The Quick Brown Fox', comment: 'fox note' },
                { id: 'n2', quote: 'gone fox', isDeleted: true },
            ],
        }),
        makeBook('deleted', { isDeleted: true }),
    ];
    const folders = [{ id: 'folder-a', name: '合集', bookIds: ['folder-book'], updatedAt: 8 }];

    const sorted = sortBookshelf(books, { folders });
    const tiers = sorted.map((entry) => entry.type === 'folder' ? TIER.FOLDER : entry.tier);
    assert(tiers.join(',') === [
        TIER.PINNED,
        TIER.FOLDER,
        TIER.NORMAL,
        TIER.NORMAL,
        TIER.NORMAL,
        TIER.DORMANT,
        TIER.DORMANT,
    ].join(','), '四层阶梯顺序错误');
    assert(sorted[0].book.id === 'pinned', '置顶书必须位于顶层');
    assert(sorted.every((entry) => entry.type !== 'book' || entry.book.id !== 'deleted'), '墓碑必须剔除');

    // D-09 同毫秒平局 · 破坏性洗牌确定性：任意乱序输入必须恒等收敛
    const twinStamp = 1730000000000;
    const twinBooks = [
        makeBook('bk_c', { updatedAt: twinStamp }),
        makeBook('bk_a', { updatedAt: twinStamp }),
        makeBook('bk_b', { updatedAt: twinStamp }),
        makeBook('bk_newer', { updatedAt: twinStamp + 1000 }),
        makeBook('bk_older', { updatedAt: twinStamp - 1000 }),
    ];
    const twinPinned = [
        makeBook('bk_c', { isPinned: true, pinnedAt: twinStamp }),
        makeBook('bk_a', { isPinned: true, pinnedAt: twinStamp }),
        makeBook('bk_b', { isPinned: true, pinnedAt: twinStamp }),
    ];
    let twinSeed = 0x9e3779b9;
    const shuffleTwins = (list) => {
        const copy = [...list];
        for (let index = copy.length - 1; index > 0; index -= 1) {
            twinSeed ^= twinSeed << 13; twinSeed >>>= 0;
            twinSeed ^= twinSeed >>> 17;
            twinSeed ^= twinSeed << 5; twinSeed >>>= 0;
            const swap = twinSeed % (index + 1);
            [copy[index], copy[swap]] = [copy[swap], copy[index]];
        }
        return copy;
    };
    for (let round = 0; round < 24; round += 1) {
        const normalOrder = sortBookshelf(shuffleTwins(twinBooks)).map((entry) => entry.book.id).join(',');
        assert(normalOrder === 'bk_newer,bk_c,bk_b,bk_a,bk_older',
            '第 ' + round + ' 次洗牌后常规排序必须恒为 bk_newer,bk_c,bk_b,bk_a,bk_older，实际 ' + normalOrder);
        const pinnedOrder = sortBookshelf(shuffleTwins(twinPinned)).map((entry) => entry.book.id).join(',');
        assert(pinnedOrder === 'bk_c,bk_b,bk_a',
            '第 ' + round + ' 次洗牌后置顶排序必须恒为 bk_c,bk_b,bk_a，实际 ' + pinnedOrder);
    }

    const search = searchBookshelf(books, 'fox');
    const noteHit = search.find((book) => book.id === 'notes');
    assert(noteHit?.matchedNoteCount === 1, '有效笔记命中数错误');
    assert(noteHit?.matchedBy.includes('note'), '笔记穿透标记缺失');
    assert(searchBookshelf(books, '思想').some((book) => book.id === 'notes'), 'categoryTags 未参与检索');

    const flattened = buildBookshelfView(books, { folders, query: 'fox' });
    assert(flattened.every((entry) => entry.type === 'book'), '搜索态必须拉平文件夹');
    const folded = buildBookshelfView(books, { folders, query: '' });
    assert(folded.some((entry) => entry.type === 'folder'), '清空搜索后必须恢复文件夹');

    const today = new Date(2026, 9, 17, 9);
    const heatmap = computeReadingHeatmap([
        { date: '2026-10-17', readMinutes: 30, notesCreated: 2 },
        { date: '2026-10-16', readMinutes: 15, notesCreated: 1 },
        { date: '2026-10-15', readMinutes: 0 },
    ], {
        weeksCount: 14,
        today,
        books: [
            makeBook('real', { tags: ['技术'], readMinutes: 60 }),
            makeBook('placeholder-book', { tags: ['占位'], readMinutes: 50, isPlaceholder: true }),
            makeBook('deleted-book', { tags: ['墓碑'], readMinutes: 50, isDeleted: true }),
        ],
    });
    assert(heatmap.grid.length === 98, '14 周热力图必须包含 98 格');
    assert(heatmap.grid[0].weekday === 0 && heatmap.grid[0].date === '2026-07-13', '自然周起点未对齐');
    assert(heatmap.grid.find((cell) => cell.date === '2026-10-18')?.inRange === false, '未来日期边界错误');
    assert(heatmap.summary.totalMinutes === 45 && heatmap.summary.notesCreated === 3, '热力图汇总错误');
    assert(heatmap.summary.categoryDistribution.every((row) => !['占位', '墓碑'].includes(row.tag)), '纯净统计未剔除占位/墓碑');

    const proxyBook = new Proxy(makeBook('proxy', {
        notes: [{ id: 'proxy-note', quote: 'proxy search', comment: '' }],
    }), {});
    const proxySnapshot = JSON.stringify(proxyBook);
    const proxyHit = searchBookshelf([proxyBook], 'proxy search');
    const rounded = computeReadingHeatmap([{ date: '2026-10-17', readMinutes: 1 }], { today });
    assert(proxyHit[0]?.matchedNoteCount === 1, 'Proxy 输入检索失败');
    assert(JSON.stringify(proxyBook) === proxySnapshot, '检索不得修改 Proxy 输入');
    assert(rounded.grid.length === 98, 'Proxy 安全测试基准错误');

    const grouped = groupBooksByFolder(books, folders);
    assert(grouped.folders.get('folder-a')?.length === 1, '文件夹聚合错误');
    assert(grouped.standalone.every((book) => book.id !== 'folder-book'), '文件夹图书不得重复出现在 standalone');
    assert(resolveBatchOperation([], 'delete').ok === false, '空选择必须拒绝');
    assert(resolveBatchOperation(['a', 'a'], 'markRead').selectedIds.length === 1, '批量选择必须去重');

    // liveNotes 契约回归：严格数组守卫 + 仅 isDeleted === true 视为墓碑（Cut 20 修复）
    assert(Array.isArray(liveNotes(null)) && liveNotes(null).length === 0, 'liveNotes(null) 应安全返回空数组');
    assert(Array.isArray(liveNotes(undefined)) && liveNotes(undefined).length === 0, 'liveNotes(undefined) 应安全返回空数组');
    assert(Array.isArray(liveNotes({})) && liveNotes({}).length === 0, '缺少 notes 字段应安全返回空数组');
    assert(Array.isArray(liveNotes({ notes: {} })) && liveNotes({ notes: {} }).length === 0, 'notes 为非数组对象时应返回空数组防 TypeError');
    assert(Array.isArray(liveNotes({ notes: 'bad' })) && liveNotes({ notes: 'bad' }).length === 0, 'notes 为字符串时应返回空数组防 TypeError');
    const contractNotes = liveNotes({
        notes: [
            { id: 'tombstone', isDeleted: true },
            { id: 'alive', isDeleted: false },
            { id: 'legacy-truthy', isDeleted: 1 },
            { id: 'no-flag' },
            null,
        ],
    });
    assert(
        contractNotes.map((note) => note.id).join(',') === 'alive,legacy-truthy,no-flag',
        '仅 isDeleted === true 应为墓碑，Falsy/非布尔真值与空项契约错误',
    );
    assert(noteCount({ notes: [{ id: 'a' }, { id: 'b', isDeleted: true }] }) === 1, 'noteCount 应与 liveNotes 契约一致');

    // 入架天数：addedAt 优先、createdAt/importedAt 降级、0/多天文案与 tooltip 契约
    const addedBase = new Date(2026, 0, 1).getTime();
    const addedNow = addedBase + 8 * 86400000 + 12 * 3600000;
    const addedBook = makeBook('added-priority', {
        title: '漫长书名',
        addedAt: addedBase,
        createdAt: addedBase + 30 * 86400000,
        importedAt: addedBase + 60 * 86400000,
    });
    assert(bookAddedAt(addedBook) === addedBase, 'addedAt 应优先于 createdAt/importedAt');
    assert(bookAddedDays(addedBook, addedNow) === 8, '入架天数应按 24h 向下取整');
    assert(bookAddedLabel(addedBook, addedNow) === '入架 8天', '多天微标文案应为「入架 X天」');
    assert(
        bookAddedTooltip(addedBook, addedNow) === '《漫长书名》· 于 2026/01/01 加入，已入架 8 天',
        'tooltip 必须包含书名、入架年月日与天数',
    );
    assert(bookAddedAt(makeBook('created-fallback', { createdAt: addedBase })) === addedBase, '缺失 addedAt 应回退 createdAt');
    assert(bookAddedAt(makeBook('imported-fallback', { importedAt: addedBase })) === addedBase, '缺失 addedAt/createdAt 应回退 importedAt');
    assert(bookAddedAt(makeBook('no-time')) === 0 && bookAddedDays(makeBook('no-time'), addedNow) === 0, '无时间戳应按 0 天兜底');
    assert(
        bookAddedTooltip(makeBook('no-time', { title: '无时间' }), addedNow) === '《无时间》· 于 2026/01/09 加入，已入架 0 天',
        '无时间戳 tooltip 仍须保持统一格式并显示 0 天',
    );
    assert(bookAddedLabel(makeBook('today', { addedAt: addedNow - 3600000 }), addedNow) === '今天', '当天微标文案应为「今天」');
    assert(bookAddedInfo(makeBook('future', { addedAt: addedNow + 86400000 }), addedNow).days === 0, '未来时间应收敛到 0 天');
    assert(bookAddedInfo(makeBook('invalid', { addedAt: 'bad' }), addedNow).label === '今天', '非法时间戳应按 0 天兜底');
    assert(
        searchBookshelf([makeBook('malformed-notes', { notes: {} })], 'fox').length === 0,
        '异常 notes 输入应被安全跳过而非抛 TypeError',
    );

    // 拾遗重温：未开读 >14 天 / 搁置 >7 天阈值
    const staleNow = new Date(2026, 9, 17).getTime();
    const staleDay = 86400000;
    const staleList = selectStaleBooks([
        makeBook('unread-old', { readingStatus: 'unread', importedAt: staleNow - 30 * staleDay }),
        makeBook('reading-stale', { readingStatus: 'reading', progressUpdatedAt: staleNow - 20 * staleDay }),
        makeBook('reading-fresh', { readingStatus: 'reading', progressUpdatedAt: staleNow - 2 * staleDay }),
        makeBook('finished-old', { readingStatus: 'finished', progressUpdatedAt: staleNow - 90 * staleDay }),
        makeBook('wish-old', { readingStatus: 'wish', importedAt: staleNow - 90 * staleDay }),
    ], staleNow);
    assert(staleList.length === 2, '拾遗候选应只保留超阈值且未读完的书籍');
    assert(staleList.some(e => e.book.id === 'unread-old' && e.kind === 'unread' && e.days === 30), '未开读 30 天应标记为 unread');
    assert(staleList.some(e => e.book.id === 'reading-stale' && e.kind === 'stale' && e.days === 20), '搁置 20 天应标记为 stale');

    // Cut 22：统计派生群工厂必须完整暴露原 setup() 的同名键。
    const metricKeys = [
        'getBookTags', 'allAvailableTags', 'categoryDistribution', 'tagDistributions', 'tagGroups',
        'liveBooks', 'localBooksCount', 'readingBooksCount', 'placeholderCount', 'finishedCount', 'totalNotes',
        'totalHours', 'periodRange', 'periodMetrics', 'barRows', 'barMax',
        'wishBooks', 'staleBooks', 'currentStaleBook', 'staleBookIndex', 'nextStaleBook', 'rotateNextStaleBook', 'bentoPulse', 'detailBook', 'finishedBooks', 'recentReadBooks', 'recentReadLabel', 'showArchiveFolderCard', 'filterTabs', 'sidebarSections',
    ];
    const metrics = createBookshelfMetrics({
        readingPeriod: 'all',
        readingLogs: [],
        periodToday: today.getTime(),
        wishSort: 'desc',
        selectedTagFilter: null,
        currentFilter: 'all',
        enableArchiveFolder: true,
        detailBookId: null,
    }, {
        computed: (getter) => ({ get value() { return getter(); } }),
        shelf: { books, folders, query: '', currentTag: '', sort: { by: 'activity', order: 'desc' } },
    });
    assert(metricKeys.every((key) => key in metrics), 'createBookshelfMetrics 核心派生键不完整');
    assert(metrics.getBookTags(books[1]).includes('文学'), 'createBookshelfMetrics 标签提取错误');
    assert(bookLastReadTime(makeBook('last-read', { lastReadTime: 999, lastReadAt: 111, progressUpdatedAt: 222 })) === 999, '最近阅读应优先使用 lastReadTime');
    assert(bookLastReadTime(makeBook('last-read-at', { lastReadAt: 111, progressUpdatedAt: 222 })) === 111, '最近阅读应回退 lastReadAt');
    assert(bookLastReadTime(makeBook('progress-only', { progressUpdatedAt: 222 })) === 222, '最近阅读应回退 progressUpdatedAt');
    const relativeNow = new Date(2026, 9, 17, 9).getTime();
    assert(formatLastReadLabel(new Date(2026, 9, 17, 8).getTime(), relativeNow) === '今天', '当天阅读应显示今天');
    assert(formatLastReadLabel(new Date(2026, 9, 16, 23).getTime(), relativeNow) === '昨天', '跨日阅读应显示昨天');
    assert(formatLastReadLabel(new Date(2026, 9, 10, 23).getTime(), relativeNow) === '2026/10/10', '较久阅读应显示日期');
    const recentMetrics = createBookshelfMetrics({
        readingPeriod: 'all', readingLogs: [], periodToday: today.getTime(), wishSort: 'desc',
        selectedTagFilter: null, currentFilter: 'all', enableArchiveFolder: true, detailBookId: null,
    }, {
        computed: (getter) => ({ get value() { return getter(); } }),
        shelf: {
            books: [
                makeBook('recent-old', { lastReadAt: today.getTime() - 2 * 86400000, readMinutes: 1 }),
                makeBook('recent-new', { lastReadTime: today.getTime() - 1000, readMinutes: 104 + 40 / 60, notes: [{ id: 'n1', quote: 'q' }, { id: 'n2', quote: 'q' }] }),
                makeBook('never-read', { progressUpdatedAt: 0, updatedAt: today.getTime() }),
                makeBook('deleted-recent', { isDeleted: true, lastReadTime: today.getTime() }),
            ], folders: [], query: '', currentTag: '', sort: { by: 'activity', order: 'desc' },
        },
    });
    assert(recentMetrics.recentReadBooks.value.map(book => book.id).join(',') === 'recent-new,recent-old', '最近阅读应按最后阅读时间倒序并排除未读/墓碑');
    assert(recentMetrics.recentReadLabel(recentMetrics.recentReadBooks.value[0], today.getTime()) === '今天', '最近阅读条目应输出相对时间');
    assert(recentMetrics.sidebarSections.value.find(section => section.key === 'recentRead')?.title === '🕒 最近阅读', '右侧栏第 3 卡片应更名为最近阅读');

    // 三级级联兜底：沉睡 → 想读 → 最低进度在读书 → 已读完安全网
    const pickFor = (fixtureBooks) => createBookshelfMetrics({
        readingPeriod: 'all', readingLogs: [], periodToday: staleNow, wishSort: 'desc',
        selectedTagFilter: null, currentFilter: 'all', enableArchiveFolder: true, detailBookId: null,
    }, {
        computed: (getter) => ({ get value() { return getter(); } }),
        ref: (value) => ({ value }),
        shelf: { books: fixtureBooks, folders: [], query: '', currentTag: '', sort: { by: 'activity', order: 'desc' } },
    }).currentStaleBook.value;
    const cascadeStale = pickFor([makeBook('sleeping', { readingStatus: 'reading', progressUpdatedAt: staleNow - 9 * staleDay, progress: 40 })]);
    assert(cascadeStale && cascadeStale.kind === 'stale' && cascadeStale.book.id === 'sleeping', '优先返回沉睡书');
    const cascadeWish = pickFor([
        makeBook('wish_1', { readingStatus: 'wish', isPlaceholder: true, wishAddedAt: staleNow - 60 * staleDay }),
        makeBook('reading-fresh', { readingStatus: 'reading', progressUpdatedAt: staleNow - 2 * staleDay, progress: 30 }),
    ]);
    assert(cascadeWish && cascadeWish.kind === 'wish' && cascadeWish.book.id === 'wish_1', '无沉睡书时应回退想读');
    const cascadeReading = pickFor([
        makeBook('progress-30', { readingStatus: 'reading', progressUpdatedAt: staleNow - 2 * staleDay, progress: 30 }),
        makeBook('progress-5', { readingStatus: 'reading', progressUpdatedAt: staleNow - 2 * staleDay, progress: 5 }),
    ]);
    assert(cascadeReading && cascadeReading.kind === 'reading' && cascadeReading.book.id === 'progress-5', '无沉睡/想读时应回退最低进度在读书');
    const cascadeFinished = pickFor([makeBook('done', { readingStatus: 'finished', progress: 100, finishedAt: staleNow - 10 * staleDay })]);
    assert(cascadeFinished && cascadeFinished.kind === 'finished', '仅剩已读完时仍必须有兜底');
    const cascadeNew = pickFor([makeBook('new-unread', { readingStatus: 'unread', importedAt: staleNow - staleDay })]);
    assert(cascadeNew && cascadeNew.book.id === 'new-unread', '新书未达阈值也必须兜底展示');
    assert(metrics.currentStaleBook.value, '书架有书时 currentStaleBook 不得为空');

    // 入架天数文案与 tooltip
    const wishCandidate = pickFor([makeBook('wish_10d', { readingStatus: 'wish', isPlaceholder: true, createdAt: staleNow - 10 * staleDay })]);
    assert(wishCandidate.tipText === '🌟 已入架 10 天', '想读卡片应显示入架天数');
    assert(wishCandidate.tipTitle.includes('已静候 10 天'), '想读 tooltip 应包含静候天数');
    const freshWish = pickFor([makeBook('wish_today', { readingStatus: 'wish', isPlaceholder: true, createdAt: staleNow })]);
    assert(freshWish.tipText === '🌟 今天刚加入', '当天加入应显示今天刚加入');
    const staleCandidate = pickFor([makeBook('sleepy', { readingStatus: 'reading', progress: 42, progressUpdatedAt: staleNow - 9 * staleDay })]);
    assert(staleCandidate.tipText === '⏳ 搁置 9 天未翻', '搁置文案应含未翻天数');
    assert(staleCandidate.tipTitle.includes('42%'), '搁置 tooltip 应含当前进度');

    // 4×12 打卡微网格：48 格且末格对应今天
    const pulseMetrics = createBookshelfMetrics({
        readingPeriod: 'all', readingLogs: [{ date: '2026-10-17', readMinutes: 30 }], periodToday: staleNow,
        wishSort: 'desc', selectedTagFilter: null, currentFilter: 'all', enableArchiveFolder: true, detailBookId: null,
    }, {
        computed: (getter) => ({ get value() { return getter(); } }),
        shelf: { books: [], folders: [], query: '', currentTag: '', sort: { by: 'activity', order: 'desc' } },
    });
    assert(pulseMetrics.bentoPulse.value.length === 48, '4×12 微网格应恒为 48 格');
    assert(pulseMetrics.bentoPulse.value[47].date === '2026-10-17' && pulseMetrics.bentoPulse.value[47].level === 2, '末格应对应今天且命中级 2');

    console.log('✅ bookshelf-view: 纯内存自测全部通过');
    return true;
}
