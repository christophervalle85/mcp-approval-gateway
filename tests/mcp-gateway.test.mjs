import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createBlackBoxServer } from '../src/server.mjs';
import { readJsonLines, sendJsonLine, McpPeer } from '../src/mcp-wire.mjs';

const project = resolve(import.meta.dirname,'..');
const gateway = join(project,'src/mcp-gateway.mjs');

async function fixture(fn,{dashboard=true,preload}={}) {
  const root=mkdtempSync(join(tmpdir(),'bb-mcp-'));
  const workspaceRoot=join(root,'workspace');mkdirSync(workspaceRoot);
  writeFileSync(join(workspaceRoot,'notes.txt'),'MCP integration test content');
  const dataFile=join(root,'data','audit.jsonl');
  const controller=createBlackBoxServer({dataFile,workspaceRoot,agentClient:{status:async()=>({reachable:false})}});
  if(dashboard){controller.server.listen(0,'127.0.0.1'); await once(controller.server,'listening');}
  const port=dashboard?controller.server.address().port:1;
  if(preload)writeFileSync(join(root,'preload.mjs'),preload);
  const child=spawn(process.execPath,[...(preload?['--import',pathToFileURL(join(root,'preload.mjs')).href]:[]),gateway],{
    cwd:project,env:{...process.env,MCP_WORKSPACE_ROOT:workspaceRoot,MCP_AUDIT_FILE:dataFile,MCP_TOKEN_FILE:controller.tokenFile,MCP_CONTROLLER_PORT:String(port)},
    stdio:['pipe','pipe','pipe']
  });
  let next=1;
  const pending=new Map();const notifications=[];
  const unlisten=readJsonLines(child.stdout,{onMessage:msg=>{
    if(Object.hasOwn(msg,'id')){const p=pending.get(msg.id);if(p){pending.delete(msg.id);p.resolve(msg);}}
    else notifications.push(msg);
  },onError:e=>{for(const p of pending.values())p.reject(e);pending.clear();}});
  const client={
    raw(msg){sendJsonLine(child.stdin,msg);},
    request(method,params={}){
      const id=next++;
      let timer;
      const p=new Promise((resolve,reject)=>{
        pending.set(id,{resolve:x=>{clearTimeout(timer);resolve(x);},reject});
        timer=setTimeout(()=>{pending.delete(id);reject(Error('Timed out waiting for gateway'));},5500);
        sendJsonLine(child.stdin,{jsonrpc:'2.0',id,method,params});
      });
      return {id,p};
    },
    async initialize(){
      const init=await this.request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1.0'}}).p;
      assert.equal(init.result?.protocolVersion,'2025-11-25');
      this.raw({jsonrpc:'2.0',method:'notifications/initialized'});
      return init;
    }
  };
  try {await fn({root,workspaceRoot,dataFile,controller,client,child,port});}
  finally{
    child.stdin.end();child.kill('SIGTERM');await Promise.race([once(child,'exit').catch(()=>{}),new Promise(r=>setTimeout(r,1800))]);
    unlisten();
    if(dashboard)await new Promise(r=>controller.server.close(r));
    else controller.approvalQueue.close();
    rmSync(root,{recursive:true,force:true});
  }
}

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitForApprovals(controller,count){
  for(let i=0;i<200;i++){const list=controller.approvalQueue.list();if(list.length>=count)return list;await sleep(20)}
  throw Error('Approval did not arrive');
}
const waitForApproval=async controller=>(await waitForApprovals(controller,1))[0];

test('MCP stdio initialization gates requests, advertises only approved tools, and forwards real read',()=>fixture(async({client,controller,dataFile})=>{
  const early=await client.request('tools/list').p;
  assert.equal(early.error?.code,-32002);
  const init=await client.initialize();
  assert.deepEqual(init.result.capabilities,{tools:{}});
  const list=await client.request('tools/list').p;
  assert.deepEqual(list.result.tools.map(x=>x.name),['read_note','write_note']);
  const read=await client.request('tools/call',{name:'read_note',arguments:{path:'notes.txt'}}).p;
  assert.match(read.result.content[0].text,/MCP integration test/);
  const secret=await client.request('tools/call',{name:'read_note',arguments:{path:'.env'}}).p;
  assert.equal(secret.result.isError,true);
  assert.match(secret.result.content[0].text,/DENY_SENSITIVE_FILE/);
  const unknown=await client.request('tools/call',{name:'shell_command',arguments:{command:'pwd'}}).p;
  assert.equal(unknown.result.isError,true);
  assert.equal((await client.request('resources/list').p).error.code,-32601);
  const events=readFileSync(dataFile,'utf8');
  assert.match(events,/mcp-stdio/);
  assert.doesNotMatch(events,/MCP integration test content/);
  assert.equal(controller.store.stats().total,3);
}));

