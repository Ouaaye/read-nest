/**
 * @module services/sync-orchestrator
 * @description 云漫游编排、同步快照投影与远端合流协议。
 */

import { ENGINE_TYPES } from '../core/engine-router.js';
import { normalizeLocationIndex, resolveSectionCount } from '../core/location-validation.js';
import { STORAGE_KEYS } from '../config/constants.js';
import { mergeSyncPayloads, syncAdapter } from '../storage/sync-adapter.js';
import {
  attachSyncLineage,
  computeSyncContentHash,
  createSyncLineageMemo,
} from '../storage/sync-fingerprint.js';
import {
  STORAGE_DRIVER_ERRORS,
  StorageDriverError,
} from '../storage/storage-driver.js';
import { createWebDavSyncDriver } from '../storage/webdav-sync-driver.js';
import { createR2SyncDriver } from '../storage/r2-sync-driver.js';
import {
  decryptSyncPayload,
  encryptSyncPayload,
  isSyncEnvelope,
} from './sync-crypto.js';

/** 同步指纹格式，与 sync-adapter 的校验保持一致 */
const FINGERPRINT_RE = /^bk_st_[0-9a-f]{8,16}$/;

/** 定位校验事件写入控制台；同步纯函数不依赖阅读适配器的会话报告。 */
function logLocationEvents(events) {
  for (const event of events || []) {
    const logger = event.level === 'error' ? console.error : console.warn;
    logger(`[sync-location] ${event.message}`, event);
  }
}

/**
 * 把本地笔记投影为同步协议要求的整数/字符串字段。
 * chapterIndex 先经过统一校验：合法越界值可钳制。定位字段异常时仍保留笔记，
 * 用显式 0 + chapterIndexTrusted=false 进入同步协议，后续由 CFI 或 quote 全文
 * 匹配恢复位置；只有缺少协议必需 id 的损坏对象才无法传播。
 *
 * @param {Object} note 本地笔记
 * @param {{count?: number, known?: boolean, source?: string}|null} sectionInfo 真实 section 信息
 * @returns {Object|null} 同步笔记；仅缺少 id 时返回 null
 */
export function toSyncNote(note, sectionInfo = null) {
  if (!note || typeof note.id !== 'string' || !note.id) return null;
  const int = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const indexResult = normalizeLocationIndex(note.chapterIndex, sectionInfo?.count || 0, {
    mode: 'lenient',
    source: 'book.notes[].chapterIndex',
    context: { noteId: note.id },
  });
  logLocationEvents(indexResult.events);
  let chapterIndex = indexResult.index;
  // 显式 false 表示该索引已降级或来自不可靠来源；仅“能转为整数”不能把它恢复为可信。
  let chapterIndexTrusted = chapterIndex !== null
    && indexResult.clamped !== true
    && note.chapterIndexTrusted !== false;
  if (chapterIndex === null) {
    const hasCfi = typeof note.cfi === 'string' && /^epubcfi\(/.test(note.cfi.trim());
    chapterIndex = 0;
    console.warn('[sync-location] 笔记定位索引异常，已保留数据并降级为 0，等待 CFI/quote 恢复', {
      noteId: note.id,
      originalIndex: note.chapterIndex,
      isDeleted: note.isDeleted === true,
      hasCfi,
      hasQuote: String(note.quote ?? '').trim().length >= 2,
      sectionCount: sectionInfo?.count || 0,
    });
  }
  const startOffset = int(note.startOffset);
  const out = {
    id: note.id,
    chapterIndex,
    chapterIndexTrusted,
    chapterTitle: String(note.chapterTitle ?? ''),
    pIdx: int(note.pIdx),
    startOffset,
    endOffset: Math.max(startOffset, int(note.endOffset)),
    quote: String(note.quote ?? ''),
    styleType: String(note.styleType || 'underline'),
    createdAt: Number.isSafeInteger(note.createdAt) ? note.createdAt : int(note.updatedAt),
    updatedAt: int(note.updatedAt) || int(note.createdAt),
  };
  if (typeof note.cfi === 'string' && note.cfi) out.cfi = note.cfi;
  if (typeof note.color === 'string' && note.color) out.color = note.color;
  if (typeof note.comment === 'string' && note.comment) out.comment = note.comment;
  if (note.isDeleted === true) out.isDeleted = true;
  return out;
}

/**
 * 构造同步快照（仅含指纹合法且未删除的书籍）。
 *
 * @param {{books: Array<Object>, deviceId: string, userSettings: Object}} input
 * @returns {Object} SyncPayload
 */
export function buildSyncPayload({ books, deviceId, userSettings }) {
  const booksMeta = {};
  for (const book of Array.isArray(books) ? books : []) {
    if (!book || book.isDeleted || !FINGERPRINT_RE.test(book.id)) continue;
    const isPdf = book.engineType === ENGINE_TYPES.PDF || book.format === 'pdf';
    // PDF 的 chapterIndex 是页码索引，不能套用 EPUB 的 section 上限。
    const sectionInfo = isPdf
      ? { count: 0, source: 'pdf.page-space', known: false, inferred: false }
      : resolveSectionCount(book);
    const progressResult = normalizeLocationIndex(book.currentChapter, sectionInfo.count || 0, {
      mode: 'lenient',
      source: 'book.currentChapter',
      context: { bookId: book.id },
    });
    logLocationEvents(progressResult.events);
    let currentChapter = progressResult.index;
    // 保留本地已有的不可信标记，避免降级后的 0 在下一轮同步中被重新传播为有效进度。
    let currentChapterTrusted = book.currentChapterTrusted !== false
      && progressResult.clamped !== true;
    if (currentChapter === null) {
      currentChapter = 0;
      currentChapterTrusted = false;
      console.warn('[sync-location] 当前进度索引无法安全同步，已显式降级为 0', {
        bookId: book.id,
        originalIndex: book.currentChapter,
        sectionCount: sectionInfo.count || 0,
      });
    }
    const notes = Array.isArray(book.notes) ? book.notes : [];
    if (!Array.isArray(book.notes)) {
      console.warn('[sync-location] book.notes 不是数组，同步快照将不包含该书的笔记', { bookId: book.id });
    }
    const progressUpdatedAt = Math.floor(book.progressUpdatedAt || 0);
    const projectedBook = {
      currentChapter,
      currentChapterTrusted,
      readingStatus: String(book.readingStatus || 'unread'),
      progressUpdatedAt: Number.isSafeInteger(progressUpdatedAt) && progressUpdatedAt >= 0 ? progressUpdatedAt : 0,
      notes: notes.map((note) => {
        const projected = toSyncNote(note, sectionInfo);
        if (!projected) {
          console.error('[sync-location] 笔记缺少协议必需 id，无法写入同步快照', {
            bookId: book.id,
            noteId: note?.id ?? null,
          });
        }
        return projected;
      }).filter(Boolean),
    };
    if (!isPdf && sectionInfo.known) projectedBook.sectionCount = sectionInfo.count;
    booksMeta[book.id] = projectedBook;
  }
  return {
    version: 1,
    lastSyncedAt: new Date(0).toISOString(),
    deviceId,
    userSettings: userSettings || {},
    booksMeta,
  };
}

/**
 * 同步笔记字段比较白名单。只比较协议实际拥有的字段，避免本地 PDF 几何字段
 * 被误判为同步变化。
 */
const SYNC_NOTE_COMPARE_FIELDS = Object.freeze([
  'chapterIndex', 'chapterIndexTrusted', 'chapterTitle', 'pIdx', 'startOffset', 'endOffset', 'quote',
  'styleType', 'cfi', 'color', 'comment', 'createdAt', 'updatedAt', 'isDeleted',
]);

/** 同步笔记中共同描述“位置”的字段；远端索引降级时不能逐字段混用。 */
const SYNC_NOTE_LOCATION_FIELDS = Object.freeze([
  'chapterIndex', 'chapterTitle', 'pIdx', 'startOffset', 'endOffset', 'quote', 'cfi',
]);

/** 用同一端的完整定位字段覆盖目标笔记，避免章节、区间和 quote/CFI 混拼。 */
function restoreLocationFields(target, source) {
  for (const field of SYNC_NOTE_LOCATION_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(source, field)) target[field] = source[field];
    else delete target[field];
  }
}

