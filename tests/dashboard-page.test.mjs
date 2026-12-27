import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPage } from './fake-page.mjs';

const START = Date.parse('2026-12-26T10:00:00.000Z');
const stamp = ms => new Date(START + ms).toISOString();
const pending = (id, { seconds = 90, content = `Text of ${id}`, agentId = 'mcp-client' } = {}) => ({ id, filename: `${id}.txt`, content, agentId, createdAt: stamp(0), expiresAt: stamp(seconds * 1000) });
const record = (id, changes = {}) => ({
  id, latestEventId: id, tool: 'file.read', input: `path: ${id}.txt`, decision: 'allow', outcome: 'success', ruleId: 'ALLOW_WORKSPACE_READ',
  reason: 'Reason.', risk: 'low', riskScore: 10, durationMs: 1, agentId: 'mcp-client', runId: 'run', timestamp: stamp(0), auditEventCount: 1, ...changes
});
const verified = { status: 200, body: { state: 'verified', records: 3 } };
const failed = code => ({ status: 503, body: { state: 'blocked', actionable: true, incidentCode: code } });

/** A gateway whose replies the test can change at any time. */
function fakeGateway(changes = {}) {
  const state = {
    check: verified, list: null, log: null, pending: [], items: [record('one'), record('two'), record('three')],
    decide: ({ id }) => { state.pending = state.pending.filter(request => request.id !== id); return { status: 200, body: { resolved: true } }; }, ...changes
  };
  const reply = value => { if (value instanceof Error) throw value; return value; };
  state.answer = (path, body) => {
    const id = /^\/api\/approvals\/(.+)\/decision$/.exec(path)?.[1];
    if (id) return reply(state.decide({ id, ...body }));
    if (path === '/api/audit/incidents') return reply(typeof state.check === 'function' ? state.check() : state.check);
    if (path === '/api/approvals') return reply(state.list ?? { status: 200, body: { pending: state.pending } });
    if (path.startsWith('/api/activity')) return reply(state.log ?? { status: 200, body: { activity: state.items } });
    if (path === '/api/policies') return { status: 200, body: { policies: [{ id: 'DENY_SHELL', description: 'x' }] } };
    if (path === '/api/agent/status') return { status: 200, body: { model: 'm', ready: true, reachable: true } };
    return reply(state[path] ?? { status: 404, body: {} });
  };
  return state;
}
const open = async (t, gateway, options) => {
  const page = await openPage(t, gateway.answer, options);
  await page.advance(1000);
  return page;
};
const cards = page => page.$$('.req');
const control = (page, i, label) => cards(page)[i].querySelectorAll('button').find(node => node.textContent.startsWith(label));
const heading = page => page.shown('[data-view] h1')[0]?.textContent;
/** Compare by identity: a failed deepEqual would print the whole document. */
const sameNodes = (now, before, label) => assert.ok(now.length === before.length && now.every((node, i) => node === before[i]), `${label} were replaced`);
const broken = () => new TypeError('Failed to fetch');

test('refreshing an unchanged page writes nothing and keeps every card and row', async t => {
  const gateway = fakeGateway({ pending: [pending('a'), pending('b')] }), page = await open(t, gateway);
  const nodes = [...cards(page), ...page.$$('.req pre'), ...page.$$('tbody tr')];
  const left = page.$$('.left'), lines = page.$$('.req pre').map(node => node.childNodes[0]);
  assert.equal(nodes.length, 10);
  page.writes.length = 0;
  await page.advance(12000);
  assert.ok(page.calls.filter(({ path }) => path === '/api/approvals').length > 5);
  // Only the time left may change, on the cards and beside the cat.
  const clocks = [...left, page.$('#cat-detail')];
  assert.equal(page.writes.filter(node => !clocks.includes(node)).length, 0, 'an unchanged part was written again');
  sameNodes([...cards(page), ...page.$$('.req pre'), ...page.$$('tbody tr')], nodes, 'Cards or rows');
  sameNodes(page.$$('.req pre').map(node => node.childNodes[0]), lines, 'The texts being read');
});

