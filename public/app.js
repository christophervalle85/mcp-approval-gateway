import {
  AWAY, VIEWS, agentStatus, capitalize, catFor, chooseRows, clock, createOrder, demoSummary, filtersFor, groupRules,
  hasOlderRecords, headingFor, hiddenCharacters, hiddenWarning, incidentFor, isDeliberateClick, isOpen, lastResultSentence,
  lineCount, lineLabel, looksMarked, markHidden, mergeRequests, neededApproval, nextHealth, nextList, oldFinished, pausedNote, readCheck,
  readList, readPlace, resultOf, screenFor, secondsLeft, settleRequests, statusOf, stepsOf, titleOf, viewFromHash, visibleText, whyOf, writePlace
} from './dashboard-model.mjs';
import { startCat } from './cat.mjs';

const state = {
  view: viewFromHash(location.hash), screen: 'checking',
  health: { state: 'checking', misses: 0 }, list: { state: 'checking', misses: 0 },
  items: [], rows: [], recent: [], cards: [], pending: [], last: null,
  filter: 'all', onlyApprovals: false, detail: null, demo: false
};
const $ = id => document.getElementById(id);
const all = selector => [...document.querySelectorAll(selector)];
// Text is only written when it changed, so a refresh can't clear a selection.
const text = (node, value) => { if (node.textContent !== String(value)) node.textContent = String(value); };
const make = (tag, className = '', label = '') => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (label) node.textContent = label;
  return node;
};
/** Text from an agent, with characters that can't be seen shown as markers. */
const written = new WeakMap();
function agentText(node, value) {
  if (written.get(node) === value) return node;
  written.set(node, value);
  node.replaceChildren(...markHidden(value).map(part => part.mark ? marker(part.mark) : part));
  return node;
}
/** Named, so a screen reader can tell a marker from the same letters typed in the text. */
function marker(mark) {
  const node = make('span', 'hidden-mark', `[${mark}]`);
  node.setAttribute('role', 'img');
  node.setAttribute('aria-label', `Hidden character ${mark}`);
  return node;
}
const button = (className, label) => Object.assign(make('button', className, label), { type: 'button' });
/** Text with `commands` in backticks. */
const withCode = (node, value) => node.replaceChildren(...value.split('`').map((part, i) => i % 2 ? make('code', '', part) : part));

const ICONS = { ok: 'M3 8l3.500 3.500 6-7', no: 'M4 4l8 8M12 4l-8 8', odd: 'M8 3v6M8 12.500v.1', sim: 'M3 8h10', wait: 'M3.500 8h.1M8 8h.1M12.500 8h.1' };
function icon(tone) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  path.setAttribute('d', ICONS[tone]);
  svg.append(path);
  return svg;
}
function setStatus(node, { label, tone }) {
  if (node.dataset.shown === `${tone} ${label}`) return;
  node.dataset.shown = `${tone} ${label}`;
  node.className = `st ${tone}`;
  node.replaceChildren(icon(tone), ...(label ? [label] : []));
}
const status = value => { const node = make('span'); setStatus(node, value); return node; };
function announce(message) {
  if (state.screen !== 'ok') return;
  const node = make('p', '', message);
  $('announcer').append(node);
  setTimeout(() => node.remove(), 20000);
}

/* Talking to the gateway */

// The regular polls give up early, so a gateway that hangs is noticed within seconds.
const POLL = { timeout: 4000 };
async function request(path, { body, timeout = 10000 } = {}) {
  const response = await fetch(path, {
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    ...(timeout ? { signal: AbortSignal.timeout(timeout) } : {})
  });
  const raw = await response.text();
  let data = null;
  try { data = JSON.parse(raw); } catch { /* not a reply this page understands */ }
  return { ok: response.ok, status: response.status, data };
}
/** Run a task again after it ends, so two polls of the same kind never overlap. */
function repeat(task, pause) {
  let running = false, again = false, timer;
  return async function run() {
    if (running) { again = true; return; }
    running = true;
    clearTimeout(timer);
    try { await task(); } catch (error) { console.error(error); }
    running = false;
    if (again) { again = false; run(); } else timer = setTimeout(run, pause);
  };
}

const healthOrder = createOrder(), pendingOrder = createOrder();
const unanswered = error => ({ type: 'unreachable', slow: error.name === 'TimeoutError' });

async function askCheck(options) {
  try {
    const reply = await request('/api/audit/incidents', options);
    return readCheck(reply.status, reply.data);
  } catch (error) { return unanswered(error); }
}
async function readLog() {
  const check = await askCheck(POLL);
  if (check.type !== 'passed') return { check };
  try {
    const reply = await request('/api/activity?limit=300', POLL);
    if (reply.ok && Array.isArray(reply.data?.activity)) return { check, items: reply.data.activity };
    // The log was refused after passing its check, so ask again what is wrong.
    const second = await askCheck(POLL);
    return { check: second.type === 'passed' ? { type: 'unclear' } : second };
  } catch (error) { return { check: unanswered(error) }; }
}
const pollLog = repeat(async () => {
  const turn = healthOrder.start(), startedAt = Date.now();
  const { check, items } = await readLog();
  if (!healthOrder.accept(turn)) return;
  if (items) {
    state.items = items;
    setCards(settleRequests(state.cards, items, startedAt));
  }
  setHealth(check);
}, 3000);

