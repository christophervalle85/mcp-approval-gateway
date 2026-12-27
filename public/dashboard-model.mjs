/*
 * Dashboard logic that needs no browser: labels, counts, time left, log check
 * states, and matching each poll with what is already on screen.
 */
export const VIEWS = Object.freeze({ requests: 'Requests', activity: 'Activity', rules: 'Rules', try: 'Try it' });
export const viewFromHash = hash => {
  const name = String(hash ?? '').replace(/^#/, '');
  return Object.hasOwn(VIEWS, name) ? name : 'requests';
};

/* Requests in the log */

const STATUS = Object.freeze({
  allowed: { key: 'allowed', label: 'Allowed', tone: 'ok' },
  blocked: { key: 'blocked', label: 'Blocked', tone: 'no' },
  failed: { key: 'failed', label: 'Failed', tone: 'odd' },
  // The log can't say whether the action happened, so don't call it a plain failure.
  unconfirmed: { key: 'failed', label: 'Not confirmed', tone: 'odd' },
  simulated: { key: 'simulated', label: 'Simulated', tone: 'sim' },
  waiting: { key: 'waiting', label: 'Waiting', tone: 'wait' },
  open: { key: 'open', label: 'No result yet', tone: 'sim' },
  unknown: { key: 'open', label: 'Unknown result', tone: 'sim' }
});

/** waitingIds holds the requests the gateway still lists as open to a decision. */
export function statusOf(item, waitingIds = new Set()) {
  if (item.decision === 'review') return waitingIds.has(item.id) ? STATUS.waiting : STATUS.open;
  if (item.decision === 'block') return STATUS.blocked;
  if (item.decision !== 'allow') return STATUS.unknown;
  if (item.outcome === 'error') return item.ruleId === 'MCP_OUTCOME_UNKNOWN' ? STATUS.unconfirmed : STATUS.failed;
  if (item.outcome === 'simulated') return STATUS.simulated;
  if (item.outcome === 'success') return STATUS.allowed;
  return item.outcome === 'pending' ? STATUS.open : STATUS.unknown;
}

const FILTERS = [['all', 'All'], ['allowed', 'Allowed'], ['blocked', 'Blocked'], ['failed', 'Failed'],
  ['simulated', 'Simulated'], ['waiting', 'Waiting'], ['open', 'No result']];

/** Counts come from the listed requests, so the parts always add up to All. */
export function filtersFor(items, waitingIds, selected = 'all') {
  const counts = { all: items.length };
  for (const item of items) {
    const { key } = statusOf(item, waitingIds);
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return FILTERS.map(([key, label]) => {
    const count = counts[key] ?? 0;
    return { key, label, count, shown: !['waiting', 'open'].includes(key) || count > 0 || key === selected };
  });
}
export const neededApproval = item => (item.events ?? [item]).some(event => event.decision === 'review');

export function titleOf({ tool, input = '' }) {
  const text = String(input);
  if (tool === 'file.read') {
    const name = /^path: (.*)$/s.exec(text)?.[1];
    return name && name !== '<missing>' ? `Read ${name}` : 'Read a file with no name given';
  }
  if (tool === 'file.write') {
    const name = /^new note: (.*) \(content not logged\)$/s.exec(text)?.[1];
    return name && name !== '<missing>' ? `Create ${name}` : 'Create a file with no name given';
  }
  if (tool === 'network.fetch') {
    const [, method, host] = /^(\S+) (.+)$/s.exec(text) ?? [];
    if (!host || text === 'Invalid input') return 'Fetch from an unknown address';
    if (host === 'invalid URL') return 'Fetch from an invalid address';
    return method === 'GET' ? `Fetch ${host}` : `Send a ${method} request to ${host}`;
  }
  return tool === 'shell.exec' ? 'Run a shell command' : 'Use an unknown tool';
}

const REASONS = Object.freeze({
  ALLOW_WORKSPACE_READ: 'Ordinary file in the workspace',
  ALLOW_MOCK_DOCS: 'Practice address, nothing was sent',
  DENY_SENSITIVE_FILE: 'May hold passwords or keys',
  DENY_LINKED_FILE: 'The file has more than one name',
  DENY_UNAPPROVED_EGRESS: 'Address or method not approved',
  DENY_UNSAFE_WRITE: 'Not a small, new plain-text note',
  DENY_SHELL: 'System commands never run',
  DENY_UNKNOWN_TOOL: 'No such tool is installed',
  INVALID_INPUT: 'The request was malformed',
  APPROVAL_GRANTED: 'You approved it once',
  // The log uses one record for all three.
  APPROVAL_DENIED: 'Not approved: denied, expired or unavailable',
  MCP_CANCELLED: 'The agent cancelled it first',
  MCP_WORKER_CLOSED: 'The notes worker had stopped, so it never ran',
  MCP_OUTCOME_UNKNOWN: 'No confirmation came back; it may have happened'
});
export function whyOf(item, waitingIds) {
  const { key, label } = statusOf(item, waitingIds);
  if (key === 'waiting') return 'Needs your decision';
  if (item.decision === 'review') return 'Needed your approval; no answer is recorded';
  if (label === 'Failed') return item.ruleId === 'APPROVAL_GRANTED' ? 'You approved it, but it didn’t complete' : 'Allowed, but it didn’t complete';
  if (item.ruleId === 'DENY_PATH_ESCAPE') {
    return /non-empty/.test(item.reason) ? 'No usable file name given' : 'Could lead outside the workspace';
  }
  return Object.hasOwn(REASONS, item.ruleId) ? REASONS[item.ruleId] : item.reason || 'No reason recorded';
}
export const capitalize = word => word ? String(word)[0].toUpperCase() + String(word).slice(1) : 'Not recorded';

export function stepsOf(item) {
  return (item.events ?? [item]).map(event => ({
    title: stepTitle(event), time: event.timestamp, detail: event.summary || event.reason || ''
  }));
}
function stepTitle(event) {
  if (event.decision === 'review') return 'Paused to ask for approval';
  if (event.ruleId === 'APPROVAL_DENIED') return 'Not approved';
  if (event.ruleId === 'MCP_CANCELLED') return 'Cancelled by the agent';
  if (event.ruleId === 'MCP_WORKER_CLOSED') return 'The notes worker had stopped';
  if (event.decision === 'block') return 'Blocked by the rules';
  if (event.outcome === 'pending') return 'Allowed by the rules, about to run';
  if (event.ruleId === 'MCP_OUTCOME_UNKNOWN') return 'Started, but not confirmed';
  const start = event.ruleId === 'APPROVAL_GRANTED' ? 'Approved' : 'Allowed';
  return { success: `${start} and completed`, simulated: `${start} and simulated`, error: `${start}, but it failed` }[event.outcome] ?? start;
}

/** While someone is using the list, update its rows but hold back new ones so nothing moves. */
export function chooseRows(shown, latest, busy) {
  if (!busy || !shown.length) return { rows: latest, newer: 0 };
  const byId = new Map(latest.map(item => [item.id, item]));
  const ids = new Set(shown.map(item => item.id));
  return { rows: shown.map(item => byId.get(item.id) ?? item), newer: latest.filter(item => !ids.has(item.id)).length };
}
/** One request can have several records, so compare records with records. */
export const hasOlderRecords = (records, items) => records > items.reduce((sum, item) => sum + (item.auditEventCount ?? 1), 0);

export function demoSummary(items) {
  const parts = filtersFor(items).filter(({ key, count }) => key !== 'all' && count > 0)
    .map(({ label, count }) => `${count} ${label.toLowerCase()}`);
  return `${items.length} ${items.length === 1 ? 'request' : 'requests'} sent: ${parts.join(', ')}.`;
}

/* The request on screen */

/** Lines as the page shows them: a final line break doesn't add one. */
export function lineCount(content) {
  const text = String(content);
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}
export const lineLabel = count => count === 1 ? 'The only line is shown' : `All ${count} lines shown`;

/*
 * Characters that draw nothing, look like an ordinary space, or change the order of
 * the text around them. Tab and line break are the only controls left alone.
 */
const HIDDEN = '(?![\\t\\n ])[\\p{Default_Ignorable_Code_Point}\\p{Cc}\\p{Cs}\\p{Z}\\u2800\\uFFF9-\\uFFFB]';
/** Standard emoji and Windows line endings are matched first, as they contain such characters. */
const PARTS = (() => {
  try { return new RegExp(`\\p{RGI_Emoji}|\\r\\n|${HIDDEN}`, 'gv'); } catch { return new RegExp(`\\r\\n|${HIDDEN}`, 'gu'); }
})();
const isHidden = new RegExp(`^${HIDDEN}$`, 'u');

/** Split text into plain strings and { mark } entries, one for each hidden character. */
export function markHidden(value) {
  const text = String(value), parts = [];
  let plain = '', at = 0;
  for (const { 0: found, index } of text.matchAll(PARTS)) {
    plain += text.slice(at, index);
    at = index + found.length;
    if (found === '\r\n') plain += '\n';
    else if (!isHidden.test(found)) plain += found;
    else {
      if (plain) parts.push(plain);
      plain = '';
      parts.push({ mark: `U+${found.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}` });
    }
  }
  plain += text.slice(at);
  return plain ? [...parts, plain] : parts;
}
export const hiddenCharacters = value => markHidden(value).filter(part => part.mark).length;
/** The same text for places that can't show a styled marker, such as spoken messages. */
export const visibleText = value => markHidden(value).map(part => part.mark ? `[${part.mark}]` : part).join('');
/** Text that already has something like [U+202E] typed in it. */
export const looksMarked = value => /\[\s*U\+[0-9A-F]+\s*\]/i.test(value);
export function hiddenWarning(count, lookalikes = false) {
  const own = lookalikes ? 'Some codes are the file’s own text. Only the highlighted ones are markers.' : '';
  if (!count) return own;
  const [what, how] = count === 1 ? ['1 hidden or unusual character', 'It is'] : [`${count} hidden or unusual characters`, 'Each is'];
  return `This text contains ${what}. ${how} marked below with a code, like [U+202E]. The markers are not part of the file. ${own}`.trim();
}

export const secondsLeft = (expiresAt, now) => Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / 1000) || 0);
export const clock = seconds => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/*
 * A card is { id, request, phase }. Its phase only moves forward, except when an
 * answer turns out not to have reached the gateway.
 */
