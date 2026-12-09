/**
 * @module desktop/build/verify-deps
 * @description 依赖三方对齐核验：`package.json` 锁定值、`package-lock.json`（根声明 + 条目）与
 * `node_modules` 实装版本逐项比对。只读，不安装、不联网、不写盘。
 *
 * 输入：`desktop/` 下三份文件/目录；可由第一个 argv 指定 desktop 根。
 * 输出：逐包表格与结论行。退出码：0 全绿；2 锁定面不一致（package.json 与 lockfile 冲突）；
 * 3 锁定面一致但 `node_modules` 实装不完整（包目录缺 `package.json` 等）；4 未安装。
 * 副作用：无（只读文件系统）。
 * 边界：`pdfjs-dist` 的版本在发布包缺 `package.json` 时回退到 `build/pdf.mjs` 的版本常量，
 * 只作证据补充，仍按"实装不完整"报缺陷；不把回退证据当成安装正常。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const desktopRoot = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..');

/** 读 JSON 文件。 */
function readJson(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * 从 `build/pdf.mjs` 的 `const version = "x.y.z"` 常量取 pdfjs 版本，作为清单缺失时的补充证据。
 * @returns {string|null} 版本号或 null。
 */
function readPdfjsVersionFromBuild(modulesRoot) {
    const buildFile = path.join(modulesRoot, 'pdfjs-dist', 'build', 'pdf.mjs');
    if (!fs.existsSync(buildFile)) return null;
    const match = fs.readFileSync(buildFile, 'utf8').match(/^const version = "([^"]+)";/m);
    return match ? match[1] : null;
}

const manifestPath = path.join(desktopRoot, 'package.json');
const lockPath = path.join(desktopRoot, 'package-lock.json');
const modulesRoot = path.join(desktopRoot, 'node_modules');

if (!fs.existsSync(manifestPath)) throw new Error(`缺少 package.json：${manifestPath}`);
if (!fs.existsSync(lockPath)) throw new Error(`缺少 package-lock.json：${lockPath}`);
if (!fs.existsSync(modulesRoot)) {
    console.log('VERIFY-DEPS-NOT-RUN: 缺少 desktop/node_modules（需安装轮先执行 npm ci）');
    process.exit(4);
}

const manifest = readJson(manifestPath);
const lock = readJson(lockPath);
const pinned = manifest.devDependencies || {};
const lockRootNode = (lock.packages && lock.packages['']) || {};
const lockRoot = lockRootNode.devDependencies || {};

const rows = [];
let lockFailures = 0;
let installFailures = 0;

for (const name of Object.keys(pinned).sort()) {
    const expected = pinned[name];
    const lockEntry = lock.packages && lock.packages[`node_modules/${name}`];
    const locked = lockEntry ? lockEntry.version : null;
    const lockDeclared = Object.prototype.hasOwnProperty.call(lockRoot, name) ? lockRoot[name] : null;

    const moduleDir = path.join(modulesRoot, name);
    const installedManifest = path.join(moduleDir, 'package.json');
    let installed = null;
    let installedNote = '';
    if (fs.existsSync(installedManifest)) {
        installed = readJson(installedManifest).version;
    } else if (fs.existsSync(moduleDir)) {
        installedNote = '目录在但缺 package.json';
        if (name === 'pdfjs-dist') {
            const fallback = readPdfjsVersionFromBuild(modulesRoot);
            if (fallback) installedNote += `（build/pdf.mjs 版本常量 ${fallback}）`;
        }
    } else {
        installedNote = '目录不存在';
    }

    const lockConsistent = expected === locked && expected === lockDeclared;
    const installConsistent = installed === expected;
    if (!lockConsistent) lockFailures += 1;
    if (!installConsistent) installFailures += 1;

    rows.push({
        package: name,
        pinnedIn: expected,
        lockRoot: lockDeclared,
        lockEntry: locked,
        installed: installed || '(missing)',
        note: installedNote,
        verdict: !lockConsistent ? 'LOCK-MISMATCH' : (installConsistent ? 'OK' : 'INSTALL-INCOMPLETE'),
    });
}

const columns = ['package', 'pinnedIn', 'lockRoot', 'lockEntry', 'installed'];
const widths = Object.fromEntries(columns.map((key) => [key, Math.max(key.length, ...rows.map((row) => String(row[key]).length))]));
const line = (row) => columns.map((key) => String(row[key]).padEnd(widths[key])).join('  ') + `  ${row.verdict}`;
console.log(columns.map((key) => key.padEnd(widths[key])).join('  ') + '  verdict');
for (const row of rows) console.log(line(row));

if (lock.lockfileVersion !== 3) console.log(`WARN: lockfileVersion=${lock.lockfileVersion}（期望 3）`);
for (const row of rows) {
    if (row.note) console.log(`NOTE ${row.package}: ${row.note}`);
}

if (lockFailures > 0) {
    console.log(`VERIFY-DEPS-FAIL: 锁定面 ${lockFailures} 项不一致（package.json 与 package-lock.json）`);
    process.exit(2);
}
if (installFailures > 0) {
    console.log(`VERIFY-DEPS-INCOMPLETE: 锁定面 ${rows.length}/${rows.length} 一致，但 node_modules 有 ${installFailures} 项实装不完整`);
    console.log('（需重跑安装补齐；本脚本只报告，不自动修复）');
    process.exit(3);
}
console.log(`VERIFY-DEPS-OK: ${rows.length} 项锁定面与实装全部一致（lockfileVersion=${lock.lockfileVersion}）`);
process.exit(0);