/** Finished requests that were dismissed. A list asked for earlier must not bring them back. */
const cleared = new Set();
const pollPending = repeat(async () => {
  const turn = pendingOrder.start();
  let check;
  try { check = readList(await request('/api/approvals', POLL)); } catch (error) { check = unanswered(error); }
  if (!pendingOrder.accept(turn)) return;
  state.list = nextList(state.list, check);
  if (check.type === 'passed') {
    state.pending = check.pending;
    if (state.health.state !== 'failed') mergePending(turn);
  }
  if (check.type !== 'passed' || ['unreachable', 'unclear'].includes(state.health.state) ||
    state.cards.some(card => card.phase === 'settling')) pollLog();
  changeScreen();
  render();
}, 1500);
const mergePending = turn => setCards(mergeRequests(state.cards, state.pending.filter(({ id }) => !cleared.has(id)), Date.now(), turn));

async function loadRules() {
  try {
    const reply = await request('/api/policies');
    if (!reply.ok || !Array.isArray(reply.data?.policies)) throw new Error('No rules in the reply.');
    renderRules(reply.data.policies);
  } catch {
    if (!$('rule-list').querySelector('.group')) $('rule-list').replaceChildren(make('p', 'empty', 'The rules couldn’t be loaded. This page tries again when you come back to it.'));
  }
}

/* State changes */

function setHealth(check) {
  const before = state.health.state;
  state.health = nextHealth(state.health, check);
  // The cards were cleared when the check failed.
  if (before === 'failed' && state.health.state === 'ok') mergePending();
  changeScreen();
  render();
}
/** One of: the pages, a failed check, no usable answer. Nothing from one shows on another. */
let place = null, shownCode;
function changeScreen() {
  const before = state.screen, now = screenFor(state.health, state.list), { code } = state.health;
  if (now === before && code === shownCode) return;
  state.screen = now;
  shownCode = code;
  const active = document.activeElement;
  const inMain = $('main').contains(active) || $('details').open;
  if (before === 'ok') place = { y: scrollY, active: $('details').open ? null : active };
  if (now !== 'ok') {
    $('details').close();
    $('announcer').replaceChildren();
  }
  if (now === 'failed') {
    Object.assign(state, { items: [], rows: [], recent: [], cards: [], last: null, detail: null });
    place = null;
    activityPage.style.minHeight = '';
    const incident = incidentFor(code);
    text($('failed-title'), incident.title);
    text($('failed-text'), incident.text);
    text($('failed-code'), code);
    $('failed-steps').replaceChildren(...incident.steps.map(([title, detail]) => {
      const item = make('li'), line = make('span');
      withCode(line, detail);
      item.append(make('b', '', title), line);
      return item;
    }));
  }
  const away = AWAY[now];
  if (away) {
    text($('away-title'), away[0]);
    text($('away-text'), away[1]);
  }
  $('checking').hidden = now !== 'checking';
  $('foot').hidden = now === 'checking';
  $('failed').hidden = now !== 'failed';
  $('away').hidden = !away;
  showView();
  if (now === 'failed' || away) {
    scrollTo(0, 0);
    if (inMain) $(now === 'failed' ? 'failed-title' : 'away-title').focus({ preventScroll: true });
  }
  if (now === 'ok') {
    loadRules();
    checkModel();
    if (before !== 'checking') comeBack(before, inMain || active === document.body);
    restartGuard();
  }
}
/** After an outage, return to the same place, or to the page heading when that place is gone. */
function comeBack(before, focus) {
  render();
  if (place) scrollTo(0, place.y);
  const last = place?.active;
  place = null;
  if (focus) {
    if (last !== document.body && $('main').contains(last)) last.focus({ preventScroll: true });
    if (document.activeElement !== last || last === document.body) currentHeading().focus({ preventScroll: true });
  }
  const { title } = headingFor(state.cards.filter(isOpen).length);
  announce(`${before === 'failed' ? 'The audit log passed its check.' : 'The gateway is answering again.'} ${title}.`);
}

const warned = new Set();
function setCards(next) {
  const previous = new Map(state.cards.map(card => [card.id, card]));
  state.cards = next.map(card => {
    const old = previous.get(card.id);
    if (old === card) return card;
    if (!old) {
      state.last = null;
      const seconds = secondsLeft(card.request.expiresAt, Date.now());
      announce(`New request: create ${visibleText(card.request.filename)}. ${seconds} seconds to answer.`);
      if (seconds <= 30) warned.add(card.id);
      return { ...card, changedAt: Date.now() };
    }
    if (isOpen(card) && card.note) announce(card.note);
    if (old.phase === card.phase) return card;
    if (!isOpen(card) && card.phase !== 'settling') announce(resultOf(card).text);
    return { ...card, changedAt: Date.now() };
  });
  for (const id of warned) if (!state.cards.some(card => card.id === id)) warned.delete(id);
}
const changeCard = (id, changes) => {
  setCards(state.cards.map(card => card.id === id ? { ...card, ...changes } : card));
  render();
};

