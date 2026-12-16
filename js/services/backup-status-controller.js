/**
 * @module services/backup-status-controller
 * @description 本地工作区自动备份纯状态控制器：只聚合 persistence-coordinator
 * 自动派发的镜像写入结果，不触发写入、不绕过 fs-adapter、不接触 Git 协议。
 *
 * 职责边界：
 *   - 状态仅允许 unbound / idle / writing / ok / error；
 *   - 只有真实写入成功才进入 ok，并记录浏览器本地成功时间；
 *   - 每次派发递增序号，全部完成后按最新派发序号收敛，旧任务后完成不得覆盖新结果；
 *   - 视图模型只暴露安全文案，不包含 Token、凭据、目录名、句柄或底层错误原文。
 */

/** 本地自动备份允许的状态集合。 */
export const BACKUP_STATES = Object.freeze({
    UNBOUND: 'unbound',
    IDLE: 'idle',
    WRITING: 'writing',
    OK: 'ok',
    ERROR: 'error',
});

const LABELS = Object.freeze({
    [BACKUP_STATES.UNBOUND]: '本地未绑定',
    [BACKUP_STATES.IDLE]: '本地待命',
    [BACKUP_STATES.WRITING]: '本地写入中',
    [BACKUP_STATES.OK]: '本地已落盘',
    [BACKUP_STATES.ERROR]: '备份写入失败',
});

const DESKTOP_LABELS = Object.freeze({
    [BACKUP_STATES.UNBOUND]: '未绑定',
    [BACKUP_STATES.IDLE]: '金库已就绪',
    [BACKUP_STATES.WRITING]: '保存中',
    [BACKUP_STATES.OK]: '已保存',
    [BACKUP_STATES.ERROR]: '保存失败',
});

const TONES = Object.freeze({
    [BACKUP_STATES.UNBOUND]: 'neutral',
    [BACKUP_STATES.IDLE]: 'idle',
    [BACKUP_STATES.WRITING]: 'syncing',
    [BACKUP_STATES.OK]: 'ready',
    [BACKUP_STATES.ERROR]: 'error',
});

const TITLES = Object.freeze({
    [BACKUP_STATES.UNBOUND]: '本地工作区未绑定，点击打开设置',
    [BACKUP_STATES.IDLE]: '已绑定本地工作区，等待自动备份写入',
    [BACKUP_STATES.WRITING]: '正在写入本地工作区自动备份',
    [BACKUP_STATES.ERROR]: '最近一次本地自动备份失败，点击打开设置检查本地工作区',
});

const defaultRef = value => ({ value });

function pad2(value) {
    return String(value).padStart(2, '0');
}

/**
 * 浏览器本地时间格式化：`YYYY/MM/DD HH:mm:ss`。
 *
 * @param {number} timestamp 毫秒时间戳。
 * @returns {string} 合法时间返回本地格式，非法值返回空字符串。
 */
export function formatBackupTime(timestamp) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getFullYear()}/${pad2(date.getMonth() + 1)}/${pad2(date.getDate())}`
        + ` ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

/**
 * 桌面保存胶囊短格式：当日 `HH:mm`，跨天回显 `MM/DD HH:mm`。
 *
 * @param {number} timestamp 毫秒时间戳。
 * @param {number} currentTimestamp 当前时间源值。
 * @returns {string} 合法时间返回短格式，非法值返回空字符串。
 */