const UNANSWERED = ['waiting', 'unsure'];
export const isOpen = card => ['waiting', 'sending', 'unsure'].includes(card.phase);

/**
 * Match a new list of pending requests with the cards on screen. Unchanged cards stay the
 * same object. turn says when the list was asked for: after a lost answer, only a list
 * asked for later can show whether that answer arrived.
 */
export function mergeRequests(cards, pending, now, turn = Infinity) {
  const listed = new Set(pending.map(request => request.id));
  const known = new Set(cards.map(card => card.id));
  return [
    ...cards.map(card => {
      if (!UNANSWERED.includes(card.phase) || (card.phase === 'unsure' && turn <= card.unsureAt)) return card;
      if (!listed.has(card.id)) return { ...card, phase: 'settling', goneAt: now, note: '' };
      return card.phase === 'unsure'
        ? { ...card, phase: 'waiting', answer: null, note: 'Your answer didn’t arrive. Please choose again.' } : card;
    }),
    ...pending.filter(request => !known.has(request.id)).map(request => ({ id: request.id, request, phase: 'waiting' }))
  ];
}

// The gateway's own times, as this page may have been asleep. Its timer can fire a moment early.
const ranOut = (card, record) => Date.parse(record.timestamp) >= Date.parse(card.request.expiresAt) - 100;
function recordedPhase(card, record) {
  if (!record || record.decision === 'review') return null;
  if (record.decision === 'block') {
    if (record.ruleId === 'MCP_CANCELLED') return 'cancelled';
    if (record.ruleId === 'MCP_WORKER_CLOSED') return 'stopped';
    if (card.phase === 'denied') return 'denied';
    return ranOut(card, record) ? 'expired' : 'closed';
  }
  if (record.outcome === 'success') return 'created';
  if (record.outcome === 'error') return record.ruleId === 'MCP_OUTCOME_UNKNOWN' ? 'unconfirmed' : 'failed';
  return null;
}

