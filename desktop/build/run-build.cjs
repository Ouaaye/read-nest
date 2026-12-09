/**
 * @module desktop/build/run-build
 * @description 串联三步构建：依赖核验 → Tailwind 离线 CSS → 静态装配。每步也可单独执行，
 * 本脚本只做编排，不改变各步自身的判定与退出码。
 *
 * 输入：`--repo <根>`；缺省为本文件的上级两级（仓库根）。
 * 输出：逐步结论行；阻断步骤立即停止并透传退出码。
 * 副作用：仅调用被编排脚本各自的写盘面（`dist/desktop/generated/tailwind.css`、`dist/desktop/staging/`）。
 * 边界：锁定面不一致（verify 退出码 2）或未安装（4）立即停止；实装残缺（3）只告警继续，
 * 因为构建面不读 `pdfjs-dist/package.json`，实装补齐归安装轮与预检。
 */

'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const argv = process.argv.slice(2);
const repoArg = argv.indexOf('--repo');
const repoRoot = repoArg >= 0 && argv[repoArg + 1]
    ? path.resolve(argv[repoArg + 1])
    : path.resolve(__dirname, '..', '..');
const desktopRoot = path.join(repoRoot, 'desktop');

const steps = [
    { label: 'verify:deps', script: path.join(__dirname, 'verify-deps.cjs'), args: [desktopRoot], allowed: [0, 3] },
    { label: 'build:css', script: path.join(__dirname, 'build-css.cjs'), args: ['--repo', repoRoot], allowed: [0] },
    { label: 'stage:package', script: path.join(__dirname, 'stage-package.cjs'), args: ['--repo', repoRoot], allowed: [0] },
];

for (const step of steps) {
    console.log(`\n=== ${step.label} ===`);
    const result = spawnSync(process.execPath, [step.script, ...step.args], { cwd: repoRoot, stdio: 'inherit' });
    if (result.error) {
        console.error(`BUILD-FAIL: ${step.label} 启动失败：${result.error.message}`);
        process.exit(2);
    }
    const status = result.status === null ? 1 : result.status;
    if (!step.allowed.includes(status)) {
        console.error(`BUILD-FAIL: ${step.label} 退出码 ${status}`);
        process.exit(status || 2);
    }
    if (status !== 0) console.log(`BUILD-WARN: ${step.label} 退出码 ${status}（可接受，继续下一步）`);
}

console.log('\nBUILD-OK: verify:deps / build:css / stage:package 三步完成');
console.log('（出包不在本脚本内：vendor 运行资源落位后单独执行 npm run package）');
process.exit(0);