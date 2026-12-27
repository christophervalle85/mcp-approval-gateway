import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startCount } from '../public/menu.mjs';

const START = Date.parse('2026-12-26T10:00:00.000Z');
const request = (id, seconds = 90) => ({ id, filename: `${id}.txt`, content: 'text', expiresAt: new Date(START + seconds * 1000).toISOString() });
const passed = { status: 200, body: { state: 'verified', records: 3 } };
const realImmediate = setImmediate;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => realImmediate(resolve)); };

/** The badge, a clock the test moves by hand, and a gateway it controls. */
async function openMenu(t, gateway) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const badge = { hidden: true }, number = { textContent: '' }, listeners = {}, calls = [], saved = {};
  const listen = (type, listener) => { listeners[type] = listener; };
  const globals = {
    document: { hidden: false, getElementById: id => ({ badge, 'badge-count': number })[id], addEventListener: listen },
    window: { addEventListener: listen },
    async fetch(path, options) {
      calls.push({ path, options });
      const { status, body } = await gateway[path];
      return { ok: status < 400, status, json: async () => { if (body === undefined) throw new SyntaxError('Not JSON'); return body; } };
    }
  };
  for (const [name, value] of Object.entries(globals)) { saved[name] = Object.getOwnPropertyDescriptor(globalThis, name); Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }); }
  t.after(() => { for (const [name, was] of Object.entries(saved)) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name]; });
  startCount();
  await settle();
  return {
    calls, listeners, document: globals.document,
    get shown() { return badge.hidden ? null : number.textContent; },
    async advance(ms) { for (let left = ms; left > 0; left -= 50) { t.mock.timers.tick(Math.min(50, left)); await settle(); } },
    /** Time passes without any timer running, as in a page the browser has put to sleep. */
    sleep(ms) { t.mock.timers.setTime(Date.now() + ms); }
  };
}
const fakeGateway = (...pending) => ({ '/api/audit/incidents': passed, '/api/approvals': { status: 200, body: { pending } } });

test('the case study shows how many requests are waiting, and follows the gateway', async t => {
  const gateway = fakeGateway(request('a')), page = await openMenu(t, gateway);
  assert.equal(page.shown, 1);
  gateway['/api/approvals'] = { status: 200, body: { pending: [request('a'), request('b')] } };
  await page.advance(3000);
  assert.equal(page.shown, 2);
  gateway['/api/approvals'] = { status: 200, body: { pending: [] } };
  await page.advance(3000);
  assert.equal(page.shown, null);
  // It reads two addresses and sends nothing.
  assert.deepEqual([...new Set(page.calls.map(({ path }) => path))], ['/api/audit/incidents', '/api/approvals']);
  for (const { options } of page.calls) assert.deepEqual(Object.keys(options), ['signal']);
});

test('the case study shows no number unless both the log and the list are good', async t => {
  const gateway = fakeGateway(request('a')), page = await openMenu(t, gateway);
  const bad = {
    'a failed log check': ['/api/audit/incidents', { status: 503, body: { state: 'blocked', actionable: true, incidentCode: 'AUDIT_INTEGRITY_FAILURE' } }],
    'an unclear log check': ['/api/audit/incidents', { status: 500, body: {} }],
    'an error instead of the list': ['/api/approvals', { status: 503, body: { pending: [request('a')] } }],
    'a list that is not one': ['/api/approvals', { status: 200, body: { pending: 'one' } }],
    'an answer that is not JSON': ['/api/approvals', { status: 200 }],
    'no answer': ['/api/approvals', null]
  };
  for (const [name, [path, reply]] of Object.entries(bad)) {
    const good = gateway[path];
    // With null, reading the status throws, as a refused connection does.
    gateway[path] = reply;
    await page.advance(3000);
    assert.equal(page.shown, null, name);
    gateway[path] = good;
    await page.advance(3000);
    assert.equal(page.shown, 1, `after ${name}`);
  }
});

test('a request that runs out leaves the count at once, even before the gateway says so', async t => {
  const page = await openMenu(t, fakeGateway(request('a', 4), request('b')));
  await page.advance(3900);
  assert.equal(page.shown, 2);
  await page.advance(200);
  assert.equal(page.shown, 1);
});

test('while the gateway is slow to answer, a request that runs out still goes, and an old answer goes too', async t => {
  const gateway = fakeGateway(request('a', 5), request('b')), page = await openMenu(t, gateway);
  gateway['/api/approvals'] = new Promise(() => {});
  await page.advance(4900);
  assert.equal(page.shown, 2);
  await page.advance(200);
  assert.equal(page.shown, 1);
  await page.advance(2000);
  assert.equal(page.shown, null);
});

test('a page that was away shows no old number, and asks again when it is back', async t => {
  const gateway = fakeGateway(request('a')), page = await openMenu(t, gateway);
  page.document.hidden = true;
  page.listeners.visibilitychange();
  const asked = page.calls.length;
  await page.advance(20000);
  assert.equal(page.calls.length, asked, 'nothing is asked in the background');
  // The gateway is slow to answer on the way back.
  let answer;
  gateway['/api/approvals'] = new Promise(resolve => { answer = resolve; });
  page.document.hidden = false;
  page.listeners.visibilitychange();
  await settle();
  assert.equal(page.shown, null);
  answer({ status: 200, body: { pending: [request('a'), request('b')] } });
  await settle();
  assert.equal(page.shown, 2);
  // The same with Back, when the browser had kept the whole page.
  gateway['/api/approvals'] = new Promise(() => {});
  page.sleep(20000);
  page.listeners.pageshow({ persisted: true });
  await settle();
  assert.equal(page.shown, null);
});

test('an older answer can’t replace a newer one', async t => {
  const gateway = fakeGateway(request('a')), page = await openMenu(t, gateway);
  let late;
  gateway['/api/approvals'] = new Promise(resolve => { late = resolve; });
  await page.advance(3000);
  gateway['/api/approvals'] = { status: 200, body: { pending: [] } };
  page.listeners.visibilitychange();
  await settle();
  assert.equal(page.shown, null);
  late({ status: 200, body: { pending: [request('a')] } });
  await settle();
  assert.equal(page.shown, null);
});
