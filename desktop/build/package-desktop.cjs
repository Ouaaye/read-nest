/**
 * @module desktop/build/package-desktop
 * @description 用仓库内锁定版 `@electron/packager` 18.3.5 把 `dist/desktop/staging/` 打成
 * Windows x64 解压包，产物只落 `dist/desktop/`。默认离线：Electron 二进制优先取本地两级缓存。
 *
 * 输入：`--repo <根>`（默认仓库根）、`--version <x.y.z>`（默认读 desktop/package.json）、
 * `--verify-only`（只跑前置校验，不出包）。
 * 输出：产物目录路径或 `PACKAGE-NOT-RUN` 签名（含逐项缺失原因）；退出码 0 成功、2 前置缺失、其他为 packager 失败。
 * 副作用：重建 `dist/desktop/ReadNest-win32-x64/`（目录不可删时改用同 distRoot 下的 UTC 时间戳
 * 兄弟目录并打印最终路径，旧目录内容保持原样）；需要时把本地 Electron zip 复制到
 * `dist/desktop/electron-zip/`（缓存副本）。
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

/** Electron 二进制 zip 的固定文件名；packager 的 electronZipDir 只按这个名字查找。 */
const ELECTRON_ZIP_NAME = `electron-v${electronVersion}-win32-x64.zip`;

/**
 * 在目录内递归查找目标文件名；目录不存在或不可读时返回 null。
 * @param {string} dir 起始目录。
 * @param {string} zipName 目标文件名。
 * @returns {string|null} 命中文件的绝对路径。
 */
function findZipRecursively(dir, zipName) {
    if (!fs.existsSync(dir)) return null;
    const stack = [dir];
    while (stack.length > 0) {
        const current = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) stack.push(full);
            else if (entry.isFile() && entry.name === zipName) return full;
        }
    }
    return null;
}

/**
 * Electron zip 本地解析顺序：仓库内 `dist/desktop/electron-zip` →
 * `%LOCALAPPDATA%/electron/Cache` 递归。两者皆未命中时返回 null，由 packager 回退联网。
 * @returns {string|null} 命中 zip 的绝对路径。
 */
function resolveElectronZip() {
    const local = findZipRecursively(path.join(distRoot, 'electron-zip'), ELECTRON_ZIP_NAME);
    if (local) return local;
    const cacheRoot = path.join(
        process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
        'electron',
        'Cache',
    );
    return findZipRecursively(cacheRoot, ELECTRON_ZIP_NAME);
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
    // 本地两级缓存不是前置硬门槛：未命中时允许 packager 走 @electron/get 联网，
    // 但联网失败必须由下面的退出码与产物检查显式暴露，不能静默通过。
    const zip = resolveElectronZip();
    return { missing, zip };
}

const { missing, zip } = preflight();
if (args.verifyOnly) {
    if (missing.length > 0) {
        console.log('PACKAGE-PREFLIGHT-NOT-READY:');
        for (const item of missing) console.log(`  - ${item}`);
        process.exit(2);
    }
    console.log(`PACKAGE-PREFLIGHT-OK: appVersion=${appVersion} electron=${electronVersion} zip=${zip || '(未命中，将回退 @electron/get 联网获取)'}`);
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
    const flatZip = path.join(zipDir, ELECTRON_ZIP_NAME);
    if (path.resolve(zip) !== path.resolve(flatZip)) fs.copyFileSync(zip, flatZip);
    electronZipDir = zipDir;
    console.log(`PACKAGE-INFO: 使用本地 Electron zip：${flatZip}`);
} else {
    console.log('PACKAGE-INFO: 本地两级缓存均未命中 Electron zip，回退 @electron/get 联网获取；失败将非零退出。');
}