test('a new request goes below, and the first card stays as it was', async t => {
  const gateway = fakeGateway({ pending: [pending('a')] }), page = await open(t, gateway), [first] = cards(page);
  control(page, 0, 'Deny').focus();
  const { top } = first.getBoundingClientRect(), { activeElement } = page.document;
  gateway.pending = [pending('b'), pending('a')];
  await page.advance(2000);
  assert.deepEqual(cards(page).map(card => card.querySelector('dd').textContent), ['a.txt', 'b.txt']);
  sameNodes([cards(page)[0]], [first], 'The first card');
  assert.equal(first.getBoundingClientRect().top, top);
  assert.ok(page.document.activeElement === activeElement);
});

test('a failed log check replaces every page and stays until a check passes', async t => {
  const gateway = fakeGateway({ pending: [pending('a')] }), page = await open(t, gateway);
  assert.equal(heading(page), 'One request needs your decision');
  gateway.check = failed('RECOVERY_REQUIRED');
  await page.advance(4000);
  for (const hash of ['#activity', '#rules', '#try', '#requests']) {
    page.go(hash);
    assert.deepEqual(page.shown('[data-view]'), [], hash);
    assert.match(page.text(), /^The audit log needs recovery/);
    assert.match(page.text(), /RECOVERY_REQUIRED/);
    assert.doesNotMatch(page.text(), /verified|Nothing is waiting|Approve/);
  }
  assert.equal(cards(page).length + page.$$('tbody tr').length, 0);
  assert.match(page.document.title, /^Log check failed/);
  assert.match(page.text(), /One request is still waiting/);
  gateway.list = { status: 500, body: {} };
  await page.advance(6000);
  assert.doesNotMatch(page.text(), /still waiting/);
  gateway.check = broken();
  await page.advance(12000);
  assert.match(page.document.title, /^Log check failed/);
  Object.assign(gateway, { check: verified, list: null });
  page.$('#failed-title').focus();
  await page.advance(8000);
  assert.equal(heading(page), 'One request needs your decision');
  assert.equal(page.document.activeElement.textContent, 'One request needs your decision');
  assert.match(page.$('#announcer').textContent, /passed its check\. One request needs/);
});

test('an approval is sent only after a fresh log check, and for the card that was clicked', async t => {
  const gateway = fakeGateway({ pending: [pending('a'), pending('b')] }), page = await open(t, gateway);
  await page.advance(1000);
  page.calls.length = 0;
  await page.click(control(page, 1, 'Approve'));
  assert.equal(page.calls[0].path, '/api/audit/incidents');
  assert.deepEqual(page.posts().map(({ path, body }) => [path, body.decision]), [['/api/approvals/b/decision', 'approve']]);
  assert.match(page.text(cards(page)[1]), /You approved it\. The log doesn’t show the result yet/);
  gateway.items = [record('b', { tool: 'file.write', ruleId: 'APPROVAL_GRANTED' }), ...gateway.items];
  await page.advance(4000);
  assert.match(page.text(cards(page)[1]), /You approved it, and the file was created/);
  await page.click(control(page, 0, 'Deny'));
  assert.deepEqual(page.posts().at(-1).path, '/api/approvals/a/decision');
});

test('no approval is sent when the check before it fails, or the page stopped being current', async t => {
  const gateway = fakeGateway({ pending: [pending('a')] }), page = await open(t, gateway);
  gateway.check = failed('AUDIT_INTEGRITY_FAILURE');
  await page.click(control(page, 0, 'Approve'));
  assert.deepEqual(page.posts(), []);
  assert.match(page.text(), /^The audit log failed its check/);

  gateway.check = verified;
  await page.advance(6000);
  gateway.check = { status: 500, body: {} };
  await page.click(control(page, 0, 'Approve'));
  assert.deepEqual(page.posts(), []);
  assert.match(page.text(), /^The log check is unavailable/);
  gateway.check = verified;
  await page.advance(6000);
  assert.match(page.text(cards(page)[0]), /couldn’t be checked, so nothing was sent/);

  const waiting = [];
  gateway.check = () => new Promise(resolve => waiting.push(() => resolve(verified)));
  await page.click(control(page, 0, 'Approve'));
  gateway.list = { status: 500, body: {} };
  await page.advance(3500);
  assert.match(page.text(), /^Can’t load the waiting requests/);
  for (const release of waiting) release();
  await page.advance(10);
  assert.deepEqual(page.posts(), []);
});