test('real downstream note creation waits for dashboard approval; denied and duplicate writes do not execute',()=>fixture(async({client,controller,workspaceRoot,dataFile})=>{
  await client.initialize();
  const first=client.request('tools/call',{name:'write_note',arguments:{path:'approved.txt',content:'approved content'}});
  const pending=await waitForApproval(controller);
  assert.equal(pending.filename,'approved.txt');
  assert.equal(pending.content,'approved content');
  assert.equal(existsSync(join(workspaceRoot,'approved.txt')),false);
  const browser=await fetch(`http://127.0.0.1:${controller.server.address().port}/api/approvals/${pending.id}/decision`,{
    method:'POST',headers:{origin:`http://127.0.0.1:${controller.server.address().port}`,'content-type':'application/json'},
    body:JSON.stringify({decision:'approve'})
  });
  assert.equal(browser.status,200);
  const result=await first.p;
  assert.equal(result.result.isError,undefined);
  assert.equal(readFileSync(join(workspaceRoot,'approved.txt'),'utf8'),'approved content');
  const second=client.request('tools/call',{name:'write_note',arguments:{path:'denied.txt',content:'never here'}});
  const denied=await waitForApproval(controller);
  controller.approvalQueue.finish(denied.id,false);
  const blocked=await second.p;
  assert.equal(blocked.result.isError,true);
  assert.equal(existsSync(join(workspaceRoot,'denied.txt')),false);
  const overwrite=client.request('tools/call',{name:'write_note',arguments:{path:'approved.txt',content:'overwrite'}});
  const overlap=await waitForApproval(controller);
  controller.approvalQueue.finish(overlap.id,true);
  const noOverwrite=await overwrite.p;
  assert.equal(noOverwrite.result.isError,true);
  assert.equal(readFileSync(join(workspaceRoot,'approved.txt'),'utf8'),'approved content');
  const grouped=controller.store.activity();
  assert.equal(grouped.length,3);
  assert.equal(grouped.filter(x=>x.decision==='block').length,1);
  assert.equal(grouped.filter(x=>x.outcome==='error').length,1);
  assert.ok(grouped.some(x=>x.events.length===2&&x.ruleId==='APPROVAL_GRANTED'));
  assert.match(readFileSync(dataFile,'utf8'),/APPROVAL_DENIED/);
}));

test('MCP refuses an approved write if the audit log changed while it waited',()=>fixture(async({client,controller,workspaceRoot,dataFile})=>{
  await client.initialize();
  const call=client.request('tools/call',{name:'write_note',arguments:{path:'late.txt',content:'must not appear'}});
  const pending=await waitForApproval(controller);
  writeFileSync(dataFile,readFileSync(dataFile,'utf8').replace('mcp-client','other-client'));
  controller.approvalQueue.finish(pending.id,true);
  const reply=await call.p;
  assert.equal(reply.result.isError,true);
  assert.equal(reply.result.content[0].text,'MCP gateway unavailable; request not authorized.');
  assert.equal(existsSync(join(workspaceRoot,'late.txt')),false);
}));

const UNKNOWN='Outcome unknown: the call may have been sent, but its result could not be confirmed. It may have taken effect; check before trying again.';
// Loaded into the gateway process: results can't be recorded, requests still can.
const resultsNotRecorded=`import { AuditStore } from ${JSON.stringify(pathToFileURL(join(project,'src/audit.mjs')).href)};
const add=AuditStore.prototype.add;
AuditStore.prototype.add=function(event){ if(event.outcome!=='pending')throw new Error('disk full'); return add.call(this,event); };`;