/** The gateway answers first and writes its record after, so give the record time to arrive. */
const RECORD_WAIT = 5000;
/** Say what happened, from the log only. readAt is when that copy of the log was requested. */
export function settleRequests(cards, items, readAt) {
  const byId = new Map(items.map(item => [item.id, item]));
  return cards.map(card => {
    if (isOpen(card)) return card;
    let phase = recordedPhase(card, byId.get(card.id));
    if (!phase && card.phase === 'settling' && readAt > card.goneAt + RECORD_WAIT) phase = 'lost';
    return phase && phase !== card.phase ? { ...card, phase } : card;
  });
}

const RESULTS = Object.freeze({
  settling: ['sim', 'Checking what happened to this request…'],
  approved: ['sim', 'You approved it. The log doesn’t show the result yet.'],
  created: ['ok', 'You approved it, and the file was created.'],
  failed: ['odd', 'You approved it, but creating the file failed.'],
  unconfirmed: ['odd', 'You approved it, but no confirmation came back. The file may or may not exist.'],
  denied: ['no', 'You denied it. Nothing was created.'],
  expired: ['sim', 'This request expired. Nothing was created.'],
  cancelled: ['sim', 'The agent cancelled this request. Nothing was created.'],
  stopped: ['sim', 'The notes worker stopped, so this never ran. Nothing was created. Restart the gateway before trying again.'],
  closed: ['sim', 'This request was closed without approval. Nothing was created.'],
  lost: ['sim', 'This request is no longer waiting. The log doesn’t show what happened.']
});
export function resultOf(card) {
  const [tone, text] = RESULTS[card.phase] ?? ['sim', ''];
  return { tone, text: card.answer === 'approve' ? text : text.replace('You approved it', 'It was approved in another window') };
}
/** What to say about a finished request once its card is gone. */
export function lastResultSentence(card) {
  const name = visibleText(card.request.filename);
  return {
    created: `${name} was approved and created.`,
    denied: `You denied ${name}, and nothing was created.`,
    expired: `The request to create ${name} expired, and nothing was created.`
  }[card.phase] ?? '';
}

