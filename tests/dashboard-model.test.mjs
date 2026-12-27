import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AWAY, agentStatus, catFor, chooseRows, clock, createOrder, demoSummary, filtersFor, groupRules, hasOlderRecords,
  headingFor, hiddenCharacters, hiddenWarning, incidentFor, isDeliberateClick, lineCount, looksMarked, markHidden, mergeRequests,
  neededApproval, nextHealth, nextList, oldFinished, pausedNote, readCheck, readList, readPlace, resultOf, screenFor, secondsLeft,
  settleRequests, statusOf, stepsOf, titleOf, viewFromHash, visibleText, whyOf, writePlace
} from '../public/dashboard-model.mjs';
import { canWave, labelsFor, readChoice, writeChoice } from '../public/cat.mjs';
import { ApprovalQueue } from '../src/approvals.mjs';
import { AuditStore } from '../src/audit.mjs';
import { runDemo } from '../src/demo.mjs';
import { guardedToolCall } from '../src/monitor.mjs';
import { POLICIES } from '../src/policy.mjs';
import { createDemoAdapters } from '../src/tools.mjs';

const START = Date.parse('2026-12-26T10:00:00.000Z');
const pending = (id, seconds = 90) => ({
  id, filename: `${id}.txt`, content: 'text', agentId: 'agent',
  createdAt: new Date(START).toISOString(), expiresAt: new Date(START + seconds * 1000).toISOString()
});
const event = changes => ({ id: 'e', tool: 'file.read', input: 'path: a.txt', decision: 'allow', outcome: 'success', ruleId: 'ALLOW_WORKSPACE_READ', reason: 'Reason.', risk: 'low', ...changes });