test('MCP reports an unknown outcome when a completed call cannot be recorded',()=>fixture(async({client,child,controller,workspaceRoot})=>{
  let printed='';child.stderr.on('data',chunk=>{printed+=chunk;});
  await client.initialize();
  const call=client.request('tools/call',{name:'write_note',arguments:{path:'late.txt',content:'written'}});
  controller.approvalQueue.finish((await waitForApproval(controller)).id,true);
  const write=await call.p;
  assert.equal(readFileSync(join(workspaceRoot,'late.txt'),'utf8'),'written');
  const read=await client.request('tools/call',{name:'read_note',arguments:{path:'notes.txt'}}).p;
  for(const reply of [write,read]) {
    assert.equal(reply.result.isError,true);
    assert.equal(reply.result.content[0].text,UNKNOWN);
  }
  const causes=()=>printed.split('\n').filter(line=>line==='MCP result not recorded: disk full').length;
  for(let i=0;i<100&&causes()<2;i++)await sleep(20);
  assert.equal(causes(),2);
},{preload:resultsNotRecorded}));

// Loaded into the gateway process: replaces how a write is passed to the notes server.
const writeRequest=body=>`import { McpPeer } from ${JSON.stringify(pathToFileURL(join(project,'src/mcp-wire.mjs')).href)};
const request=McpPeer.prototype.request;
McpPeer.prototype.request=async function(method,params,options){
  const send=()=>request.call(this,method,params,options);
  if(params?.name!=='write_note')return send();
  ${body}
};`;
const approveWrite=async(client,controller)=>{
  await client.initialize();
  const call=client.request('tools/call',{name:'write_note',arguments:{path:'sent.txt',content:'sent text'}});
  controller.approvalQueue.finish((await waitForApproval(controller)).id,true);
  return (await call.p).result;
};

test('MCP reports an unknown outcome when the reply to a completed write is lost',()=>fixture(async({client,controller,workspaceRoot})=>{
  const result=await approveWrite(client,controller);
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,UNKNOWN);
  assert.equal(readFileSync(join(workspaceRoot,'sent.txt'),'utf8'),'sent text');
  assert.equal(controller.store.list()[0].ruleId,'MCP_OUTCOME_UNKNOWN');
},{preload:writeRequest("await send(); throw new Error('reply lost');")}));

// Each write gets the next reply in place of the real one. The note itself is written.
const UNREADABLE=[null,'ok',[],{},{content:'saved'},{content:null,isError:true},{content:[null]},{content:[{text:'saved'}]},
  {content:[{type:'text'}]},{content:[{type:'text',text:5}]},{content:[{type:'text',text:null}],isError:true},
  {content:[],isError:null},{content:[],isError:'false'},{content:[],isError:1}];
test('MCP reports an unknown outcome when the reply to a write cannot be read',()=>fixture(async({client,controller,workspaceRoot})=>{
  await client.initialize();
  for(const [index,reply] of UNREADABLE.entries()){
    const path=`note-${index}.txt`, label=JSON.stringify(reply);
    const call=client.request('tools/call',{name:'write_note',arguments:{path,content:'text'}});
    controller.approvalQueue.finish((await waitForApproval(controller)).id,true);
    const {result}=await call.p;
    assert.equal(result.isError,true,label);
    assert.equal(result.content[0].text,UNKNOWN,label);
    assert.deepEqual(latest(controller,1),[['file.write','MCP_OUTCOME_UNKNOWN','error']],label);
    assert.equal(existsSync(join(workspaceRoot,path)),true,label);
  }
},{preload:writeRequest(`await send(); const replies=${JSON.stringify(UNREADABLE)};
  return replies[globalThis.sent=(globalThis.sent??-1)+1];`)}));