/** 安全非负整数谓词，供同步回写边界使用。 */
function isSafeNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * 把合并后的同步快照回写到本地书籍：
 * - 本地可靠 sectionCount 优先，只有本地未知时才采纳远端合法值；
 * - 越界索引、进度索引和 sectionCount 变化都真实写回并进入 changed；
 * - PDF 不写入 sectionCount，页码索引不按 EPUB section 数误钳制；
 * - 损坏的 meta.notes 不参与回写，避免把本地笔记误删为空数组；
 * - 同一笔记以本地对象为底合并远端字段，保留 pageNumber/rects 等仅本机字段。
 *
 * @param {Array<Object>} books 本地书籍数组（可为 Vue reactive 数组，原地修改）
 * @param {Object} merged syncAdapter.sync 返回的快照
 * @returns {Array<Object>} 发生变化（含新增占位）的书籍
 */
export function mergeRemoteIntoBooks(books, merged) {
  const changed = [];
  if (!Array.isArray(books)) {
    console.error('[sync-location] books 不是数组，拒绝执行同步回写');
    return changed;
  }
  const booksMeta = merged?.booksMeta;
  if (booksMeta === undefined || booksMeta === null) return changed;
  if (typeof booksMeta !== 'object' || Array.isArray(booksMeta)) {
    console.error('[sync-location] merged.booksMeta 不是普通对象，拒绝执行同步回写');
    return changed;
  }

  const byId = new Map(books
    .filter((book) => book && typeof book.id === 'string')
    .map((book) => [book.id, book]));

  for (const [id, meta] of Object.entries(booksMeta)) {
    if (!FINGERPRINT_RE.test(id)) {
      console.error('[sync-location] 跳过非法同步书籍指纹', { bookId: id });
      continue;
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      console.error('[sync-location] 跳过损坏的书籍元数据', { bookId: id });
      continue;
    }
    // notes 是同步合并结果的必要载体；损坏时整本跳过，不能按空数组覆盖本地。
    if (!Array.isArray(meta.notes)) {
      console.error('[sync-location] meta.notes 不是数组，已跳过该书以避免误删本地笔记', { bookId: id });
      continue;
    }

    let book = byId.get(id);
    if (book?.isDeleted) continue;
    const isNew = !book;
    if (isNew) {
      book = {
        id, title: `待激活书籍 · ${id.slice(-6)}`, author: '', format: '', engineType: '', file: null,
        tags: [], notes: [], progress: 0, currentChapter: 0, progressUpdatedAt: 0, readMinutes: 0,
        readingStatus: typeof meta.readingStatus === 'string' ? meta.readingStatus : 'unread',
        isPlaceholder: true, isDeleted: false, isPinned: false,
        createdAt: Date.now(), updatedAt: Date.now(),
      };
    }

    const isPdf = book.engineType === ENGINE_TYPES.PDF || book.format === 'pdf';
    let sectionInfo = resolveSectionCount(book);
    let sectionCountChanged = false;
    const hasRemoteSectionCount = Object.prototype.hasOwnProperty.call(meta, 'sectionCount');
    const remoteSectionCount = isSafeNonNegativeInteger(meta.sectionCount) && meta.sectionCount > 0
      ? meta.sectionCount : null;

    if (hasRemoteSectionCount && remoteSectionCount === null) {
      console.error('[sync-location] 远端 sectionCount 非法，已忽略', {
        bookId: id, sectionCount: meta.sectionCount,
      });
    }

    if (!isPdf) {
      if (sectionInfo.known) {
        if (remoteSectionCount !== null && remoteSectionCount !== sectionInfo.count) {
          console.warn('[sync-location] 本地与远端 sectionCount 不一致，保留本地可靠值', {
            bookId: id, localSectionCount: sectionInfo.count, remoteSectionCount,
          });
        }
      } else if (remoteSectionCount !== null) {
        book.sectionCount = remoteSectionCount;
        sectionInfo = {
          count: remoteSectionCount,
          source: 'sync.sectionCount',
          known: true,
          inferred: false,
        };
        sectionCountChanged = true;
      }
    } else if (hasRemoteSectionCount) {
      console.warn('[sync-location] PDF 不使用 sectionCount，已忽略远端值', { bookId: id });
    }

    const localNotesArray = Array.isArray(book.notes) ? book.notes : null;
    let notesChanged = false;
    if (localNotesArray === null) {
      console.error('[sync-location] 本地 book.notes 不是数组，保留原值且跳过笔记合并', { bookId: id });
    } else {
      const localNotesById = new Map();
      const invalidLocalNotes = [];
      const seenLocalNoteIds = new Set();
      let duplicateLocalNoteId = null;
      for (const localNote of localNotesArray) {
        if (localNote && typeof localNote === 'object'
          && typeof localNote.id === 'string' && localNote.id) {
          if (seenLocalNoteIds.has(localNote.id)) {
            duplicateLocalNoteId = localNote.id;
            break;
          }
          seenLocalNoteIds.add(localNote.id);
          localNotesById.set(localNote.id, localNote);
        } else {
          invalidLocalNotes.push(localNote);
        }
      }

      const malformedRemoteNoteIndex = meta.notes.findIndex((remoteNote) =>
        !remoteNote
        || typeof remoteNote !== 'object'
        || Array.isArray(remoteNote)
        || typeof remoteNote.id !== 'string'
        || !remoteNote.id.trim());
      const malformedRemoteNote = malformedRemoteNoteIndex >= 0
        ? meta.notes[malformedRemoteNoteIndex] : null;
      const seenRemoteNoteIds = new Set();
      const duplicateRemoteNote = malformedRemoteNoteIndex >= 0 ? null : meta.notes.find((remoteNote) => {
        if (seenRemoteNoteIds.has(remoteNote.id)) return true;
        seenRemoteNoteIds.add(remoteNote.id);
        return false;
      });
      if (malformedRemoteNoteIndex >= 0 || duplicateRemoteNote || duplicateLocalNoteId) {
        // 单条结构损坏可能意味着远端快照不完整；此时不能继续用“过滤后的结果”
        // 覆盖本地，否则一次坏数据就会把整本书的笔记误删为空。重复 ID 同理：
        // Map 后写覆盖前写会让墓碑或想法静默消失，不能猜测哪一条才可信。
        console.error('[sync-location] 本地/远端笔记结构损坏或含重复 ID，跳过整本书笔记回写以保留本地数据', {
          bookId: id,
          malformedNoteIndex: malformedRemoteNoteIndex >= 0 ? malformedRemoteNoteIndex : null,
          noteId: malformedRemoteNote?.id ?? null,
          duplicateNoteId: duplicateRemoteNote?.id ?? null,
          duplicateLocalNoteId,
        });
      } else {
        const incomingNotes = new Map();
        for (const remoteNote of meta.notes) {
          const localNote = localNotesById.get(remoteNote.id);
          const nextNote = { ...(localNote || {}), ...remoteNote };
          const localHasTrustedLocation = localNote
            && localNote.chapterIndexTrusted !== false
            && isSafeNonNegativeInteger(localNote.chapterIndex);
          if (remoteNote.chapterIndexTrusted === false && localHasTrustedLocation) {
            // 远端把异常索引降级为 0 时，整组位置均不可信；即使 cfi 看起来合法，
            // 也不能与本地章节、区间和 quote 拼接成混合坐标。
            restoreLocationFields(nextNote, localNote);
            nextNote.chapterIndexTrusted = true;
            incomingNotes.set(remoteNote.id, nextNote);
            continue;
          }
          let indexResult = normalizeLocationIndex(nextNote.chapterIndex, sectionInfo.count || 0, {
            mode: 'lenient',
            source: 'sync.notes[].chapterIndex',
            context: { bookId: id, noteId: remoteNote.id },
          });
          logLocationEvents(indexResult.events);
          let indexSourceTrusted = remoteNote.chapterIndexTrusted !== false;

          // 远端索引损坏或被钳制时，只有本机完整且可信的坐标才能整组回退。
          if (localNote && (indexResult.index === null || indexResult.clamped)) {
            const localIndexResult = normalizeLocationIndex(
              localNote.chapterIndex,
              sectionInfo.count || 0,
              {
                mode: 'lenient',
                source: 'local.notes[].chapterIndex',
                context: { bookId: id, noteId: remoteNote.id },
              },
            );
            logLocationEvents(localIndexResult.events);
            if (localNote.chapterIndexTrusted !== false
              && localIndexResult.index !== null
              && !localIndexResult.clamped) {
              restoreLocationFields(nextNote, localNote);
              indexResult = localIndexResult;
              indexSourceTrusted = true;
            }
          }

          if (indexResult.index === null) {
            // 索引损坏但 id 合法的笔记仍必须传播，尤其墓碑不能因缺字段而丢失。
            console.error('[sync-location] 远端笔记索引无法安全修复，保留笔记并降级为 0', {
              bookId: id, noteId: remoteNote.id, chapterIndex: nextNote.chapterIndex,
              sectionCount: sectionInfo.count || 0,
            });
            indexResult = { index: 0 };
            nextNote.chapterIndexTrusted = false;
          } else {
            nextNote.chapterIndexTrusted = indexSourceTrusted && !indexResult.clamped;
          }

          nextNote.chapterIndex = indexResult.index;
          incomingNotes.set(remoteNote.id, nextNote);
        }

        const nextNotes = [...incomingNotes.values(), ...invalidLocalNotes];
        const nextNotesById = new Map(incomingNotes);
        notesChanged = nextNotesById.size !== localNotesById.size
          || invalidLocalNotes.length > 0 && (
            nextNotes.length < invalidLocalNotes.length
            || invalidLocalNotes.some((note, index) => nextNotes[nextNotes.length - invalidLocalNotes.length + index] !== note)
          )
          || [...localNotesById.values()].some((localNote) => {
            const nextNote = nextNotesById.get(localNote.id);
            if (!nextNote) return true;
            return SYNC_NOTE_COMPARE_FIELDS.some((field) => !Object.is(localNote[field], nextNote[field]));
          });

        if (notesChanged) book.notes = nextNotes;
      }
    }

    const remoteProgressUpdatedAt = isSafeNonNegativeInteger(meta.progressUpdatedAt)
      ? meta.progressUpdatedAt : null;
    if (remoteProgressUpdatedAt === null) {
      console.error('[sync-location] 远端 progressUpdatedAt 非法，已忽略进度回写', {
        bookId: id, progressUpdatedAt: meta.progressUpdatedAt,
      });
    } else {
      const localProgressUpdatedAt = isSafeNonNegativeInteger(book.progressUpdatedAt)
        ? book.progressUpdatedAt : 0;
      const hasRemoteChapterTrusted = Object.prototype.hasOwnProperty.call(meta, 'currentChapterTrusted');
      const remoteChapterTrusted = hasRemoteChapterTrusted
        ? meta.currentChapterTrusted === true
        : true;
      if (hasRemoteChapterTrusted && typeof meta.currentChapterTrusted !== 'boolean') {
        console.error('[sync-location] 远端 currentChapterTrusted 非布尔值，按不可信处理', {
          bookId: id, currentChapterTrusted: meta.currentChapterTrusted,
        });
      }
      const localChapterTrusted = book.currentChapterTrusted !== false
        && isSafeNonNegativeInteger(book.currentChapter);
      const remoteStatus = typeof meta.readingStatus === 'string' ? meta.readingStatus : book.readingStatus;
      const shouldUseRemote = remoteProgressUpdatedAt > localProgressUpdatedAt
        || (remoteProgressUpdatedAt === localProgressUpdatedAt
          && (meta.currentChapter !== book.currentChapter || remoteStatus !== book.readingStatus));

      if (shouldUseRemote) {
        let nextChapter = meta.currentChapter;
        let nextChapterTrusted = remoteChapterTrusted;
        if (!remoteChapterTrusted && localChapterTrusted) {
          // 不可信索引降级出的值不能污染可信位置；只吸收较新的状态与时间戳。
          nextChapter = book.currentChapter;
          nextChapterTrusted = true;
          console.warn('[sync-location] 远端进度索引不可信，保留本地可信章节', {
            bookId: id, localChapter: book.currentChapter, remoteChapter: meta.currentChapter,
          });
        } else if (sectionInfo.known && !isPdf) {
          const progressResult = normalizeLocationIndex(meta.currentChapter, sectionInfo.count, {
            mode: 'lenient',
            source: 'sync.currentChapter',
            context: { bookId: id },
          });
          logLocationEvents(progressResult.events);
          if (progressResult.index === null || progressResult.clamped) {
            console.error('[sync-location] 远端进度索引损坏或越界，未采用近似章节', {
              bookId: id, chapterIndex: meta.currentChapter, sectionCount: sectionInfo.count,
              clamped: progressResult.clamped,
            });
            if (localChapterTrusted) {
              nextChapter = book.currentChapter;
              nextChapterTrusted = true;
            } else {
              nextChapter = progressResult.index ?? book.currentChapter;
              nextChapterTrusted = false;
            }
          } else {
            nextChapter = progressResult.index;
            nextChapterTrusted = remoteChapterTrusted;
          }
        } else if (!isSafeNonNegativeInteger(meta.currentChapter)) {
          console.error('[sync-location] 远端进度索引非法，保留本地章节但采纳进度时间', {
            bookId: id, chapterIndex: meta.currentChapter,
          });
          nextChapter = book.currentChapter;
          nextChapterTrusted = localChapterTrusted;
        }

        const progressChanged = nextChapter !== book.currentChapter
          || nextChapterTrusted !== (book.currentChapterTrusted !== false)
          || remoteStatus !== book.readingStatus
          || remoteProgressUpdatedAt !== book.progressUpdatedAt;
        if (progressChanged) {
          book.currentChapter = nextChapter;
          book.currentChapterTrusted = nextChapterTrusted;
          book.readingStatus = remoteStatus;
          book.progressUpdatedAt = remoteProgressUpdatedAt;
        }
        if (isNew) books.push(book);
        if (isNew || notesChanged || progressChanged || sectionCountChanged) changed.push(book);
        continue;
      }
    }

    if (isNew) books.push(book);
    if (isNew || notesChanged || sectionCountChanged) changed.push(book);
  }
  return changed;
}

