/**
 * @module desktop/main/vault/vault-guard
 * @description 首次打开/绑定金库目录的准入判定：只接受空目录或已验证的本方案金库，其余一律拒绝且不动字节。
 *
 * 输入：`inspectVaultCandidate(root, { fs, appDataRoot, installRoots })`。
 * 输出：`{ ok: true, state: 'empty' | 'uninitialized' | 'existing', root, residue }` 或 `{ ok: false, code, message, detail }`。
 * 副作用：只读探测目录与卷信息，Windows 调用系统 PowerShell；不创建、不改写、不删除金库字节。
 * 边界：拒绝分支按「应用目录 → 链接/重解析点 → 云同步目录 → 非本地 NTFS 卷 → 旧网页布局 → 不明非空目录」顺序判定；
 * 卷类型无法确认时按拒绝处理（fail-closed），不以「大概可以」放行。
 */

'use strict';

const nodeFs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { VAULT_ERROR_CODES } = require('./vault-errors.cjs');
const { VAULT_LAYOUT, KNOWN_TOP_LEVEL_ENTRIES } = require('./vault-paths.cjs');

/** 非 Windows 的 `statfs` 可报告的 NTFS 文件系统类型号。 */
const NTFS_FS_TYPE = 0x5346544e;

/** 网络文件系统类型号（NFS / SMB / CIFS）；命中即拒绝把活动金库放到网络卷。 */
const NETWORK_FS_TYPES = Object.freeze([0x6969, 0x517b, 0xff534d42, 0xfe534d42]);

/** 按实际目录查卷而不是取盘符；卷类型 3 为固定磁盘。路径通过环境变量传递，不拼入命令。 */
const WINDOWS_VOLUME_QUERY = String.raw`
    $ErrorActionPreference = 'Stop'
    $volumes = @(Storage\Get-Volume -FilePath $env:READNEST_VAULT_PROBE_ROOT)
    if ($volumes.Count -eq 1 -and ([string]$volumes[0].DriveType -in @('Fixed', '3')) -and $volumes[0].FileSystem -eq 'NTFS') {
        [Console]::Write('local-ntfs')
    }
`;

/** 云同步/占位目录的路径段特征（小写比较）；属启发式判定，真机未验证。 */
const CLOUD_SYNC_SEGMENTS = Object.freeze([
    'onedrive',
    'dropbox',
    'google drive',
    'googledrive',
    'iclouddrive',
    'box sync',
    'boxsync',
    'nutstore',
    '坚果云',
    'baidunetdisk',
    '百度网盘',
    'wps cloud',
]);

/** 旧网页时代目录布局的识别特征（小写比较）；命中即按旧布局拒绝。 */
const LEGACY_LAYOUT_MARKERS = Object.freeze([
    'wereadprodb',
    'weread-pro',
    'wereadpro',
    'books.json',
    'reading_logs.json',
    'settings.json',
    'vocabulary.json',
    'gist-sync.json',
    'sync-state.json',
    'my-reading-data.json',
]);

/**
 * 本方案自己可能残留的顶层临时文件名：指针与旧指针的替换暂存。
 * 崩溃可能把它们留在金库里；它们不是「不明目录内容」，但也不参与读取，由 `vault-store` 在绑定时清理。
 */
const POINTER_TEMP_PATTERN = /^vault\.json\.[A-Za-z0-9_-]+\.tmp$/;

/** 恢复区旧指针的替换暂存；只出现在 `recovery/` 内，这里保留判定函数供测试与清理复用。 */
const RECOVERY_TEMP_PATTERN = /^previous\.json\.[A-Za-z0-9_-]+\.tmp$/;

/** 顶层允许出现的目录；与 `VAULT_LAYOUT` 保持一致。 */
const KNOWN_TOP_LEVEL_ENTRY_SET = new Set(KNOWN_TOP_LEVEL_ENTRIES.map((entry) => entry.toLowerCase()));

/**
 * @param {unknown} value 待判定值。
 * @returns {boolean} 是否为非空字符串。
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

/**
 * @param {string} code 稳定错误码。
 * @param {string} message 可展示文案。
 * @param {Object} [detail] 结构化补充。
 * @returns {{ok: false, code: string, message: string, detail: Object}} 拒绝结果。
 */
function reject(code, message, detail = {}) {
    return { ok: false, code, message, detail };
}

/**
 * @param {string} left 绝对路径。
 * @param {string} right 绝对路径。
 * @returns {boolean} `left` 是否等于 `right` 或位于其之内。
 */
function isInside(left, right) {
    const normalizedRight = path.resolve(right);
    return left === normalizedRight || left.startsWith(normalizedRight + path.sep);
}

/**
 * 只读判定一份清单是否就是「revision 1 且无任何活动内容」的初始化清单。
 * @param {Object} fs 文件系统门面。
 * @param {string} manifestPath 清单绝对路径。
 * @returns {boolean} 是初始化空清单时为 true；不可读或结构不符时为 false（按指针丢失处理）。
 */