test('a click just after a card appeared or moved, or a second click, decides nothing', async t => {
  const gateway = fakeGateway({ pending: [pending('a', { agentId: 'ollama-agent-01' }), pending('b')] }), page = await open(t, gateway);
  page.go('#try');
  await page.advance(2000);
  // Requests goes from hidden to shown.
  await page.click(page.$('#agent-asks a'));
  assert.equal(page.location.hash, '#requests');
  await page.click(control(page, 0, 'Approve'));
  await page.advance(200);
  await page.click(control(page, 0, 'Deny'));
  assert.deepEqual(page.posts(), []);
  assert.match(page.text(cards(page)[0]), /That click came just as the page changed/);
  assert.match(page.$('#announcer').textContent, /nothing was sent\. Please choose again/);
  await page.advance(1000);
  await page.click(control(page, 0, 'Deny'), { detail: 2 });
  assert.deepEqual(page.posts(), []);

  // The dialog closes over the cards.
  await page.click(page.$('#recent .open-row'));
  assert.equal(page.$('#details').open, true);
  await page.click(page.$('#details'));
  assert.equal(page.$('#details').open, false);
  await page.click(control(page, 0, 'Approve'));
  assert.deepEqual(page.posts(), []);

  // Dismissing a card moves the next one up.
  await page.advance(1000);
  await page.click(control(page, 0, 'Deny'));
  await page.advance(1000);
  await page.click(control(page, 0, 'Dismiss'));
  await page.click(control(page, 0, 'Approve'));
  assert.deepEqual(page.posts().map(({ path }) => path), ['/api/approvals/a/decision']);

  // The keyboard needs no such guard.
  page.go('#rules');
  page.go('#requests');
  await page.click(control(page, 0, 'Deny'), { detail: 0 });
  assert.equal(page.posts().at(-1).path, '/api/approvals/b/decision');
});

test('a click just after the buttons moved inside their card, or the window changed size, decides nothing', async t => {
  const gateway = fakeGateway({ pending: [pending('a')] }), page = await open(t, gateway), [card] = cards(page);
  // A note above the buttons that takes a line for every 40 characters.
  const note = card.querySelector('.act p');
  note.lines = () => Math.ceil(note.textContent.length / 40);
  await page.advance(1000);
  const approve = control(page, 0, 'Approve'), before = approve.getBoundingClientRect().top, { top } = card.getBoundingClientRect();
  await page.click(approve, { detail: 2 });
  assert.ok(approve.getBoundingClientRect().top > before);
  assert.equal(card.getBoundingClientRect().top, top);
  await page.advance(300);
  await page.click(control(page, 0, 'Deny'));
  assert.deepEqual(page.posts(), []);

  await page.advance(1000);
  page.resize();
  await page.advance(300);
  await page.click(control(page, 0, 'Deny'));
  assert.deepEqual(page.posts(), []);
  await page.advance(700);
  await page.click(control(page, 0, 'Deny'));
  assert.deepEqual(page.posts().map(({ body }) => body.decision), ['deny']);
});

test('the guard also covers the return from an outage', async t => {
  const gateway = fakeGateway({ pending: [pending('a')] }), page = await open(t, gateway);
  Object.assign(gateway, { check: broken(), list: broken() });
  await page.advance(5000);
  assert.match(page.text(), /^Can’t reach the gateway/);
  Object.assign(gateway, { check: verified, list: null });
  while (!page.shown('.req').length) await page.advance(100);
  await page.click(control(page, 0, 'Approve'));
  assert.deepEqual(page.posts(), []);
  await page.advance(700);
  await page.click(control(page, 0, 'Approve'));
  assert.equal(page.posts().length, 1);
});

for (const [name, reply] of [['an error', { status: 500, body: { error: 'x' } }], ['no JSON', { status: 200, body: '<html>' }], ['no list', { status: 200, body: {} }],
  ['a broken connection', broken()], ['no answer', 'hang']]) {
  test(`a request list that gives ${name} is never shown as nothing waiting`, async t => {
    const gateway = fakeGateway({ list: reply }), page = await openPage(t, gateway.answer), seen = new Set();
    for (let i = 0; i < 60; i++) {
      await page.advance(250);
      assert.doesNotMatch(page.text(), /Nothing is waiting/);
      seen.add(page.shown('main h1').map(node => node.textContent).join());
    }
    // One change, then steady, and the log check isn't blamed.
    seen.delete('Checking the gateway…');
    assert.deepEqual([...seen], ['Can’t load the waiting requests']);
    gateway.list = null;
    await page.advance(8000);
    assert.equal(heading(page), 'Nothing is waiting for you');
  });
}