function formatDesktopBackupTime(timestamp, currentTimestamp) {
    if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) return '';
    const current = new Date(currentTimestamp);
    const sameDay = Number.isFinite(current.getTime())
        && date.getFullYear() === current.getFullYear()
        && date.getMonth() === current.getMonth()
        && date.getDate() === current.getDate();
    const datePart = sameDay ? '' : `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} `;
    return `${datePart}${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/**
 * 创建本地自动备份状态控制器。
 *
 * @param {Object} [options]
 * @param {Object} [options.adapter] 本地工作区适配器，只需 `getStoredHandle()` 与 `lastMirrorFailure`。
 * @param {Object} [options.state] Vue 响应式状态，用于监听 `state.settings.vaultBound`。
 * @param {Function} [options.ref] Vue `ref` 工厂；缺省返回普通 `{ value }` 对象。
 * @param {Function} [options.watch] Vue `watch`；缺省不注册绑定监听。
 * @param {Function} [options.nextTick] Vue `nextTick`；用于打开设置后定位卡片。
 * @param {Object} [options.documentRef] 文档对象；缺省取 `globalThis.document`。
 * @param {Function} [options.now] 时间源；测试可注入。
 * @returns {Object} `{ viewModel, track, refreshBinding, focusLocalWorkspaceCard, ready, stop }`
 */
export function createBackupStatusController(options = {}) {
    const adapter = options.adapter || null;
    const state = options.state || null;
    const createRef = typeof options.ref === 'function' ? options.ref : defaultRef;
    const createWatch = typeof options.watch === 'function' ? options.watch : null;
    const nextTick = typeof options.nextTick === 'function'
        ? options.nextTick
        : fn => Promise.resolve().then(fn);
    const documentRef = options.documentRef || null;
    const usesDesktopVault = typeof globalThis.readnestDesktop?.vault?.status === 'function';
    const desktopWindow = usesDesktopVault ? documentRef?.defaultView ?? globalThis.window : null;
    let bindingRequest = 0;
    const now = typeof options.now === 'function' ? options.now : () => Date.now();

    const status = createRef(BACKUP_STATES.UNBOUND);
    const bound = createRef(false);
    const lastSuccessAt = createRef(0);
    const pending = new Set();
    const viewModel = createRef(buildViewModel(BACKUP_STATES.UNBOUND, 0));

    let sequence = 0;
    let resolutionToken = 0;
    let vaultId = null;
    // 桌面金库最近一次已知 revision；只有真正前进的提交才能宣布「已保存」。
    let lastVaultRevision = 0;
    const outcomes = new Map();

    /**
     * 构造安全视图模型；桌面空闲时也可展示最近已提交时间。
     *
     * @param {string} stateValue 当前状态。
     * @param {number} timestamp 最近成功时间。
     * @returns {Object} 供双端共用的只读快照。
     */
    function buildViewModel(stateValue, timestamp) {
        const time = stateValue === BACKUP_STATES.OK ? formatBackupTime(timestamp) : '';
        const waiting = usesDesktopVault && stateValue === BACKUP_STATES.IDLE && pending.size > 0;
        const desktopTime = usesDesktopVault && !waiting
            && (stateValue === BACKUP_STATES.IDLE || stateValue === BACKUP_STATES.OK)
            ? formatDesktopBackupTime(timestamp, Number(now())) : '';
        const desktopLabel = waiting ? '等待保存' : desktopTime ? `已保存 ${desktopTime}` : DESKTOP_LABELS[stateValue];
        const title = stateValue === BACKUP_STATES.OK && time
            ? `最近写入本地成功：${time}`
            : usesDesktopVault ? `本地保存 · ${desktopLabel}` : TITLES[stateValue];
        return {
            state: stateValue,
            label: usesDesktopVault ? desktopLabel : LABELS[stateValue],
            title,
            tone: TONES[stateValue] || TONES[BACKUP_STATES.UNBOUND],
            busy: stateValue === BACKUP_STATES.WRITING,
            updatedAt: stateValue === BACKUP_STATES.OK || desktopTime ? timestamp : 0,
        };
    }

    /** 把当前状态与最近成功时间同步进视图模型。 */
    function refreshViewModel() {
        viewModel.value = buildViewModel(status.value, lastSuccessAt.value);
    }

    /**
     * 切换状态；同一状态重复设置只刷新视图模型。
     *
     * @param {string} nextState BACKUP_STATES 中的合法状态。
     */
    function setStatus(nextState) {
        status.value = nextState;
        refreshViewModel();
    }

    /** 读取绑定句柄；任何异常按未绑定降级，不向调用方抛出。桌面桥存在时改读主进程金库状态，与设置页同源。 */
    async function readHandle() {
        try {
            const desktopVault = globalThis.readnestDesktop?.vault;
            if (typeof desktopVault?.status === 'function') {
                const envelope = await desktopVault.status();
                const status = envelope?.ok === true ? envelope.value : envelope;
                const bound = status?.bound === true || status?.state === 'ready' || status?.state === 'uninitialized';
                return bound ? status : null;
            }
            if (typeof adapter?.getStoredHandle !== 'function') return null;
            const handle = await adapter.getStoredHandle();
            return handle || null;
        } catch {
            return null;
        }
    }

    /**
     * 重新读取目录绑定态。
     *
     * @returns {Promise<void>}
     */
    async function refreshBinding() {
        const request = ++bindingRequest;
        const handle = await readHandle();
        const hasHandle = Boolean(handle);
        if (request !== bindingRequest) return;
        if (usesDesktopVault && vaultId !== (handle?.vaultId ?? null)) {
            vaultId = handle?.vaultId ?? null;
            lastVaultRevision = 0;
            lastSuccessAt.value = 0;
            outcomes.clear();
            if (pending.size === 0) setStatus(hasHandle ? BACKUP_STATES.IDLE : BACKUP_STATES.UNBOUND);
        }
        if (usesDesktopVault && Number.isSafeInteger(handle?.revision)
            && handle.revision >= lastVaultRevision && pending.size === 0) {
            lastVaultRevision = handle.revision;
            const committedAt = Date.parse(handle.committedAt);
            if (Number.isFinite(committedAt) && committedAt > 0) {
                lastSuccessAt.value = Math.max(lastSuccessAt.value, committedAt);
            }
        }
        const wasBound = bound.value;
        bound.value = hasHandle;
        if (pending.size > 0 || status.value === BACKUP_STATES.WRITING) return;
        if (!hasHandle) {
            setStatus(BACKUP_STATES.UNBOUND);
            return;
        }
        if (!wasBound || status.value === BACKUP_STATES.UNBOUND) setStatus(BACKUP_STATES.IDLE);
        else if (usesDesktopVault) refreshViewModel();
    }

    /**
     * 归一化真实写入结果：仅显式 true 判成功；false / null / undefined 及其他返回值一律失败。
     *
     * @param {*} value 适配器返回值。
     * @returns {{ ok: boolean, rejected: boolean, mirrorFailure: boolean }}
     */
    function normalize(value) {
        if (value === true) return { ok: true, rejected: false, mirrorFailure: false };
        let mirrorFailure = false;
        try {
            mirrorFailure = Boolean(adapter?.lastMirrorFailure);
        } catch {
            mirrorFailure = false;
        }
        return { ok: false, rejected: false, mirrorFailure };
    }

    /**
     * 登记一次自动镜像派发；同步异常与 rejection 都收口为失败。
     * 失败结果保留原始 `error` 供调用方输出控制台诊断，但不进入视图模型。
     *
     * @param {Function|Promise} task 返回写入 Promise 的函数或现成 Promise。
     * @returns {Promise<Object>} 该次派发的最终归一化结果（永不 reject）。
     */
    function track(task) {
        const id = ++sequence;
        resolutionToken += 1;
        pending.add(id);
        setStatus(BACKUP_STATES.WRITING);
        const run = Promise.resolve().then(() => (typeof task === 'function' ? task() : task));
        return run.then(
            value => settle(id, normalize(value)),
            error => settle(id, { ok: false, rejected: true, mirrorFailure: false, error }),
        );
    }

    /**
     * 登记一次桌面金库提交；只有回执 revision 前进才宣布保存成功。
     * revision 未前进（`already-exists` 等无写入结果）只回到绑定后的待命态，不误报 ok。
     *
     * @param {Function|Promise} task 返回提交回执 `{ revision }` 的函数或现成 Promise。
     * @returns {Promise<Object>} 归一化结果（永不 reject）。
     */
    function trackVaultCommit(task) {
        const id = ++sequence;
        const trackedVaultId = vaultId;
        resolutionToken += 1;
        pending.add(id);
        const queued = typeof task === 'function';
        if (queued && pending.size === 1) setStatus(BACKUP_STATES.IDLE);
        else if (!queued) setStatus(BACKUP_STATES.WRITING);
        const run = Promise.resolve().then(() => {
            if (!queued) return task;
            setStatus(BACKUP_STATES.WRITING);
            return task();
        });
        return run.then(
            value => settleVault(id, trackedVaultId === vaultId ? value : null),
            error => trackedVaultId === vaultId
                ? settle(id, { ok: false, rejected: true, mirrorFailure: false, error })
                : settleVault(id, null),
        );
    }

    /**
     * 结算桌面提交：revision 前进才走真实成功；未前进时如实回到待命态。
     *
     * @param {number} id 派发序号。
     * @param {Object} value 提交回执。
     * @returns {Promise<Object>} 带当前状态的结果快照。
     */
    async function settleVault(id, value) {
        const revision = value?.revision;
        if (Number.isSafeInteger(revision) && revision > lastVaultRevision) {
            lastVaultRevision = revision;
            return settle(id, { ok: true, rejected: false, mirrorFailure: false, revision });
        }
        await settle(id, { ok: true, rejected: false, mirrorFailure: false, skipped: true });
        return { ok: true, skipped: true, state: status.value };
    }

    /**
     * 结算单次派发；只有 pending 清空后才按最新派发序号收敛状态。
     *
     * @param {number} id 派发序号。
     * @param {{ ok: boolean, rejected: boolean, mirrorFailure: boolean }} outcome 归一化结果。
     * @returns {Promise<Object>} 带当前状态的结果快照。
     */
    async function settle(id, outcome) {
        pending.delete(id);
        outcomes.set(id, outcome);
        if (outcome.ok && !outcome.skipped) {
            const stamp = Number(now());
            if (Number.isFinite(stamp) && stamp > 0) {
                lastSuccessAt.value = Math.max(lastSuccessAt.value, stamp);
            }
        }
        if (pending.size > 0) {
            refreshViewModel();
            return { ...outcome, state: status.value };
        }

        let latestId = 0;
        for (const key of outcomes.keys()) latestId = Math.max(latestId, key);
        const latest = outcomes.get(latestId) || outcome;
        outcomes.clear();
        if (latestId) outcomes.set(latestId, latest);
        const token = ++resolutionToken;

        if (latest.skipped) {
            setStatus(bound.value ? BACKUP_STATES.IDLE : BACKUP_STATES.UNBOUND);
            return { ...latest, state: status.value };
        }
        if (latest.ok) {
            setStatus(BACKUP_STATES.OK);
            return { ...latest, state: status.value };
        }
        if (latest.rejected || latest.mirrorFailure) {
            setStatus(BACKUP_STATES.ERROR);
            return { ...latest, state: status.value };
        }

        const hasHandle = Boolean(await readHandle());
        if (token !== resolutionToken || pending.size > 0) {
            return { ...latest, state: status.value };
        }
        setStatus(hasHandle ? BACKUP_STATES.ERROR : BACKUP_STATES.UNBOUND);
        return { ...latest, state: status.value };
    }

    /**
     * 本地胶囊唯一的定位动作：滚动到既有本地工作区卡片。
     * 只读 DOM，不触发绑定、备份或恢复。
     */
    function focusLocalWorkspaceCard() {
        const doc = documentRef || globalThis.document;
        if (!doc?.querySelector) return;
        const scrollToCard = () => {
            try {
                doc.querySelector('[data-testid="local-workspace-card"]')
                    ?.scrollIntoView?.({ block: 'center', behavior: 'auto' });
            } catch {
                // 定位失败不影响设置弹窗本身。
            }
        };
        const scheduleFrame = typeof globalThis.requestAnimationFrame === 'function'
            ? fn => globalThis.requestAnimationFrame(fn)
            : fn => Promise.resolve().then(fn);
        try {
            const result = nextTick(() => scheduleFrame(scrollToCard));
            if (result && typeof result.catch === 'function') result.catch(() => {});
        } catch {
            scrollToCard();
        }
    }

    let stopWatch = () => {};
    if (createWatch) {
        try {
            stopWatch = createWatch(
                () => [Boolean(state?.settings?.vaultBound), state?.getShelfProjection?.()],
                () => refreshBinding(),
            ) || stopWatch;
        } catch {
            stopWatch = () => {};
        }
    }

    desktopWindow?.addEventListener?.('focus', refreshBinding);
    const ready = refreshBinding();

    return {
        viewModel,
        track,
        trackVaultCommit,
        refreshBinding,
        focusLocalWorkspaceCard,
        ready,
        stop() {
            bindingRequest += 1;
            desktopWindow?.removeEventListener?.('focus', refreshBinding);
            stopWatch();
        },
    };
}
