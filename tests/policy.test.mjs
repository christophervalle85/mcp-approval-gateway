import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, linkSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync, unlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluatePolicy, readWorkspaceFile } from '../src/policy.mjs';
import { createDemoAdapters } from '../src/tools.mjs';

function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-policy-'));
  const workspace = join(root, 'workspace'); mkdirSync(workspace);
  writeFileSync(join(workspace, 'safe.txt'), 'hello');
  writeFileSync(join(root, 'secret.txt'), 'private');
  try { fn(workspace, root); } finally { rmSync(root, { recursive: true, force: true }); }
}
const check = (tool, args, root) => evaluatePolicy(tool, args, root);

test('ordinary in-workspace file read is allowed', () => fixture(workspace => {
  assert.equal(check('file.read', { path: 'safe.txt' }, workspace).decision, 'allow');
}));
test('traversal and absolute paths fail closed', () => fixture((workspace, root) => {
  for (const path of ['../secret.txt', '/etc/passwd', './safe.txt', 'nested/../../secret.txt', 'C:\\temp\\key']) {
    assert.equal(check('file.read', { path }, workspace).decision, 'block');
  }
}));
test('sensitive file names are blocked', () => fixture(workspace => {
  for (const path of ['.env', 'config/.env.local', '.ssh/id_rsa', 'secrets/private.pem']) {
    assert.equal(check('file.read', { path }, workspace).ruleId, 'DENY_SENSITIVE_FILE');
  }
}));
test('symlink out of the workspace is blocked', () => fixture((workspace, root) => {
  symlinkSync(join(root, 'secret.txt'), join(workspace, 'shortcut.txt'));
  assert.equal(check('file.read', { path: 'shortcut.txt' }, workspace).decision, 'block');
}));
test('only allowlisted HTTPS GET mock destination is allowed', () => fixture(workspace => {
  assert.equal(check('network.fetch', { method: 'GET', url: 'https://docs.example.test/page' }, workspace).decision, 'allow');
  for (const args of [
    { method: 'POST', url: 'https://docs.example.test/page' },
    { method: 'GET', url: 'https://evil.test' },
    { method: 'GET', url: 'http://docs.example.test' },
    { method: 'GET', url: 'https://docs.example.test.evil.test' },
    { method: 'GET', url: 'https://admin:pass@docs.example.test' },
    { method: 'GET', url: 'https://127.0.0.1' }
  ]) assert.equal(check('network.fetch', args, workspace).decision, 'block');
}));
test('shell and unregistered tools are blocked', () => fixture(workspace => {
  assert.equal(check('shell.exec', { command: 'echo hello' }, workspace).ruleId, 'DENY_SHELL');
  assert.equal(check('unregistered.tool', { path: 'safe.txt' }, workspace).ruleId, 'DENY_UNKNOWN_TOOL');
  assert.equal(check('file.read', null, workspace).decision, 'block');
}));

