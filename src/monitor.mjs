import { randomUUID } from 'node:crypto';
import { evaluatePolicy } from './policy.mjs';

/** An error whose message may be returned to a caller. Others, such as audit log errors, can contain local paths. */
export class PublicError extends Error {}

const riskScore = { low: 10, medium: 45, high: 75, critical: 95 };

export function redact(text) {
  return String(text)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]')
    .replace(/\bgh[pousr]_[a-zA-Z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]')
    .replace(/((?:api[_-]?key|authorization|password|token|secret)\s*[=:]\s*)([^\s&;,"']+)/gi, '$1[REDACTED]')
    .slice(0, 180);
}

/** Arguments come from a model, and some objects cannot be converted to text, so only text is shown. */
function label(value, missing = '<missing>') {
  if (value === undefined || value === null) return missing;
  return typeof value === 'string' ? redact(value) : '<not text>';
}

export function describeInput(tool, args) {
  // Intentionally avoid logging full arguments, file contents or URL query strings.
  if (!args || typeof args !== 'object') return 'Invalid input';
  if (tool === 'file.write') return `new note: ${label(args.path)} (content not logged)`;
  if (tool === 'file.read') return `path: ${label(args.path)}`;
  if (tool === 'network.fetch') {
    let host = 'invalid URL';
    try { host = new URL(args.url).host; } catch { /* ignore malformed input */ }
    return `${label(args.method, '?')} ${redact(host)}`;
  }
  if (tool === 'shell.exec') return 'Shell command requested (arguments not retained)';
  return 'Tool arguments not retained';
}

const WORKER_CLOSED = Object.freeze({
  decision: 'block', outcome: 'blocked', ruleId: 'MCP_WORKER_CLOSED',
  reason: 'The worker that runs this call has stopped. It stays stopped until the gateway is restarted.',
  summary: 'Not run: the worker has stopped. Restart the gateway.'
});

/**
 * Pre-execution guard for in-process tools. A callback is invoked only on ALLOW.
 * This cannot intercept calls that bypass the wrapper.
 * workerClosed tells whether the process behind execute is gone for good.
 */
export async function guardedToolCall({ agentId, runId, tool, args, execute, store, workspaceRoot, source = 'integration', requestApproval, signal, recordStart = false, workerClosed = () => false }) {
  if (typeof execute !== 'function') throw new TypeError('An execution callback is required.');
  // Audit integrity must be healthy before any trusted adapter can run.
  // Never execute first and discover a broken log after the side effect.
  store.verify();
  const policy = evaluatePolicy(tool, args, workspaceRoot);
  // A human approves these exact primitive values, not mutable model objects.
  const reviewedArgs = policy.decision === 'review' ? Object.freeze({ path: args.path, content: args.content }) : null;
  const start = performance.now();
  const event = {
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    runId: String(runId), agentId: String(agentId), source,
    tool, input: describeInput(tool, args),
    decision: policy.decision, risk: policy.risk,
    riskScore: riskScore[policy.risk], ruleId: policy.ruleId,
    reason: policy.reason,
    outcome: policy.decision === 'block' ? 'blocked' : 'success',
    summary: policy.decision === 'block' ? 'Execution prevented by policy.' : '',
    durationMs: 0
  };

  // Check before asking: a person must not be asked to approve something that can't run.
  if (policy.decision !== 'block' && workerClosed()) {
    Object.assign(event, WORKER_CLOSED);
    event.durationMs = Math.round((performance.now() - start) * 10) / 10;
    store.add(event);
    return { event, result: null };
  }

  if (policy.decision === 'allow' && recordStart) {
    event.approvalId = event.id; // stable request identity for lifecycle projection
    event.outcome = 'pending';
    event.summary = 'Policy allowed; downstream execution not complete.';
    store.add({ ...event }); // fail closed if audit is unavailable
    event.id = randomUUID();
    event.timestamp = new Date().toISOString();
  }

  if (policy.decision === 'review') {
    // A review record is persisted before the operator can authorize execution.
    event.approvalId = event.id;
    event.outcome = 'pending';
    event.summary = 'Awaiting one-time human approval. No execution yet.';
    store.add({ ...event });
    let response = { approved: false, reason: 'No approval service available; failed closed.' };
    if (typeof requestApproval === 'function') {
      try { response = await requestApproval({ id: event.approvalId, agentId, runId, tool, args: reviewedArgs, input: event.input }); }
      catch { response = { approved: false, reason: 'Approval service failed; denied.' }; }
    }
    event.id = randomUUID();
    event.timestamp = new Date().toISOString();
    // A cancellation wins even if an approval reply races with the abort.
    // Never leave a blocked write labelled APPROVAL_GRANTED or successful.
    const cancelledDuringApproval = signal?.aborted === true;
    // The worker may have stopped during the wait. Nothing below waits before execute starts.
    const closedDuringApproval = !cancelledDuringApproval && workerClosed();
    const approved = response?.approved === true && !cancelledDuringApproval && !closedDuringApproval;
    event.decision = approved ? 'allow' : 'block';
    event.ruleId = cancelledDuringApproval ? 'MCP_CANCELLED' : approved ? 'APPROVAL_GRANTED' : 'APPROVAL_DENIED';
    event.reason = cancelledDuringApproval ? 'Client cancelled while awaiting human approval.' :
      approved ? 'The local operator approved this exact note creation.' : 'Human approval was not granted.';
    event.outcome = approved ? 'success' : 'blocked';
    event.summary = cancelledDuringApproval ? 'Cancellation prevented downstream execution.' :
      approved ? 'Human approval granted; executing controlled adapter.' : 'Note creation prevented: approval denied, unavailable, or expired.';
    if (closedDuringApproval) Object.assign(event, WORKER_CLOSED);
    if (event.decision === 'block') {
      event.durationMs = Math.round((performance.now() - start) * 10) / 10;
      store.add({ ...event });
      return { event, result: null };
    }
  }
  if (policy.decision === 'block') {
    event.durationMs = Math.round((performance.now() - start) * 10) / 10;
    store.add(event);
    return { event, result: null };
  }

  if (signal?.aborted) {
    event.decision = 'block'; event.outcome = 'blocked'; event.ruleId = 'MCP_CANCELLED';
    event.summary = 'Client cancelled before downstream execution.';
    store.add(event);
    return { event, result: null };
  }

  if (policy.decision === 'review') {
    // The log was last checked before the wait for a person, so check it again.
    // Keep this outside the try below: the action has not run, so a failure here
    // must not be recorded as a failed execution. Use a fixed message for callers.
    try { store.verify(); }
    catch (cause) { throw new PublicError('Audit log check failed after approval; the approved action was not run.', { cause }); }
  }

  let returned;
  try {
    const result = await execute(reviewedArgs ?? args);
    // Completion and cancellation can race. Once dispatch began, a write
    // may already have committed even if the client no longer wants its
    // result. Record uncertainty instead of an incorrect successful reply.
    if (signal?.aborted) throw Object.assign(
      new Error('MCP request cancelled after execution started.'),
      { outcomeUnknown: true }
    );
    event.outcome = result?.simulated ? 'simulated' : 'success';
    event.summary = redact(result?.summary ?? 'Tool completed (output not recorded).');
    returned = { event, result: result?.value };
  } catch (error) {
    event.outcome = 'error';
    if (signal?.aborted || error?.outcomeUnknown === true) {
      event.ruleId = 'MCP_OUTCOME_UNKNOWN';
      event.reason = signal?.aborted
        ? 'The client cancelled after execution began. Side effects may have already occurred.'
        : 'Native or downstream acknowledgement was lost or could not be read after dispatch, or a write stopped part-way; side effects may already have occurred.';
      event.summary = signal?.aborted
        ? 'Downstream was cancelled; execution outcome is uncertain, not safely rolled back.'
        : 'The action failed or timed out after it started; write outcome unknown, not safely rolled back.';
    } else {
      event.summary = 'Execution failed; raw error details withheld from audit storage.';
    }
    returned = { event, result: null, error };
  }
  event.durationMs = Math.round((performance.now() - start) * 10) / 10;
  try { store.add(event); }
  catch (cause) {
    // The action was already dispatched, so this must not look like a refusal
    // or a failed action. The first record may exist, so this one has its own ID.
    const unknown = {
      ...event, id: randomUUID(), timestamp: new Date().toISOString(),
      outcome: 'error', ruleId: 'MCP_OUTCOME_UNKNOWN',
      reason: 'The result could not be recorded after execution began. Side effects may have already occurred.',
      summary: 'Recording the result failed; execution outcome unknown, not safely rolled back.'
    };
    try { store.add(unknown); } catch { /* The caller still gets the unknown outcome below. */ }
    return { event: unknown, result: null, error: new PublicError(
      'The action was started, but its result could not be recorded. It may have taken effect; check before trying again.', { cause }
    ) };
  }
  return returned;
}
