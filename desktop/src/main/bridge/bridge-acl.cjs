/**
 * @module desktop/main/bridge/bridge-acl
 * @description 信箱目录的私有 ACL 校验：必须是当前 Windows 用户的私有目录，不得退化成公开可写目录。
 *
 * 输入：`verifyPrivateAcl({ root, fs, readAcl, currentUser })`；`readAcl` 缺省用 `icacls`（无 shell）读目录 ACL 文本。
 * 输出：`{ ok: true, detail }` 或 `{ ok: false, code, message }`；失败码区分「布局不对」与「ACL 不可接受 / 不可验证」。
 * 副作用：只读探测（`lstat` + 读 ACL 文本），不建目录、不改权限、不写任何字节。
 * 边界：fail-closed——读不到 ACL、解析不出条目、当前用户无写权限、任一公开主体有写权限，一律拒绝；
 * 链接/重解析点与非目录同样拒绝。同一登录用户下的互信不把同用户恶意进程当作可隔离对手，
 * 因此本模块只保证「不是公开可写目录」，不承诺隔离同用户进程。
 */

'use strict';

const nodeFs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const { BRIDGE_ERROR_CODES } = require('./bridge-errors.cjs');

/** icacls 条目行：`<主体>:(<继承标志>)(<权限>)...`。 */
const ENTRY_PATTERN = /^(.*?):((?:\([^)]*\))+)\s*$/;

/** 写能力权限字母：F 全控、M 修改、W 写、D 删除。 */
const WRITE_PERMISSION_PATTERN = /[FMWD]/;

/** 公开主体（小写）；任一可写即视为信箱退化。 */
const BROAD_PRINCIPALS = Object.freeze([
    'everyone',
    's-1-1-0',
    'authenticated users',
    'nt authority\\authenticated users',
    's-1-5-11',
    'users',
    'builtin\\users',
    's-1-5-32-545',
    'guests',
    'builtin\\guests',
    's-1-5-32-546',
    'power users',
    'builtin\\power users',
    's-1-5-32-547',
]);

/**
 * @returns {string} 当前用户名；不可用时返回空串。
 */
function defaultCurrentUser() {
    try {
        return os.userInfo().username || '';
    } catch {
        return '';
    }
}

/**
 * 缺省 ACL 读取器：无 shell 直接调用 `icacls`，目录参数只来自本模块解析出的信箱路径。
 * @param {string} dir 目录绝对路径。
 * @returns {string} icacls 输出文本。
 */
function readAclWithIcacls(dir) {
    return execFileSync('icacls', [dir], { encoding: 'utf8', windowsHide: true, shell: false });
}

/**
 * 剥掉 icacls 首行可能带的目录路径前缀，只留主体名。
 * @param {string} principal 原始主体串。
 * @param {string} root 被读取的目录绝对路径。
 * @returns {string} 主体名。
 */
function stripPathPrefix(principal, root) {
    let text = principal.trim();
    const exactPrefix = `${root} `;
    if (text.toLowerCase().startsWith(exactPrefix.toLowerCase())) {
        text = text.slice(exactPrefix.length);
    }
    return text.replace(/^(?:[A-Za-z]:[^\s]*|\\\\[^\s]*)\s+/, '').trim();
}

/**
 * @param {string} text icacls 输出文本。
 * @param {string} root 被读取的目录绝对路径。
 * @returns {{principal: string, permissions: string}[]} 条目表；无法解析的行被跳过。
 */
function parseAclEntries(text, root) {
    const entries = [];
    for (const rawLine of String(text ?? '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const matched = ENTRY_PATTERN.exec(line);
        if (!matched) continue;
        const permissions = (matched[2].match(/\(([^)]*)\)/g) || []).join('');
        const principal = stripPathPrefix(matched[1], root);
        if (!principal) continue;
        entries.push({ principal, permissions });
    }
    return entries;
}

/**
 * @param {{root: string, fs?: Object, readAcl?: Function, currentUser?: string}} options 校验参数。
 * @returns {{ok: true, detail: {entries: number}}|{ok: false, code: string, message: string}} 校验结果。
 */
function verifyPrivateAcl({
    root,
    fs = nodeFs,
    readAcl = readAclWithIcacls,
    currentUser = defaultCurrentUser(),
}) {
    let stats;
    try {
        stats = fs.lstatSync(root);
    } catch {
        return { ok: false, code: BRIDGE_ERROR_CODES.MAILBOX_LAYOUT_REJECTED, message: '信箱目录不可读。' };
    }
    if (stats.isSymbolicLink()) {
        return { ok: false, code: BRIDGE_ERROR_CODES.MAILBOX_LAYOUT_REJECTED, message: '拒绝链接或重解析点。' };
    }
    if (!stats.isDirectory()) {
        return { ok: false, code: BRIDGE_ERROR_CODES.MAILBOX_LAYOUT_REJECTED, message: '信箱根不是目录。' };
    }

    const user = String(currentUser || '').toLowerCase();
    if (!user) {
        return { ok: false, code: BRIDGE_ERROR_CODES.ACL_UNVERIFIABLE, message: '无法确定当前用户，拒绝使用未验证的目录。' };
    }

    let text;
    try {
        text = readAcl(root);
    } catch {
        return { ok: false, code: BRIDGE_ERROR_CODES.ACL_UNVERIFIABLE, message: '无法读取 ACL，拒绝使用未验证的目录。' };
    }

    const entries = parseAclEntries(text, root);
    if (entries.length === 0) {
        return { ok: false, code: BRIDGE_ERROR_CODES.ACL_UNVERIFIABLE, message: 'ACL 文本解析不出条目，拒绝使用未验证的目录。' };
    }

    let ownerWritable = false;
    for (const entry of entries) {
        if (!WRITE_PERMISSION_PATTERN.test(entry.permissions)) continue;
        const principal = entry.principal.toLowerCase();
        if (BROAD_PRINCIPALS.includes(principal)) {
            return {
                ok: false,
                code: BRIDGE_ERROR_CODES.ACL_REJECTED,
                message: `信箱目录对 ${entry.principal} 开放写权限，拒绝使用。`,
            };
        }
        if (principal === user || principal.endsWith(`\\${user}`)) ownerWritable = true;
    }
    if (!ownerWritable) {
        return { ok: false, code: BRIDGE_ERROR_CODES.ACL_REJECTED, message: '当前用户对信箱目录没有写权限，拒绝使用。' };
    }
    return { ok: true, detail: { entries: entries.length } };
}

module.exports = {
    BROAD_PRINCIPALS,
    ENTRY_PATTERN,
    parseAclEntries,
    readAclWithIcacls,
    verifyPrivateAcl,
};
