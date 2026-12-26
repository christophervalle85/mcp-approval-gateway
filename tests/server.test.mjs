import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { connect } from 'node:net';
import { createBlackBoxServer } from '../src/server.mjs';

test('local API serves stats and enforces same-origin POST', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-server-'));
  const workspaceRoot = join(root, 'workspace'); mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'hello');
  const { server } = createBlackBoxServer({ workspaceRoot, dataFile: join(root, 'audit.jsonl') });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  try {
    const health = await (await fetch(endpoint + '/api/health')).json();
    assert.equal(health.ok, true);
    const packageVersion=JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    assert.equal(health.version, packageVersion);
    const bad = await fetch(endpoint + '/api/demo/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(bad.status, 403);
    const accepted = await fetch(endpoint + '/api/demo/run', { method: 'POST', headers: { Origin: endpoint, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(accepted.status, 200);
    assert.equal((await accepted.json()).total, 9);
    const response = await fetch(endpoint + '/api/events?decision=block');
    const { events } = await response.json();
    assert.equal(events.length, 6);
    assert.ok(events.every(e => e.decision === 'block'));
    const page = await fetch(endpoint + '/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /MCP Approval Gateway evaluates each before execution/);
    assert.doesNotMatch(html, /Black Box/i);
    const [, shown] = html.match(/LOCAL MODE\s+·\s+v([\d.]+)/);
    assert.ok(packageVersion.startsWith(`${shown}.`), `the sidebar shows v${shown}, the package is ${packageVersion}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});

test('model-driven agent endpoint requires origin and returns audited events using a mock model', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-agent-api-'));
  const workspaceRoot = join(root, 'workspace'); mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot, 'notes.txt'), 'hello model');
  let chatCalls = 0;
  const agentClient = {
    model: 'test:mock',
    status: async () => ({reachable:true,ready:true,model:'test:mock'}),
    chat: async () => ++chatCalls === 1
      ? {role:'assistant',tool_calls:[{type:'function',function:{name:'read_file',arguments:{path:'notes.txt'}}}]}
      : {role:'assistant',content:'I read the local file.'}
  };
  const { server } = createBlackBoxServer({workspaceRoot,dataFile:join(root,'audit.jsonl'),agentClient});
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const post = (headers, body) => fetch(endpoint + '/api/agent/run', {method:'POST',headers,body});
  try {
    const status = await (await fetch(endpoint + '/api/agent/status')).json();
    assert.equal(status.ready, true);
    assert.equal((await post({'Content-Type':'application/json'}, JSON.stringify({prompt:'read'}))).status,403);
    assert.equal((await post({'Origin':endpoint,'Content-Type':'application/json'}, JSON.stringify({prompt:''}))).status,400);
    const response = await post({'Origin':endpoint,'Content-Type':'application/json'},JSON.stringify({prompt:'Read notes'}));
    assert.equal(response.status,200);
    const data = await response.json();
    assert.equal(data.toolCalls,1);
    assert.equal(data.events[0].ruleId,'ALLOW_WORKSPACE_READ');
    assert.equal(data.answer,'I read the local file.');
    assert.equal((await (await fetch(endpoint + '/api/events')).json()).events.length,1);
    assert.equal((await post({'Origin':endpoint,'Content-Type':'application/json'}, JSON.stringify({prompt:'second'}))).status,429);
  } finally { await new Promise(resolve=>server.close(resolve)); rmSync(root,{recursive:true,force:true}); }
});

// fetch tidies addresses and headers before sending them, so these tests write the raw request.
function rawStatus(port, request) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(Buffer.from(request, 'latin1')));
    let reply = '';
    socket.setTimeout(5000, () => socket.destroy(new Error('No reply.')));
    socket.on('data', chunk => { reply += chunk; });
    socket.on('error', reject);
    socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(reply)?.[1])));
  });
}

test('malformed requests are refused and the server keeps running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'blackbox-malformed-'));
  const workspaceRoot = join(root, 'workspace');
  const { server, tokenFile } = createBlackBoxServer({ workspaceRoot, dataFile: join(root, 'audit.jsonl') });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const { port } = server.address();
  const get = (target, host = `127.0.0.1:${port}`) => `GET ${target} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
  const approval = (token, body) => `POST /api/mcp/approval HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\n` +
    `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
  try {
    for (const request of [get('//'), get('///'), get('/\\'), get('http://[/'), get('/', 'localhost:99999')]) {
      assert.equal(await rawStatus(port, request), 400, JSON.stringify(request));
      assert.equal(await rawStatus(port, get('/api/health')), 200);
    }
    assert.equal(await rawStatus(port, approval('\xe9'.repeat(64), '{}')), 403);
    assert.equal(await rawStatus(port, get('/api/health')), 200);
    // An unexpected failure inside a handler, here a workspace that has gone missing, ends only that request.
    rmSync(workspaceRoot, { recursive: true });
    const body = JSON.stringify({ id: '00000000-0000-4000-8000-000000000000', runId: 'r', agentId: 'a', tool: 'file.write', args: { path: 'a.txt', content: 'x' } });
    assert.equal(await rawStatus(port, approval(readFileSync(tokenFile, 'utf8'), body)), 500);
    assert.equal(await rawStatus(port, get('/api/health')), 200);
  } finally { await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); }
});