async function decide(id, decision) {
  const find = () => state.cards.find(card => card.id === id);
  const card = find();
  if (card?.phase !== 'waiting' || !secondsLeft(card.request.expiresAt, Date.now())) return;
  changeCard(id, { phase: 'sending', answer: decision, note: '' });
  if (decision === 'approve') {
    // Never approve on a log that has just stopped passing its check.
    const turn = healthOrder.start(), check = await askCheck();
    if (healthOrder.accept(turn) && check.type !== 'passed') setHealth(check);
    if (find()?.phase !== 'sending') return;
    if (check.type !== 'passed' || state.screen !== 'ok') {
      changeCard(id, { phase: 'waiting', answer: null, note: 'The log couldn’t be checked, so nothing was sent. Please try again.' });
      return;
    }
  }
  try {
    const reply = await request(`/api/approvals/${id}/decision`, { body: { decision } });
    if (reply.ok) changeCard(id, { phase: decision === 'approve' ? 'approved' : 'denied' });
    else if (reply.status === 409) changeCard(id, { phase: 'settling', goneAt: Date.now(), answer: null });
    else changeCard(id, { phase: 'waiting', answer: null, note: `The gateway refused that answer: ${reply.data?.error ?? `error ${reply.status}`}` });
  } catch {
    changeCard(id, { phase: 'unsure', unsureAt: pendingOrder.last(), note: 'The gateway didn’t confirm your answer. Checking…' });
  }
  pollPending();
  pollLog();
}

/* Drawing */

/**
 * What is being read: the focused or selected part, then the one under the pointer, then the middle of the window.
 * The choices on Activity count only while all of them are in view. Past that, the list is being read.
 */
function readingPoint() {
  const allChoices = $('filters').getBoundingClientRect().top >= 0 && document.querySelector('.list-options').getBoundingClientRect().bottom <= innerHeight;
  const inside = (top, bottom) => node => {
    const box = node.getBoundingClientRect();
    if (!allChoices && node.matches('.filters, .list-options')) return false;
    return shown(node) && box.bottom > top && box.top < bottom;
  };
  const parts = all('main .filters, main .list-options, main .sec, main .req, main .facts, main pre, main .act, main tbody tr, main .group li, main .try, main .scope').reverse();
  const visible = parts.filter(inside(0, innerHeight)), selection = getSelection();
  const used = visible.find(node => node.contains(document.activeElement)) ??
    (selection.isCollapsed ? null : visible.find(node => node.contains(selection.focusNode)));
  // At the top of the page a new request should come into view, not be scrolled past.
  if (used || scrollY === 0) return used;
  return visible.find(node => node.matches(':hover')) ?? visible.find(inside(innerHeight / 2, innerHeight / 2 + 1)) ?? visible.at(-1);
}
const shown = node => node.getClientRects().length > 0;
/** Where a card and its buttons are in the window. Hidden is infinitely far from any place, and the same as hidden. */
const placeOf = ({ root, deny, approve }) => [root, deny, approve].flatMap(node => {
  const { top, left } = node.getBoundingClientRect();
  return shown(node) ? [top, left] : [Infinity, Infinity];
});
/** Change the page without moving what is being read, and note which cards or buttons moved anyway. */
function keepPlace(draw, anchor = readingPoint()) {
  const places = new Map([...cardViews.values()].map(view => [view, placeOf(view)]));
  const top = anchor?.getBoundingClientRect().top;
  draw();
  if (anchor?.isConnected && shown(anchor)) {
    const moved = anchor.getBoundingClientRect().top - top;
    if (Math.abs(moved) >= 1) scrollBy({ top: moved, behavior: 'instant' });
  }
  for (const view of cardViews.values()) {
    const before = places.get(view), after = placeOf(view);
    if (!before || after.some((at, i) => Math.abs(at - before[i]) >= 1)) view.movedAt = performance.now();
  }
  renderJump();
}
function render(anchor) {
  keepPlace(() => {
    if (state.screen === 'ok') {
      dropOldCards();
      renderCards();
      renderLists();
      refreshDetails();
    } else if (state.screen === 'failed') {
      renderCards();
      placeNodes($('recent').tBodies[0], []);
      placeNodes($('activity-table').tBodies[0], []);
      const note = state.list.state === 'ok' ? pausedNote(state.pending.length) : '';
      text($('failed-paused'), note);
      $('failed-paused').hidden = !note;
    }
    renderFrame();
  }, anchor);
}

