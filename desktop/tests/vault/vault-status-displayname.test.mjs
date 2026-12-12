/** 临时目录真实绑定，状态只含末级名。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import storeModule from '../../src/main/vault/vault-store.cjs';

test('绑定和关闭时的目录名与路径隔离', context => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'readnest-display-'));
    const root = path.join(temp, '阅读 金库');
    const appDataRoot = path.join(temp, 'app');
    const store = storeModule.createVaultStore({ inspectCandidate: candidate => ({ ok: true, state: 'empty', root: candidate }) });
    context.after(() => {
        store.close();
        fs.rmSync(temp, { recursive: true, force: true });
    });
    fs.mkdirSync(root);
    fs.mkdirSync(appDataRoot);
    assert.equal(store.bind({ root, appDataRoot }).ok, true);
    const status = store.status();
    assert.equal(status.displayName, path.basename(root));
    assert.doesNotMatch(JSON.stringify(status), /[a-z]:[\\/]|readnest-display-/iu);
    store.close();
    assert.equal(store.status().displayName, '');
});
