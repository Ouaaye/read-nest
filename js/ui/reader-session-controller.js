/**
 * @module ui/reader-session-controller
 * @description Reader session clock and reading-time persistence controller.
 *
 * The controller is intentionally DOM-free. The lifecycle manager owns the 30 s
 * heartbeat; this module owns the UI-facing seconds counter, ledger writes and
 * book-level minute accumulation. All side effects are injected by the host.
 */

function toWholeSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.floor(seconds);
}

function toPreciseSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return Math.round(seconds * 1000) / 1000;
}

/**
 * Create the reader session clock.
 *
 * @param {Object} options
 * @param {Object} options.state Reactive application state.
 * @param {() => boolean} [options.isRestoringBackup] Skip ledger writes during restore.
 * @param {(book:Object)=>void} [options.scheduleSave] Debounced book persistence.
 * @param {(minutes:number)=>Promise<void>|void} [options.recordReadingTime] Reading-log sink.
 * @param {() => number} [options.consumeReadingSeconds] Atomically drain lifecycle seconds.
 * @param {() => void} [options.startReadingHeartbeat] Start the injected 30 s heartbeat.
 * @param {() => void} [options.resetReadingHeartbeat] Stop and reset the heartbeat.
 * @param {() => number} [options.now] Numeric millisecond clock.
 * @param {Console} [options.logger] Diagnostic logger.
 * @returns {{handleTick:Function,settleReadingSession:Function,flushReadingSessionTime:Function,startReadingSession:Function,cleanup:Function}}
 */
export function createReaderSessionController(options = {}) {
  const { state } = options;
  if (!state || typeof state !== 'object') throw new TypeError('缺少阅读会话状态');

  const isRestoringBackup = typeof options.isRestoringBackup === 'function'
    ? options.isRestoringBackup
    : () => false;
  const scheduleSave = typeof options.scheduleSave === 'function'
    ? options.scheduleSave
    : () => {};
  const recordReadingTime = typeof options.recordReadingTime === 'function'
    ? options.recordReadingTime
    : () => Promise.resolve();
  const consumeReadingSeconds = typeof options.consumeReadingSeconds === 'function'
    ? options.consumeReadingSeconds
    : () => Number(state.readSessionSeconds) || 0;
  const startReadingHeartbeat = typeof options.startReadingHeartbeat === 'function'
    ? options.startReadingHeartbeat
    : () => {};
  const resetReadingHeartbeat = typeof options.resetReadingHeartbeat === 'function'
    ? options.resetReadingHeartbeat
    : () => {};
  const now = typeof options.now === 'function' ? options.now : () => 0;
  const logger = options.logger || { warn() {} };
  const usesDesktopVault = typeof options.usesDesktopVault === 'function'
    ? () => Boolean(options.usesDesktopVault())
    : () => typeof globalThis.readnestDesktop?.vault?.status === 'function';
  const reportVaultCommit = typeof options.reportVaultCommit === 'function'
    ? options.reportVaultCommit
    : task => Promise.resolve().then(task);
  const loadVaultLogAppender = typeof options.loadVaultLogAppender === 'function'
    ? options.loadVaultLogAppender
    : async () => (await import('/vault-bookshelf.mjs')).appendVaultLog;
  let vaultLogAppenderPromise = null;
  function getVaultLogAppender() {
    if (!vaultLogAppenderPromise) {
      vaultLogAppenderPromise = Promise.resolve().then(loadVaultLogAppender);
    }
    return vaultLogAppenderPromise;
  }
  let disposed = false;
  let lastTickTime = 0;

  function handleTick(seconds) {
    if (disposed) return 0;
    state.readSessionSeconds = toWholeSeconds(seconds);
    const tickAt = Number(now());
    if (Number.isFinite(tickAt) && tickAt > 0) lastTickTime = tickAt;
    return state.readSessionSeconds;
  }

  /**
   * Convert pending seconds to minutes, update the active book and enqueue the
   * daily reading-log write. Returns the number of minutes actually accounted.
   *
   * @param {number} [pendingSeconds]
   * @returns {number}
   */
  function settleReadingSession(pendingSeconds = state.readSessionSeconds) {
    if (disposed) return 0;
    const book = state.currentBook;
    const seconds = toPreciseSeconds(pendingSeconds);
    if (isRestoringBackup() || !book || seconds <= 0) {
      state.readSessionSeconds = 0;
      return 0;
    }

    const minutes = seconds / 60;
    const rawNow = Number(now());
    const timestamp = Number.isSafeInteger(rawNow) && rawNow > 0 ? rawNow : Date.now();
    state.readSessionSeconds = 0;
    book.readMinutes = Math.max(0, Number(book.readMinutes) || 0) + minutes;
    book.lastReadAt = timestamp;
    book.updatedAt = timestamp;
    scheduleSave(book);

    if (usesDesktopVault()) {
      // 桌面态会话时长改走 Main APPEND_LOG；段3a 期间 book.readMinutes 仍随 scheduleSave 暂留 IndexedDB 副本，剥离归段3b 收尾。
      if (typeof book.recordId === 'string' && book.recordId
        && typeof book.versionId === 'string' && book.versionId) {
        reportVaultCommit(() => getVaultLogAppender().then(appendVaultLog => appendVaultLog(globalThis.readnestDesktop?.vault, book, {
          seconds,
          endedAt: timestamp,
        })))
          .catch((error) => {
            logger.warn?.('[reading-time] 桌面阅读日志写入失败', error);
          });
      }
      return minutes;
    }

    try {
      Promise.resolve(recordReadingTime(minutes)).catch((error) => {
        logger.warn?.('[reading-time] 阅读日志写入失败', error);
      });
    } catch (error) {
      logger.warn?.('[reading-time] 阅读日志写入失败', error);
    }
    return minutes;
  }

  /** Drain whole heartbeat beats plus the wall-clock remainder, then persist. */
  function flushReadingSessionTime() {
    if (disposed) return 0;
    const previousTickTime = lastTickTime;
    const rawFlushAt = Number(now());
    const flushAt = Number.isFinite(rawFlushAt) && rawFlushAt > 0 ? rawFlushAt : 0;
    const drainedSeconds = toWholeSeconds(consumeReadingSeconds());
    const remainderSeconds = previousTickTime > 0 && flushAt > previousTickTime
      ? (flushAt - previousTickTime) / 1000
      : 0;
    lastTickTime = flushAt;
    return settleReadingSession(drainedSeconds + remainderSeconds);
  }

  /** Reset the counter and start a fresh lifecycle heartbeat. */
  function startReadingSession() {
    if (disposed) return false;
    state.readSessionSeconds = 0;
    const startedAt = Number(now());
    lastTickTime = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : 0;
    startReadingHeartbeat();
    return true;
  }

  /** Flush the final partial minute and stop the current heartbeat without disposing. */
  function stopReadingSession() {
    if (disposed) return 0;
    const minutes = flushReadingSessionTime();
    resetReadingHeartbeat();
    state.readSessionSeconds = 0;
    return minutes;
  }

  /** Permanently stop the controller; used only when the Vue host unmounts. */
  function cleanup() {
    if (disposed) return;
    stopReadingSession();
    disposed = true;
  }

  return {
    handleTick,
    settleReadingSession,
    flushReadingSessionTime,
    startReadingSession,
    stopReadingSession,
    cleanup,
  };
}