test('a list that stops loading later replaces the page, and one missed reply does not', async t => {
  const gateway = fakeGateway(), page = await open(t, gateway);
  gateway.list = broken();
  await page.advance(1000);
  gateway.list = null;
  await page.advance(3000);
  assert.equal(heading(page), 'Nothing is waiting for you');
  gateway.list = { status: 500, body: {} };
  await page.advance(4000);
  assert.match(page.text(), /^Can’t load the waiting requests/);
  assert.match(page.document.title, /^Can’t load the requests/);
});

test('a gateway that hangs is noticed within seconds and does not flicker', async t => {
  const gateway = fakeGateway(), page = await open(t, gateway);
  Object.assign(gateway, { check: 'hang', list: 'hang' });
  await page.advance(7000);
  assert.equal(page.$('[data-view=requests]').visible, false);
  await page.advance(3000);
  page.writes.length = 0;
  await page.advance(20000);
  assert.match(page.text(), /^Can’t reach the gateway/);
  assert.equal(page.writes.length, 0);
});

test('an expired request says so only once the log has the record', async t => {
  const gateway = fakeGateway({ pending: [pending('a', { seconds: 5 })] }), page = await open(t, gateway);
  await page.advance(4500);
  gateway.pending = [];
  await page.advance(2500);
  assert.match(page.text(cards(page)[0]), /Checking what happened/);
  assert.doesNotMatch(page.text(cards(page)[0]), /Nothing was created/);
  await page.advance(10000);
  assert.match(page.text(cards(page)[0]), /The log doesn’t show what happened/);
  gateway.items = [record('a', { tool: 'file.write', decision: 'block', outcome: 'blocked', ruleId: 'APPROVAL_DENIED', timestamp: stamp(5001) })];
  await page.advance(4000);
  assert.match(page.text(cards(page)[0]), /This request expired\. Nothing was created/);
});

test('after a lost reply, a list asked for earlier is not taken as the answer', async t => {
  const gateway = fakeGateway({ pending: [pending('a')] }), page = await open(t, gateway);
  await page.advance(400);
  let release;
  const slow = new Promise(resolve => { release = resolve; });
  gateway.list = slow;
  await page.advance(1500);
  gateway.decide = () => { gateway.pending = []; throw broken(); };
  await page.click(control(page, 0, 'Deny'));
  assert.match(page.text(cards(page)[0]), /didn’t confirm your answer/);
  gateway.list = null;
  release({ status: 200, body: { pending: [pending('a')] } });
  await page.advance(1);
  assert.doesNotMatch(page.text(cards(page)[0]), /Your answer didn’t arrive/);
  gateway.items = [record('a', { tool: 'file.write', decision: 'block', ruleId: 'APPROVAL_DENIED', timestamp: stamp(3000) })];
  await page.advance(5000);
  assert.match(page.text(cards(page)[0]), /closed without approval/);
});

test('hidden characters are marked in place in the preview and in agent text', async t => {
  const content = 'safe\u202Etxt.exe', gateway = fakeGateway({ pending: [pending('a', { content })], items: [record('x', { input: 'path: a\u200bb.txt' })] });
  gateway.items[0].events = [record('step', { summary: 'made a\u200bb.txt' })];
  const page = await open(t, gateway), preview = page.$('.req pre');
  assert.equal(preview.textContent, 'safe[U+202E]txt.exe');
  assert.equal(preview.querySelector('.hidden-mark').getAttribute('aria-label'), 'Hidden character U+202E');
  assert.deepEqual(preview.querySelectorAll('.hidden-mark').map(node => node.textContent), ['[U+202E]']);
  assert.match(page.text(cards(page)[0]), /1 hidden or unusual character.*not part of the file/);
  assert.equal(page.$('#recent .open-row').textContent, 'Read a[U+200B]b.txt');
  await page.click(page.$('#recent .open-row'));
  assert.equal(page.$('#details-title').textContent, 'Read a[U+200B]b.txt');
  assert.equal(page.$('#details-body pre').textContent, 'path: a[U+200B]b.txt');
  assert.equal(page.$('.story p').textContent, 'made a[U+200B]b.txt');
});