/** The menu, the page title and the cat. */
function renderFrame() {
  const { screen } = state, waiting = screen === 'ok' ? state.cards.filter(isOpen).length : 0;
  $('badge').hidden = !waiting;
  text($('badge-count'), waiting || '');
  const page = { failed: 'Log check failed', unreachable: 'Can’t reach the gateway', unclear: 'Check unavailable', nolist: 'Can’t load the requests' }[screen] ?? VIEWS[state.view];
  const title = `${waiting ? `(${waiting}) ` : ''}${page} · MCP Approval Gateway`;
  if (document.title !== title) document.title = title;
  const cat = catFor({ health: { state: screen }, cards: state.cards, now: Date.now(), demo: state.demo });
  if ($('cat').dataset.mood !== cat.mood) $('cat').dataset.mood = cat.mood;
  text($('cat-title'), cat.title);
  text($('cat-detail'), cat.detail);
  $('agent-asks').hidden = !state.cards.some(card => isOpen(card) && card.request.agentId === 'ollama-agent-01');
}
/** A way to a waiting request when none is in the window. It floats, so it moves nothing. */
const inWindow = node => {
  const { top, bottom } = node.getBoundingClientRect(), menu = document.querySelector('nav');
  // On phones the menu covers the bottom of the window.
  const end = getComputedStyle(menu).position === 'fixed' ? menu.getBoundingClientRect().top : innerHeight;
  return shown(node) && bottom > 0 && top < end;
};
const jump = { movedAt: 0 };
function renderJump() {
  const roots = state.view === 'requests' && state.screen === 'ok'
    ? state.cards.filter(isOpen).map(card => cardViews.get(card.id)?.root).filter(Boolean) : [];
  const hidden = !roots.length || roots.some(inWindow);
  if (!hidden && $('jump').hidden) jump.movedAt = performance.now();
  $('jump').hidden = hidden;
  if (!hidden) text($('jump'), roots.length === 1 ? 'Show the waiting request' : 'Show the waiting requests');
  // Room to scroll the end of the page past the button. It goes once the end is out of sight, so nothing jumps.
  const { scrollHeight } = document.documentElement, atEnd = state.view === 'requests' && scrollY + innerHeight > scrollHeight - 80;
  if (!hidden || !atEnd) document.body.classList.toggle('jump-room', !hidden);
}
function showWaiting() {
  const card = state.cards.find(isOpen);
  if (!card) return;
  const { root } = cardViews.get(card.id);
  root.scrollIntoView({ block: 'start', behavior: 'instant' });
  root.focus({ preventScroll: true });
  restartGuard();
  renderJump();
}
$('jump').addEventListener('click', event => { if (deliberate(event, jump)) showWaiting(); });
// On Requests, its own menu link would do nothing.
for (const link of all('nav a')) link.addEventListener('click', () => {
  if (link.hash === '#requests' && state.view === 'requests' && state.screen === 'ok') showWaiting();
});
addEventListener('scroll', renderJump, { passive: true });
// Turning a phone or resizing the window puts something else under the finger.
addEventListener('resize', () => {
  for (const view of cardViews.values()) keepNoteHeight(view, 0);
  restartGuard();
  renderJump();
});

/** Put nodes in order while touching only what is out of place, so focus and selection survive. */
function placeNodes(parent, nodes) {
  const wanted = new Set(nodes);
  for (const node of [...parent.children]) if (!wanted.has(node)) node.remove();
  nodes.forEach((node, i) => { if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null); });
}

const cardViews = new Map();
let pressedAt = 0, shownAt = 0;
/** Call after anything that puts cards under the pointer without moving them on the page. */
const restartGuard = () => { shownAt = performance.now(); };
addEventListener('pointerdown', event => { pressedAt = event.timeStamp; }, { capture: true });
/** Assistive software can click without a press; then the click itself is the press. */
const deliberate = (event, view) => isDeliberateClick({
  detail: event.detail, movedAt: Math.max(view.movedAt, shownAt), pressedAt: event.timeStamp - pressedAt < 5000 ? pressedAt : event.timeStamp
});