test('MCP keeps a clear failure of a write, and an unreadable reply to a read, as plain failures',()=>fixture(async({client,controller})=>{
  const failed=await approveWrite(client,controller);
  assert.equal(failed.content[0].text,'Downstream MCP tool failed; see local audit.');
  assert.deepEqual(latest(controller,1),[['file.write','APPROVAL_GRANTED','error']]);
  const read=await client.request('tools/call',{name:'read_note',arguments:{path:'notes.txt'}}).p;
  assert.equal(read.result.content[0].text,'Downstream MCP tool failed; see local audit.');
  assert.deepEqual(latest(controller,1),[['file.read','ALLOW_WORKSPACE_READ','error']]);
},{preload:`import { McpPeer } from ${JSON.stringify(pathToFileURL(join(project,'src/mcp-wire.mjs')).href)};
const request=McpPeer.prototype.request;
McpPeer.prototype.request=async function(method,params,options){
  if(params?.name==='write_note')return {content:[{type:'text',text:'no'}],isError:true};
  if(params?.name==='read_note')return {content:[null]};
  return request.call(this,method,params,options);
};`}));

test('MCP reports a plain failure, not an unknown outcome, when a write was never sent',()=>fixture(async({client,controller,workspaceRoot})=>{
  const result=await approveWrite(client,controller);
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,'Downstream MCP tool failed; see local audit.');
  const [latest]=controller.store.list();
  assert.deepEqual([latest.ruleId,latest.outcome],['APPROVAL_GRANTED','error']);
  assert.equal(existsSync(join(workspaceRoot,'sent.txt')),false);
},{preload:writeRequest('this.close(); return send();')}));

const RESTART='The notes worker has stopped, so this call was not run. Restart the gateway to use it again.';
const latest=(controller,count)=>controller.store.list().slice(0,count).map(event=>[event.tool,event.ruleId,event.outcome]);

// The worker is paused, so the call really times out. It gets the stop signal when it continues.
const timedOutWrite=writeRequest(`this.timeoutMs=50; process.kill(this.child.pid,'SIGSTOP');
  try { return await send(); } finally { process.kill(this.child.pid,'SIGCONT'); }`);

test('after a timed-out write, later calls are refused and logged without asking for approval',()=>fixture(async({client,controller,workspaceRoot})=>{
  const first=await approveWrite(client,controller);
  assert.equal(first.content[0].text,UNKNOWN);
  const asked=[];
  const wait=controller.approvalQueue.wait.bind(controller.approvalQueue);
  controller.approvalQueue.wait=request=>{asked.push(request.filename);return wait(request);};
  const before=controller.store.list().length;
  for(const [name,args] of [['write_note',{path:'later.txt',content:'text'}],['read_note',{path:'notes.txt'}]]){
    const reply=await client.request('tools/call',{name,arguments:args}).p;
    assert.equal(reply.result.isError,true,name);
    assert.equal(reply.result.content[0].text,RESTART,name);
  }
  assert.deepEqual(asked,[]);
  assert.equal(controller.store.list().length,before+2);
  assert.deepEqual(latest(controller,2),[['file.read','MCP_WORKER_CLOSED','blocked'],['file.write','MCP_WORKER_CLOSED','blocked']]);
  // A call the policy refuses keeps its own rule.
  const hidden=await client.request('tools/call',{name:'read_note',arguments:{path:'.env'}}).p;
  assert.equal(hidden.result.content[0].text,'Denied: DENY_SENSITIVE_FILE');
  assert.equal(existsSync(join(workspaceRoot,'later.txt')),false);
},{preload:timedOutWrite}));

test('when a sent write times out, another write still waiting for approval is refused, not unknown',()=>fixture(async({client,controller,workspaceRoot})=>{
  await client.initialize();
  const write=path=>client.request('tools/call',{name:'write_note',arguments:{path,content:'text'}});
  const sent=write('sent.txt'), waiting=write('waiting.txt');
  controller.approvalQueue.finish((await waitForApprovals(controller,2)).find(item=>item.filename==='sent.txt').id,true);
  assert.equal((await sent.p).result.content[0].text,UNKNOWN);
  assert.equal((await waiting.p).result.content[0].text,RESTART);
  const final=controller.store.activity().map(item=>[item.input.match(/\w+\.txt/)[0],item.ruleId]).sort();
  assert.deepEqual(final,[['sent.txt','MCP_OUTCOME_UNKNOWN'],['waiting.txt','MCP_WORKER_CLOSED']]);
  assert.equal(existsSync(join(workspaceRoot,'waiting.txt')),false);
},{preload:timedOutWrite}));