test('text that looks like a marker is said to be the file’s own', async t => {
  const contents = ['plain', 'typed [U+202E] here', 'typed [U+202E] and hidden \u202E'];
  const page = await open(t, fakeGateway({ pending: contents.map((content, i) => pending(`n${i}`, { content })) }));
  const [plain, typed, both] = cards(page).map(card => card.querySelector('.warn')?.textContent ?? '');
  assert.equal(plain, '');
  assert.equal(typed, 'Some codes are the file’s own text. Only the highlighted ones are markers.');
  assert.match(both, /^This text contains 1 hidden.* Only the highlighted ones are markers\.$/);
  assert.deepEqual(cards(page).map(card => card.querySelectorAll('.hidden-mark').length), [0, 0, 1]);
});

test('new rows are held back while the list is in use, then shown and focused on request', async t => {
  const gateway = fakeGateway();
  for (const [hash, table] of [['', '#recent'], ['#activity', '#activity-table']]) {
    const page = await open(t, gateway, { hash, height: 200 });
    const before = page.$$(`${table} tbody tr`);
    page.hovered = before[1];
    gateway.items = [record(`new${hash}`), ...gateway.items];
    await page.advance(4000);
    sameNodes(page.$$(`${table} tbody tr`), before, 'Rows in use');
    const newer = page.shown('[data-newer]')[0];
    assert.equal(newer.textContent, 'Show 1 newer request');
    gateway.items = [record(`newer${hash}`), ...gateway.items];
    await page.advance(4000);
    assert.equal(newer.textContent, 'Show 2 newer requests');
    page.scrollY = 5000;
    await page.click(newer);
    const [first] = page.$$(`${table} tbody tr`);
    assert.match(first.textContent, new RegExp(`newer${hash}`));
    assert.ok(page.document.activeElement === first.querySelector('.open-row'));
    const { top } = first.getBoundingClientRect();
    assert.ok(top >= 0 && top < 200, String(top));
  }
});

test('choosing what Activity lists leaves the choices where they are', async t => {
  const blocked = Array.from({ length: 12 }, (_, i) => record(`b${i}`, { decision: 'block', ruleId: 'DENY_SHELL' }));
  // The first row goes when Blocked is chosen, and the one in the middle of the window stays.
  const gateway = fakeGateway({ items: [record('fine'), ...blocked] });
  const page = await open(t, gateway, { hash: '#activity', height: 600, ends: true });
  const filters = page.$('#filters'), box = page.$('#only-approvals'), section = filters.closest('[data-view]');
  const pick = label => page.click(filters.querySelectorAll('button').find(node => node.textContent.startsWith(label)));
  const tick = checked => { box.checked = checked; box.dispatch('change'); };
  const rows = () => page.shown('#activity-table tbody tr').length;
  page.scrollTo(page.scrollY + filters.getBoundingClientRect().top - 20);
  const at = page.scrollY;
  for (const [choose, listed] of [
    [() => tick(true), 0], [() => tick(false), 13], [() => pick('Blocked'), 12], [() => pick('All'), 13], [() => pick('Failed'), 0], [() => pick('Allowed'), 1], [() => pick('Blocked'), 12],
    [() => tick(true), 0], [() => pick('All'), 0], [() => tick(false), 13]
  ]) {
    await choose();
    assert.equal(rows(), listed);
    assert.equal(filters.getBoundingClientRect().top, 20, `${choose}`);
    assert.equal(page.scrollY, at, `${choose}`);
  }
  // New requests arriving under the pointer don't move them either.
  page.hovered = filters;
  gateway.items = [record('new'), ...gateway.items];
  await page.advance(4000);
  assert.equal(rows(), 14);
  assert.equal(filters.getBoundingClientRect().top, 20);
  // Scrolled on past any of them, the row in the middle is being read, even with the last choice still focused.
  page.hovered = null;
  for (const [i, last] of [filters.querySelector('button'), box].entries()) {
    page.scrollTo(at + 40);
    assert.ok(box.getBoundingClientRect().top > 0);
    last.focus();
    const read = page.$$('#activity-table tbody tr').find(row => row.getBoundingClientRect().bottom > 300), { top } = read.getBoundingClientRect();
    gateway.items = [record(`newer${i}`), ...gateway.items];
    await page.advance(4000);
    assert.equal(rows(), 15 + i);
    assert.equal(read.getBoundingClientRect().top, top);
  }
  page.scrollTo(at);
  // Only the room in use is kept, it follows the height of the window, and none is left once the page is left.
  await pick('Failed');
  assert.equal(page.document.documentElement.scrollHeight, at + page.height);
  for (const height of [400, 600]) {
    globalThis.innerHeight = page.height = height;
    page.resize();
    assert.equal(page.document.documentElement.scrollHeight, at + height);
    assert.equal(filters.getBoundingClientRect().top, 20);
  }
  page.go('#rules');
  assert.equal(page.scrollY, 0);
  page.go('#activity');
  assert.equal(page.scrollY, 0);
  assert.equal(section.style.minHeight, '');
  await pick('Failed');
  assert.notEqual(section.style.minHeight, '');
  gateway.check = failed('AUDIT_INTEGRITY_FAILURE');
  await page.advance(4000);
  assert.equal(section.style.minHeight, '');
});