function isRevisionOneEmptyManifest(fs, manifestPath) {
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
        return false;
    }
    return Boolean(parsed)
        && parsed.schemaVersion === 1
        && parsed.revision === 1
        && Array.isArray(parsed.books) && parsed.books.length === 0
        && Array.isArray(parsed.archives) && parsed.archives.length === 0
        && Array.isArray(parsed.logs) && parsed.logs.length === 0
        && parsed.settings === null;
}

/**
 * 递归统计目录下的文件数（只读）；目录不存在算 0。
 * @param {Object} fs 文件系统门面。
 * @param {string} dir 绝对路径。
 * @returns {number} 文件数量。
 */
function countFilesUnder(fs, dir) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
        if (error?.code === 'ENOENT') return 0;
        throw error;
    }
    let total = 0;
    for (const entry of entries) {
        if (entry.isDirectory()) total += countFilesUnder(fs, path.join(dir, entry.name));
        else total += 1;
    }
    return total;
}

/**
 * 查询 Windows 实际承载目录的卷。启动失败、超时等异常由准入调用方统一拒绝。
 * @param {string} realRoot 已解析的目录绝对路径。
 * @param {Function} [runVolumeQuery] PowerShell 查询执行器，可注入桩。
 * @returns {boolean} 仅在系统明确确认是固定 NTFS 卷时为 true。
 */
function isWindowsLocalNtfs(realRoot, runVolumeQuery = execFileSync) {
    const systemRoot = process.env.SystemRoot;
    if (!systemRoot || !/^[A-Za-z]:\\/.test(systemRoot)) return false;
    const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const options = {
        env: { ...process.env, READNEST_VAULT_PROBE_ROOT: realRoot },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        maxBuffer: 16 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    };
    const query = () => runVolumeQuery(powershell, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_VOLUME_QUERY], options);
    let output;
    try {
        output = query();
    } catch (error) {
        if (error?.code !== 'ETIMEDOUT') throw error;
        output = query();
    }
    return output.trim() === 'local-ntfs';
}

/**
 * 判定候选目录是否可作为金库根。
 * @param {string} root 候选目录绝对路径。
 * @param {{fs?: Object, appDataRoot?: string, installRoots?: string[], runVolumeQuery?: Function}} [options] 依赖与需要避开的应用目录；卷查询可注入桩。
 * @returns {{ok: true, state: string, root: string}|{ok: false, code: string, message: string, detail: Object}} 准入结果。
 */
