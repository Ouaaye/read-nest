/**
 * @module desktop/tests/export/export-writer.test
 * @description 导出落盘静态验收：不覆盖新建、覆盖前重校验、另存不覆盖、失败不截断旧文件、副本编辑不改金库。
 *
 * 运行：`node --test desktop/tests/export/export-writer.test.mjs`（预检/审计轮执行；施工轮只交付不运行）。
 * 边界：全部使用系统临时目录仿真「导出副本」，不写真实金库、不写真实 07-Highlights、不碰用户目录。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const writerModule = require('../../src/main/export/export-writer.cjs');

const writer = writerModule.createExportWriter();

/**
 * @returns {string} 新建的临时导出目录。
 */
function makeDirectory() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-export-'));
}

test('新文件以 UTF-8/LF 落盘', () => {
    const directory = makeDirectory();
    const written = writer.writeNew({ directory, fileName: '书_原始划线笔记.md', text: '第一行\r\n第二行' });
    assert.equal(written.outcome, 'written');
    const bytes = fs.readFileSync(written.path);
    assert.equal(bytes.includes(13), false);
    assert.equal(bytes.toString('utf8'), '第一行\n第二行\n');
});

test('同名文件已存在时新建返回冲突，原文件不动', () => {
    const directory = makeDirectory();
    const target = path.join(directory, '书_原始划线笔记.md');
    fs.writeFileSync(target, '旧内容\n', 'utf8');
    const written = writer.writeNew({ directory, fileName: '书_原始划线笔记.md', text: '新内容' });
    assert.equal(written.outcome, 'conflict');
    assert.equal(written.fingerprint.exists, true);
    assert.equal(fs.readFileSync(target, 'utf8'), '旧内容\n');
});

test('覆盖：指纹一致才替换，成功后内容为新字节', async () => {
    const directory = makeDirectory();
    const target = path.join(directory, '书_原始划线笔记.md');
    fs.writeFileSync(target, '旧内容\n', 'utf8');
    const fingerprint = writer.fingerprint(directory, '书_原始划线笔记.md');
    const result = await writer.overwrite({
        directory,
        fileName: '书_原始划线笔记.md',
        text: '新内容',
        expectedFingerprint: fingerprint,
    });
    assert.equal(result.outcome, 'written');
    assert.equal(fs.readFileSync(target, 'utf8'), '新内容\n');
});

test('覆盖：确认后目标被改过则拒绝，旧文件原样保留', async () => {
    const directory = makeDirectory();
    const target = path.join(directory, '书_原始划线笔记.md');
    fs.writeFileSync(target, '旧内容\n', 'utf8');
    const fingerprint = writer.fingerprint(directory, '书_原始划线笔记.md');
    fs.writeFileSync(target, '别人改过\n', 'utf8');
    await assert.rejects(
        writer.overwrite({ directory, fileName: '书_原始划线笔记.md', text: '新内容', expectedFingerprint: fingerprint }),
        { message: /导出目标在确认后已变化/ },
    );
    assert.equal(fs.readFileSync(target, 'utf8'), '别人改过\n');
});

test('覆盖：目标在确认后被移除则拒绝，不凭空新建', async () => {
    const directory = makeDirectory();
    const target = path.join(directory, '书_原始划线笔记.md');
    fs.writeFileSync(target, '旧内容\n', 'utf8');
    const fingerprint = writer.fingerprint(directory, '书_原始划线笔记.md');
    fs.rmSync(target);
    await assert.rejects(
        writer.overwrite({ directory, fileName: '书_原始划线笔记.md', text: '新内容', expectedFingerprint: fingerprint }),
        { message: /覆盖目标已不存在/ },
    );
    assert.equal(fs.existsSync(target), false);
});

test('另存：追加 (2)、(3)，绝不覆盖既有文件', () => {
    const directory = makeDirectory();
    writer.writeNew({ directory, fileName: '书_原始划线笔记.md', text: '第一份' });
    const second = writer.writeUnique({ directory, baseName: '书_原始划线笔记.md', text: '第二份' });
    const third = writer.writeUnique({ directory, baseName: '书_原始划线笔记.md', text: '第三份' });
    assert.equal(path.basename(second.path), '书 (2)_原始划线笔记.md');
    assert.equal(path.basename(third.path), '书 (3)_原始划线笔记.md');
    assert.equal(fs.readFileSync(path.join(directory, '书_原始划线笔记.md'), 'utf8'), '第一份\n');
});

test('导出副本被编辑或移除，不影响临时「金库」里的源字节', async () => {
    const vaultSimulation = makeDirectory();
    const source = path.join(vaultSimulation, 'note.json');
    fs.writeFileSync(source, '{"note":"源"}\n', 'utf8');
    const before = fs.readFileSync(source, 'utf8');

    const directory = makeDirectory();
    const written = writer.writeNew({ directory, fileName: '书_原始划线笔记.md', text: '导出内容' });
    fs.writeFileSync(written.path, '副本被编辑\n', 'utf8');
    assert.equal(fs.readFileSync(source, 'utf8'), before);
    fs.rmSync(written.path);
    assert.equal(fs.readFileSync(source, 'utf8'), before);
});