/** Pure in-memory assertions for the session ledger. */
export async function __testReaderSessionControllerSuite() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(`[reader-session] ${message}`);
  };
  const state = { currentBook: { id: 'b1', readMinutes: 2 }, readSessionSeconds: 0 };
  const logs = [];
  const saves = [];
  let starts = 0;
  let resets = 0;
  let consumed = 15;
  const controller = createReaderSessionController({
    state,
    now: () => 1_700_000_000_000,
    isRestoringBackup: () => false,
    scheduleSave: book => saves.push(book),
    recordReadingTime: minutes => logs.push(minutes),
    consumeReadingSeconds: () => {
      const value = consumed;
      consumed = 0;
      return value;
    },
    startReadingHeartbeat: () => { starts += 1; },
    resetReadingHeartbeat: () => { resets += 1; },
    logger: { warn() {} },
  });

  controller.startReadingSession();
  controller.handleTick(15);
  assert(state.readSessionSeconds === 15, 'heartbeat tick should mirror UI seconds');
  assert(controller.flushReadingSessionTime() === 0.25, 'flush should account 15 seconds');
  assert(state.currentBook.readMinutes === 2.25, 'minutes should accumulate on the active book');
  assert(logs.length === 1 && logs[0] === 0.25, 'reading ledger should receive elapsed minutes');
  assert(saves.length === 1 && state.readSessionSeconds === 0, 'save should be scheduled once');
  assert(starts === 1, 'open should start one heartbeat');
  controller.handleTick(-5);
  assert(state.readSessionSeconds === 0, 'negative ticks should clamp to zero');
  controller.stopReadingSession();
  assert(resets === 1, 'closing should reset the heartbeat without disposing');
  assert(controller.startReadingSession(), 'a closed reader should be reusable');
  controller.cleanup();
  assert(resets === 2, 'cleanup should reset the heartbeat again');

  let clock = 1_700_000_100_000;
  let fractionalConsumed = 15;
  const fractionalState = { currentBook: { id: 'b2', readMinutes: 0 }, readSessionSeconds: 0 };
  const fractionalLogs = [];
  const fractionalController = createReaderSessionController({
    state: fractionalState,
    now: () => clock,
    scheduleSave: () => {},
    recordReadingTime: minutes => fractionalLogs.push(minutes),
    consumeReadingSeconds: () => {
      const value = fractionalConsumed;
      fractionalConsumed = 0;
      return value;
    },
    logger: { warn() {} },
  });
  fractionalController.startReadingSession();
  clock += 15_000;
  fractionalController.handleTick(15);
  clock += 400;
  const fractionalMinutes = fractionalController.flushReadingSessionTime();
  assert(Math.abs(fractionalMinutes - (15.4 / 60)) < 1e-9,
    'flush should include the sub-second remainder after the last heartbeat');
  assert(Math.abs(fractionalState.currentBook.readMinutes - (15.4 / 60)) < 1e-9,
    'book minutes should include the un-settled wall-clock remainder');
  assert(fractionalLogs.length === 1 && Number.isSafeInteger(fractionalState.currentBook.updatedAt),
    'fractional flush must write one log with an integer millisecond timestamp');

  const restoreState = { currentBook: { readMinutes: 0 }, readSessionSeconds: 0 };
  let restoreMode = true;
  let restoreLogs = 0;
  const restoreController = createReaderSessionController({
    state: restoreState,
    isRestoringBackup: () => restoreMode,
    recordReadingTime: () => { restoreLogs += 1; },
    scheduleSave: () => {},
    logger: { warn() {} },
  });
  restoreController.handleTick(30);
  assert(restoreController.flushReadingSessionTime() === 0, 'restore should discard pending seconds');
  restoreMode = false;
  restoreState.currentBook = null;
  restoreController.handleTick(30);
  assert(restoreController.settleReadingSession() === 0, 'missing book should be a no-op');
  assert(restoreLogs === 0, 'no ledger write should occur for discarded sessions');
  return true;
}
