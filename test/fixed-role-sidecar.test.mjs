import assert from 'node:assert/strict';
import test from 'node:test';
import { privateFixedRoleBindings } from '../lib/dsh/fixed-role-sidecar.js';

const hash = c => c.repeat(64);
const scope = Object.freeze({profileKey:hash('a'), workspaceId:'workspace-1',sessionId:'session-1',sessionAnchor:hash('b')});
const selection = (operationId, edition='d') => ({schema:'starry.installed-role',schemaVersion:1,pairingId:hash('c'),
  editionId:hash(edition),titleAtSelection:'Fixed role',operationId});
const request = (id,expectedRevision=0,edition='d') => ({operationId:id,expectedRevision,selection:selection(id,edition)});
const deferred = () => { let resolve; const promise=new Promise(done=>{resolve=done}); return {promise,resolve}; };

function fixture() {
  const records=new Map(), writes=[];
  let current=scope, onWrite=async()=>{};
  const table={
    get:key=>records.has(key)?structuredClone(records.get(key)):undefined,
    async put(key,value) { assert.ok(!records.has(key)); await onWrite(); records.set(key,structuredClone(value)); writes.push(['put',value.revision]); },
    async update(key,fn) { assert.ok(records.has(key)); const value=fn(structuredClone(records.get(key))); await onWrite();
      records.set(key,structuredClone(value)); writes.push(['update',value.revision]); return structuredClone(value); }
  };
  const store=privateFixedRoleBindings(table);
  const guard=(options={})=>({ current:()=>current,checkEdition:async()=>true,signal:new AbortController().signal,...options });
  return {table,store,records,writes,guard,scope:next=>{current=next;},onWrite:next=>{onWrite=next;}};
}

test('one durable selection per revision, replay is idempotent and never rewrites current state', async()=>{
  const f=fixture(), g=f.guard();
  const [first,other]=await Promise.all([f.store.apply(request('first'),g),f.store.apply(request('other'),g)]);
  assert.deepEqual(first,{status:'bound-recorded',revision:1});
  assert.deepEqual(other,{status:'conflict'});
  assert.deepEqual(await f.store.apply(request('first'),g),{status:'already-recorded',revision:1});
  assert.deepEqual(await f.store.apply(request('first',0,'e'),g),{status:'conflict'});
  assert.deepEqual(await f.store.apply(request('second',1,'e'),g),{status:'bound-recorded',revision:2});
  assert.deepEqual(await f.store.apply(request('first'),g),{status:'already-recorded',revision:1});
  const row=f.store.read(g);
  assert.equal(row.revision,2); assert.deepEqual(row.selection,selection('second','e'));
  assert.deepEqual(f.writes,[['put',1],['update',2]]);
  assert.ok(Object.isFrozen(row.scope)&&Object.isFrozen(row.selection)&&Object.isFrozen(row.receipts)&&Object.isFrozen(row.receipts[0]));
  assert.deepEqual(await f.store.apply({operationId:'close',expectedRevision:2,selection:null},g),{status:'closed-recorded',revision:3});
  assert.equal(f.store.read(g).selection,null); assert.equal(f.store.owns(scope.profileKey,scope.sessionId),true);
});

test('no admission, invalid selection, denied edition or changed scope before persistence cannot create a row',async()=>{
  const f=fixture();
  for(const req of [{...request('one'),operationId:'invalid id'},{...request('one'),expectedRevision:-1},
    {...request('one'),selection:{...selection('one'),unexpected:true}}, {...request('one'),selection:selection('other')}]) {
    assert.deepEqual(await f.store.apply(req,f.guard()),{status:'unavailable'});
  }
  assert.deepEqual(await f.store.apply(request('one')),{status:'unavailable'});
  assert.deepEqual(await f.store.apply(request('one'),f.guard({checkEdition:async()=>false})),{status:'unavailable'});
  const checked=deferred(), proceed=deferred();
  const applying=f.store.apply(request('one'),f.guard({checkEdition:async()=>{checked.resolve();await proceed.promise;return true;}}));
  await checked.promise; f.scope({...scope,workspaceId:'workspace-2'}); proceed.resolve();
  assert.deepEqual(await applying,{status:'unavailable'});
  f.scope(scope);
  assert.deepEqual(await f.store.apply(request('one'),f.guard({beforeWrite:()=>f.scope(null)})),{status:'unavailable'});
  assert.equal(f.records.size,0);assert.deepEqual(f.writes,[]);
});

test('abort during durable write cannot report stale success; exact replay reuses the actual receipt',async()=>{
  const f=fixture(), entered=deferred(),persist=deferred(),controller=new AbortController();
  f.onWrite(async()=>{entered.resolve();await persist.promise;});
  const applying=f.store.apply(request('one'),f.guard({signal:controller.signal}));
  await entered.promise;controller.abort();persist.resolve();
  assert.deepEqual(await applying,{status:'unavailable'});
  assert.deepEqual(f.writes,[['put',1]]);
  assert.equal(f.store.read(f.guard({signal:controller.signal})),undefined);
  assert.deepEqual(await f.store.apply(request('one'),f.guard()),{status:'already-recorded',revision:1});
  assert.deepEqual(f.writes,[['put',1]]);
});

test('a re-created session ID or moved workspace cannot adopt a fixed binding; distinct profile remains independent',async()=>{
  const f=fixture(),g=f.guard();
  assert.deepEqual(await f.store.apply(request('one'),g),{status:'bound-recorded',revision:1});
  for(const next of [{...scope,sessionAnchor:hash('e')},{...scope,workspaceId:'different-workspace'}]) {
    f.scope(next);
    assert.equal(f.store.read(g),undefined);
    assert.equal(f.store.owns(scope.profileKey,scope.sessionId),true);
    assert.deepEqual(await f.store.apply(request('new',0),g),{status:'unavailable'});
  }
  f.scope({...scope,profileKey:hash('f')});
  assert.equal(f.store.read(g),undefined);
  assert.deepEqual(await f.store.apply(request('other'),g),{status:'bound-recorded',revision:1});
  f.scope(scope);assert.deepEqual(f.store.read(g).selection,selection('one'));
  assert.equal(f.records.size,2);
});

test('bounded durable receipt history does not turn old revision retries into fresh writes',async()=>{
  const f=fixture(),g=f.guard();
  for(let revision=0;revision<20;revision++) {
    assert.deepEqual(await f.store.apply(request('op-'+revision,revision),g),{status:'bound-recorded',revision:revision+1});
  }
  const row=f.store.read(g); assert.equal(row.receipts.length,16);
  assert.equal(row.receipts[0].revision,5);assert.equal(row.receipts.at(-1).revision,20);
  assert.deepEqual(await f.store.apply(request('op-0',0),g),{status:'conflict'});
  assert.equal(f.writes.length,20);
});

test("a durable revision conflict does not run the before-write preparation callback",async()=>{
  const f=fixture(),g=f.guard();
  assert.deepEqual(await f.store.apply(request("one"),g),{status:"bound-recorded",revision:1});
  let prepares=0;
  f.table.update=async(key,transform)=>transform({...f.table.get(key),revision:2});
  const result=await f.store.apply(request("next",1),f.guard({beforeWrite:()=>{prepares++;}}));
  assert.deepEqual(result,{status:"conflict"});
  assert.equal(prepares,0);
  assert.deepEqual(f.writes,[["put",1]]);
});