export function headingFor(waiting) {
  if (waiting === 1) return { title: 'One request needs your decision', lead: 'An agent wants to create a file. Read what it will write, then approve or deny it.' };
  if (waiting > 1) return { title: `${waiting} requests need your decision`, lead: 'Each one creates its own file. Read what it will write, then approve or deny it.' };
  return { title: 'Nothing is waiting for you', lead: 'New requests will appear here.' };
}

/**
 * A click counts only if the button had been in place for a while before the press, so a
 * page change can't put a request under the pointer. The second click of a double-click
 * was meant for whatever was there before. Keyboard clicks have detail 0.
 */
export const isDeliberateClick = ({ detail, pressedAt, movedAt }) => detail === 0 || (detail === 1 && pressedAt - movedAt >= 600);

/** Finished cards that can go: all but the newest few, and never one that is being read. */
export function oldFinished(cards, inUse, keep = 5) {
  const finished = cards.filter(card => !isOpen(card) && card.phase !== 'settling')
    .sort((a, b) => (b.changedAt ?? 0) - (a.changedAt ?? 0));
  return finished.slice(keep).filter(card => !inUse(card));
}

/* The log check */

export function readCheck(status, body) {
  if (body?.actionable === true) return { type: 'failed', code: String(body.incidentCode ?? 'UNKNOWN') };
  if (status === 200 && body?.state === 'verified') return { type: 'passed', records: body.records, checkpoint: body.externalCheckpoint };
  return { type: 'unclear' };
}
/** One missed reply is not yet an outage, but one that never came within the time limit is. */
const missed = (previous, { slow }) => previous.misses + (slow ? 2 : 1);
/** A failed check stays until a later check passes. */
export function nextHealth(previous, check) {
  if (check.type === 'passed') return { state: 'ok', misses: 0, records: check.records, checkpoint: check.checkpoint };
  if (check.type === 'failed') return { state: 'failed', misses: 0, code: check.code };
  if (previous.state === 'failed') return previous;
  if (check.type === 'unclear') return { state: 'unclear', misses: 0 };
  const misses = missed(previous, check);
  return previous.state === 'ok' && misses < 2 ? { ...previous, misses } : { state: 'unreachable', misses };
}