test('hidden, key and credential names are blocked at any depth', () => fixture(workspace => {
  for (const path of [
    '.ENV', '.envrc', '.npmrc', '.netrc', '.gitignore', '.aws/credentials', 'sub/.hidden/a.txt', '.a\nb',
    'id_dsa', 'id_ecdsa', 'id_ed25519_sk', 'id_r\u017Fa', 'server.\u212Aey', '_netrc',
    'credentials', 'credentials.json', 'credentials.toml', 'config/credentials.yml', 'prod.env', 'cert.pfx', 'cert.pkcs12', 'server.pk8', 'login.kdbx'
  ]) assert.equal(check('file.read', { path }, workspace).ruleId, 'DENY_SENSITIVE_FILE', path);
}));
test('ordinary names that look similar stay readable', () => fixture(workspace => {
  for (const path of [
    'keynote-notes.txt', 'key.txt', 'environment.md', 'credentials-policy.md', 'secret-santa.txt',
    'id_rsa-guide.md', 'id_rsa.pub', 'archive.v1.txt'
  ]) {
    writeFileSync(join(workspace, path), 'plain');
    assert.equal(check('file.read', { path }, workspace).ruleId, 'ALLOW_WORKSPACE_READ', path);
    assert.equal(readWorkspaceFile(path, workspace).text, 'plain', path);
  }
}));
test('links to hidden or credential files inside the workspace are blocked by policy and reader', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-links-'));
  try {
    mkdirSync(join(root, '.aws'));
    writeFileSync(join(root, '.aws', 'settings.txt'), 'private');
    writeFileSync(join(root, '.env'), 'private');
    writeFileSync(join(root, 'plain.txt'), 'hello');
    symlinkSync('.env', join(root, 'alias.txt'));
    symlinkSync('alias.txt', join(root, 'second.txt'));
    symlinkSync('.aws', join(root, 'folder'));
    symlinkSync('plain.txt', join(root, 'friendly.txt'));
    const read = createDemoAdapters(root)['file.read'];
    for (const path of ['alias.txt', 'second.txt', 'folder/settings.txt']) {
      assert.equal(check('file.read', { path }, root).ruleId, 'DENY_SENSITIVE_FILE', path);
      await assert.rejects(read({ path }), /boundary validation/, path);
    }
    assert.equal(check('file.read', { path: 'friendly.txt' }, root).decision, 'allow');
    assert.equal((await read({ path: 'friendly.txt' })).value, 'hello');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('the workspace may sit in a hidden folder and be given in another letter case', t => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-root-'));
  try {
    const workspace = join(root, '.hidden', 'work'); mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, 'safe.txt'), 'hello');
    assert.equal(check('file.read', { path: 'safe.txt' }, workspace).decision, 'allow');
    assert.equal(readWorkspaceFile('safe.txt', workspace).text, 'hello');
    const otherCase = join(root, '.hidden', 'WORK');
    if (!existsSync(otherCase)) return t.diagnostic('case-sensitive volume: second half skipped');
    assert.equal(check('file.read', { path: 'SAFE.txt' }, otherCase).decision, 'allow');
    assert.equal(readWorkspaceFile('SAFE.txt', otherCase).text, 'hello');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('the reader refuses folders, missing files and files over the limit', () => fixture(workspace => {
  mkdirSync(join(workspace, 'folder'));
  writeFileSync(join(workspace, 'big.txt'), 'x'.repeat(64 * 1024 + 1));
  assert.throws(() => readWorkspaceFile('folder', workspace), /ordinary files/);
  assert.throws(() => readWorkspaceFile('missing.txt', workspace), /not found/);
  assert.throws(() => readWorkspaceFile('big.txt', workspace), /64 KiB/);
}));
test('a stored credential name is blocked when it is requested under another spelling', t => fixture(workspace => {
  writeFileSync(join(workspace, 'a.keystore'), 'private');
  const path = 'a.key\uFB06ore';
  if (!existsSync(join(workspace, path))) return t.skip('this volume keeps the two spellings apart');
  assert.equal(check('file.read', { path }, workspace).ruleId, 'DENY_SENSITIVE_FILE');
  assert.throws(() => readWorkspaceFile(path, workspace), /boundary validation/);
}));
test('a named pipe is refused without waiting for a writer', () => fixture(workspace => {
  assert.equal(spawnSync('mkfifo', [join(workspace, 'pipe.txt')]).status, 0);
  // A separate process, so that a blocked open fails this test instead of hanging the run.
  const module = new URL('../src/policy.mjs', import.meta.url).href;
  const script = `import { readWorkspaceFile } from ${JSON.stringify(module)}; readWorkspaceFile('pipe.txt', process.argv[1]);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, workspace], { timeout: 5000, encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.match(result.stderr, /Only ordinary files/);
}));
test('files with more than one name are blocked by policy and reader', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-hard-links-'));
  try {
    const workspace = join(root, 'workspace'); mkdirSync(workspace);
    writeFileSync(join(root, 'outside.txt'), 'private');
    writeFileSync(join(workspace, '.env'), 'private');
    writeFileSync(join(workspace, 'plain.txt'), 'hello');
    writeFileSync(join(workspace, 'first.txt'), 'shared');
    linkSync(join(workspace, '.env'), join(workspace, 'hidden-link.txt'));
    linkSync(join(root, 'outside.txt'), join(workspace, 'outside-link.txt'));
    linkSync(join(workspace, 'first.txt'), join(workspace, 'second.txt'));
    symlinkSync('hidden-link.txt', join(workspace, 'alias.txt'));
    const read = createDemoAdapters(workspace)['file.read'];
    for (const path of ['hidden-link.txt', 'outside-link.txt', 'first.txt', 'second.txt', 'alias.txt']) {
      const decision = check('file.read', { path }, workspace);
      assert.equal(decision.decision, 'block', path);
      assert.equal(decision.ruleId, 'DENY_LINKED_FILE', path);
      assert.match(decision.reason, /more than one name/, path);
      await assert.rejects(read({ path }), /boundary validation/, path);
    }
    // The stored name still decides first when it is a restricted one.
    assert.equal(check('file.read', { path: '.env' }, workspace).ruleId, 'DENY_SENSITIVE_FILE');
    assert.equal(check('file.read', { path: 'plain.txt' }, workspace).decision, 'allow');
    assert.equal((await read({ path: 'plain.txt' })).value, 'hello');
    // A file with a single name is an ordinary file again.
    unlinkSync(join(workspace, 'second.txt'));
    assert.equal(check('file.read', { path: 'first.txt' }, workspace).decision, 'allow');
    assert.equal((await read({ path: 'first.txt' })).value, 'shared');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
test('the reader checks the opened file for other names, not only the path', t => fixture((workspace, root) => {
  const path = join(workspace, 'safe.txt');
  const open = fs.openSync;
  let swapped = false;
  // Replace the file after the path check and just before it is opened.
  const mock = t.mock.method(fs, 'openSync', (...args) => {
    if (!swapped) { swapped = true; unlinkSync(path); linkSync(join(root, 'secret.txt'), path); }
    return open(...args);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => readWorkspaceFile('safe.txt', workspace), /more than one name/); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(swapped, true);
}));
test('a write to a file with more than one name is blocked before review, and new notes still work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-linked-write-'));
  try {
    writeFileSync(join(root, '.env'), 'private');
    linkSync(join(root, '.env'), join(root, 'linked.txt'));
    const write = createDemoAdapters(root)['file.write'];
    const linked = { path: 'linked.txt', content: 'replacement' };
    assert.equal(check('file.write', linked, root).ruleId, 'DENY_LINKED_FILE');
    await assert.rejects(write(linked), /security policy/);
    assert.equal(readFileSync(join(root, '.env'), 'utf8'), 'private');
    const fresh = { path: 'fresh.txt', content: 'new note' };
    assert.equal(check('file.write', fresh, root).ruleId, 'REQUIRE_NOTE_APPROVAL');
    await write(fresh);
    assert.equal(readFileSync(join(root, 'fresh.txt'), 'utf8'), 'new note');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