test('the Activity choices keep their width, and the checkbox hides none', async t => {
  const items = [record('left', { outcome: 'pending' }), record('asked', { decision: 'block', ruleId: 'APPROVAL_DENIED', events: [{ decision: 'review' }] }), record('fine')];
  const page = await open(t, fakeGateway({ items }), { hash: '#activity' }), box = page.$('#only-approvals');
  const buttons = () => page.shown('#filters button').map(node => node.getAttribute('data-widest'));
  const before = buttons();
  assert.deepEqual(before.at(-1), 'No result 1');
  box.checked = true;
  box.dispatch('change');
  assert.equal(page.shown('#filters button').at(-1).textContent, 'No result 0');
  assert.deepEqual(buttons(), before);
});

test('a page left open keeps the newest finished cards and the way to a waiting one', async t => {
  const gateway = fakeGateway(), page = await open(t, gateway, { height: 100 });
  page.go('#rules');
  for (let i = 0; i < 9; i++) {
    gateway.pending = [pending(`n${i}`, { seconds: 100000 })];
    await page.advance(1600);
    gateway.items = [record(`n${i}`, { tool: 'file.write', decision: 'block', ruleId: 'APPROVAL_DENIED' }), ...gateway.items];
    gateway.pending = [];
    await page.advance(3200);
  }
  gateway.pending = [pending('last', { seconds: 100000 })];
  page.go('#requests');
  await page.advance(2000);
  assert.deepEqual(cards(page).map(card => card.querySelector('dd').textContent), ['n4.txt', 'n5.txt', 'n6.txt', 'n7.txt', 'n8.txt', 'last.txt']);
  assert.equal(page.$('#older-results').visible, true);
  assert.equal(page.$('#jump').visible, true);
  await page.advance(700);
  await page.click(page.$('#jump'));
  assert.equal(cards(page).at(-1).getBoundingClientRect().top, 0);
  assert.equal(page.$('#jump').visible, false);
  await page.click(control(page, 5, 'Approve'));
  assert.deepEqual(page.posts(), []);
});

test('a waiting card behind the phone menu counts as out of sight', async t => {
  const page = await open(t, fakeGateway({ pending: [pending('a')] }), { height: 200, menu: 60 }), [card] = cards(page);
  for (const [top, offered] of [[199, true], [141, true], [139, false]]) {
    page.scrollTo(page.scrollY + card.getBoundingClientRect().top - top);
    // Scrolling can't go above the top of the page, so check the card is where this needs it.
    assert.equal(card.getBoundingClientRect().top, top);
    await page.advance(500);
    assert.equal(page.$('#jump').visible, offered, `card at ${top}`);
  }
});

test('a result that can’t be drawn still gives the button back', async t => {
  const gateway = fakeGateway({ '/api/agent/run': { status: 200, body: { status: 'finished', answer: 'Done', events: [null] } } });
  const page = await open(t, gateway, { hash: '#try' });
  page.expected = [/TypeError/];
  page.$('#prompt').value = 'Go';
  await page.click(page.$('#run-agent'));
  assert.equal(page.$('#run-agent').textContent, 'Send to the agent');
  assert.equal(page.$('#run-agent').getAttribute('aria-disabled'), null);
  assert.equal(page.$('#agent-state').textContent, 'The run is over');
});