test('a waiting approval is withdrawn when the worker stops',()=>fixture(async({client,controller,workspaceRoot,child})=>{
  await client.initialize();
  const call=client.request('tools/call',{name:'write_note',arguments:{path:'waiting.txt',content:'text'}});
  const pending=await waitForApproval(controller);
  child.kill('SIGUSR2');
  const reply=await call.p;
  assert.equal(reply.result.isError,true);
  assert.equal(reply.result.content[0].text,RESTART);
  for(let i=0;i<50&&controller.approvalQueue.list().length;i++)await sleep(20);
  assert.equal(controller.approvalQueue.finish(pending.id,true),false);
  assert.deepEqual(latest(controller,2),[['file.write','MCP_WORKER_CLOSED','blocked'],['file.write','REQUIRE_NOTE_APPROVAL','pending']]);
  assert.equal(controller.store.activity().length,1);
  assert.equal(existsSync(join(workspaceRoot,'waiting.txt')),false);
// Lets the test stop the worker at a chosen moment.
},{preload:`import { McpPeer } from ${JSON.stringify(pathToFileURL(join(project,'src/mcp-wire.mjs')).href)};
const request=McpPeer.prototype.request;
McpPeer.prototype.request=function(...args){
  if(!process.listenerCount('SIGUSR2'))process.on('SIGUSR2',()=>this.child.kill('SIGKILL'));
  return request.apply(this,args);
};`}));

// Loaded into the notes server: a note's file is created, but only part of its text is saved.
const partialWrite=`import fs from 'node:fs';import { syncBuiltinESMExports } from 'node:module';
const write=fs.writeFileSync;
fs.writeFileSync=(target,text,...rest)=>{ if(typeof target!=='number')return write(target,text,...rest); write(target,text.slice(0,4)); throw new Error('disk full'); };
syncBuiltinESMExports();`;
const inWorker=code=>`import child from 'node:child_process';import { syncBuiltinESMExports } from 'node:module';
const spawn=child.spawn;
child.spawn=(command,args,options)=>spawn(command,['--import',${JSON.stringify('data:text/javascript,'+encodeURIComponent(code))},...args],options);
syncBuiltinESMExports();`;

test('modern stdio: the first call to a worker that cannot start is refused and logged',()=>fixture(async({client,controller})=>{
  const call=path=>client.request('tools/call',modern({name:'read_note',arguments:{path}})).p;
  assert.equal((await call('notes.txt')).result.content[0].text,RESTART);
  assert.equal((await call('.env')).result.content[0].text,'Denied: DENY_SENSITIVE_FILE');
  assert.deepEqual(latest(controller,9),[['file.read','DENY_SENSITIVE_FILE','blocked'],['file.read','MCP_WORKER_CLOSED','blocked']]);
},{preload:inWorker('process.exit(3)')}));

test('modern stdio: calls sent together all wait for the worker checks before asking for approval',()=>fixture(async({client,controller})=>{
  const asked=[];
  controller.approvalQueue.wait=async request=>{asked.push(request.filename);return {approved:false};};
  const calls=['one.txt','two.txt'].map(path=>client.request('tools/call',modern({name:'write_note',arguments:{path,content:'text'}})).p);
  for(const reply of await Promise.all(calls))assert.equal(reply.result.content[0].text,RESTART);
  assert.deepEqual(asked,[]);
  assert.deepEqual(latest(controller,9),[['file.write','MCP_WORKER_CLOSED','blocked'],['file.write','MCP_WORKER_CLOSED','blocked']]);
// Loaded into the gateway process: the worker's tool list is slow to arrive and incomplete.
},{preload:`import { McpPeer } from ${JSON.stringify(pathToFileURL(join(project,'src/mcp-wire.mjs')).href)};
const request=McpPeer.prototype.request;
McpPeer.prototype.request=async function(method,...rest){
  if(method!=='tools/list')return request.call(this,method,...rest);
  await new Promise(resolve=>setTimeout(resolve,300)); return {tools:[]};
};`}));