function buildCard({ id, request }) {
  const root = make('section', 'req'), facts = make('dl', 'facts'), body = make('div', 'req-body');
  const filename = visibleText(request.filename);
  root.setAttribute('aria-label', `Request to create ${filename}`);
  root.tabIndex = -1;
  const fact = (label, value) => {
    const box = make('div'), data = agentText(make('dd'), value);
    box.append(make('dt', '', label), data);
    facts.append(box);
    return data;
  };
  const name = fact('New file', request.filename);
  name.id = `file-${id}`;
  fact('Folder', 'Demo workspace');
  fact('Asked by', request.agentId);
  const left = fact('Time left', '');
  left.className = 'left';

  const label = make('div', 'lab'), heading = make('h2');
  label.append(heading, make('span', '', lineLabel(lineCount(request.content))));
  const content = agentText(make('pre'), request.content);
  const act = make('div', 'act'), note = make('p'), deny = button('btn', 'Deny'), approve = button('btn go', 'Approve and create file');
  const result = make('div', 'result'), mark = make('span', 'st'), said = make('p'), dismiss = button('link-btn quiet', 'Dismiss');
  result.tabIndex = -1;
  result.hidden = true;
  result.append(mark, said);
  dismiss.hidden = true;
  dismiss.setAttribute('aria-label', `Dismiss ${filename}`);
  act.append(note, deny, approve, result, dismiss);
  body.append(label);
  const warning = hiddenWarning(hiddenCharacters(request.content), looksMarked(request.content));
  if (warning) body.append(make('p', 'warn', warning));
  body.append(content, act);
  root.append(facts, body);

  const view = { root, left, heading, act, note, deny, approve, result, mark, said, dismiss, noteHeight: 0, movedAt: performance.now() };
  for (const [control, decision] of [[deny, 'deny'], [approve, 'approve']]) {
    control.setAttribute('aria-describedby', name.id);
    control.addEventListener('click', event => {
      if (control.getAttribute('aria-disabled') === 'true') return;
      if (deliberate(event, view)) decide(id, decision);
      else changeCard(id, { note: 'That click came just as the page changed, so nothing was sent. Please choose again.' });
    });
  }
  dismiss.addEventListener('click', event => {
    if (!deliberate(event, view)) return;
    clearCards(card => card.id === id);
    currentHeading().focus({ preventScroll: true });
  });
  return view;
}
/** The note never gets shorter, as a shorter page can slide the buttons down. */
function keepNoteHeight(view, height) {
  view.noteHeight = height;
  view.note.style.minHeight = height ? `${height}px` : '';
}
function drawCard(view, card) {
  const open = isOpen(card), seconds = secondsLeft(card.request.expiresAt, Date.now());
  const ended = { denied: 'Answered', expired: 'Ran out', closed: 'Closed', cancelled: 'Closed', stopped: 'Closed', lost: 'Closed', settling: 'Closed' };
  text(view.left, open ? clock(seconds) : ended[card.phase] ?? 'Answered');
  view.left.classList.toggle('low', open && seconds <= 30);
  text(view.heading, open ? 'Exactly what will be written' : 'What it asked to write');
  const ready = card.phase === 'waiting' && seconds > 0;
  for (const control of [view.deny, view.approve]) {
    if (ready) control.removeAttribute('aria-disabled');
    else control.setAttribute('aria-disabled', 'true');
  }
  text(view.note, card.phase === 'sending' ? 'Sending your answer…'
    : card.phase === 'waiting' && !seconds ? 'Time is up. Checking what happened…'
      : card.note || 'Approving allows this one file, once.');
  const { height } = view.note.getBoundingClientRect();
  if (height > view.noteHeight) keepNoteHeight(view, height);
  if (!open) {
    const { tone, text: said } = resultOf(card);
    if (view.result.hidden) {
      const focused = view.act.contains(document.activeElement);
      // Keep the height, so the next request can't slide up under the pointer.
      if (view.act.offsetHeight) view.act.style.minHeight = `${view.act.offsetHeight}px`;
      for (const node of [view.note, view.deny, view.approve]) node.hidden = true;
      view.result.hidden = view.dismiss.hidden = false;
      view.root.classList.add('done');
      view.movedAt = performance.now();
      if (focused) view.result.focus({ preventScroll: true });
    }
    setStatus(view.mark, { label: '', tone });
    text(view.said, said);
  }
}
function renderCards() {
  for (const [id, view] of cardViews) {
    if (!state.cards.some(card => card.id === id)) { view.root.remove(); cardViews.delete(id); }
  }
  for (const card of state.cards) {
    if (!cardViews.has(card.id)) cardViews.set(card.id, buildCard(card));
    drawCard(cardViews.get(card.id), card);
  }
  placeNodes($('cards'), state.cards.map(card => cardViews.get(card.id).root));

  const waiting = state.cards.filter(isOpen).length;
  const chosen = waiting === 0 ? 'none' : waiting === 1 ? 'one' : 'many';
  const none = headingFor(0), after = !state.cards.length && state.last ? lastResultSentence(state.last) : '';
  const texts = { none: { ...none, lead: `${after} ${none.lead}`.trim() }, one: headingFor(1), many: headingFor(Math.max(2, waiting)) };
  const focused = $('heading').contains(document.activeElement);
  $('heading').classList.toggle('steady', state.cards.length > 0);
  for (const box of $('heading').children) {
    const { title, lead } = texts[box.dataset.for];
    text(box.children[0], title);
    text(box.children[1], lead);
    box.classList.toggle('off', box.dataset.for !== chosen);
  }
  if (focused) currentHeading().focus({ preventScroll: true });
}
function forget(gone) {
  for (const { id } of gone) cleared.add(id);
  state.cards = state.cards.filter(card => !gone.includes(card));
}
/** Forget finished cards, but keep the last result for the heading. */
function clearCards(match) {
  const gone = state.cards.filter(card => !isOpen(card) && match(card));
  if (!gone.length) return;
  state.last = gone.at(-1);
  forget(gone);
  $('older-results').hidden = true;
  render();
}
/** A page left open all day keeps only its newest results. Cards in the window or in use stay. */
function dropOldCards() {
  const selection = getSelection();
  const gone = oldFinished(state.cards, ({ id }) => {
    const root = cardViews.get(id)?.root;
    return !root || inWindow(root) || root.contains(document.activeElement) || (!selection.isCollapsed && root.contains(selection.focusNode));
  });
  if (!gone.length) return;
  forget(gone);
  $('older-results').hidden = false;
}

const activityPage = $('filters').closest('[data-view]');
const lists = [
  { table: $('recent'), empty: $('recent-empty'), views: new Map() },
  { table: $('activity-table'), empty: $('activity-empty'), views: new Map() }
];
/** Someone is pointing at, focused in, or selecting from this list. */
function inUse(table) {
  const selection = getSelection();
  return table.matches(':hover') || table.contains(document.activeElement) ||
    (!selection.isCollapsed && selection.rangeCount > 0 && selection.getRangeAt(0).intersectsNode(table)) ||
    ($('details').open && table.contains(opener));
}
const waitingIds = () => new Set(state.cards.filter(isOpen).map(card => card.id));