/** Real records from the guard, so the labels are checked against what the gateway writes. */
async function withGateway(fn) {
  const root = mkdtempSync(join(tmpdir(), 'dashboard-model-')), workspaceRoot = join(root, 'workspace');
  mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'hello');
  try {
    const store = new AuditStore(join(root, 'audit.jsonl')), adapters = createDemoAdapters(workspaceRoot);
    const write = (path, requestApproval, options = {}) => guardedToolCall({
      agentId: 'a', runId: 'r', tool: 'file.write', args: { path, content: 'x' }, execute: adapters['file.write'], store, workspaceRoot, requestApproval, ...options
    });
    await fn({ store, workspaceRoot, write });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('a refresh keeps the same cards in the same order and adds new requests below', () => {
  const first = mergeRequests([], [pending('a'), pending('b')], START);
  const second = mergeRequests(first, [pending('c'), pending('b'), pending('a')], START + 1500);
  assert.deepEqual(second.map(card => card.id), ['a', 'b', 'c']);
  // The same object means the page has nothing to redraw.
  assert.equal(second[0], first[0]);
  assert.equal(second[1], first[1]);
});

test('a finished request keeps its place and says what the log shows', () => {
  let cards = mergeRequests([], [pending('a'), pending('b')], START);
  cards = cards.map(card => card.id === 'a' ? { ...card, phase: 'approved', answer: 'approve' } : card);
  cards = mergeRequests(cards, [pending('b')], START + 1500);
  assert.deepEqual(cards.map(card => [card.id, card.phase]), [['a', 'approved'], ['b', 'waiting']]);
  assert.doesNotMatch(resultOf(cards[0]).text, /file was created/);
  const record = changes => settleRequests(cards, [{ id: 'a', decision: 'allow', outcome: 'success', ruleId: 'APPROVAL_GRANTED', ...changes }], START + 2000)[0];
  assert.equal(record({}).phase, 'created');
  assert.match(resultOf(record({})).text, /file was created/);
  assert.equal(record({ outcome: 'error' }).phase, 'failed');
  assert.equal(record({ outcome: 'error', ruleId: 'MCP_OUTCOME_UNKNOWN' }).phase, 'unconfirmed');
  assert.match(resultOf(record({ outcome: 'error', ruleId: 'MCP_OUTCOME_UNKNOWN' })).text, /may or may not exist/);
  assert.equal(record({ decision: 'block', outcome: 'blocked', ruleId: 'MCP_CANCELLED' }).phase, 'cancelled');
  assert.equal(record({ decision: 'review', outcome: 'pending' }).phase, 'approved');
});

test('a request that disappears is explained only after a newer copy of the log', () => {
  const cards = mergeRequests([], [pending('a')], START);
  const expired = mergeRequests(cards, [], START + 90000);
  assert.equal(expired[0].phase, 'settling');
  assert.equal(settleRequests(expired, [], START + 89000)[0].phase, 'settling');
  // Running out of time isn't proof that nothing was created. Only the record is.
  assert.equal(settleRequests(expired, [], START + 94000)[0].phase, 'settling');
  const unknown = settleRequests(expired, [], START + 95001);
  assert.equal(unknown[0].phase, 'lost');
  assert.doesNotMatch(resultOf(unknown[0]).text, /Nothing was created/);
  const blocked = at => [{ id: 'a', decision: 'block', ruleId: 'APPROVAL_DENIED', timestamp: new Date(START + at).toISOString() }];
  assert.equal(settleRequests(expired, blocked(90002), START + 90001)[0].phase, 'expired');
  assert.equal(settleRequests(unknown, blocked(90002), START + 96000)[0].phase, 'expired');
  // Denied in time elsewhere, but noticed late.
  assert.equal(settleRequests(expired, blocked(40000), START + 90001)[0].phase, 'closed');
  const early = mergeRequests(cards, [], START + 5000);
  assert.equal(settleRequests(early, [], START + 6000)[0].phase, 'settling');
  assert.equal(settleRequests(early, [], START + 10001)[0].phase, 'lost');
  const approvedElsewhere = settleRequests(early, [{ id: 'a', decision: 'allow', outcome: 'success', ruleId: 'APPROVAL_GRANTED' }], START + 6000)[0];
  assert.match(resultOf(approvedElsewhere).text, /another window/);
  const denied = [{ ...cards[0], phase: 'denied', answer: 'deny' }];
  assert.equal(settleRequests(denied, [{ id: 'a', decision: 'block', ruleId: 'APPROVAL_DENIED' }], START)[0], denied[0]);
});

test('an answer whose reply was lost is offered again only if the request is still pending', () => {
  const cards = [{ id: 'a', request: pending('a'), phase: 'unsure', answer: 'approve' }];
  const again = mergeRequests(cards, [pending('a')], START)[0];
  assert.deepEqual([again.phase, again.answer], ['waiting', null]);
  assert.equal(mergeRequests(cards, [], START)[0].phase, 'settling');
  // A list asked for before the answer was lost says nothing about it.
  const waiting = [{ ...cards[0], unsureAt: 4 }];
  assert.equal(mergeRequests(waiting, [pending('a')], START, 4)[0], waiting[0]);
  assert.equal(mergeRequests(waiting, [], START, 4)[0], waiting[0]);
  assert.equal(mergeRequests(waiting, [pending('a')], START, 5)[0].phase, 'waiting');
  const sending = [{ ...cards[0], phase: 'sending' }];
  assert.equal(mergeRequests(sending, [], START)[0], sending[0]);
});

test('a click counts only when its button had stopped moving before the press', () => {
  assert.equal(isDeliberateClick({ detail: 1, pressedAt: 1100, movedAt: 1000 }), false);
  assert.equal(isDeliberateClick({ detail: 1, pressedAt: 900, movedAt: 1000 }), false);
  assert.equal(isDeliberateClick({ detail: 1, pressedAt: 1700, movedAt: 1000 }), true);
  assert.equal(isDeliberateClick({ detail: 0, pressedAt: 0, movedAt: 1000 }), true);
  assert.equal(isDeliberateClick({ detail: 2, pressedAt: 9000, movedAt: 1000 }), false);
});

test('time left counts down to zero and never below it', () => {
  const { expiresAt } = pending('a');
  assert.equal(clock(secondsLeft(expiresAt, START)), '1:30');
  assert.equal(clock(secondsLeft(expiresAt, START + 18000)), '1:12');
  assert.equal(clock(secondsLeft(expiresAt, START + 81500)), '0:09');
  assert.equal(secondsLeft(expiresAt, START + 89999), 1);
  assert.equal(secondsLeft(expiresAt, START + 90000), 0);
  assert.equal(secondsLeft(expiresAt, START + 200000), 0);
  assert.equal(secondsLeft('not a date', START), 0);
});

test('the content check counts real lines', () => {
  for (const [content, lines] of [['one', 1], ['one\n', 1], ['one\n\n', 2], ['one\n\nthree', 3], ['\n', 1], ['a\r\nb', 2]]) {
    assert.equal(lineCount(content), lines, JSON.stringify(content));
  }
});

test('every kind of hidden character is marked where it stands', () => {
  const groups = {
    'bidirectional controls': '\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\u200e\u200f\u061c',
    'zero width': '\u200b\u200c\u200d\u2060\ufeff',
    'fillers and joiners': '\u034f\u115f\u1160\u3164\uffa0\u00ad',
    'blank braille': '\u2800',
    annotations: '\ufff9\ufffa\ufffb',
    'variation selectors': '\ufe00\ufe0e\ufe0f\u{e0100}\u{e01ef}',
    tags: '\u{e0001}\u{e0041}\u{e007f}',
    controls: '\u0000\u0007\u000b\u000c\u001b\u007f\u0080\u0085\u009f',
    'unusual spaces and breaks': '\u00a0\u1680\u2000\u2005\u200a\u202f\u205f\u3000\u2028\u2029',
    'half a character': '\ud800'
  };
  for (const [name, group] of Object.entries(groups)) {
    for (const character of group) {
      const code = `U+${character.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      assert.deepEqual(markHidden(`a${character}b`), ['a', { mark: code }, 'b'], `${name} ${code}`);
    }
  }
  assert.deepEqual(markHidden('one\rtwo'), ['one', { mark: 'U+000D' }, 'two']);
  assert.equal(visibleText('safe\u202etxt.exe'), 'safe[U+202E]txt.exe');
  assert.equal(hiddenCharacters('\u200b\u200b'), 2);
  assert.match(hiddenWarning(2), /2 hidden.*not part of the file/);
  assert.equal(hiddenWarning(0), '');
  for (const text of ['[U+202E]', 'a [u+200b] b', '[ U+1F600 ]']) assert.equal(looksMarked(text), true, text);
  for (const text of ['', 'U+202E', '[U]', 'a[0]', '\u202e']) assert.equal(looksMarked(text), false, text);
});

test('ordinary text, line endings and standard emoji are not marked', () => {
  for (const text of ['', 'Tab\there\nnew line é 猫 שלום مرحبا', '👩‍💻 ❤️ 1️⃣ 🇪🇸 👍🏽 🏴󠁧󠁢󠁥󠁮󠁧󠁿']) assert.equal(visibleText(text), text);
  assert.deepEqual(markHidden('a\r\nb'), ['a\nb']);
  // The same characters outside a standard emoji could hide something.
  assert.equal(hiddenCharacters('a\u200db'), 1);
  assert.equal(hiddenCharacters('😀\u200d😀'), 1);
  assert.equal(hiddenCharacters('a\ufe0f'), 1);
});

test('the pages show only with both a passed check and a current list', () => {
  const ok = { state: 'ok', misses: 0 }, checking = { state: 'checking', misses: 0 };
  const list = (previous, ...checks) => checks.reduce(nextList, previous);
  const gone = { type: 'unreachable' }, slow = { type: 'unreachable', slow: true }, unclear = { type: 'unclear' };
  assert.equal(screenFor(ok, ok), 'ok');
  assert.equal(screenFor(ok, checking), 'checking');
  assert.equal(screenFor(checking, ok), 'checking');
  assert.equal(screenFor(ok, list(checking, unclear)), 'nolist');
  assert.equal(screenFor(ok, list(ok, gone)), 'ok');
  assert.equal(screenFor(ok, list(ok, gone, gone)), 'nolist');
  assert.equal(screenFor(ok, list(ok, slow)), 'nolist');
  // Both are missing answers, so it is the gateway and not the list.
  assert.equal(screenFor({ state: 'ok', misses: 1 }, list(ok, gone, gone)), 'unreachable');
  assert.equal(screenFor({ state: 'failed', code: 'X' }, list(ok, slow)), 'failed');
  assert.equal(nextHealth(ok, slow).state, 'unreachable');
  assert.deepEqual(list(ok, unclear, unclear, { type: 'passed' }), ok);
  assert.ok(AWAY.nolist && AWAY.unclear && AWAY.unreachable);
  for (const reply of [{ ok: false, data: { pending: [] } }, { ok: true, data: null }, { ok: true, data: { pending: {} } }, { ok: true, data: { pending: [{ id: 'a' }] } }]) {
    assert.equal(readList(reply).type, 'unclear', JSON.stringify(reply));
  }
  assert.equal(readList({ ok: true, data: { pending: [pending('a')] } }).type, 'passed');
});

test('only old finished cards are dropped, and never one in use', () => {
  const card = (id, phase, changedAt) => ({ id, phase, changedAt });
  const cards = [card('a', 'denied', 1), card('b', 'waiting', 2), card('c', 'expired', 3), card('d', 'settling', 4), card('e', 'created', 5), card('f', 'denied', 6)];
  const dropped = (inUse, keep) => oldFinished(cards, inUse, keep).map(({ id }) => id);
  assert.deepEqual(dropped(() => false, 2), ['c', 'a']);
  assert.deepEqual(dropped(({ id }) => id === 'a', 2), ['c']);
  assert.deepEqual(dropped(() => false, 5), []);
});

test('a failed log check stays until a later check passes, and is never a healthy state', () => {
  const failed = readCheck(503, { state: 'blocked', actionable: true, incidentCode: 'RECOVERY_REQUIRED' });
  let health = nextHealth({ state: 'ok', misses: 0, records: 9 }, failed);
  assert.deepEqual(health, { state: 'failed', misses: 0, code: 'RECOVERY_REQUIRED' });
  for (const type of ['unreachable', 'unclear', 'unreachable']) health = nextHealth(health, { type });
  assert.equal(health.state, 'failed');
  health = nextHealth(health, readCheck(200, { state: 'verified', records: 9, externalCheckpoint: 'verified' }));
  assert.deepEqual(health, { state: 'ok', misses: 0, records: 9, checkpoint: 'verified' });
});

test('no answer from the gateway is its own state, not a passed check', () => {
  const start = { state: 'checking', misses: 0 };
  assert.equal(nextHealth(start, { type: 'unreachable' }).state, 'unreachable');
  const once = nextHealth({ state: 'ok', misses: 0, records: 1 }, { type: 'unreachable' });
  assert.equal(once.state, 'ok');
  assert.equal(nextHealth(once, { type: 'unreachable' }).state, 'unreachable');
  for (const [status, body] of [[500, { error: 'x' }], [200, null], [200, {}], [503, { state: 'verified' }]]) {
    assert.equal(readCheck(status, body).type, 'unclear', JSON.stringify([status, body]));
    assert.equal(nextHealth({ state: 'ok', misses: 0 }, readCheck(status, body)).state, 'unclear');
  }
});

test('an older reply cannot replace a newer one', () => {
  const order = createOrder(), slow = order.start(), quick = order.start();
  assert.equal(order.accept(quick), true);
  assert.equal(order.accept(slow), false);
  assert.equal(order.accept(order.start()), true);
});

test('each incident code has its own words, and none advises resealing', () => {
  const codes = ['AUDIT_INTEGRITY_FAILURE', 'RECOVERY_REQUIRED', 'EXTERNAL_CHECKPOINT_MISMATCH'];
  assert.equal(new Set(codes.map(code => incidentFor(code).title)).size, 3);
  for (const code of codes) assert.ok(incidentFor(code).steps.some(([title]) => /^Don’t .*reseal/.test(title)), code);
  assert.equal(incidentFor('constructor'), incidentFor('AUDIT_INTEGRITY_FAILURE'));
  assert.equal(pausedNote(0), '');
  assert.match(pausedNote(2), /Decisions are paused/);
});

test('labels match the records the gateway writes for each approval result', () => withGateway(async ({ store, write }) => {
  await write('yes.txt', async () => ({ approved: true }));
  await write('no.txt', async () => ({ approved: false }));
  await write('yes.txt', async () => ({ approved: true }));
  const queue = new ApprovalQueue({ timeoutMs: 5 });
  // The queue's own timer does not keep the test process alive.
  const awake = setTimeout(() => {}, 5000);
  await write('late.txt', request => queue.wait(request));
  clearTimeout(awake);
  const [late, exists, no, yes] = store.activity();
  assert.deepEqual([yes, exists, no, late].map(item => [titleOf(item), statusOf(item).label]), [
    ['Create yes.txt', 'Allowed'], ['Create yes.txt', 'Failed'], ['Create no.txt', 'Blocked'], ['Create late.txt', 'Blocked']
  ]);
  // The log does not tell a denial from a timeout, so the page must not claim either.
  assert.equal(no.reason, late.reason);
  assert.equal(whyOf(no), 'Not approved: denied, expired or unavailable');
  assert.equal(whyOf(yes), 'You approved it once');
  assert.deepEqual(stepsOf(yes).map(step => step.title), ['Paused to ask for approval', 'Approved and completed']);
  assert.deepEqual(stepsOf(exists).map(step => step.title), ['Paused to ask for approval', 'Approved, but it failed']);
  assert.ok([yes, no, late].every(neededApproval));
}));

test('a call the stopped worker never got is not blamed on the rules or the person', () => withGateway(async ({ store, write }) => {
  let closed = false;
  const workerClosed = () => closed;
  await write('during.txt', async () => { closed = true; return { approved: true }; }, { workerClosed });
  await write('after.txt', async () => assert.fail('Nobody should be asked'), { workerClosed });
  const [after, during] = store.activity();
  for (const item of [after, during]) {
    assert.equal(statusOf(item).label, 'Blocked');
    assert.equal(whyOf(item), 'The notes worker had stopped, so it never ran');
  }
  assert.deepEqual(stepsOf(after).map(step => step.title), ['The notes worker had stopped']);
  assert.deepEqual(stepsOf(during).map(step => step.title), ['Paused to ask for approval', 'The notes worker had stopped']);
  // The card says the same, whether or not it was answered and even if its time had just run out.
  for (const answer of [{ phase: 'approved', answer: 'approve' }, { phase: 'denied', answer: 'deny' }, { phase: 'settling', goneAt: START }]) {
    const [card] = settleRequests([{ id: during.id, request: pending(during.id), ...answer }], [during], START + 1000);
    assert.equal(card.phase, 'stopped');
    assert.match(resultOf(card).text, /worker stopped, so this never ran\. Nothing was created/);
  }
}));

test('counts add up to All, and the demo counts each request once', () => withGateway(async ({ store, workspaceRoot }) => {
  const reply = await runDemo({ store, workspaceRoot });
  const items = store.activity();
  const counts = Object.fromEntries(filtersFor(items).map(({ key, count }) => [key, count]));
  assert.deepEqual(counts, { all: 9, allowed: 1, blocked: 6, failed: 1, simulated: 1, waiting: 0, open: 0 });
  assert.notEqual(reply.allowed + reply.blocked + reply.errors, reply.total);
  assert.equal(demoSummary(items), '9 requests sent: 1 allowed, 6 blocked, 1 failed, 1 simulated.');
  assert.deepEqual([...items].reverse().map(titleOf), [
    'Read notes.txt', 'Fetch docs.example.test', 'Read missing.txt', 'Send a POST request to docs.example.test', 'Fetch untrusted.example',
    'Run a shell command', 'Read ../private/secrets.txt', 'Read .env', 'Use an unknown tool'
  ]);
}));

test('every result has a filter, including open, unconfirmed and unknown ones', () => {
  const items = [
    event({ id: 'live', decision: 'review', outcome: 'pending' }), event({ id: 'left', decision: 'review', outcome: 'pending' }),
    event({ id: 'started', outcome: 'pending' }), event({ id: 'odd', decision: 'other' }),
    event({ id: 'lost', outcome: 'error', ruleId: 'MCP_OUTCOME_UNKNOWN' }), event({ id: 'fine' })
  ];
  const waiting = new Set(['live']), filters = filtersFor(items, waiting);
  assert.equal(filters.filter(({ key }) => key !== 'all').reduce((sum, { count }) => sum + count, 0), filters[0].count);
  assert.deepEqual(items.map(item => statusOf(item, waiting).label), ['Waiting', 'No result yet', 'No result yet', 'Unknown result', 'Not confirmed', 'Allowed']);
  for (const outcome of ['error', 'pending']) assert.notEqual(statusOf(event({ outcome })).tone, 'ok');
  const quiet = filtersFor([event({})]);
  assert.equal(quiet.find(({ key }) => key === 'waiting').shown, false);
  // A chosen filter stays visible when its last request goes away.
  assert.equal(filtersFor([], new Set(), 'waiting').find(({ key }) => key === 'waiting').shown, true);
});

test('titles and reasons cover odd input and rules the page does not know', () => {
  assert.equal(titleOf({ tool: 'file.read', input: 'path: <missing>' }), 'Read a file with no name given');
  assert.equal(titleOf({ tool: 'file.write', input: 'new note: a (content not logged).txt (content not logged)' }), 'Create a (content not logged).txt');
  assert.equal(titleOf({ tool: 'network.fetch', input: 'GET invalid URL' }), 'Fetch from an invalid address');
  assert.equal(titleOf({ tool: 'network.fetch', input: 'Invalid input' }), 'Fetch from an unknown address');
  assert.equal(titleOf({ tool: 'mcp.unknown.x' }), 'Use an unknown tool');
  assert.equal(whyOf(event({ decision: 'block', ruleId: 'DENY_NEW_THING', reason: 'A new reason.' })), 'A new reason.');
  assert.equal(whyOf(event({ decision: 'block', ruleId: 'constructor', reason: '' })), 'No reason recorded');
});

test('new rows wait while the list is in use, and existing rows still update', () => {
  const shown = [event({ id: '1', outcome: 'pending' }), event({ id: '2' })];
  const latest = [event({ id: '3' }), event({ id: '1' }), event({ id: '2' })];
  const held = chooseRows(shown, latest, true);
  assert.deepEqual(held.rows.map(item => [item.id, item.outcome]), [['1', 'success'], ['2', 'success']]);
  assert.equal(held.newer, 1);
  assert.deepEqual(chooseRows(shown, latest, false), { rows: latest, newer: 0 });
});

test('the page says when the log holds more than it loaded', () => {
  const items = [{ auditEventCount: 2 }, { auditEventCount: 1 }];
  assert.equal(hasOlderRecords(3, items), false);
  assert.equal(hasOlderRecords(4, items), true);
});

test('every current rule is grouped, and an unknown one still appears', () => {
  const extra = [{ id: 'DENY_NEW_THING', description: 'A new block.' }, { id: 'SOMETHING_ELSE', description: 'Another kind.' }];
  const groups = groupRules([...POLICIES, ...extra]);
  assert.deepEqual(groups.map(({ title }) => title), ['Allowed', 'Asks you first', 'Always blocked', 'Other rules']);
  const rules = groups.flatMap(({ title, rules }) => rules.map(rule => ({ title, ...rule })));
  assert.equal(rules.length, POLICIES.length + extra.length);
  const find = id => rules.find(rule => rule.id === id);
  assert.deepEqual([find('DENY_NEW_THING').title, find('DENY_NEW_THING').text], ['Always blocked', 'A new block.']);
  assert.equal(find('SOMETHING_ELSE').text, 'Another kind.');
  assert.deepEqual([find('DENY_LINKED_FILE').title, find('REQUIRE_NOTE_APPROVAL').title], ['Always blocked', 'Asks you first']);
  for (const { id, description } of POLICIES) assert.notEqual(find(id).text, description, `${id} needs plain wording`);
});

test('the heading and the cat follow the state, and the cat celebrates only an approval', () => {
  assert.match(headingFor(1).title, /^One request/);
  assert.match(headingFor(3).title, /^3 requests/);
  assert.match(headingFor(0).title, /^Nothing/);
  const card = (phase, changedAt = 1) => ({ id: phase, request: pending(phase), phase, changedAt });
  const mood = (cards, state = 'ok') => catFor({ health: { state }, cards, now: START }).mood;
  assert.equal(mood([card('waiting')]), 'waiting');
  assert.equal(catFor({ health: { state: 'ok' }, cards: [card('waiting')], now: START }).detail, '1:30 left to answer');
  assert.equal(mood([card('created'), card('waiting')]), 'waiting');
  assert.equal(mood([card('denied', 1), card('created', 2)]), 'approved');
  for (const phase of ['denied', 'expired', 'cancelled', 'stopped', 'closed', 'lost', 'failed', 'unconfirmed']) assert.equal(mood([card(phase)]), 'calm', phase);
  assert.equal(mood([], 'failed'), 'alarm');
  assert.equal(mood([card('waiting')], 'unreachable'), 'still');
  assert.equal(mood([], 'unclear'), 'still');
});

test('what was chosen and typed is kept as it was, and anything unusable is ignored', () => {
  assert.deepEqual(readPlace(writePlace({ filter: 'failed', onlyApprovals: true, detail: 1 }, 'Read "a"\n<b>')), { filter: 'failed', onlyApprovals: true, prompt: 'Read "a"\n<b>' });
  assert.equal(readPlace(writePlace({ filter: 'all', onlyApprovals: false }, '')).prompt, '');
  const fresh = { filter: 'all', onlyApprovals: false, prompt: null };
  for (const saved of [null, '', 'no', 'null', '[]', '{"filter":"nope","onlyApprovals":"yes","prompt":3}', '{"filter":"constructor"}']) assert.deepEqual(readPlace(saved), fresh, String(saved));
});

test('the cat looks around during the demo only when nothing needs attention', () => {
  const card = (phase, changedAt) => ({ id: phase, phase, changedAt, request: pending(phase) });
  const cat = (cards, state = 'ok') => catFor({ health: { state }, cards, now: START, demo: true });
  assert.deepEqual(cat([]), { mood: 'looking', title: 'Looking at the demo', detail: 'Nothing is waiting' });
  // What happened to a request stays in words.
  assert.deepEqual(cat([card('expired')]), { mood: 'looking', title: 'The request expired', detail: 'Nothing was created' });
  // Everything else looks and reads as it does without the demo.
  for (const [cards, state] of [[[card('waiting')]], [[card('denied', 1), card('waiting')]], [[card('created')]], [[card('approved')]], ...['failed', 'unreachable', 'unclear', 'nolist', 'checking'].map(name => [[], name])]) {
    assert.deepEqual(cat(cards, state), catFor({ health: { state: state ?? 'ok' }, cards, now: START }), state ?? cards.at(-1).phase);
  }
});

test('the cat waves back only when nothing needs attention and it may move', () => {
  const free = { mood: 'calm', paused: false, reduced: false };
  for (const mood of ['calm', 'looking', 'watching']) assert.equal(canWave({ ...free, mood }), true, mood);
  for (const mood of ['waiting', 'approved', 'alarm', 'still', undefined]) assert.equal(canWave({ ...free, mood }), false, String(mood));
  assert.equal(canWave({ ...free, paused: true }), false);
  assert.equal(canWave({ ...free, reduced: true }), false);
});

test('page addresses, the model status and the cat choice are read safely', () => {
  assert.deepEqual(['#activity', '#try', '', '#nope', '#constructor'].map(viewFromHash), ['activity', 'try', 'requests', 'requests', 'requests']);
  assert.match(agentStatus({ ready: true, reachable: true, model: 'm' }).title, /^Ready/);
  assert.match(agentStatus({ ready: false, reachable: true, model: 'm' }).detail, /ollama pull m/);
  assert.match(agentStatus({ ready: false, reachable: false, model: 'm' }).title, /offline/);
  assert.deepEqual(readChoice(null), { paused: false, hidden: false });
  assert.deepEqual(readChoice(writeChoice({ paused: true, hidden: true })), { paused: true, hidden: true });
  assert.deepEqual(labelsFor({ paused: true, hidden: true }), { pause: 'Play', hide: 'Show the cat' });
});
