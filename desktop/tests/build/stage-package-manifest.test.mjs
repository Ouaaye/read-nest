/**
 * @module desktop/tests/build/stage-package-manifest
 * @description staging 根装配 manifest 契约：name/productName/version 取 `desktop/package.json`，
 * `main` 重写为 `desktop/src/main/main.cjs`，开发字段不入产物，重复 stage 幂等覆盖。
 *
 * 运行：`node --test desktop/tests/build/stage-package-manifest.test.mjs`
 * 边界：在 `.rn-qa/stage-manifest-tmp/` 下合成最小仓库树，只写临时目录，不碰真实 `dist/`。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SCRIPT = path.join(REPO_ROOT, 'desktop', 'build', 'stage-package.cjs');
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'stage-manifest-tmp');

/**
 * @param {Object} options
 * @param {string} [options.productName] 清单里的 productName；省略时验证回退值。
 * @returns {string} 合成仓库根目录。
 */
function makeRepo({ productName } = {}) {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    const repo = fs.mkdtempSync(path.join(TEMP_BASE, 'repo-'));
    const packageJson = {
        name: 'readnest-desktop',
        version: '9.9.9',
        private: true,
        main: 'src/main/main.cjs',
        scripts: { start: 'electron .', package: 'node build/package-desktop.cjs' },
        devDependencies: { electron: '33.2.0', '@electron/packager': '18.3.5' },
    };
    if (productName) packageJson.productName = productName;

    fs.mkdirSync(path.join(repo, 'desktop', 'src', 'main'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'desktop', 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(repo, 'desktop', 'src', 'main', 'main.cjs'), '', 'utf8');
    fs.mkdirSync(path.join(repo, 'desktop', 'vendor'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'js'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'css'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'dist', 'desktop', 'generated'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'dist', 'desktop', 'generated', 'tailwind.css'), 'x\n', 'utf8');
    return repo;
}

/**
 * @param {string} repo 合成仓库根。
 * @returns {{status: number, stdout: string, stderr: string}} 运行结果。
 */
function stage(repo) {
    const result = spawnSync(process.execPath, [SCRIPT, '--repo', repo], { encoding: 'utf8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * @param {string} repo 合成仓库根。
 * @returns {{text: string, parsed: Object}} staging 根 manifest。
 */
function readStagingManifest(repo) {
    const text = fs.readFileSync(path.join(repo, 'dist', 'desktop', 'staging', 'package.json'), 'utf8');
    return { text, parsed: JSON.parse(text) };
}

test('staging 根 manifest 取应用清单字段，main 重写且不含开发字段', () => {
    const repo = makeRepo({ productName: 'ReadNestTest' });
    const result = stage(repo);

    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /STAGE-PACKAGE-OK/);
    const { parsed } = readStagingManifest(repo);
    assert.deepEqual(parsed, {
        name: 'readnest-desktop',
        productName: 'ReadNestTest',
        version: '9.9.9',
        main: 'desktop/src/main/main.cjs',
    });
    assert.equal('scripts' in parsed, false);
    assert.equal('devDependencies' in parsed, false);
});

test('清单缺 productName 时回退 ReadNest', () => {
    const repo = makeRepo();
    assert.equal(stage(repo).status, 0);
    assert.equal(readStagingManifest(repo).parsed.productName, 'ReadNest');
});

test('重复 stage 幂等覆盖，源清单版本变化后产物同步更新', () => {
    const repo = makeRepo();
    assert.equal(stage(repo).status, 0);
    const first = readStagingManifest(repo);
    assert.equal(stage(repo).status, 0);
    const second = readStagingManifest(repo);
    assert.equal(second.text, first.text);

    const sourceFile = path.join(repo, 'desktop', 'package.json');
    const source = JSON.parse(fs.readFileSync(sourceFile, 'utf8'));
    source.version = '9.9.10';
    fs.writeFileSync(sourceFile, `${JSON.stringify(source, null, 2)}\n`, 'utf8');

    assert.equal(stage(repo).status, 0);
    const third = readStagingManifest(repo);
    assert.equal(third.parsed.version, '9.9.10');
    assert.equal(third.parsed.main, 'desktop/src/main/main.cjs');
    assert.equal(Object.keys(third.parsed).sort().join(','), 'main,name,productName,version');
});