function renderLists(catchUp = false) {
  const waiting = waitingIds();
  const [recent, activity] = lists;
  const latest = state.items.filter(item => !waiting.has(item.id)).slice(0, 6);
  const held = [chooseRows(state.recent, latest, !catchUp && inUse(recent.table)), chooseRows(state.rows, state.items, !catchUp && inUse(activity.table))];
  state.recent = held[0].rows;
  state.rows = held[1].rows;
  held.forEach(({ newer }, i) => {
    const control = lists[i].table.closest('[data-view]').querySelector('[data-newer]');
    control.classList.toggle('on', newer > 0);
    if (!newer) return;
    text(control.querySelector('[data-count]'), newer);
    text(control.querySelector('[data-noun]'), newer === 1 ? ' request' : ' requests');
  });
  drawRows(recent, state.recent, waiting);
  const any = state.items.length + state.cards.length > 0;
  recent.empty.hidden = any;
  $('recent-waiting').hidden = !any || state.recent.length > 0;

  const listed = state.onlyApprovals ? state.rows.filter(neededApproval) : state.rows;
  // Each button is as wide as its largest count in bold, and the checkbox hides none, so a choice moves no button.
  const largest = filtersFor(state.rows, waiting, state.filter);
  filtersFor(listed, waiting, state.filter).forEach(({ key, label, count }, i) => {
    const control = filterButtons.get(key);
    control.hidden = !largest[i].shown;
    text(control, `${label} ${count}`);
    control.setAttribute('data-widest', `${label} ${largest[i].count}`);
    control.setAttribute('aria-pressed', String(key === state.filter));
  });
  const matching = listed.filter(item => state.filter === 'all' || statusOf(item, waiting).key === state.filter);
  drawRows(activity, matching, waiting);
  activity.empty.hidden = matching.length > 0;
  text(activity.empty, state.items.length ? 'No requests match these choices.' : 'No requests have come through the gateway yet. Open Try it to send some.');

  const { records, checkpoint } = state.health;
  text($('seal-text'), records === 0 ? 'It is empty.' :
    `Every record matches its seal.${checkpoint === 'verified' ? ' The log also matches its outside checkpoint.' : ''}`);
  const older = hasOlderRecords(records, state.items);
  $('activity-more').hidden = !older;
  if (older) text($('activity-more'), `These are the newest ${state.items.length} requests. The counts cover only these. Older ones are still in the log, which holds ${records.toLocaleString()} records.`);
}
function buildRow(id, list) {
  const row = make('tr');
  const [time, what, result, why, risk] = ['time', 'what', 'result', 'why', 'risk'].map(name => make('td', `c-${name}`));
  const stamp = make('time'), day = make('span'), hour = document.createTextNode('');
  stamp.append(day, hour);
  time.append(stamp);
  const open = button('open-row', ''), tool = make('code'), mark = make('span');
  open.setAttribute('aria-haspopup', 'dialog');
  what.append(open, tool);
  result.append(mark);
  row.append(time, what, result, why, risk);
  // The stacked layout on phones drops table roles in some browsers.
  row.setAttribute('role', 'row');
  for (const cell of row.children) cell.setAttribute('role', 'cell');
  const view = { row, stamp, day, hour, open, tool, mark, why, risk, item: null };
  row.addEventListener('click', event => {
    if (!event.target.closest('button') && !getSelection().isCollapsed) return;
    openDetails(view.item, open);
  });
  list.views.set(id, view);
  return view;
}
function drawRows(list, items, waiting) {
  const wanted = new Set(items.map(item => item.id));
  for (const id of list.views.keys()) if (!wanted.has(id)) list.views.delete(id);
  placeNodes(list.table.tBodies[0], items.map(item => {
    const view = list.views.get(item.id) ?? buildRow(item.id, list);
    const at = new Date(item.timestamp), today = at.toDateString() === new Date().toDateString();
    view.item = item;
    if (view.stamp.dateTime !== item.timestamp) view.stamp.dateTime = item.timestamp;
    text(view.day, today ? '' : at.toLocaleDateString([], { day: 'numeric', month: 'short', ...(at.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }) }));
    const hour = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    if (view.hour.data !== hour) view.hour.data = hour;
    agentText(view.open, titleOf(item));
    agentText(view.tool, item.tool);
    setStatus(view.mark, statusOf(item, waiting));
    text(view.why, whyOf(item, waiting));
    text(view.risk, capitalize(item.risk));
    return view.row;
  }));
  list.table.hidden = !items.length;
}

/**
 * Change what Activity lists and leave the choices where they are in the window. A shorter list keeps
 * just enough room below it for the page to stay scrolled this far, until the page is left. The room
 * follows the height of the window, so making it smaller and larger again keeps the place too.
 */
function choose(change) {
  const { top, bottom, height } = activityPage.getBoundingClientRect(), below = document.documentElement.scrollHeight - scrollY - bottom;
  activityPage.style.minHeight = `calc(100vh - ${Math.floor(Math.max(innerHeight - height, top + below))}px)`;
  Object.assign(state, change);
  render($('filters'));
}
const filterButtons = new Map(filtersFor([]).map(({ key }) => {
  const control = button('', '');
  control.addEventListener('click', () => choose({ filter: key }));
  $('filters').append(control);
  return [key, control];
}));

$('only-approvals').addEventListener('change', event => choose({ onlyApprovals: event.target.checked }));

/* Details of one request */