/**
 * 创建云漫游业务控制器。
 *
 * @param {{
 *   getGistConfig: () => {token: string, gistId: string},
 *   getBooks: () => Array<Object>,
 *   getDeviceId: () => string,
 *   getUserSettings: () => Object,
 *   saveBookNow: (book: Object) => Promise<void>,
 *   onSyncStateChange?: (state: 'idle'|'syncing'|'ok'|'error') => void,
 *   onHighlightsRefresh?: () => void,
 *   showToast: (msg: string, ms?: number) => void,
 *   getAutoSyncInterval?: () => number,
 *   getStorageConfig?: () => {provider?: string, webdav?: Object, r2?: Object},
 *   getPassphrase?: () => string,
 *   isRestoringBackup?: () => boolean,
 * }} options
 * @returns {{scheduleSync: () => void, syncNow: (silent?: boolean) => Promise<void>, cleanup: () => void}}
 */
export function createSyncOrchestrator(options) {
  const {
    getGistConfig,
    getBooks,
    getDeviceId,
    getUserSettings,
    saveBookNow,
    onSyncStateChange,
    onHighlightsRefresh,
    showToast,
    getAutoSyncInterval,
    getStorageConfig,
    getPassphrase,
    isRestoringBackup = () => false,
  } = options;
  let syncTimer = 0;
  let syncGeneration = 0;
  let activeSync = null;

  const setSyncState = (syncState) => {
    onSyncStateChange?.(syncState);
  };

  /** 当前同步提供方；缺省仍是 Gist，保证既有配置零迁移。 */
  function resolveProvider(config = null) {
    const value = config || getStorageConfig?.() || {};
    const provider = String(value.provider || 'gist').trim().toLowerCase();
    return ['gist', 'webdav', 'r2'].includes(provider) ? provider : 'gist';
  }

  /** 生成提供方与目标对象的稳定作用域，避免不同云端共用一份谱系。 */
  function resolveSyncScope(provider, target) {
    if (provider === 'webdav') return `webdav::${String(target?.url || '')}`;
    return `r2::${[
      target?.endpoint,
      target?.bucket,
      target?.objectKey,
    ].map(value => String(value || '')).join('|')}`;
  }

  /** 判断当前选择是否具备发起同步的必要配置。 */
  function isConfigured(config = null) {
    const value = config || getStorageConfig?.() || {};
    const provider = resolveProvider(value);
    if (provider === 'gist') {
      const { token, gistId } = getGistConfig() || {};
      return Boolean(token && gistId);
    }
    const passphrase = String(getPassphrase?.() || '');
    if (!passphrase) return false;
    const target = value[provider];
    if (!target || typeof target !== 'object') return false;
    if (provider === 'webdav') {
      return Boolean(target.url && target.username && target.password);
    }
    return Boolean(
      target.endpoint
      && target.bucket
      && target.accessKeyId
      && target.secretAccessKey,
    );
  }

  /** 防抖触发静默同步（未配置当前驱动时不做任何事） */
  function scheduleSync() {
    if (isRestoringBackup() || !isConfigured()) return;
    const interval = Number(getAutoSyncInterval?.() ?? 0);
    if (!Number.isFinite(interval) || interval <= 0) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      syncTimer = 0;
      syncNow(true).catch((error) => {
        console.error('[sync-orchestrator] 自动同步失败', error);
        showToast(error?.message || String(error), 4500);
      });
    }, interval);
  }

  /**
   * 执行一次 Pull → Merge → Push 并把结果回写本地。
   * @param {boolean} [silent=false] 静默模式下成功不弹提示
   */
  async function syncNow(silent = false) {
    if (isRestoringBackup()) return;
    if (activeSync) {
      if (!silent) showToast('同步正在进行，请稍候');
      return;
    }
    const storageConfig = getStorageConfig?.() || {};
    const provider = resolveProvider(storageConfig);
    const { token: gistToken, gistId } = getGistConfig() || {};
    if (!isConfigured(storageConfig)) {
      if (!silent) {
        showToast(provider === 'gist'
          ? '请先在设置中填写 Gist Token 与 Gist ID'
          : '请先在设置中填写云端凭据与同步口令');
      }
      return;
    }
    const generation = ++syncGeneration;
    const controller = new AbortController();
    activeSync = controller;
    const canApply = () => generation === syncGeneration && !isRestoringBackup();
    try {
      setSyncState('syncing');
      const payload = buildSyncPayload({
        books: getBooks(),
        deviceId: getDeviceId(),
        userSettings: getUserSettings(),
      });
      let merged;
      if (provider === 'gist') {
        merged = await syncAdapter.sync(gistToken, gistId, payload);
      } else {
        merged = await syncEncryptedCloud(storageConfig, provider, payload, controller.signal, canApply);
      }
      if (!canApply()) return;
      const changed = mergeRemoteIntoBooks(getBooks(), merged);
      for (const book of changed) {
        if (!canApply()) return;
        await saveBookNow(book);
      }
      if (!canApply()) return;
      onHighlightsRefresh?.();
      setSyncState('ok');
      if (!silent) {
        if (merged.syncConflict?.detected) {
          const branchCount = merged.syncConflict.branches?.length || 2;
          showToast(`检测到多端并发分叉，已保留 ${branchCount} 个分支并完成合并`, 6000);
        } else {
          showToast(changed.length ? `同步完成，更新 ${changed.length} 本书` : '同步完成，已是最新');
        }
      }
    } catch (error) {
      if (!canApply()) return;
      setSyncState('error');
      throw error;
    } finally {
      if (generation === syncGeneration) {
        activeSync = null;
        if (isRestoringBackup()) setSyncState('idle');
      }
    }
  }

  /**
   * 多云通道：读取密文信封 → 解密 → 合并 → 重新加密 → 写回。
   *
   * 404 只表示“该对象尚未创建”，会显式创建首个密文快照；
   * 其他错误、非法信封与解密失败均上抛，绝不覆盖远端。
   *
   * @param {Object} storageConfig 驱动配置。
   * @param {'webdav'|'r2'} provider 提供方。
   * @param {Object} payload 本地白名单快照。
   * @param {AbortSignal} signal 当前同步的取消信号。
   * @param {() => boolean} canApply 当前代次是否仍可写入。
   * @returns {Promise<Object|null>} 已写回的合并快照，失效时返回 null。
   */
  async function syncEncryptedCloud(storageConfig, provider, payload, signal, canApply) {
    const passphrase = String(getPassphrase?.() || '');
    if (!passphrase) throw new Error('请先在设置中填写同步口令');
    const driverOptions = {
      fetchImpl: (url, init) => {
        const requestSignal = AbortSignal.any([signal, init.signal]);
        requestSignal.throwIfAborted();
        return globalThis.fetch(url, { ...init, signal: requestSignal });
      },
    };
    const driver = provider === 'webdav'
      ? createWebDavSyncDriver(driverOptions)
      : createR2SyncDriver(driverOptions);
    const target = storageConfig[provider];
    if (!driver.isConfigured?.(target)) {
      throw new Error(provider === 'webdav'
        ? 'WebDAV 配置不完整，请填写对象地址、用户名与应用密码'
        : 'R2 配置不完整，请填写端点、Bucket 与访问密钥');
    }

    let storage = null;
    try {
      storage = globalThis.localStorage || null;
    } catch {
      storage = null;
    }
    const lineageMemo = createSyncLineageMemo(
      storage,
      resolveSyncScope(provider, target),
      STORAGE_KEYS.SYNC_LINEAGE,
    );
    const rememberedLineage = lineageMemo.read();
    let localPayload = payload;
    if (rememberedLineage) {
      const localHash = await computeSyncContentHash(payload);
      if (localHash !== rememberedLineage.hash) {
        localPayload = {
          ...payload,
          syncLineage: {
            hash: localHash,
            parentHash: rememberedLineage.hash,
            parents: [],
          },
        };
      }
    }

    let remote = null;
    let created = false;
    if (!canApply()) return null;
    try {
      const envelope = await driver.read(target);
      if (!canApply()) return null;
      if (!isSyncEnvelope(envelope)) {
        throw new StorageDriverError(
          STORAGE_DRIVER_ERRORS.INVALID_ENVELOPE,
          '远端同步对象不是 WeRead 密文信封，拒绝覆盖。',
        );
      }
      remote = await decryptSyncPayload(envelope, passphrase);
    } catch (error) {
      if (error?.code !== STORAGE_DRIVER_ERRORS.NOT_FOUND) throw error;
      created = true;
    }

    if (!canApply()) return null;
    const merged = remote
      ? await mergeSyncPayloads(localPayload, remote)
      : await attachSyncLineage(payload, { parentHash: null });
    merged.lastSyncedAt = new Date().toISOString();
    if (!canApply()) return null;
    const envelope = await encryptSyncPayload(merged, passphrase);
    if (!canApply()) return null;
    await driver.write(target, envelope);
    if (!canApply()) return null;
    if (merged.syncLineage) lineageMemo.write(merged.syncLineage);

    if (created) {
      showToast('云端暂无同步对象，已创建首个加密快照', 4800);
    }
    return merged;
  }

  function cleanup() {
    clearTimeout(syncTimer);
    syncTimer = 0;
    syncGeneration += 1;
    const controller = activeSync;
    activeSync = null;
    if (controller) {
      controller.abort();
      setSyncState('idle');
    }
  }

  return { scheduleSync, syncNow, cleanup };
}

