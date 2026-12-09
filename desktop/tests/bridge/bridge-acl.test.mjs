/**
 * @module desktop/tests/bridge/bridge-acl
 * @description 信箱目录私有 ACL 校验契约测试：私有通过、公开可写拒绝、不可验证 fail-closed、链接与非常规目录拒绝。
 *
 * 运行：`node --test desktop/tests/bridge/bridge-acl.test.mjs`
 * 边界：ACL 文本全部为注入 fixture，不调用真实 icacls、不触碰 `%LOCALAPPDATA%/ReadNest/bridge-v1` 正式位；
 * 真实 ACL 读取属真机轮，本件不冒充已验证。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const acl = require('../../src/main/bridge/bridge-acl.cjs');

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TEMP_BASE = path.join(REPO_ROOT, '.rn-qa', 'bridge-tmp');

/**
 * @returns {string} `.rn-qa/bridge-tmp/` 下的新临时目录。
 */
function makeDirectory() {
    fs.mkdirSync(TEMP_BASE, { recursive: true });
    return fs.mkdtempSync(path.join(TEMP_BASE, 'acl-'));
}

/**
 * @param {string} root 目录绝对路径，用于构造带路径前缀的首行。
 * @returns {string} 私有 ACL 文本。
 */
function privateAclText(root) {
    return [
        `${root} BUILTIN\\Administrators:(OI)(CI)(F)`,
        'NT AUTHORITY\\SYSTEM:(OI)(CI)(F)',
        'DESKTOP\\chen:(OI)(CI)(F)',
        'Successfully processed 1 files; Failed processing 0 files',
    ].join('\r\n');
}

/**
 * @param {string} root 目录绝对路径。
 * @param {string} principal 追加的公开主体。
 * @returns {string} 含公开可写条目的 ACL 文本。
 */
function publicAclText(root, principal) {
    return [
        `${root} BUILTIN\\Administrators:(OI)(CI)(F)`,
        `${principal}:(OI)(CI)(M)`,
        'DESKTOP\\chen:(OI)(CI)(F)',
    ].join('\r\n');
}

test('当前用户独占写权限的 ACL 通过', () => {
    const root = makeDirectory();
    const checked = acl.verifyPrivateAcl({
        root,
        readAcl: (dir) => privateAclText(dir),
        currentUser: 'chen',
    });
    assert.equal(checked.ok, true);
    assert.equal(checked.detail.entries, 3);
});

test('首行带目录前缀时能剥掉前缀，不把路径当成主体', () => {
    const root = makeDirectory();
    const checked = acl.verifyPrivateAcl({
        root,
        readAcl: () => privateAclText(root),
        currentUser: 'chen',
    });
    assert.equal(checked.ok, true);
});

test('Everyone / Users / Guests / Authenticated Users 可写一律拒绝', () => {
    const root = makeDirectory();
    const principals = [
        'Everyone',
        'BUILTIN\\Users',
        'NT AUTHORITY\\Authenticated Users',
        'BUILTIN\\Guests',
        'S-1-1-0',
        'S-1-5-11',
        'S-1-5-32-545',
        'S-1-5-32-546',
    ];
    for (const principal of principals) {
        const checked = acl.verifyPrivateAcl({
            root,
            readAcl: (dir) => publicAclText(dir, principal),
            currentUser: 'chen',
        });
        assert.equal(checked.ok, false, `未拒绝：${principal}`);
        assert.equal(checked.code, 'bridge-acl-rejected');
    }
});

test('公开主体只有只读权限时不拒绝（只读不构成信箱可写面）', () => {
    const root = makeDirectory();
    const checked = acl.verifyPrivateAcl({
        root,
        readAcl: (dir) => [
            `${dir} BUILTIN\\Users:(OI)(CI)(RX)`,
            'DESKTOP\\chen:(OI)(CI)(F)',
        ].join('\r\n'),
        currentUser: 'chen',
    });
    assert.equal(checked.ok, true);
});

test('当前用户没有写权限时拒绝', () => {
    const root = makeDirectory();
    const checked = acl.verifyPrivateAcl({
        root,
        readAcl: (dir) => [
            `${dir} BUILTIN\\Administrators:(OI)(CI)(F)`,
            'DESKTOP\\someone-else:(OI)(CI)(F)',
            'DESKTOP\\chen:(OI)(CI)(RX)',
        ].join('\r\n'),
        currentUser: 'chen',
    });
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-acl-rejected');
});

test('读不到 ACL 时 fail-closed，不退化成「先建后看」', () => {
    const root = makeDirectory();
    const checked = acl.verifyPrivateAcl({
        root,
        readAcl: () => { throw new Error('icacls 不可用'); },
        currentUser: 'chen',
    });
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-acl-unverifiable');
});

test('ACL 文本解析不出任何条目时按不可验证拒绝', () => {
    const root = makeDirectory();
    for (const text of ['', '拒绝访问。', 'Successfully processed 0 files; Failed processing 1 files']) {
        const checked = acl.verifyPrivateAcl({ root, readAcl: () => text, currentUser: 'chen' });
        assert.equal(checked.ok, false, `未拒绝：${JSON.stringify(text)}`);
        assert.equal(checked.code, 'bridge-acl-unverifiable');
    }
});

test('目录不存在或不是目录时按布局拒绝', () => {
    const root = makeDirectory();
    const missing = path.join(root, 'not-there');
    const absent = acl.verifyPrivateAcl({ root: missing, readAcl: () => '', currentUser: 'chen' });
    assert.equal(absent.ok, false);
    assert.equal(absent.code, 'bridge-mailbox-layout-rejected');

    const file = path.join(root, 'plain.txt');
    fs.writeFileSync(file, 'x', 'utf8');
    const notDirectory = acl.verifyPrivateAcl({ root: file, readAcl: () => '', currentUser: 'chen' });
    assert.equal(notDirectory.ok, false);
    assert.equal(notDirectory.code, 'bridge-mailbox-layout-rejected');
});

test('目录是链接或重解析点时拒绝', (t) => {
    const root = makeDirectory();
    const target = path.join(root, 'real');
    fs.mkdirSync(target);
    const link = path.join(root, 'link');
    try {
        fs.symlinkSync(target, link, 'junction');
    } catch (error) {
        t.diagnostic(`当前环境无法创建目录链接（${error?.code || error?.message || 'unknown'}），本条跳过。`);
        t.skip('无法创建目录链接');
        return;
    }
    const checked = acl.verifyPrivateAcl({
        root: link,
        readAcl: (dir) => privateAclText(dir),
        currentUser: 'chen',
    });
    assert.equal(checked.ok, false);
    assert.equal(checked.code, 'bridge-mailbox-layout-rejected');
});