let opener = null;
const detailKey = item => `${item.latestEventId ?? item.id} ${statusOf(item, waitingIds()).label}`;
function openDetails(item, from) {
  opener = from;
  drawDetails(item);
  $('details').showModal();
  $('details-body').scrollTop = 0;
}
function refreshDetails() {
  if (!$('details').open || !state.detail) return;
  const item = state.items.find(({ id }) => id === state.detail.id) ?? state.detail.item;
  if (detailKey(item) !== state.detail.key) drawDetails(item);
}
function drawDetails(item) {
  const waiting = waitingIds();
  state.detail = { id: item.id, item, key: detailKey(item) };
  agentText($('details-title'), titleOf(item));
  const part = (title, ...content) => { const node = make('section'); node.append(make('h3', '', title), ...content); return node; };
  const steps = make('ol', 'story');
  for (const { title, time, detail } of stepsOf(item)) {
    const step = make('li');
    step.append(make('b', '', title), ' ', make('time', '', new Date(time).toLocaleTimeString()), agentText(make('p'), detail));
    steps.append(step);
  }
  const story = part('What happened, step by step', steps);
  if (statusOf(item, waiting).label === 'No result yet') story.append(make('p', 'hint', 'The log has no result for this request after this.'));
  const input = agentText(make('pre'), item.input || 'Nothing recorded');
  const facts = make('dl', 'tech');
  const asked = item.agentId ?? 'Not recorded', records = item.events?.length ?? 1;
  for (const [label, value, plain] of [
    ['Asked by', `${asked} (${item.source ?? 'unknown source'})`, true],
    ['Tool', item.tool], ['Rule', item.ruleId],
    ['Risk', `${capitalize(item.risk)}, ${item.riskScore} of 100`, true],
    ['Recorded', new Date(item.timestamp).toLocaleString(), true],
    ['Time taken', `${item.durationMs} ms${neededApproval(item) ? ', including the wait for an answer' : ''}`, true],
    ['Log records', String(records), true],
    ['Request ID', item.id], ['Run ID', item.runId], ['Latest record ID', item.latestEventId ?? item.id]
  ]) facts.append(make('dt', '', label), agentText(make('dd', plain ? '' : 'code'), String(value)));
  $('details-body').replaceChildren(
    part('Result', status(statusOf(item, waiting))),
    part('Why', make('p', '', `${whyOf(item, waiting)}.`), agentText(make('p', 'hint'), item.reason ?? '')),
    part('What was asked', input, make('p', 'hint', 'The log keeps a short summary with secrets removed, not the full request.')),
    story, part('Technical details', facts)
  );
}
$('details-close').addEventListener('click', () => $('details').close());
$('details').addEventListener('click', event => { if (event.target === $('details')) $('details').close(); });
$('details').addEventListener('close', () => {
  state.detail = null;
  if (opener?.isConnected && opener.getClientRects().length) opener.focus({ preventScroll: true });
  opener = null;
  restartGuard();
});

/* Rules */

let rulesShown = '';
function renderRules(policies) {
  if (JSON.stringify(policies) === rulesShown) return;
  rulesShown = JSON.stringify(policies);
  $('rule-list').replaceChildren(...groupRules(policies).map(({ title, rules }) => {
    const group = make('section', 'group'), list = make('ul');
    for (const { id, text: label } of rules) {
      const item = make('li', '', label);
      item.append(make('code', '', id));
      list.append(item);
    }
    group.append(make('h2', '', title), list);
    return group;
  }));
}

/* Try it */

const NO_ANSWER = 'The gateway didn’t answer, so this page can’t tell whether it finished. Any requests it sent are in Activity.';
/** The run is over by now. Anything missing here only makes the summary shorter. */
async function describeDemo(result) {
  if (typeof result?.runId !== 'string') return 'The demo ran. Its requests are in Activity.';
  const { runId, total, blocked, allowed, errors } = result;
  // The reply counts a failed or simulated request as allowed too, so count from the log instead.
  const log = await request(`/api/activity?runId=${encodeURIComponent(runId)}`).catch(() => null);
  const items = log?.ok ? log.data?.activity : null;
  return Array.isArray(items) && items.length === total ? demoSummary(items)
    : `${total} requests sent: ${blocked} blocked and ${allowed} let through, of which ${errors} failed.`;
}
function showOutcome(node, bad) { node.classList.toggle('bad', bad); node.hidden = false; }
/** One pass of the cat looking around. The demo can end within a moment, so the look goes on until a pass would end. */
const LOOK = 3000;
const looking = { since: 0, timer: 0 };
function watchDemo() {
  clearTimeout(looking.timer);
  if (!state.demo) looking.since = performance.now();
  state.demo = true;
  renderFrame();
}
function demoOver() {
  const left = LOOK - (performance.now() - looking.since) % LOOK;
  looking.timer = setTimeout(() => { state.demo = false; renderFrame(); }, left);
}
$('run-demo').addEventListener('click', async () => {
  const control = $('run-demo');
  if (control.getAttribute('aria-disabled') === 'true') return;
  control.setAttribute('aria-disabled', 'true');
  text(control, 'Running the demo…');
  watchDemo();
  let message, bad = false;
  try {
    const reply = await request('/api/demo/run', { body: {}, timeout: 60000 });
    if (reply.ok) message = await describeDemo(reply.data);
    else {
      bad = true;
      message = `The demo didn’t finish. ${reply.data?.error ?? `The gateway answered with error ${reply.status}.`}`;
    }
  } catch {
    bad = true;
    message = NO_ANSWER;
  }
  text($('demo-text'), message);
  $('demo-link').hidden = bad;
  showOutcome($('demo-result'), bad);
  control.removeAttribute('aria-disabled');
  text(control, 'Run the demo');
  pollLog();
  demoOver();
});

