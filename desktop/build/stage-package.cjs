/**
 * @module desktop/build/stage-package
 * @description 把桌面应用所需的运行文件按白名单装配到 `dist/desktop/staging/`：
 * 应用源码（`desktop/src`、`desktop/package.json`）、网页树只读面（`js/`、`css/`）、
 * 本地运行资源（`desktop/vendor`）与离线 CSS（`dist/desktop/generated/tailwind.css`）。
 *
 * 输入：仓库根默认取本文件上级两级；可由 `--repo` 覆盖。
 * 输出：装配根绝对路径与逐项文件数/字节数；必需前置缺失时打印 `STAGE-PACKAGE-NOT-RUN` 并退出码 2。
 * staging 根另生成装配 manifest（`name`/`productName`/`version`/`main`），供 `@electron/packager`
 * 从根位置识别应用；`main` 固定重写为 `desktop/src/main/main.cjs`，开发字段不进入产物。
 * 副作用：`dist/desktop/staging/` 下整目录重建（先删后建，只在本目录内）。
 * 边界：不复制 `desktop/tests`、`node_modules`、`handoff/`、`docs/`、`scripts/`、真实书库与金库；
 * 不修改任何源目录，只读取。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const argv = process.argv.slice(2);
const repoArg = argv.indexOf('--repo');
const repoRoot = repoArg >= 0 && argv[repoArg + 1]
    ? path.resolve(argv[repoArg + 1])
    : path.resolve(__dirname, '..', '..');

const desktopRoot = path.join(repoRoot, 'desktop');
const distRoot = path.join(repoRoot, 'dist', 'desktop');
const stagingRoot = path.join(distRoot, 'staging');

/** 白名单条目：`source` 相对仓库根，`target` 相对 staging 根；`required` 决定缺失是否阻断。 */
const ENTRIES = [
    { source: 'desktop/src', target: 'desktop/src', kind: 'dir', required: true, note: 'Main / Preload / Renderer' },
    { source: 'desktop/package.json', target: 'desktop/package.json', kind: 'file', required: true, note: '应用清单（main 指向 src/main/main.cjs）' },
    { source: 'js', target: 'js', kind: 'dir', required: true, note: '网页树业务模块（app:// 只读映射）' },
    { source: 'css', target: 'css', kind: 'dir', required: true, note: '主题样式（app:// 只读映射）' },
    { source: 'desktop/vendor', target: 'desktop/vendor', kind: 'dir', required: true, note: '本地运行资源目录（Vue/JSZip/pdf.js/foliate）' },
    { source: 'dist/desktop/generated/tailwind.css', target: 'desktop/src/renderer/generated/tailwind.css', kind: 'file', required: true, note: 'Tailwind 离线产物（先跑 build-css）' },
];

/** 统计目录内文件数与字节数；软链接按链接本身计，不递归进去。 */
function measure(target) {
    const stat = fs.lstatSync(target);
    if (stat.isFile()) return { files: 1, bytes: stat.size };
    let files = 0;
    let bytes = 0;
    const stack = [target];
    while (stack.length > 0) {
        const current = stack.pop();
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isSymbolicLink()) {
                files += 1;
                continue;
            }
            if (entry.isDirectory()) stack.push(full);
            else if (entry.isFile()) {
                files += 1;
                bytes += fs.statSync(full).size;
            }
        }
    }
    return { files, bytes };
}

const missing = [];
for (const entry of ENTRIES) {
    if (entry.required && !fs.existsSync(path.join(repoRoot, entry.source))) {
        missing.push(`${entry.source}（${entry.note}）`);
    }
}
if (missing.length > 0) {
    console.log('STAGE-PACKAGE-NOT-RUN: 以下必需前置缺失');
    for (const item of missing) console.log(`  - ${item}`);
    process.exit(2);
}

fs.rmSync(stagingRoot, { recursive: true, force: true });
fs.mkdirSync(stagingRoot, { recursive: true });

const report = [];
for (const entry of ENTRIES) {
    const sourceAbs = path.join(repoRoot, entry.source);
    const targetAbs = path.join(stagingRoot, entry.target);
    fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
    if (entry.kind === 'dir') fs.cpSync(sourceAbs, targetAbs, { recursive: true });
    else fs.copyFileSync(sourceAbs, targetAbs);
    const size = measure(targetAbs);
    report.push({ entry: entry.target, files: size.files, bytes: size.bytes });
}

/**
 * 读取 `desktop/package.json` 并生成 staging 根装配 manifest。
 * 只保留运行时清单必需字段，丢弃 `scripts`、`devDependencies` 等开发字段。
 * @returns {Object} 装配 manifest。
 */
function buildStagingManifest() {
    const packageFile = path.join(desktopRoot, 'package.json');
    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
    } catch (error) {
        console.log(`STAGE-PACKAGE-FAIL: 无法读取 ${packageFile}：${error?.message || error}`);
        process.exit(2);
    }
    if (!pkg || typeof pkg.name !== 'string' || !pkg.name || typeof pkg.version !== 'string' || !pkg.version) {
        console.log(`STAGE-PACKAGE-FAIL: ${packageFile} 缺少有效的 name/version`);
        process.exit(2);
    }
    return {
        name: pkg.name,
        productName: typeof pkg.productName === 'string' && pkg.productName ? pkg.productName : 'ReadNest',
        version: pkg.version,
        main: 'desktop/src/main/main.cjs',
    };
}

const stagingManifest = buildStagingManifest();
const stagingManifestPath = path.join(stagingRoot, 'package.json');
fs.writeFileSync(stagingManifestPath, `${JSON.stringify(stagingManifest, null, 2)}\n`, 'utf8');
const manifestSize = measure(stagingManifestPath);
report.push({ entry: 'package.json', files: manifestSize.files, bytes: manifestSize.bytes });

const total = report.reduce((acc, row) => ({ files: acc.files + row.files, bytes: acc.bytes + row.bytes }), { files: 0, bytes: 0 });
for (const row of report) {
    console.log(`COPIED  ${String(row.files).padStart(4)} 文件 ${String(row.bytes).padStart(10)} 字节  ${row.entry}`);
}
console.log(`STAGE-PACKAGE-OK: ${stagingRoot}`);
console.log(`STAGE-PACKAGE-TOTAL: ${total.files} 文件 ${total.bytes} 字节`);
process.exit(0);