test('a finished run is not called failed when the reply after it is bad', async t => {
  const gateway = fakeGateway({
    '/api/demo/run': { status: 200, body: { runId: 'r', total: 9, blocked: 6, allowed: 3, errors: 1 } },
    '/api/agent/run': { status: 200, body: { status: 'finished' } }
  });
  const page = await open(t, gateway, { hash: '#try' });
  for (const log of [{ status: 200, body: {} }, { status: 200, body: 'x' }, { status: 503, body: {} }]) {
    gateway.log = log;
    await page.click(page.$('#run-demo'));
    assert.match(page.$('#demo-text').textContent, /^9 requests sent: 6 blocked/);
    assert.equal(page.$('#demo-result').classList.contains('bad'), false);
    // The page itself also reads the log, so let it recover.
    gateway.log = null;
    await page.advance(4000);
  }
  page.$('#prompt').value = 'Go';
  await page.click(page.$('#run-agent'));
  assert.equal(page.$('#agent-state').textContent, 'The agent finished');
  gateway['/api/agent/run'] = { status: 502, body: { error: 'No model.' } };
  await page.click(page.$('#run-agent'));
  assert.equal(page.$('#agent-state').textContent, 'The agent didn’t finish');
  gateway['/api/demo/run'] = broken();
  await page.click(page.$('#run-demo'));
  assert.match(page.$('#demo-text').textContent, /can’t tell whether it finished/);
});

test('latest activity explains itself when the only request is still waiting', async t => {
  const gateway = fakeGateway({ pending: [pending('a')], items: [record('a', { tool: 'file.write', decision: 'review', outcome: 'pending' })] });
  const page = await open(t, gateway);
  assert.match(page.text(), /Latest activity.*Nothing has finished yet/);
  assert.doesNotMatch(page.text(), /No requests have come/);
});

const catOf = page => page.$('#cat');
const waving = page => catOf(page).classList.contains('waving');
/** The stand-in page has no styles, so the test says when an animation ends or is dropped. */
const animation = (page, type, animationName) => catOf(page).dispatch(type, { animationName });

test('a click makes the cat wave once, and more clicks change nothing until it is over', async t => {
  const page = await open(t, fakeGateway());
  assert.equal(catOf(page).dataset.mood, 'calm');
  await page.click(catOf(page));
  assert.ok(waving(page));
  page.writes.length = 0;
  await page.click(catOf(page));
  await page.click(catOf(page));
  assert.ok(!page.writes.includes(catOf(page)), 'the wave was started again');
  animation(page, 'animationend', 'cat-rest');
  assert.ok(waving(page));
  animation(page, 'animationend', 'cat-wave');
  assert.ok(!waving(page));
  await page.click(catOf(page));
  assert.ok(waving(page), 'it can wave again');
  assert.deepEqual(page.posts(), []);
});

test('a waiting request and a failed check win over the wave', async t => {
  const gateway = fakeGateway(), page = await open(t, gateway);
  await page.click(catOf(page));
  gateway.pending = [pending('a')];
  await page.advance(2000);
  assert.equal(catOf(page).dataset.mood, 'waiting');
  assert.match(page.$('#cat-title').textContent, /One request is waiting/);
  // The browser drops the wave when the mood changes, and it must not come back afterwards.
  animation(page, 'animationcancel', 'cat-wave');
  await page.click(catOf(page));
  assert.ok(!waving(page));
  await page.click(control(page, 0, 'Approve'));
  assert.equal(catOf(page).dataset.mood, 'approved');
  await page.click(catOf(page));
  assert.ok(!waving(page));
  gateway.check = failed('AUDIT_INTEGRITY_FAILURE');
  await page.advance(4000);
  assert.equal(catOf(page).dataset.mood, 'alarm');
  await page.click(catOf(page));
  assert.ok(!waving(page));
});