test('MCP reports an unknown outcome when a note is created but not fully written',()=>fixture(async({client,controller,workspaceRoot})=>{
  const result=await approveWrite(client,controller);
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,UNKNOWN);
  assert.deepEqual(latest(controller,1),[['file.write','MCP_OUTCOME_UNKNOWN','error']]);
  assert.equal(readFileSync(join(workspaceRoot,'sent.txt'),'utf8'),'sent');
  // The worker itself still works, and an existing file is a plain failure: nothing was created.
  const again=client.request('tools/call',{name:'write_note',arguments:{path:'sent.txt',content:'other'}});
  controller.approvalQueue.finish((await waitForApproval(controller)).id,true);
  assert.equal((await again.p).result.content[0].text,'Downstream MCP tool failed; see local audit.');
  assert.deepEqual(latest(controller,1),[['file.write','APPROVAL_GRANTED','error']]);
},{preload:inWorker(partialWrite)}));

test('MCP gate fails closed if approval controller is offline',()=>fixture(async({client,workspaceRoot})=>{
  await client.initialize();
  const answer=await client.request('tools/call',{name:'write_note',arguments:{path:'offline.txt',content:'no'}}).p;
  assert.equal(answer.result.isError,true);
  assert.equal(existsSync(join(workspaceRoot,'offline.txt')),false);
},{dashboard:false}));

test('MCP cancellation before approval prevents a later write',()=>fixture(async({client,workspaceRoot,controller})=>{
  await client.initialize();
  const call=client.request('tools/call',{name:'write_note',arguments:{path:'cancel.txt',content:'no'}});
  // A cancelled MCP request intentionally receives no response; consume the tester timeout.
  call.p.catch(() => {});
  const p=await waitForApproval(controller);
  client.raw({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:call.id}});
  for(let i=0;i<50&&controller.approvalQueue.list().length;i++)await sleep(20);
  assert.equal(controller.approvalQueue.list().length,0);
  assert.equal(controller.approvalQueue.finish(p.id,true),false);
  await sleep(80);
  assert.equal(existsSync(join(workspaceRoot,'cancel.txt')),false);
}));