/* The list of waiting requests has its own health: the log check says nothing about it. */
export function readList(reply) {
  const pending = reply.ok ? reply.data?.pending : null;
  const usable = Array.isArray(pending) && pending.every(request => ['id', 'filename', 'content', 'expiresAt'].every(key => typeof request?.[key] === 'string'));
  return usable ? { type: 'passed', pending } : { type: 'unclear' };
}
export function nextList(previous, check) {
  if (check.type === 'passed') return { state: 'ok', misses: 0 };
  const misses = missed(previous, check);
  return previous.state === 'ok' && misses < 2 ? { ...previous, misses } : { state: check.type, misses };
}
/** What was chosen and typed, kept while the tab is open so a visit to the case study doesn't lose it. */
export const writePlace = ({ filter, onlyApprovals }, prompt) => JSON.stringify({ filter, onlyApprovals, prompt });
export function readPlace(saved) {
  let place;
  try { place = JSON.parse(saved); } catch { /* nothing usable was kept */ }
  return {
    filter: filtersFor([]).some(({ key }) => key === place?.filter) ? place.filter : 'all',
    onlyApprovals: place?.onlyApprovals === true,
    prompt: typeof place?.prompt === 'string' ? place.prompt : null
  };
}
/** What the page may show. The pages need both a passed check and a current list. */
export function screenFor(health, list) {
  if (!['ok', 'checking'].includes(health.state)) return health.state;
  if (health.state === 'checking' || list.state === 'checking') return 'checking';
  if (list.state === 'ok') return 'ok';
  return list.state === 'unreachable' && health.misses ? 'unreachable' : 'nolist';
}
export const AWAY = Object.freeze({
  unreachable: ['Can’t reach the gateway', 'It may have stopped. Nothing can be approved from here until it answers, and this page can’t tell whether new requests were made.'],
  unclear: ['The log check is unavailable', 'The gateway answered, but it couldn’t say whether the audit log is sound, so its records aren’t shown.'],
  nolist: ['Can’t load the waiting requests', 'The audit log passed its check, but the gateway didn’t give a usable list of requests. This page can’t tell whether one is waiting for you.']
});

/** Replies can arrive out of order. Accept one only if nothing newer was accepted before it. */
export function createOrder() {
  let started = 0, accepted = 0;
  return {
    start: () => ++started,
    last: () => started,
    accept: turn => {
      if (turn <= accepted) return false;
      accepted = turn;
      return true;
    }
  };
}

const KEEP = ['Keep the files as they are', 'Copy the data folder somewhere safe before you touch anything.'];
const DONT_RESEAL = ['Don’t reseal the log', 'Resealing would hide the evidence.'];
const INCIDENTS = Object.freeze({
  AUDIT_INTEGRITY_FAILURE: {
    title: 'The audit log failed its check',
    text: 'The gateway couldn’t confirm that the records are intact, so they can’t be trusted. It refuses new agent requests until the check passes.',
    steps: [KEEP, ['Find out why', 'Run `npm run audit:verify` to repeat the check and see the reason.'], DONT_RESEAL]
  },
  RECOVERY_REQUIRED: {
    title: 'The audit log needs recovery',
    text: 'Writing a record was interrupted, so the log can’t be trusted yet. The gateway refuses new agent requests until the check passes.',
    steps: [KEEP, ['Restart the gateway', 'It finishes the interrupted record only if everything before it still matches. If not, it won’t start.'],
      ['Don’t reseal the log or delete the pending file', 'They show what was being written.']]
  },
  EXTERNAL_CHECKPOINT_MISMATCH: {
    title: 'The audit log doesn’t match its outside checkpoint',
    text: 'The records or the signing key on this computer differ from the signed receipt kept as a reference. The gateway refuses new agent requests until the check passes.',
    steps: [KEEP, ['Find out which one changed', 'Compare the receipt with the copy on the other machine, then run `npm run audit:verify`.'],
      ['Don’t replace the receipt or reseal the log', 'That would hide the evidence.']]
  }
});
export function incidentFor(code) {
  return INCIDENTS[Object.hasOwn(INCIDENTS, code) ? code : 'AUDIT_INTEGRITY_FAILURE'];
}
export function pausedNote(waiting) {
  if (!waiting) return '';
  return waiting === 1 ? 'One request is still waiting. Decisions are paused, and it closes when its time runs out.'
    : `${waiting} requests are still waiting. Decisions are paused, and each one closes when its time runs out.`;
}

/* The cat, and the words beside it */

