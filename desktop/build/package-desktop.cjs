/**
 * @module desktop/build/package-desktop
 * @description 用仓库内锁定版 `@electron/packager` 18.3.5 把 `dist/desktop/staging/` 打成
 * Windows x64 解压包，产物只落 `dist/desktop/`。不联网：Electron 二进制只从本地缓存取。
 *
 * 输入：`--repo <根>`（默认仓库根）、`--version <x.y.z>`（默认读 desktop/package.json）、
 * `--verify-only`（只跑前置校验，不出包）。
 * 输出：产物目录路径或 `PACKAGE-NOT-RUN` 签名（含逐项缺失原因）；退出码 0 成功、2 前置缺失、其他为 packager 失败。
 * 副作用：重建 `dist/desktop/ReadNest-win32-x64/` 与 `dist/desktop/electron-zip/`（缓存副本）。
 * 边界：不复制 `desktop/tests`、`node_modules`、`handoff/`、`docs/`、真实金库；不写 staging 之外的源目录。
 */

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

/** 极简 argv 解析：只支持 `--key value` 与布尔开关。 */
function parseArgs(argv) {
    const out = { verifyOnly: false };
    for (let i = 0; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === '--verify-only') out.verifyOnly = true;
        else if (token === '--repo') out.repo = argv[++i];
        else if (token === '--version') out.version = argv[++i];
    }
    return out;
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = args.repo ? path.resolve(args.repo) : path.resolve(__dirname, '..', '..');
const desktopRoot = path.join(repoRoot, 'desktop');
const distRoot = path.join(repoRoot, 'dist', 'desktop');
const stagingRoot = path.join(distRoot, 'staging');
const outRoot = path.join(distRoot, 'ReadNest-win32-x64');
const zipDir = path.join(distRoot, 'electron-zip');

const appVersion = args.version
    || JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8')).version;
const electronVersion = JSON.parse(fs.readFileSync(path.join(desktopRoot, 'package.json'), 'utf8')).devDependencies.electron;

/** vendor 运行资源白名单：任一缺失都说明包不可离线运行，不出包。 */
const VENDOR_RUNTIME = [
    'desktop/vendor/vue/vue.global.prod.js',
    'desktop/vendor/jszip/jszip.min.js',
    'desktop/vendor/pdfjs/pdf.min.mjs',
    'desktop/vendor/pdfjs/pdf.worker.min.mjs',
    'desktop/vendor/foliate/view.js',
];

/** 在本地 electron 缓存里找目标平台 zip；找不到返回 null。 */
function findCachedElectronZip() {
    const zipName = `electron-v${electronVersion}-win32-x64.zip`;
    const caches = [
        path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'electron', 'Cache'),
        path.join(desktopRoot, 'electron-dist-cache'),
    ];
    for (const cache of caches) {
        if (!fs.existsSync(cache)) continue;
        const stack = [cache];
        while (stack.length > 0) {
            const current = stack.pop();
            for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
                const full = path.join(current, entry.name);
                if (entry.isDirectory()) stack.push(full);
                else if (entry.name === zipName) return full;
            }
        }
    }
    return null;
}

/** 前置校验：返回缺失项列表（空数组表示可以出包）。 */
function preflight() {
    const missing = [];
    if (!fs.existsSync(stagingRoot)) missing.push(`静态装配目录：${stagingRoot}（先跑 stage-package）`);
    if (!fs.existsSync(path.join(desktopRoot, 'node_modules', '@electron', 'packager', 'bin', 'electron-packager.js'))) {
        missing.push('@electron/packager 未安装（desktop/node_modules）');
    }
    for (const relative of VENDOR_RUNTIME) {
        if (!fs.existsSync(path.join(repoRoot, relative))) missing.push(`vendor 运行资源：${relative}`);
    }
    const zip = findCachedElectronZip();
    if (!zip && !fs.existsSync(path.join(desktopRoot, 'node_modules', 'electron', 'dist', 'electron.exe'))) {
        missing.push(`Electron ${electronVersion} win32-x64 二进制（本地缓存与 node_modules 均未落位）`);
    }
    return { missing, zip };
}

const { missing, zip } = preflight();
if (args.verifyOnly) {
    if (missing.length > 0) {
        console.log('PACKAGE-PREFLIGHT-NOT-READY:');
        for (const item of missing) console.log(`  - ${item}`);
        process.exit(2);
    }
    console.log(`PACKAGE-PREFLIGHT-OK: appVersion=${appVersion} electron=${electronVersion} zip=${zip || '(node_modules/electron/dist)'}`);
    process.exit(0);
}

if (missing.length > 0) {
    console.log('PACKAGE-NOT-RUN: 前置未就绪，未产出任何包（不伪造产物）');
    for (const item of missing) console.log(`  - ${item}`);
    process.exit(2);
}

// Electron zip 必须放在 packager 能识别的平面目录：electronZipDir 只按固定文件名查找。
let electronZipDir;
if (zip) {
    fs.mkdirSync(zipDir, { recursive: true });
    const flatZip = path.join(zipDir, path.basename(zip));
    if (path.resolve(zip) !== path.resolve(flatZip)) fs.copyFileSync(zip, flatZip);
    electronZipDir = zipDir;
}

fs.rmSync(outRoot, { recursive: true, force: true });

const cliPath = path.join(desktopRoot, 'node_modules', '@electron', 'packager', 'bin', 'electron-packager.js');
const cliArgs = [
    cliPath,
    stagingRoot,
    'ReadNest',
    '--platform=win32',
    '--arch=x64',
    `--electron-version=${electronVersion}`,
    `--app-version=${appVersion}`,
    `--out=${distRoot}`,
    '--overwrite',
    '--asar',
    '--prune=true',
    '--no-junk',
    '--win32metadata.CompanyName=ReadNest',
    '--win32metadata.ProductName=ReadNest',
];
if (electronZipDir) cliArgs.push(`--electron-zip-dir=${electronZipDir}`);

const result = spawnSync(process.execPath, cliArgs, { cwd: repoRoot, stdio: 'inherit' });

if (result.error) {
    console.error(`PACKAGE-FAIL: 启动 packager 出错：${result.error.message}`);
    process.exit(2);
}
if (result.status !== 0) {
    console.error(`PACKAGE-FAIL: packager 退出码 ${result.status}`);
    process.exit(result.status || 2);
}
if (!fs.existsSync(outRoot)) {
    console.error(`PACKAGE-FAIL: 退出码 0 但没有产物目录 ${outRoot}`);
    process.exit(2);
}

const exePath = path.join(outRoot, 'ReadNest.exe');
const asarPath = path.join(outRoot, 'resources', 'app.asar');
console.log(`PACKAGE-OK: ${outRoot}`);
console.log(`  ReadNest.exe 存在=${fs.existsSync(exePath)}  app.asar 存在=${fs.existsSync(asarPath)}`);
process.exit(0);