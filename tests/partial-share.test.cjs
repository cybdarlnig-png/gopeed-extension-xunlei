const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(require.resolve('../index.js'), 'utf8');

function share({ authorized = false, direct = true, denied, onlyDirect = false } = {}) {
  const warnings = [];
  const files = [];
  if (direct) files.push({ id: 'a', name: 'readme.txt' });
  if (!onlyDirect) files.push({ id: 'b', name: 'archive.zip' });
  const app = {
    gopeed: {
      events: { onResolve() {}, onStart() {}, onDone() {} },
      logger: { warn: message => warnings.push(message) },
    },
  };
  vm.createContext(app);
  vm.runInContext(source, app);
  app.getAuthorization = () => authorized ? 'test' : '';
  app.getCookie = () => '';
  app.getShare = async () => ({ files });
  app.getFileInfo = async (_state, _share, file) =>
    file.id === 'a' ? { url: 'https://example.invalid/a', size: 43 } : {};
  const restore = app.resolveRestoredFiles;
  let restores = 0;
  app.resolveRestoredFiles = async state => {
    restores++;
    if (denied) throw denied;
    state.fileItems.find(entry => entry.item.id === 'b').info = { url: 'https://example.invalid/b' };
  };
  return {
    app, restore,
    resolve: () => app.resolveFiles({}, '', '', 'test', {}),
    warnings,
    restores: () => restores,
  };
}

for (const status of [null, 401, 403]) {
  test('keeps direct files when restore authorization is missing or rejected (' + status + ')', async () => {
    const app = share({ authorized: !!status, denied: { requiresAuthorization: true, status } });
    const state = await app.resolve();
    assert.equal(state.files.length, 1);
    assert.equal(state.files[0].name, 'readme.txt');
    assert.equal(state.files[0].size, 43);
    assert.equal(state.files[0].req.url, 'https://example.invalid/a');
    assert.equal(state.cleanupIds.length, 0);
    assert.equal(app.restores(), status ? 1 : 0);
    assert.match(app.warnings[0], /跳过 1 个/);
  });
}

test('preserves the original error if nothing is directly downloadable', async () => {
  await assert.rejects(share({ direct: false }).resolve(), /OAuth/);
  const denied = { requiresAuthorization: true, status: 401 };
  await assert.rejects(share({ direct: false, authorized: true, denied }).resolve(), err => err === denied);
});

test('does not mask unrelated errors or a failure after restore', async () => {
  for (const denied of [{ status: 403 }, { requiresAuthorization: true, status: 500 }, new Error('mapping')]) {
    await assert.rejects(share({ authorized: true, denied }).resolve(), err => err === denied);
  }
});

test('successful restore includes all files and direct-only shares need no restore', async () => {
  const mixed = share({ authorized: true });
  assert.equal((await mixed.resolve()).files.length, 2);
  assert.equal(mixed.restores(), 1);
  const direct = share({ onlyDirect: true });
  assert.equal((await direct.resolve()).files.length, 1);
  assert.equal(direct.restores(), 0);
  assert.equal(mixed.warnings.length + direct.warnings.length, 0);
});

test('recognizes only authorization failures on the restore request', async () => {
  for (const [status, code, partial, message] of [
    [200, 16, true], [200, '16', true], [401, 16, true, 'OAuth 令牌已过期'], [403, 1, false, '验证码已过期'],
    [403, 9, false], [403, '9', false], [500, 16, false], [429, 16, false],
  ]) {
    const { app, restore, resolve, warnings } = share({ authorized: true });
    // Use the real requestJson and restore error handling with an offline response.
    app.resolveRestoredFiles = restore;
    app.fetch = async url => {
      assert.match(url, /\/share\/restore$/);
      return { status, text: async () => JSON.stringify({ error_code: code, error_description: message }) };
    };
    if (partial) {
      assert.equal((await resolve()).files.length, 1);
      assert.equal(warnings.length, 1);
    } else {
      await assert.rejects(resolve(), error => error.status === status && error.code === code);
      assert.equal(warnings.length, 0);
    }
  }
});
