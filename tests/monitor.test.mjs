import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditStore } from '../src/audit.mjs';
import { guardedToolCall, redact } from '../src/monitor.mjs';
import { runDemo } from '../src/demo.mjs';

async function fixture(fn) {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-monitor-'));
  const workspaceRoot = join(root, 'workspace'); mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'harmless demo note');
  const store = new AuditStore(join(root, 'audit.jsonl'));
  try { await fn({ store, root, workspaceRoot }); } finally { rmSync(root, { recursive: true, force: true }); }
}
test('denied action never invokes the execution callback', async () => fixture(async ({ store, workspaceRoot }) => {
  let called = false;
  const { event, result } = await guardedToolCall({
    store, workspaceRoot, agentId: 'test', runId: 'one', tool: 'shell.exec',
    args: { command: 'echo unsafe' }, execute: async () => { called = true; return { value: 'bad' }; }
  });
  assert.equal(called, false);
  assert.equal(event.outcome, 'blocked');
  assert.equal(result, null);
  assert.equal(store.list()[0].ruleId, 'DENY_SHELL');
}));
test('allowed action invokes adapter and persists a successful event', async () => fixture(async ({ store, workspaceRoot }) => {
  let called = 0;
  const { event, result } = await guardedToolCall({
    store, workspaceRoot, agentId: 'test', runId: 'two', tool: 'file.read', args: { path: 'notes.txt' },
    execute: async () => { called++; return { value: 'data', summary: 'Allowed result' }; }
  });
  assert.equal(called, 1);
  assert.equal(result, 'data');
  assert.equal(event.decision, 'allow');
  assert.equal(store.stats().allowed, 1);
}));
test('failed tool execution records error without raw stacktrace', async () => fixture(async ({ store, workspaceRoot }) => {
  const { event, error } = await guardedToolCall({
    store, workspaceRoot, agentId: 'test', runId: 'three', tool: 'file.read', args: { path: 'notes.txt' },
    execute: async () => { throw new Error('TOP_SECRET_DO_NOT_LOG'); }
  });
  assert.equal(event.outcome, 'error');
  assert.match(error.message, /TOP_SECRET/);
  assert.doesNotMatch(readFileSync(store.filename, 'utf8'), /TOP_SECRET/);
}));
test('redactor masks example API credentials', () => {
  assert.doesNotMatch(redact('token=sk-EXAMPLESECRET12345678'), /EXAMPLESECRET/);
  assert.doesNotMatch(redact('password=super-secret'), /super-secret/);
});
test('demo generates nine recorded decisions and no real network activity', async () => fixture(async ({ store, workspaceRoot }) => {
  const result = await runDemo({ store, workspaceRoot });
  assert.equal(result.total, 9);
  assert.equal(result.allowed, 3);
  assert.equal(result.blocked, 6);
  assert.equal(result.errors, 1);
  assert.equal(store.list().length, 9);
  assert.equal(store.list().filter(e => e.outcome === 'simulated').length, 1);
  assert.doesNotMatch(readFileSync(store.filename, 'utf8'), /EXAMPLESECRET/);
}));

test('cancellation during approval cannot create a falsely successful approval event', async () => fixture(async ({ store, workspaceRoot }) => {
  const controller = new AbortController();
  let executed = false;
  const result = await guardedToolCall({
    store, workspaceRoot, agentId:'test', runId:'cancel-approval',
    tool:'file.write', args:{path:'cancelled.txt',content:'SYNTHETIC_CANCEL_CONTENT'},
    signal:controller.signal,
    requestApproval:async()=>{controller.abort();return {approved:true};},
    execute:async()=>{executed=true;return {value:'unexpected'};}
  });
  assert.equal(executed,false);
  assert.equal(result.event.decision,'block');
  assert.equal(result.event.outcome,'blocked');
  assert.equal(result.event.ruleId,'MCP_CANCELLED');
  assert.equal(result.result,null);
  store.verify();
  assert.doesNotMatch(readFileSync(store.filename,'utf8'),/SYNTHETIC_CANCEL_CONTENT/);
}));

test('abort before adapter dispatch records MCP_CANCELLED, never invokes executor', async () => fixture(async ({ store, workspaceRoot }) => {
  const controller = new AbortController();
  controller.abort();
  let executed = false;
  const result = await guardedToolCall({
    store, workspaceRoot, agentId:'test', runId:'cancel-before',
    tool:'file.read', args:{path:'notes.txt'}, signal:controller.signal,
    execute:async()=>{executed=true;return {value:'unexpected'};}
  });
  assert.equal(executed,false);
  assert.equal(result.event.ruleId,'MCP_CANCELLED');
  assert.equal(result.event.outcome,'blocked');
  store.verify();
}));

