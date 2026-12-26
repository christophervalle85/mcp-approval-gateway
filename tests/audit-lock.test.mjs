import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AuditStore } from '../src/audit.mjs';

const source = new URL('../src/audit.mjs', import.meta.url).href;
const event = id => ({ id, runId: 'test', decision: 'allow', tool: 'file.read' });

async function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), 'audit-lock-'));
  try {
    const file = join(dir, 'audit.jsonl');
    return await run({ store: new AuditStore(file), marker: `${file}.writer.next`, turns: join(dir, 'turns') });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Run code in another process that has the same log open as `store`. */
function startProcess(store, code, ...args) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { appendFileSync } from 'node:fs';
    import { AuditStore } from ${JSON.stringify(source)};
    const [file, ...args] = process.argv.slice(1);
    const store = new AuditStore(file);
    ${code}`, store.filename, ...args], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  return {
    running: () => child.exitCode === null,
    exitCode: async () => (await exited)[0],
    async stop() { child.kill('SIGKILL'); await exited; }
  };
}

test('a writer that keeps retaking the lock cannot starve a waiting writer', () => withStore(async ({ store, turns }) => {
  const writer = startProcess(store, `
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (;;) store.locked(() => { appendFileSync(args[0], '.'); Atomics.wait(pause, 0, 0, 40); });`, turns);
  const count = () => existsSync(turns) ? statSync(turns).size : 0;
  try {
    while (count() < 3 && writer.running()) await delay(5);
    assert.ok(writer.running(), 'the other writer stopped early');
    let passed = 0;
    for (let i = 0; i < 10; i++) {
      const before = count();
      store.add(event(`waiting-${i}`));
      const after = count();
      passed += after - before;
      // Let the other writer back in, so that every record has to win a turn again.
      while (count() === after && writer.running()) await delay(1);
    }
    // Counted in turns, not seconds, so a slow computer gives the same answer.
    assert.ok(passed <= 30, `10 records had to wait for ${passed} turns by the other writer`);
  } finally { await writer.stop(); }
}));

/** Hold the lock until another process is waiting for it, change its marker, then let it in. */
async function changeMarkerOfWaiter(store, marker, change) {
  mkdirSync(store.lock);
  const waiter = startProcess(store, ''); // opening the log takes one turn
  const markerAppears = async () => {
    while (!existsSync(marker) && waiter.running()) await delay(1);
    assert.ok(existsSync(marker), 'the waiting writer has no marker');
  };
  try {
    await markerAppears();
    change();
    await markerAppears();
    rmdirSync(store.lock);
    assert.equal(await waiter.exitCode(), 0);
    assert.equal(existsSync(store.lock), false);
  } finally { await waiter.stop(); }
}

test('a waiting writer takes its place again when its marker is removed', () => withStore(async ({ store, marker }) => {
  await changeMarkerOfWaiter(store, marker, () => rmdirSync(marker));
}));

test('a marker that cannot be removed does not leave the log locked', () => withStore(async ({ store, marker }) => {
  await changeMarkerOfWaiter(store, marker, () => writeFileSync(join(marker, 'extra'), ''));
}));

test('a lock left behind by a crashed writer still stops new records', () => withStore(({ store }) => {
  mkdirSync(store.lock);
  assert.throws(() => store.add(event('refused')), /lock unavailable/);
  rmdirSync(store.lock);
  store.add(event('accepted'));
  assert.equal(store.verify().records, 1);
}));

test('a waiting marker left behind by a crashed writer does not block the log', () => withStore(({ store, marker }) => {
  mkdirSync(marker);
  store.add(event('accepted'));
  assert.equal(store.verify().records, 1);
  assert.equal(existsSync(marker), false);
}));