function inspectVaultCandidate(root, { fs = nodeFs, appDataRoot, installRoots = [], runVolumeQuery } = {}) {
    if (!isNonEmptyString(root) || !path.isAbsolute(root)) {
        return reject(VAULT_ERROR_CODES.INVALID_ARGUMENT, '金库目录必须是绝对路径。', { root });
    }

    let stats;
    try {
        stats = fs.lstatSync(root);
    } catch (error) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NOT_DIRECTORY, '金库目录不存在或不可访问。', { fsCode: error?.code || null });
    }
    if (stats.isSymbolicLink()) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_REPARSE_POINT, '金库目录不得是链接或重解析点。', { root });
    }
    if (!stats.isDirectory()) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NOT_DIRECTORY, '金库路径不是目录。', { root });
    }

    let realRoot;
    try {
        realRoot = fs.realpathSync(root);
    } catch (error) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NOT_DIRECTORY, '金库目录无法解析为真实路径。', { fsCode: error?.code || null });
    }

    const guardedRoots = [appDataRoot, ...installRoots].filter(isNonEmptyString);
    for (const guarded of guardedRoots) {
        let realGuarded;
        try {
            realGuarded = fs.realpathSync(guarded);
        } catch {
            realGuarded = path.resolve(guarded);
        }
        if (isInside(realRoot, realGuarded) || isInside(realGuarded, realRoot)) {
            return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_APP_DIRECTORY, '金库目录不得是应用目录，也不得与应用目录互相包含。', {
                root: realRoot,
                guarded: realGuarded,
            });
        }
    }

    const segments = realRoot.split(/[\\/]+/).filter(Boolean).map((segment) => segment.toLowerCase());
    const cloudSegment = segments.find((segment) => CLOUD_SYNC_SEGMENTS.includes(segment));
    if (cloudSegment) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_CLOUD_SYNC, '不支持把云同步或占位目录作为活动金库。', {
            root: realRoot,
            segment: cloudSegment,
        });
    }

    if (realRoot.startsWith('\\\\') || realRoot.startsWith('//')) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_UNSUPPORTED_VOLUME, '不支持网络路径作为金库。', { root: realRoot });
    }
    let fsType;
    let volumeConfirmed;
    try {
        if (process.platform === 'win32') {
            volumeConfirmed = isWindowsLocalNtfs(realRoot, runVolumeQuery);
        } else {
            fsType = fs.statfsSync(realRoot).type;
            volumeConfirmed = fsType === NTFS_FS_TYPE;
        }
    } catch (error) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_UNSUPPORTED_VOLUME, '无法确认卷类型，拒绝在未确认的卷上建立金库。', {
            root: realRoot,
            fsCode: error?.code || null,
            probeExitStatus: Number.isInteger(error?.status) ? error.status : null,
        });
    }
    if (NETWORK_FS_TYPES.includes(fsType)) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_UNSUPPORTED_VOLUME, '不支持网络文件系统作为活动金库。', {
            root: realRoot,
            fsType,
        });
    }
    if (!volumeConfirmed) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_UNSUPPORTED_VOLUME, '首版只承诺本地 NTFS 金库写入保障。', {
            root: realRoot,
            fsType: fsType ?? null,
            platform: process.platform,
        });
    }

    let entries;
    try {
        entries = fs.readdirSync(realRoot);
    } catch (error) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NOT_DIRECTORY, '金库目录不可枚举。', { fsCode: error?.code || null });
    }

    if (entries.length === 0) {
        return { ok: true, state: 'empty', root: realRoot };
    }

    const lowered = entries.map((entry) => entry.toLowerCase());
    const legacyMarker = lowered.find((entry) => LEGACY_LAYOUT_MARKERS.includes(entry));
    if (legacyMarker) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_LEGACY, '检测到旧网页时代目录布局，拒绝接入。', {
            root: realRoot,
            marker: legacyMarker,
        });
    }

    // 指针落位前崩溃：目录里只有本次初始化留下的 staging/、objects/、snapshots/ 与指针临时文件。
    // 这属于「初始化未完成」，不是不明非空目录；交给 vault-store 重新发布 revision 1。
    const pointerTempEntries = entries.filter((entry) => POINTER_TEMP_PATTERN.test(entry));
    // Windows 文件系统大小写不敏感：`Vault.json` 与 `vault.json` 是同一个文件，不能因大小写误判为「缺指针」。
    const pointerPresent = lowered.includes(VAULT_LAYOUT.POINTER_FILE.toLowerCase());
    const nonTempEntries = entries.filter((entry) => !POINTER_TEMP_PATTERN.test(entry));
    const unknownEntry = nonTempEntries.find(
        (entry) => !KNOWN_TOP_LEVEL_ENTRY_SET.has(entry.toLowerCase()),
    );
    if (unknownEntry) {
        return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NON_EMPTY_UNKNOWN, '目录非空且不是本方案金库，拒绝接入。', {
            root: realRoot,
            entry: unknownEntry,
        });
    }

    if (!pointerPresent) {
        // 指针缺失但已有不可变清单：这是「指针丢失」，不是未初始化空库；静默重建会丢掉既有书架。
        let manifestEntries;
        try {
            manifestEntries = fs.readdirSync(path.join(realRoot, VAULT_LAYOUT.SNAPSHOTS_DIR));
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NON_EMPTY_UNKNOWN, '无法枚举清单目录，拒绝接入。', {
                    root: realRoot,
                    fsCode: error?.code || null,
                });
            }
            manifestEntries = [];
        }
        const manifests = manifestEntries.filter((name) => /^[0-9a-f]{64}\.json$/.test(name));
        if (manifests.length > 0) {
            // 唯一例外：指针落位前中断的初始化只留下 revision 1 空清单。它从未对用户可见，
            // 按「重新初始化」处理；其余任何清单都说明金库曾提交过，指针丢失必须停写并人工核对。
            const initInterrupted = manifests.length === 1 && isRevisionOneEmptyManifest(fs, path.join(realRoot, VAULT_LAYOUT.SNAPSHOTS_DIR, manifests[0]));
            if (!initInterrupted) {
                return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_POINTER_LOST, '活动指针缺失但存在已提交清单，拒绝自动新建空库。', {
                    root: realRoot,
                    manifests: manifests.length,
                });
            }
        }
        // 只有 staging/、snapshots/ 与指针临时文件的残留才可能是「初始化在指针落位前中断」。
        // 一旦 objects/ 里有内容，就说明曾有对象落盘而清单不见了——那是数据丢失，不是空库。
        let objectResidue = false;
        try {
            objectResidue = countFilesUnder(fs, path.join(realRoot, VAULT_LAYOUT.OBJECTS_DIR)) > 0;
        } catch (error) {
            return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_NON_EMPTY_UNKNOWN, '无法枚举对象目录，拒绝接入。', {
                root: realRoot,
                fsCode: error?.code || null,
            });
        }
        if (objectResidue) {
            return reject(VAULT_ERROR_CODES.LAYOUT_REJECTED_POINTER_LOST, '活动指针与清单缺失但存在已落盘对象，拒绝自动新建空库。', {
                root: realRoot,
            });
        }
        return { ok: true, state: 'uninitialized', root: realRoot, residue: pointerTempEntries };
    }

    return { ok: true, state: 'existing', root: realRoot, residue: pointerTempEntries };
}

module.exports = {
    NTFS_FS_TYPE,
    CLOUD_SYNC_SEGMENTS,
    LEGACY_LAYOUT_MARKERS,
    POINTER_TEMP_PATTERN,
    RECOVERY_TEMP_PATTERN,
    inspectVaultCandidate,
};