/**
 * 云漫游与同步协议纯内存自测（不触碰 DOM / 网络 / 存储）。
 *
 * @returns {Promise<boolean>} 全部通过返回 true，否则抛出 Error
 */
export async function __testSyncOrchestratorSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[sync-orchestrator] ${message}`);
  };

  const id = 'bk_st_a1b2c3d4';
  const books = [{ id, notes: [{ id: 'n1', quote: 'q', updatedAt: 1, createdAt: 1, pageNumber: 2 }], progressUpdatedAt: 5 }];
  const payload = buildSyncPayload({ books, deviceId: 'd', userSettings: {} });
  assert(payload.booksMeta[id].notes.length === 1, '快照应包含笔记');
  assert(Object.keys(buildSyncPayload({ books: [{ id: 'legacy' }], deviceId: 'd' }).booksMeta).length === 0, '非法指纹应被跳过');
  const untrustedProgressPayload = buildSyncPayload({
    books: [{ id, sectionCount: 3, currentChapter: null, progressUpdatedAt: 8, notes: [] }],
    deviceId: 'd', userSettings: {},
  });
  assert(untrustedProgressPayload.booksMeta[id].currentChapter === 0
    && untrustedProgressPayload.booksMeta[id].currentChapterTrusted === false,
  '非法本地进度降级为 0 时必须标记为不可信');

  const preservedUntrustedPayload = buildSyncPayload({
    books: [{
      id,
      sectionCount: 3,
      currentChapter: 0,
      currentChapterTrusted: false,
      notes: [{
        id: 'untrusted-zero',
        chapterIndex: 0,
        chapterIndexTrusted: false,
        quote: '降级坐标',
        updatedAt: 9,
      }],
      progressUpdatedAt: 9,
    }],
    deviceId: 'd',
    userSettings: {},
  });
  assert(preservedUntrustedPayload.booksMeta[id].currentChapter === 0
    && preservedUntrustedPayload.booksMeta[id].currentChapterTrusted === false,
  '合法但显式不可信的进度 0 不得在同步投影中恢复为可信');
  assert(preservedUntrustedPayload.booksMeta[id].notes[0].chapterIndex === 0
    && preservedUntrustedPayload.booksMeta[id].notes[0].chapterIndexTrusted === false,
  '合法但显式不可信的笔记索引 0 不得在同步投影中恢复为可信');

  const clampedPayload = buildSyncPayload({
    books: [{
      id,
      sectionCount: 3,
      currentChapter: 8,
      currentChapterTrusted: true,
      notes: [{
        id: 'clamped-projection', chapterIndex: 9, chapterIndexTrusted: true,
        quote: '越界坐标', updatedAt: 10,
      }],
      progressUpdatedAt: 10,
    }],
    deviceId: 'd',
    userSettings: {},
  });
  assert(clampedPayload.booksMeta[id].currentChapter === 2
    && clampedPayload.booksMeta[id].currentChapterTrusted === false,
  '同步投影钳制越界进度后必须标记为不可信');
  assert(clampedPayload.booksMeta[id].notes[0].chapterIndex === 2
    && clampedPayload.booksMeta[id].notes[0].chapterIndexTrusted === false,
  '同步投影钳制越界笔记后必须标记为不可信');

  const mergeCase = (book, notes, meta = {}) => {
    const snapshot = {
      booksMeta: {
        [book.id]: {
          currentChapter: 0,
          readingStatus: 'reading',
          progressUpdatedAt: 10,
          notes,
          ...meta,
        },
      },
    };
    mergeRemoteIntoBooks([book], snapshot);
    return book;
  };

  // 旧快照没有 sectionCount 时，不得因为无法判断而丢弃损坏定位的笔记或墓碑。
  const legacyLocationBook = mergeCase({
    id, title: '旧快照兼容', chapters: [{}, {}], notes: [], progressUpdatedAt: 0,
  }, [
    { id: 'legacy-normal', chapterIndex: null, quote: '可恢复原文', updatedAt: 2 },
    { id: 'legacy-tombstone', chapterIndex: {}, isDeleted: true, updatedAt: 3 },
  ]);
  assert(legacyLocationBook.notes.length === 2, '损坏索引的普通笔记与墓碑都不得丢失');
  assert(legacyLocationBook.notes[0].chapterIndex === 0, '无 CFI 的损坏索引应降级到 0 并保留 quote');
  assert(legacyLocationBook.notes[1].chapterIndex === 0 && legacyLocationBook.notes[1].isDeleted === true,
    '损坏索引的墓碑必须传播');

  // chapters.length 不是 Foliate 的真实 section 空间，不能用于兜底钳制。
  const untrustedChaptersBook = mergeCase({
    id, title: '章节列表不可信', chapters: [{}, {}], notes: [], progressUpdatedAt: 0,
  }, [{ id: 'must-not-clamp', chapterIndex: 99, updatedAt: 4 }]);
  assert(untrustedChaptersBook.notes[0].chapterIndex === 99, '缺 sectionCount 时 chapters.length 不得触发钳制');
  assert(!Object.prototype.hasOwnProperty.call(untrustedChaptersBook, 'sectionCount'), '推断章节数不得写回 sectionCount');

  const knownCountBook = mergeCase({
    id, title: '可靠章节数', notes: [], progressUpdatedAt: 0,
  }, [{ id: 'known-clamp', chapterIndex: 9, updatedAt: 5 }], {
    sectionCount: 3, currentChapter: 8, progressUpdatedAt: 20,
  });
  assert(knownCountBook.sectionCount === 3, '远端可靠 sectionCount 应写入本地未知书籍');
  assert(knownCountBook.notes[0].chapterIndex === 2, '有 sectionCount 时越界笔记应钳制到末章');
  assert(knownCountBook.notes[0].chapterIndexTrusted === false,
    '远端笔记越界钳制后必须降级为不可信');
  assert(knownCountBook.currentChapter === 2, '有 sectionCount 时越界进度应钳制到末章');
  assert(knownCountBook.currentChapterTrusted === false,
    '远端进度越界钳制后必须保留显式不可信标记');

  const protectedProgressBook = mergeCase({
    id, title: '可信进度保护', sectionCount: 4, notes: [], currentChapter: 2,
    currentChapterTrusted: true, readingStatus: 'reading', progressUpdatedAt: 10,
  }, [], {
    currentChapter: 0, currentChapterTrusted: false,
    readingStatus: 'finished', progressUpdatedAt: 20,
  });
  assert(protectedProgressBook.currentChapter === 2 && protectedProgressBook.currentChapterTrusted === true,
    '不可信的新进度不得覆盖本地可信章节');
  assert(protectedProgressBook.readingStatus === 'finished' && protectedProgressBook.progressUpdatedAt === 20,
    '不可信进度仍应吸收较新的状态与时间戳');

  const clampedProgressBook = mergeCase({
    id, title: '钳制进度保护', sectionCount: 4, notes: [], currentChapter: 2,
    currentChapterTrusted: true, readingStatus: 'reading', progressUpdatedAt: 10,
  }, [], {
    currentChapter: 9, currentChapterTrusted: true,
    readingStatus: 'finished', progressUpdatedAt: 20,
  });
  assert(clampedProgressBook.currentChapter === 2 && clampedProgressBook.currentChapterTrusted === true,
    '远端越界进度不得以末章近似值覆盖本地可信章节');
  assert(clampedProgressBook.readingStatus === 'finished' && clampedProgressBook.progressUpdatedAt === 20,
    '越界进度仍应吸收较新的状态与时间戳');

  const legacyTrustedPayload = buildSyncPayload({
    books: [{
      id, sectionCount: 3, currentChapter: 1, notes: [{
        id: 'legacy-trusted', chapterIndex: 1, quote: '旧快照坐标', updatedAt: 10,
      }],
    }],
    deviceId: 'd',
    userSettings: {},
  });
  assert(legacyTrustedPayload.booksMeta[id].notes[0].chapterIndexTrusted === true,
    '缺少 chapterIndexTrusted 的旧笔记应按可信坐标兼容，不得被误判为降级 0');

  const trustedLocal = {
    id: 'trusted-local', chapterIndex: 2, chapterIndexTrusted: true,
    chapterTitle: '第三章', pIdx: 3, startOffset: 10, endOffset: 18,
    quote: '本地可靠原文', cfi: 'epubcfi(/6/6!/4/2,/1:0,/1:4)',
    comment: '旧想法', updatedAt: 10,
  };
  const degradedRemoteBook = mergeCase({
    id, title: '降级坐标保护', sectionCount: 4, notes: [trustedLocal], progressUpdatedAt: 0,
  }, [{
    id: trustedLocal.id, chapterIndex: 0, chapterIndexTrusted: false,
    chapterTitle: '未知章节', pIdx: 0, startOffset: 0, endOffset: 2,
    quote: '损坏坐标', cfi: 'epubcfi(/6/999!/4/2,/1:0,/1:4)',
    comment: '较新的想法', updatedAt: 20,
  }], { currentChapter: 1, progressUpdatedAt: 60 });
  const protectedNote = degradedRemoteBook.notes[0];
  assert(protectedNote.comment === '较新的想法', '远端较新的批注内容仍应合并');
  assert(protectedNote.chapterIndex === 2 && protectedNote.quote === '本地可靠原文'
    && protectedNote.cfi === trustedLocal.cfi && protectedNote.chapterIndexTrusted === true,
  '远端降级坐标的 CFI 即使格式合法也不得覆盖本地可信的整组定位字段');

  const clampedRemoteBook = mergeCase({
    id, title: '钳制坐标保护', sectionCount: 4, notes: [trustedLocal], progressUpdatedAt: 0,
  }, [{
    id: trustedLocal.id, chapterIndex: 9, chapterIndexTrusted: true,
    chapterTitle: '远端越界章节', pIdx: 9, startOffset: 90, endOffset: 99,
    quote: '远端越界原文', cfi: 'epubcfi(/6/18!/4/2,/1:0,/1:4)',
    comment: '更晚的批注', updatedAt: 30,
  }], { currentChapter: 1, progressUpdatedAt: 60 });
  const clampProtectedNote = clampedRemoteBook.notes[0];
  assert(clampProtectedNote.comment === '更晚的批注', '钳制坐标的较新批注内容应保留');
  assert(clampProtectedNote.chapterIndex === trustedLocal.chapterIndex
    && clampProtectedNote.chapterTitle === trustedLocal.chapterTitle
    && clampProtectedNote.pIdx === trustedLocal.pIdx
    && clampProtectedNote.startOffset === trustedLocal.startOffset
    && clampProtectedNote.endOffset === trustedLocal.endOffset
    && clampProtectedNote.quote === trustedLocal.quote
    && clampProtectedNote.cfi === trustedLocal.cfi
    && clampProtectedNote.chapterIndexTrusted === true,
  '远端钳制坐标不得与本地可信定位字段混拼');

  const explicitUntrustedBook = mergeCase({
    id, title: '显式不可信不回升', sectionCount: 4,
    notes: [{
      id: 'explicit-untrusted', chapterIndex: null, chapterIndexTrusted: false,
      quote: '本地损坏坐标', updatedAt: 10,
    }],
    progressUpdatedAt: 0,
  }, [{
    id: 'explicit-untrusted', chapterIndex: 0, chapterIndexTrusted: false,
    quote: '远端降级坐标', updatedAt: 20,
  }]);
  assert(explicitUntrustedBook.notes[0].chapterIndexTrusted === false,
    '本地无可用坐标时，远端显式不可信标记不得在回写中恢复为可信');

  const pdfBook = mergeCase({
    id, title: 'PDF', engineType: 'pdf', format: 'pdf', notes: [], progressUpdatedAt: 0,
  }, [{ id: 'pdf-note', chapterIndex: 999, updatedAt: 6 }], {
    sectionCount: 3, currentChapter: 999, progressUpdatedAt: 30,
  });
  assert(pdfBook.notes[0].chapterIndex === 999 && pdfBook.currentChapter === 999,
    'PDF 页码不得按 EPUB sectionCount 钳制');
  assert(!Object.prototype.hasOwnProperty.call(pdfBook, 'sectionCount'), 'PDF 不得写入 sectionCount');
  const pdfPayload = buildSyncPayload({
    books: [{ ...pdfBook, sectionCount: 3 }], deviceId: 'd', userSettings: {},
  });
  assert(!Object.prototype.hasOwnProperty.call(pdfPayload.booksMeta[id], 'sectionCount'),
    'PDF 同步快照不得携带 sectionCount');

  const localKeep = { id: 'local-keep', chapterIndex: 1, quote: '本地数据', updatedAt: 7 };
  const damagedRemoteBook = mergeCase({
    id, title: '远端结构损坏', sectionCount: 4, notes: [localKeep], progressUpdatedAt: 0,
  }, [null]);
  assert(damagedRemoteBook.notes.length === 1 && damagedRemoteBook.notes[0] === localKeep,
    '损坏远端笔记结构不得清空或替换本地笔记');

  const authoritativeBook = mergeCase({
    id, title: '本地权威章节数', sectionCount: 4, notes: [], progressUpdatedAt: 0,
  }, [{ id: 'local-count', chapterIndex: 99, updatedAt: 8 }], {
    sectionCount: 2, currentChapter: 1, progressUpdatedAt: 40,
  });
  assert(authoritativeBook.sectionCount === 4, '本地真实 sectionCount 应优先于不一致远端值');
  assert(authoritativeBook.notes[0].chapterIndex === 3, '使用本地 sectionCount 修正远端越界索引');

  const duplicateRemoteBook = mergeCase({
    id, title: '重复远端 ID', sectionCount: 3, notes: [localKeep], progressUpdatedAt: 0,
  }, [
    { id: 'duplicate', chapterIndex: 1, comment: '先写', updatedAt: 9 },
    { id: 'duplicate', chapterIndex: 2, comment: '后写', isDeleted: true, updatedAt: 10 },
  ], { currentChapter: 1, progressUpdatedAt: 50 });
  assert(duplicateRemoteBook.notes.length === 1 && duplicateRemoteBook.notes[0] === localKeep,
    '远端重复 ID 不得静默覆盖或清空本地笔记');

  const localDuplicateNotes = [
    { id: 'same-local-id', chapterIndex: 1, quote: '第一条', updatedAt: 1 },
    { id: 'same-local-id', chapterIndex: 2, quote: '第二条', updatedAt: 2 },
  ];
  const localDuplicateBook = mergeCase({
    id, title: '本地重复 ID', sectionCount: 4, notes: localDuplicateNotes, progressUpdatedAt: 0,
  }, [{ id: 'new-remote', chapterIndex: 1, quote: '远端笔记', updatedAt: 10 }], {
    currentChapter: 1, progressUpdatedAt: 70,
  });
  assert(localDuplicateBook.notes === localDuplicateNotes && localDuplicateBook.notes.length === 2,
    '本地重复 ID 时不得用过滤后的 Map 结果覆盖或丢失原始笔记');

  const merged = {
    booksMeta: {
      [id]: { currentChapter: 7, readingStatus: 'reading', progressUpdatedAt: 9, notes: [{ id: 'n1', quote: 'q', updatedAt: 3, createdAt: 1, isDeleted: true }] },
      bk_st_ffffffff: { currentChapter: 0, readingStatus: 'reading', progressUpdatedAt: 1, notes: [] },
    },
  };
  const changed = mergeRemoteIntoBooks(books, merged);
  assert(changed.length === 2 && books.length === 2, '应回写并生成占位');
  assert(books[0].notes[0].isDeleted === true && books[0].notes[0].pageNumber === 2, '保留本地独有字段且墓碑生效');
  assert(books[0].currentChapter === 7, '远端进度更新应被采纳');
  assert(books[1].isPlaceholder === true, '占位书籍');

  return true;
}