async function checkModel() {
  let result;
  try {
    const { data } = await request('/api/agent/status');
    if (typeof data?.model !== 'string') throw new Error('No status in the reply.');
    result = agentStatus(data);
    text($('setup-command'), `ollama pull ${data.model}`);
  } catch { result = { title: 'Model status unknown', detail: 'The gateway couldn’t check it. Try again.' }; }
  text($('model-title'), result.title);
  withCode($('model-detail'), result.detail);
}
$('check-model').addEventListener('click', () => {
  text($('model-title'), 'Checking the model…');
  checkModel();
});
for (const preset of all('[data-prompt]')) preset.addEventListener('click', () => {
  $('prompt').value = preset.dataset.prompt;
  $('prompt').focus();
});
/** What the agent's run came to. */
function showReply(reply, say) {
  if (!reply) say('No answer from the gateway', NO_ANSWER, '', true);
  else if (!reply.ok) {
    say('The agent didn’t finish', reply.data?.error ?? `The gateway answered with error ${reply.status}.`, '', true);
    checkModel();
  } else if (!Array.isArray(reply.data?.events)) say('The agent finished', 'Its answer couldn’t be read. Its requests are in Activity.');
  else {
    const { status: ended, answer, events } = reply.data;
    say(ended === 'finished' ? 'The agent finished' : 'The agent stopped at its limit', answer,
      events.length ? `${events.length === 1 ? 'One request' : `${events.length} requests`} went through the gateway. The text above is the model’s own account; these are the gateway’s records:`
        : 'No requests went through the gateway.');
    $('agent-calls').replaceChildren(...events.map(event => {
      const line = make('li'), open = agentText(button('link-btn', ''), titleOf(event));
      open.addEventListener('click', () => {
        const id = event.approvalId ?? event.id;
        openDetails(state.items.find(item => item.id === id) ?? { ...event, id }, open);
      });
      line.append(open, status(statusOf(event)));
      return line;
    }));
  }
}
$('run-agent').addEventListener('click', async () => {
  const control = $('run-agent'), prompt = $('prompt').value.trim();
  if (control.getAttribute('aria-disabled') === 'true') return;
  const say = (title, answer, count = '', bad = false) => {
    showOutcome($('agent-result'), bad);
    text($('agent-state'), title);
    agentText($('agent-answer'), String(answer ?? ''));
    text($('agent-count'), count);
    $('agent-calls').replaceChildren();
  };
  if (!prompt) {
    say('Nothing was sent', 'Write what the agent should do first.', '', true);
    $('prompt').focus();
    return;
  }
  control.setAttribute('aria-disabled', 'true');
  text(control, 'The agent is working…');
  say('Working…', 'A local model can take a minute or two. Its requests show up in Activity as they happen.');
  let reply = null;
  try { reply = await request('/api/agent/run', { body: { prompt }, timeout: 0 }); } catch { /* no answer */ }
  try { showReply(reply, say); } catch (error) {
    console.error(error);
    say('The run is over', 'Its result couldn’t be shown. Any requests it sent are in Activity.', '', true);
  }
  control.removeAttribute('aria-disabled');
  text(control, 'Send to the agent');
  pollLog();
});

/* Pages */

const currentHeading = () => document.querySelector(`[data-view=${state.view}] ${state.view === 'requests' ? '.heading > :not(.off) ' : ''}h1`);
function showView() {
  for (const section of all('main > [data-view]')) section.hidden = state.screen !== 'ok' || section.dataset.view !== state.view;
  for (const link of all('nav a')) {
    if (link.hash === `#${state.view}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
addEventListener('hashchange', () => {
  const next = viewFromHash(location.hash);
  if (next === state.view) return;
  const inMenu = document.activeElement?.closest?.('nav');
  if ($('details').open) $('details').close();
  if (state.view === 'requests') clearCards(() => true);
  state.view = next;
  place = null;
  activityPage.style.minHeight = '';
  if (next === 'rules' && !rulesShown) loadRules();
  showView();
  render();
  scrollTo(0, 0);
  if (!inMenu && state.screen === 'ok') currentHeading().focus({ preventScroll: true });
  restartGuard();
});
$('skip').addEventListener('click', event => { event.preventDefault(); $('main').focus(); });
for (const control of all('[data-newer]')) control.addEventListener('click', () => {
  renderLists(true);
  const row = control.closest('[data-view]').querySelector('tbody tr'), target = row?.querySelector('.open-row') ?? currentHeading();
  target.focus({ preventScroll: true });
  (row ?? target).scrollIntoView({ block: 'nearest', behavior: 'instant' });
  restartGuard();
});

function tick() {
  if (state.screen !== 'ok') return;
  const now = Date.now(), open = state.cards.filter(isOpen);
  let ended = false;
  for (const card of open) {
    const seconds = secondsLeft(card.request.expiresAt, now);
    if (seconds <= 30 && seconds > 0 && !warned.has(card.id)) {
      warned.add(card.id);
      announce(`${seconds} seconds left to answer the request to create ${visibleText(card.request.filename)}.`);
    }
    if (!seconds) ended = true;
  }
  keepPlace(() => {
    for (const card of open) if (cardViews.has(card.id)) drawCard(cardViews.get(card.id), card);
    renderFrame();
  });
  if (ended) pollPending();
}

// Storage can be switched off; the page then starts afresh each time.
const KEPT = 'gateway-place';
function restorePlace() {
  let saved = null;
  try { saved = sessionStorage.getItem(KEPT); } catch { /* nothing kept */ }
  const { prompt, ...choices } = readPlace(saved);
  Object.assign(state, choices);
  $('only-approvals').checked = choices.onlyApprovals;
  if (prompt !== null) $('prompt').value = prompt;
}
addEventListener('pagehide', () => { try { sessionStorage.setItem(KEPT, writePlace(state, $('prompt').value)); } catch { /* not kept */ } });

restorePlace();
startCat();
$('checking').hidden = false;
showView();
document.fonts?.ready.then(() => { for (const view of cardViews.values()) view.movedAt = performance.now(); });
pollPending();
pollLog();
setInterval(tick, 500);
