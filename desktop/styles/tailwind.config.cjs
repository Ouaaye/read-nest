/**
 * 桌面侧 Tailwind 配置：离线生成 CSS，替换 index.html:11 的 Tailwind CDN 运行时。
 *
 * 输入：content 扫描的源文件（桌面入口 + 网页树 js/ + 主题样式）。
 * 输出：由 `scripts/build-css.ps1` 生成 `src/renderer/generated/tailwind.css`（本轮未生成，NOT-RUN）。
 * 副作用：无（纯配置）。
 * 边界：不改 Tailwind 默认 theme 与插件，保持与 CDN 默认配置一致；
 * 动态类清单与审计结论见 desktop/README.md「动态类覆盖」节，safelist 因此为空。
 */

'use strict';

const path = require('node:path');

const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..');

module.exports = {
    content: [
        path.join(desktopRoot, 'src/renderer/**/*.html'),
        path.join(desktopRoot, 'src/renderer/**/*.mjs'),
        path.join(repoRoot, 'js/**/*.js'),
        path.join(repoRoot, 'css/**/*.css'),
        `!${path.join(repoRoot, 'js/testing/**')}`,
    ],
    // 审计结论：js/ 内没有任何 Tailwind 工具类被动态拼接（见 README 证据表），
    // 因此不需要 safelist；若后续引入动态拼接，必须同步在此登记。
    safelist: [],
};