/** UTC 时间戳（秒级），用于降级输出目录名。 */
function utcStamp() {
    return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * 探测默认产物目录可删性：可删则清空复用；不可删则返回同 distRoot 下的 UTC 时间戳兄弟目录。
 * 降级时不重复删除、不覆盖被锁旧目录内容，最终路径由调用方打印。
 * @returns {{outParent: string, packageOutRoot: string, finalRoot: string, fallback: boolean}} 输出布局。
 */
function prepareOutputRoot() {
    try {
        fs.rmSync(outRoot, { recursive: true, force: true });
        return { outParent: distRoot, packageOutRoot: outRoot, finalRoot: outRoot, fallback: false };
    } catch (error) {
        const stamp = utcStamp();
        let finalRoot = path.join(distRoot, `ReadNest-win32-x64-${stamp}`);
        let suffix = 2;
        while (fs.existsSync(finalRoot)) {
            finalRoot = path.join(distRoot, `ReadNest-win32-x64-${stamp}-${suffix}`);
            suffix += 1;
        }
        const outParent = path.join(distRoot, `.package-${stamp}-${process.pid}`);
        fs.mkdirSync(outParent, { recursive: true });
        console.warn(`PACKAGE-WARN: 默认产物目录不可删（${error?.code || error?.message || 'unknown'}），改用兄弟目录 ${finalRoot}；旧目录内容保持原样。`);
        return { outParent, packageOutRoot: path.join(outParent, 'ReadNest-win32-x64'), finalRoot, fallback: true };
    }
}

const output = prepareOutputRoot();

/**
 * packager 在部分环境下会以退出码 0 结束却不产出目录（extract-zip 的 fd-slicer
 * 读流在背压后停滞，实测停在首个条目约 1MB 处）。此时回落到本地 Electron 模板 +
 * ASAR 装配，保证 `npm run package` 仍有可运行产物；任何一步失败都抛错，不伪造成功。
 * @param {{finalRoot: string}} layout 输出布局。
 * @returns {Promise<string>} 装配出的应用目录。
 */
async function assembleFromLocalElectron(layout) {
    const template = path.join(desktopRoot, 'node_modules', 'electron', 'dist');
    if (!fs.existsSync(path.join(template, 'electron.exe'))) {
        throw new Error(`本地 Electron 模板缺失：${template}`);
    }
    // 直接写最终兄弟目录：被锁旧目录不参与重命名，避免 Windows 上对含扫描句柄的目录 rename EPERM。
    const dest = layout.finalRoot;
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.cpSync(template, dest, { recursive: true });
    fs.rmSync(path.join(dest, 'resources', 'default_app.asar'), { force: true });
    fs.rmSync(path.join(dest, 'resources', 'default_app'), { recursive: true, force: true });

    const asar = require('@electron/asar');
    const asarPath = path.join(dest, 'resources', 'app.asar');
    await asar.createPackage(stagingRoot, asarPath);

    const targetExe = path.join(dest, 'ReadNest.exe');
    fs.renameSync(path.join(dest, 'electron.exe'), targetExe);

    try {
        const { resedit } = require('@electron/packager/dist/resedit');
        const { headerString } = asar.getRawHeader(asarPath);
        const hash = require('node:crypto').createHash('SHA256').update(headerString).digest('hex');
        await resedit(targetExe, {
            productVersion: appVersion,
            fileVersion: appVersion,
            productName: 'ReadNest',
            win32Metadata: {
                CompanyName: 'ReadNest',
                FileDescription: 'ReadNest',
                InternalName: 'ReadNest',
                OriginalFilename: 'ReadNest.exe',
                ProductName: 'ReadNest',
            },
            asarIntegrity: { 'resources/app.asar': { algorithm: 'SHA256', hash } },
        });
    } catch (error) {
        console.warn(`PACKAGE-WARN: 可执行文件元数据写入失败（${error?.message || error}），包仍可运行。`);
    }
    return dest;
}

const cliPath = path.join(desktopRoot, 'node_modules', '@electron', 'packager', 'bin', 'electron-packager.js');
const cliArgs = [
    cliPath,
    stagingRoot,
    'ReadNest',
    '--platform=win32',
    '--arch=x64',
    `--electron-version=${electronVersion}`,
    `--app-version=${appVersion}`,
    `--out=${output.outParent}`,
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
    if (!zip) {
        console.error(`PACKAGE-FAIL: 本地未命中 ${ELECTRON_ZIP_NAME} 且联网获取失败；请把它放入 dist/desktop/electron-zip 或 %LOCALAPPDATA%/electron/Cache 后重试。`);
    }
    process.exit(result.status || 2);
}
/**
 * 把产物目录收口到最终路径（必要时从降级 temp 父目录重命名），核验关键文件并打印结果。
 * @param {string} packageRoot packager 或本地装配产出的应用目录。
 * @returns {void}
 */
function finalizePackage(packageRoot) {
    let finalRoot = packageRoot;
    if (packageRoot !== output.finalRoot) {
        try {
            fs.renameSync(packageRoot, output.finalRoot);
            finalRoot = output.finalRoot;
            fs.rmSync(output.outParent, { recursive: true, force: true });
        } catch (error) {
            console.warn(`PACKAGE-WARN: 无法把产物重命名为 ${output.finalRoot}（${error?.code || error?.message || 'unknown'}），产物保留在 ${packageRoot}`);
            finalRoot = packageRoot;
        }
    }
    const exePath = path.join(finalRoot, 'ReadNest.exe');
    const asarPath = path.join(finalRoot, 'resources', 'app.asar');
    const exeExists = fs.existsSync(exePath);
    const asarExists = fs.existsSync(asarPath);
    if (!exeExists || !asarExists) {
        console.error(`PACKAGE-FAIL: 产物缺少关键文件（ReadNest.exe=${exeExists} app.asar=${asarExists}）：${finalRoot}`);
        process.exit(2);
    }
    console.log(`PACKAGE-OK: ${finalRoot}`);
    console.log(`PACKAGE-FINAL-PATH: ${finalRoot}`);
    console.log(`  ReadNest.exe 存在=${exeExists}  app.asar 存在=${asarExists}`);
    process.exit(0);
}

if (fs.existsSync(output.packageOutRoot)) {
    finalizePackage(output.packageOutRoot);
} else {
    console.warn('PACKAGE-WARN: packager 退出码 0 但零产出；改用本地 Electron 模板装配（extract-zip/fd-slicer 读流在该环境停滞）。');
    assembleFromLocalElectron(output)
        .then((assembledRoot) => finalizePackage(assembledRoot))
        .catch((error) => {
            console.error(`PACKAGE-FAIL: 本地模板装配失败：${error?.message || error}`);
            process.exit(2);
        });
}
