/*
 * The number of waiting requests in the menu of the case study. It only reads, and
 * shows nothing at all unless the gateway has just given a usable answer.
 */
import { readCheck, readList, secondsLeft } from './dashboard-model.mjs';

// The longest an answer may be shown: the pause after it, and the longest wait for the next.
const PAUSE = 3000, TIMEOUT = 4000, FRESH = PAUSE + TIMEOUT;

/** The requests that can still be answered. None unless the log also passed its check, as on the dashboard. */
export function waitingIn(check, list) {
  if (readCheck(check.status, check.data).type !== 'passed') return [];
  return readList(list).pending ?? [];
}
export const stillOpen = (requests, now) => requests.filter(({ expiresAt }) => secondsLeft(expiresAt, now) > 0);

async function get(path) {
  const reply = await fetch(path, { signal: AbortSignal.timeout(TIMEOUT) });
  return { ok: reply.ok, status: reply.status, data: await reply.json().catch(() => null) };
}

export function startCount() {
  const badge = document.getElementById('badge'), number = document.getElementById('badge-count');
  let requests = [], answeredAt = 0, turn = 0, nextAsk, nextShow;
  const show = () => {
    clearTimeout(nextShow);
    const now = Date.now(), old = answeredAt + FRESH;
    // A page that was asleep or in the background may hold an old answer.
    requests = now > old ? [] : stillOpen(requests, now);
    // On its own clock, so a request that runs out goes even while the gateway is slow to answer.
    if (requests.length) nextShow = setTimeout(show, Math.min(old, ...requests.map(({ expiresAt }) => Date.parse(expiresAt))) - now + 50);
    number.textContent = requests.length || '';
    badge.hidden = !requests.length;
  };
  async function ask() {
    const mine = ++turn;
    clearTimeout(nextAsk);
    show();
    if (document.hidden) return;
    let answer = [];
    try { answer = waitingIn(...await Promise.all([get('/api/audit/incidents'), get('/api/approvals')])); } catch { /* no answer, no number */ }
    if (mine !== turn) return;
    requests = answer;
    answeredAt = Date.now();
    show();
    nextAsk = setTimeout(ask, PAUSE);
  }
  document.addEventListener('visibilitychange', ask);
  window.addEventListener('pageshow', event => { if (event.persisted) ask(); });
  ask();
}