test('MCP approval endpoint rejects missing bearer and browser origins',()=>fixture(async({port,controller})=>{
  const address=`http://127.0.0.1:${port}/api/mcp/approval`;
  const unauth=await fetch(address,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  assert.equal(unauth.status,403);
  const token=readFileSync(controller.tokenFile,'utf8').trim();
  const forged=await fetch(address,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token}`,origin:`http://127.0.0.1:${port}`},body:'{}'});
  assert.equal(forged.status,403);
  assert.equal(controller.approvalQueue.list().length,0);
}));


test('MCP blocks traversal, unsafe writes, unregistered tools, and duplicate active IDs',()=>fixture(async({client,controller,workspaceRoot})=>{
  await client.initialize();
  const traversal=await client.request('tools/call',{name:'read_note',arguments:{path:'../secrets.txt'}}).p;
  assert.equal(traversal.result.isError,true);
  const invalid=await client.request('tools/call',{name:'write_note',arguments:{path:'../evil.txt',content:'unsafe'}}).p;
  assert.equal(invalid.result.isError,true);
  const mutation=await client.request('tools/call',{name:'shell_command',arguments:{command:'echo hello'}}).p;
  assert.equal(mutation.result.isError,true);
  const pending=client.request('tools/call',{name:'write_note',arguments:{path:'pending.txt',content:'awaiting review'}});
  pending.p.catch(()=>{});
  const approval=await waitForApproval(controller);
  client.raw({jsonrpc:'2.0',id:pending.id,method:'tools/call',params:{name:'read_note',arguments:{path:'notes.txt'}}});
  // The original pending call will receive the duplicate-ID error in this test harness.
  const duplicate=await pending.p;
  assert.equal(duplicate.error?.code,-32600);
  controller.approvalQueue.finish(approval.id,false);
  await sleep(60);
  assert.equal(existsSync(join(workspaceRoot,'pending.txt')),false);
}));

const META = Object.freeze({
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {name:'interoperability-test',version:'1.0.0'}
});
const modern = (params={}) => ({...params,_meta:{...META}});

test('modern stdio: server/discover, per-request metadata and complete tool results',()=>fixture(async({client,workspaceRoot,controller})=>{
  const discover=await client.request('server/discover',modern()).p;
  assert.deepEqual(discover.result.supportedVersions,['2026-07-28']);
  assert.equal(discover.result.resultType,'complete');
  const {version}=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  assert.deepEqual(discover.result._meta['io.modelcontextprotocol/serverInfo'],{name:'mcp-approval-gateway',version});
  const list=await client.request('tools/list',modern()).p;
  assert.equal(list.result.resultType,'complete');
  assert.equal(list.result.ttlMs,0);
  assert.equal(list.result.cacheScope,'private');
  assert.deepEqual(list.result.tools.map(x=>x.name),['read_note','write_note']);
  const read=await client.request('tools/call',modern({name:'read_note',arguments:{path:'notes.txt'}})).p;
  assert.equal(read.result.resultType,'complete');
  assert.match(read.result.content[0].text,/MCP integration test/);
  const unsafe=await client.request('tools/call',modern({name:'read_note',arguments:{path:'.env'}})).p;
  assert.equal(unsafe.result.isError,true);
  assert.match(unsafe.result.content[0].text,/DENY_SENSITIVE_FILE/);
  assert.equal((await client.request('resources/list',modern()).p).error.code,-32601);
  assert.equal((await client.request('ping',modern()).p).error.code,-32601);
  assert.equal(controller.store.stats().total,2);
  assert.equal(existsSync(join(workspaceRoot,'.env')),false);
}));

test('modern stdio: missing metadata and unknown versions fail closed without execution',()=>fixture(async({client,controller})=>{
  const invalid=await client.request('server/discover',{_meta:{'io.modelcontextprotocol/protocolVersion':'2026-07-28'}}).p;
  assert.equal(invalid.error.code,-32602);
  const wrong=await client.request('server/discover',{_meta:{...META,'io.modelcontextprotocol/protocolVersion':'2099-01-01'}}).p;
  assert.equal(wrong.error.code,-32022);
  assert.deepEqual(wrong.error.data.supported,['2026-07-28','2025-11-25']);
  const discover=await client.request('server/discover',modern()).p;
  assert.equal(discover.result.resultType,'complete');
  const unauth=await client.request('tools/call',{name:'read_note',arguments:{path:'notes.txt'}}).p;
  assert.equal(unauth.error.code,-32602);
  const badVersion=await client.request('tools/call',{name:'read_note',arguments:{path:'notes.txt'},_meta:{...META,'io.modelcontextprotocol/protocolVersion':'1999-01-01'}}).p;
  assert.equal(badVersion.error.code,-32022);
  const unsupported=await client.request('tools/call',modern({name:'read_note',arguments:{path:'notes.txt'},requestState:'forged'})).p;
  assert.equal(unsupported.error.code,-32602);
  assert.equal(controller.store.stats().total,0);
  assert.equal((await client.request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'bad',version:'1'}}).p).error.code,-32600);
}));

test('modern stdio: approval-gated write resumes on exact operator authorization',()=>fixture(async({client,controller,workspaceRoot})=>{
  await client.request('server/discover',modern()).p;
  const pending=client.request('tools/call',modern({name:'write_note',arguments:{path:'modern.txt',content:'Modern MCP approval.'}}));
  const p=await waitForApproval(controller);
  assert.equal(existsSync(join(workspaceRoot,'modern.txt')),false);
  controller.approvalQueue.finish(p.id,true);
  const result=await pending.p;
  assert.equal(result.result.resultType,'complete');
  assert.equal(result.result.isError,undefined);
  assert.equal(readFileSync(join(workspaceRoot,'modern.txt'),'utf8'),'Modern MCP approval.');
  const grouped=controller.store.activity();
  assert.equal(grouped.length,1);
  assert.equal(grouped[0].events.length,2);
}));

test('legacy stdio and modern stdio cannot switch eras mid-connection',()=>fixture(async({client})=>{
  await client.initialize();
  const modernProbe=await client.request('server/discover',modern()).p;
  assert.equal(modernProbe.error.code,-32601);
}));

test('modern stdio: direct tools/list without discover is accepted, as MCP v2 permits',()=>fixture(async({client})=>{
  const list=await client.request('tools/list',modern()).p;
  assert.equal(list.result.resultType,'complete');
  const read=await client.request('tools/call',modern({name:'read_note',arguments:{path:'notes.txt'}})).p;
  assert.equal(read.result.isError,undefined);
  assert.match(read.result.content[0].text,/MCP integration test/);
}));