const FINISHED = Object.freeze({
  settling: ['calm', 'A request just closed', 'Checking what happened'],
  approved: ['approved', 'Approved', 'No result in the log yet'],
  created: ['approved', 'Approved, file created', 'Nothing else is waiting'],
  failed: ['calm', 'Approved, but it failed', 'Nothing else is waiting'],
  unconfirmed: ['calm', 'Approved, not confirmed', 'The file may or may not exist'],
  denied: ['calm', 'Request denied', 'Nothing was created'],
  expired: ['calm', 'The request expired', 'Nothing was created'],
  cancelled: ['calm', 'The agent cancelled', 'Nothing was created'],
  stopped: ['calm', 'The notes worker stopped', 'Nothing was created'],
  closed: ['calm', 'Closed, not approved', 'Nothing was created'],
  lost: ['calm', 'A request was closed', 'No result in the log yet']
});
/** demo: the demo on Try it is running. It only shows while nothing needs attention, and never replaces news of a request. */
export function catFor({ health, cards, now, demo = false }) {
  const say = ([mood, title, detail]) => ({ mood, title, detail });
  if (health.state === 'failed') return say(['alarm', 'New requests are refused', 'The log failed its check']);
  if (health.state === 'unreachable') return say(['still', 'Can’t reach the gateway', 'Its state is unknown']);
  if (health.state === 'unclear') return say(['still', 'The check is unavailable', 'The log’s state is unknown']);
  if (health.state === 'nolist') return say(['still', 'Can’t load the requests', 'One may be waiting']);
  if (health.state !== 'ok') return say(['still', 'Checking the gateway', 'One moment']);
  const open = cards.filter(isOpen);
  if (open.length) {
    const left = clock(Math.min(...open.map(card => secondsLeft(card.request.expiresAt, now))));
    return open.length === 1 ? say(['waiting', 'One request is waiting', `${left} left to answer`])
      : say(['waiting', `${open.length} requests are waiting`, `${left} left for the first`]);
  }
  const last = cards.reduce((latest, card) => (card.changedAt ?? 0) >= (latest?.changedAt ?? 0) ? card : latest, null);
  const [mood, ...words] = FINISHED[last?.phase] ?? (demo ? ['calm', 'Looking at the demo', 'Nothing is waiting'] : ['calm', 'Nothing is waiting', 'New requests appear here']);
  return say([demo && mood === 'calm' ? 'looking' : mood, ...words]);
}

/* Rules */

const RULE_TEXT = Object.freeze({
  ALLOW_WORKSPACE_READ: 'Reading ordinary files in the demo workspace',
  ALLOW_MOCK_DOCS: 'Practice requests to docs.example.test, with nothing sent',
  REQUIRE_NOTE_APPROVAL: 'Creating a new plain-text note, once, with the exact text you saw',
  DENY_PATH_ESCAPE: 'Files outside the workspace',
  DENY_SENSITIVE_FILE: 'Hidden files, private keys and password files',
  DENY_LINKED_FILE: 'Files that have more than one name (hard links)',
  DENY_UNAPPROVED_EGRESS: 'All other network addresses and methods',
  DENY_UNSAFE_WRITE: 'Writes that are sensitive, too large or not notes',
  DENY_SHELL: 'System commands',
  DENY_UNKNOWN_TOOL: 'Tools the gateway doesn’t know'
});
export function groupRules(policies) {
  const groups = [['ALLOW_', 'Allowed'], ['REQUIRE_', 'Asks you first'], ['DENY_', 'Always blocked'], ['', 'Other rules']]
    .map(([prefix, title]) => ({ prefix, title, rules: [] }));
  for (const { id, description } of policies) {
    groups.find(({ prefix }) => id.startsWith(prefix)).rules.push({ id, text: Object.hasOwn(RULE_TEXT, id) ? RULE_TEXT[id] : description });
  }
  return groups.filter(({ rules }) => rules.length).map(({ title, rules }) => ({ title, rules }));
}

export function agentStatus({ ready, reachable, model }) {
  if (ready) return { title: `Ready: ${model}`, detail: 'The model is installed on this computer.' };
  if (reachable) return { title: 'Model not installed', detail: `Ollama is running. Run \`ollama pull ${model}\`, then check again.` };
  return { title: 'Model offline', detail: 'Start Ollama on this computer, then check again.' };
}
