/**
 * @module desktop/build/build-css
 * @description 用锁定版 Tailwind CLI（`desktop/node_modules/tailwindcss/lib/cli.js`）离线生成 CSS。
 * 只调用本地件，不联网、不 npx。产物落在 `dist/desktop/generated/`，不写源码树。
 *
 * 输入：`desktop/styles/tailwind.config.cjs`（content 扫描面）与 `desktop/styles/tailwind.entry.css`；
 *       `--out <file>` 可改产物路径，`--minify` 压缩。
 * 输出：产物路径与字节数；缺失依赖时打印 `BUILD-CSS-NOT-RUN` 并以退出码 2 结束。
 * 副作用：创建产物目录并写一个 CSS 文件；这是本脚本唯一的写盘面。
 * 边界：不修改 `styles/`、`js/`、`css/`、`desktop/src/`；不读环境里的全局 tailwind。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const argv = process.argv.slice(2);
const repoRootArg = argv.indexOf('--repo');
const repoRoot = repoRootArg >= 0 && argv[repoRootArg + 1]
    ? path.resolve(argv[repoRootArg + 1])
    : path.resolve(__dirname, '..', '..');
const outArg = argv.indexOf('--out');
const minify = argv.includes('--minify');

const desktopRoot = path.join(repoRoot, 'desktop');
const outDir = path.join(repoRoot, 'dist', 'desktop', 'generated');
const outputPath = outArg >= 0 && argv[outArg + 1]
    ? path.resolve(repoRoot, argv[outArg + 1])
    : path.join(outDir, 'tailwind.css');

const cliPath = path.join(desktopRoot, 'node_modules', 'tailwindcss', 'lib', 'cli.js');
const configPath = path.join(desktopRoot, 'styles', 'tailwind.config.cjs');
const inputPath = path.join(desktopRoot, 'styles', 'tailwind.entry.css');

/** 前置检查：本地 CLI 与两份样式输入必须都在盘上。 */
const missing = [];
if (!fs.existsSync(cliPath)) missing.push(`本地 Tailwind CLI：${cliPath}`);
if (!fs.existsSync(configPath)) missing.push(`Tailwind 配置：${configPath}`);
if (!fs.existsSync(inputPath)) missing.push(`Tailwind 入口：${inputPath}`);
if (missing.length > 0) {
    console.log('BUILD-CSS-NOT-RUN: 以下前置缺失');
    for (const item of missing) console.log(`  - ${item}`);
    console.log('（需安装轮先执行 npm ci；本脚本不联网、不回退到 npx）');
    process.exit(2);
}

fs.mkdirSync(path.dirname(outputPath), { recursive: true });

const cliArgs = [cliPath, '--config', configPath, '--input', inputPath, '--output', outputPath];
if (minify) cliArgs.push('--minify');

const result = spawnSync(process.execPath, cliArgs, { cwd: desktopRoot, stdio: 'inherit' });
if (result.error) {
    console.error(`BUILD-CSS-FAIL: 启动 Tailwind CLI 出错：${result.error.message}`);
    process.exit(2);
}
if (result.status !== 0) {
    console.error(`BUILD-CSS-FAIL: Tailwind CLI 退出码 ${result.status}`);
    process.exit(result.status || 2);
}

const bytes = fs.statSync(outputPath).size;
if (bytes === 0) {
    console.error(`BUILD-CSS-FAIL: 产物为空：${outputPath}`);
    process.exit(2);
}
console.log(`BUILD-CSS-OK: ${outputPath}（${bytes} 字节${minify ? '，minify' : ''}）`);
process.exit(0);