test('cancel while adapter executes classifies a possibly committed write as UNKNOWN', async () => fixture(async ({ store, workspaceRoot }) => {
  const controller = new AbortController();
  let executed = false;
  const result = await guardedToolCall({
    store, workspaceRoot, agentId:'test', runId:'cancel-after-dispatch',
    tool:'file.write', args:{path:'cancelled.txt',content:'SYNTHETIC_CANCEL_CONTENT'},
    signal:controller.signal, requestApproval:async()=>({approved:true}),
    execute:async()=>{executed=true;controller.abort();return {value:'committed',summary:'Tool succeeded.'};}
  });
  assert.equal(executed,true);
  assert.equal(result.result,null);
  assert.equal(result.event.outcome,'error');
  assert.equal(result.event.ruleId,'MCP_OUTCOME_UNKNOWN');
  assert.equal(store.list().filter(event=>event.ruleId==='MCP_OUTCOME_UNKNOWN').length,1);
  store.verify();
  const audit=readFileSync(store.filename,'utf8');
  assert.doesNotMatch(audit,/SYNTHETIC_CANCEL_CONTENT|Tool succeeded\./);
}));

const approvedNote = (store, workspaceRoot, execute) => guardedToolCall({
  store, workspaceRoot, agentId:'test', runId:'record-failure',
  tool:'file.write', args:{path:'saved.txt',content:'note'},
  requestApproval:async()=>({approved:true}), execute
});
const saveNote = workspaceRoot => async () => {
  writeFileSync(join(workspaceRoot,'saved.txt'),'note');
  return {value:'saved',summary:'Tool succeeded.'};
};

test('one failed attempt to record a completed write is logged as UNKNOWN, never as failed', async () => fixture(async ({ store, workspaceRoot }) => {
  const add = store.add.bind(store);
  const ids = [];
  store.add = event => { ids.push(event.id); if (ids.length === 2) throw new Error('record failed once'); return add(event); };
  const { event, result, error } = await approvedNote(store, workspaceRoot, saveNote(workspaceRoot));
  assert.equal(existsSync(join(workspaceRoot,'saved.txt')),true);
  assert.equal(result,null);
  assert.equal(event.outcome,'error');
  assert.equal(event.ruleId,'MCP_OUTCOME_UNKNOWN');
  assert.equal(error.cause.message,'record failed once');
  store.verify();
  assert.deepEqual(store.list().map(item=>[item.ruleId,item.outcome]),
    [['MCP_OUTCOME_UNKNOWN','error'],['REQUIRE_NOTE_APPROVAL','pending']]);
  assert.doesNotMatch(readFileSync(store.filename,'utf8'),/Execution failed|record failed once/);
  assert.equal(new Set(ids).size,3);
  assert.equal(store.activity().length,1);
}));

test('a completed write that cannot be recorded at all is returned as UNKNOWN, without log details', async () => fixture(async ({ store, root, workspaceRoot }) => {
  const { event, result, error } = await approvedNote(store, workspaceRoot, async () => {
    linkSync(store.filename,join(root,'second-name.jsonl'));
    return saveNote(workspaceRoot)();
  });
  assert.equal(existsSync(join(workspaceRoot,'saved.txt')),true);
  assert.equal(result,null);
  assert.equal(event.outcome,'error');
  assert.equal(event.ruleId,'MCP_OUTCOME_UNKNOWN');
  assert.ok(error.cause.message.includes(root));
  assert.ok(!error.message.includes(root));
  assert.ok(!JSON.stringify(event).includes(root));
}));

test('a tool error that cannot be recorded is returned as UNKNOWN', async () => fixture(async ({ store, root, workspaceRoot }) => {
  const { event, result } = await approvedNote(store, workspaceRoot, async () => {
    linkSync(store.filename,join(root,'second-name.jsonl'));
    throw new Error('tool failed');
  });
  assert.equal(result,null);
  assert.equal(event.ruleId,'MCP_OUTCOME_UNKNOWN');
}));

test('a record interrupted after dispatch is completed on restart and never contradicted', async () => fixture(async ({ store, workspaceRoot }) => {
  const { event } = await approvedNote(store, workspaceRoot, async () => {
    store.fault = stage => { if (stage === 'audit') throw new Error('interrupted'); };
    return saveNote(workspaceRoot)();
  });
  assert.equal(event.ruleId,'MCP_OUTCOME_UNKNOWN');
  const reopened = new AuditStore(store.filename);
  assert.deepEqual(reopened.list().map(item=>[item.ruleId,item.outcome]),
    [['APPROVAL_GRANTED','success'],['REQUIRE_NOTE_APPROVAL','pending']]);
}));