test('the cat keeps still when it is paused or motion is reduced', async t => {
  const page = await open(t, fakeGateway()), pause = page.$('[data-cat=pause]');
  await page.click(pause);
  await page.click(catOf(page));
  assert.ok(!waving(page));
  await page.click(pause);
  page.motion.matches = true;
  await page.click(catOf(page));
  assert.ok(!waving(page));
  page.motion.matches = false;
  await page.click(catOf(page));
  assert.ok(waving(page));
});

test('the cat looks around while the demo runs, finishes its look, and is calm again', async t => {
  const gateway = fakeGateway({ '/api/demo/run': { status: 200, body: { runId: 'r', total: 9, blocked: 6, allowed: 3, errors: 1 } } });
  const page = await open(t, gateway, { hash: '#try' });
  await page.click(page.$('#run-demo'));
  assert.equal(page.$('#run-demo').textContent, 'Run the demo', 'the demo is already over');
  assert.equal(catOf(page).dataset.mood, 'looking');
  assert.equal(page.$('#cat-title').textContent, 'Looking at the demo');
  await page.click(catOf(page));
  assert.ok(waving(page));
  await page.advance(2000);
  assert.equal(catOf(page).dataset.mood, 'looking', 'the look is not cut short by the end of the demo');
  // Nor is a second run during the same look by the end of the first.
  gateway['/api/demo/run'] = 'hang';
  await page.click(page.$('#run-demo'));
  await page.advance(20000);
  assert.equal(catOf(page).dataset.mood, 'looking');
  // The run is given up after a minute, and the look ends with its pass.
  await page.advance(43500);
  assert.match(page.$('#demo-text').textContent, /can’t tell whether it finished/);
  assert.equal(catOf(page).dataset.mood, 'calm');
  assert.equal(page.$('#cat-title').textContent, 'Nothing is waiting');
});

test('a request and a failed check show at once, even while the demo runs', async t => {
  const gateway = fakeGateway({ '/api/demo/run': 'hang' }), page = await open(t, gateway, { hash: '#try' });
  await page.click(page.$('#run-demo'));
  gateway.pending = [pending('a')];
  await page.advance(2000);
  assert.equal(catOf(page).dataset.mood, 'waiting');
  assert.match(page.$('#cat-title').textContent, /One request is waiting/);
  gateway.check = failed('AUDIT_INTEGRITY_FAILURE');
  await page.advance(4000);
  assert.equal(catOf(page).dataset.mood, 'alarm');
  assert.equal(page.$('#cat-title').textContent, 'New requests are refused');
});

test('a visit to the case study keeps the Activity choices and what was typed', async t => {
  const gateway = fakeGateway({ items: [record('one'), record('two', { decision: 'block', outcome: 'blocked', ruleId: 'DENY_SHELL' })] });
  const first = await open(t, gateway, { hash: '#activity' });
  assert.equal(first.$('#prompt').value, '', 'nothing was kept yet');
  await first.click(first.$$('#filters button').find(node => node.textContent.startsWith('Blocked')));
  const box = first.$('#only-approvals');
  box.checked = true;
  box.dispatch('change');
  first.$('#prompt').value = 'Read notes.txt twice.';
  first.leave();
  const again = await open(t, gateway, { hash: '#activity', kept: first.kept });
  assert.equal(again.$('#prompt').value, 'Read notes.txt twice.');
  assert.match(again.$('#filters [aria-pressed=true]').textContent, /^Blocked/);
  // The one blocked request needed no approval, so the ticked box leaves none.
  assert.equal(again.$('#only-approvals').checked, true);
  assert.equal(again.shown('[data-view=activity] tbody tr').length, 0);
  again.$('#only-approvals').checked = false;
  again.$('#only-approvals').dispatch('change');
  assert.equal(again.shown('[data-view=activity] tbody tr').length, 1);
});

test('the page end waits for the first check, so it does not jump down when the page fills in', async t => {
  const gateway = fakeGateway(), slow = [];
  const answer = gateway.answer;
  gateway.answer = (...args) => slow.length < 2 ? new Promise(resolve => slow.push(() => resolve(answer(...args)))) : answer(...args);
  const page = await openPage(t, gateway.answer);
  assert.ok(page.$('#checking').visible);
  assert.ok(!page.$('#foot').visible);
  for (const go of slow) go();
  await page.advance(1000);
  assert.ok(!page.$('#checking').visible);
  assert.ok(page.$('#foot').visible);
});