test('modern stdio cancellation during cold downstream discovery prevents tool dispatch',()=>fixture(async({client,controller,workspaceRoot})=>{
  const call=client.request('tools/call',modern({
    name:'write_note',arguments:{path:'cancel-before-dispatch.txt',content:'SYNTHETIC_CANCEL_CONTENT'}
  }));
  call.p.catch(()=>{}); // MCP recommends no response for a cancelled request.
  client.raw({jsonrpc:'2.0',method:'notifications/cancelled',
    params:{requestId:call.id,reason:'Cancel before native dispatch'}});
  await sleep(350);
  assert.equal(controller.approvalQueue.list().length,0);
  assert.equal(controller.store.stats().total,0);
  assert.equal(existsSync(join(workspaceRoot,'cancel-before-dispatch.txt')),false);
  const read=await client.request('tools/call',modern({
    name:'read_note',arguments:{path:'notes.txt'}
  })).p;
  assert.match(read.result?.content?.[0]?.text??'',/MCP integration test/);
}));

test('the notes server checks files itself, without relying on the gateway',async()=>{
  const base=mkdtempSync(join(tmpdir(),'bb-notes-'));
  const root=join(base,'workspace');mkdirSync(root);
  writeFileSync(join(base,'outside.txt'),'PRIVATE_VALUE');
  writeFileSync(join(root,'notes.txt'),'plain note');
  writeFileSync(join(root,'.env'),'PRIVATE_VALUE');
  symlinkSync('.env',join(root,'alias.txt'));
  linkSync(join(root,'.env'),join(root,'hidden-link.txt'));
  linkSync(join(base,'outside.txt'),join(root,'outside-link.txt'));
  const child=spawn(process.execPath,[join(project,'examples/mcp-notes-server.mjs')],{
    env:{...process.env,BLACKBOX_WORKSPACE_ROOT:root},stdio:['pipe','pipe','inherit']
  });
  const peer=new McpPeer(child,{timeoutMs:5000});
  const read=path=>peer.request('tools/call',{name:'read_note',arguments:{path}});
  try{
    assert.equal((await read('notes.txt')).content[0].text,'plain note');
    for(const path of ['.env','alias.txt','hidden-link.txt','outside-link.txt','missing.txt',undefined]){
      const reply=await read(path);
      assert.equal(reply.isError,true,String(path));
      assert.doesNotMatch(JSON.stringify(reply),/PRIVATE_VALUE/);
    }
    const created=await peer.request('tools/call',{name:'write_note',arguments:{path:'fresh.txt',content:'new note'}});
    assert.equal(created.isError,undefined);
    assert.equal(readFileSync(join(root,'fresh.txt'),'utf8'),'new note');
  }finally{
    const exited=once(child,'exit');peer.close();await exited;
    rmSync(base,{recursive:true,force:true});
  }
});

test('MCP refuses a file with more than one name before forwarding, and logs only the rule and requested name',()=>fixture(async({root,workspaceRoot,client,controller,dataFile})=>{
  writeFileSync(join(root,'outside-target.txt'),'PRIVATE_VALUE');
  linkSync(join(root,'outside-target.txt'),join(workspaceRoot,'linked.txt'));
  await client.initialize();
  for(const [name,args] of [['read_note',{path:'linked.txt'}],['write_note',{path:'linked.txt',content:'replacement'}]]){
    const reply=await client.request('tools/call',{name,arguments:args}).p;
    assert.equal(reply.result.isError,true,name);
    assert.equal(reply.result.content[0].text,'Denied: DENY_LINKED_FILE',name);
  }
  assert.equal(controller.approvalQueue.list().length,0);
  const events=controller.store.list();
  assert.deepEqual(events.map(event=>[event.ruleId,event.outcome]),[['DENY_LINKED_FILE','blocked'],['DENY_LINKED_FILE','blocked']]);
  const log=readFileSync(dataFile,'utf8');
  assert.match(log,/linked\.txt/);
  assert.doesNotMatch(log,/PRIVATE_VALUE|outside-target/);
  assert.equal(readFileSync(join(root,'outside-target.txt'),'utf8'),'PRIVATE_VALUE');
}));
