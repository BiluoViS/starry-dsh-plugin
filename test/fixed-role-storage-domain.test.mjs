import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixed-role-store-fixture.mjs';
const hash = c=>c.repeat(64);
const scope = {profileKey:hash('a'),workspaceId:'workspace-1',sessionId:'session-1',sessionAnchor:hash('b')};
const selection={schema:'starry.installed-role',schemaVersion:1,pairingId:hash('c'),editionId:hash('d'),titleAtSelection:'Role',operationId:'op-1'};
const row={schema:1,scope,revision:1,selection,receipts:[{operationId:'op-1',fingerprint:hash('e'),revision:1}]};
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};};
test('storage domain uses the canonical role selection contract, including codepoint bounds and strict shape',async()=>{
  const f=await fixture();const schema=f.spec.tables.bindings;
  assert.equal(f.spec.name,'starry_fixed_role_bindings');assert.equal(f.spec.version,1);
  assert.equal(schema.safeParse(row).success,true);
  assert.equal(schema.safeParse({...row,selection:{...selection,titleAtSelection:'🙂'.repeat(256)}}).success,true);
  for(const invalid of [{...selection,titleAtSelection:'   '},{...selection,titleAtSelection:'x'.repeat(257)},
    {...selection,operationId:'op_1'},{...selection,other:'unexpected'}]) {
    assert.equal(schema.safeParse({...row,selection:invalid}).success,false);
  }
  assert.equal(schema.safeParse({...row,selection:null}).success,true);
  await f.store.close();assert.equal(f.closed,1);
});

test('concurrent reservation for one slot is durable once; a different operation cannot replace it',async()=>{
  const f=await fixture(),barrier=deferred(),entered=deferred(),key=hash('f');
  f.onPendingWrite(async()=>{entered.resolve();await barrier.promise;});
  const a=f.store.reserve(key,{workspaceId:'workspace-1',operationId:'op-1'});
  await entered.promise;
  const b=f.store.reserve(key,{workspaceId:'workspace-2',operationId:'op-2'});
  const duplicate=f.store.reserve(key,{workspaceId:'workspace-1',operationId:'op-1'});
  const result=Promise.allSettled([a,b,duplicate]);
  barrier.resolve();
  const [first,other,replay]=await result;
  assert.equal(first.status,'fulfilled');assert.equal(other.status,'rejected');assert.equal(replay.status,'fulfilled');
  assert.deepEqual(f.store.pending(key),{workspaceId:'workspace-1',operationId:'op-1'});
  assert.equal(f.writes.filter(([name])=>name==='pending').length,1);
});

test('a failed reservation leaves the queue usable, and close waits only for already admitted durable writes',async()=>{
  const f=await fixture(),one=hash('2'),two=hash('3'),three=hash('4');
  f.onPendingWrite(async()=>{throw new Error('synthetic disk busy');});
  await assert.rejects(f.store.reserve(one,{workspaceId:'workspace-1',operationId:'op-1'}),/disk busy/);
  assert.equal(f.store.pending(one),undefined);
  const entered=deferred(),barrier=deferred();
  f.onPendingWrite(async()=>{entered.resolve();await barrier.promise;});
  const a=f.store.reserve(two,{workspaceId:'workspace-1',operationId:'op-1'});await entered.promise;
  const b=f.store.reserve(three,{workspaceId:'workspace-1',operationId:'op-2'});
  const rejected=assert.rejects(b,/已关闭/);
  const done=f.store.close();assert.equal(f.closed,0);
  barrier.resolve();await a;await rejected;await done;await f.store.close();
  assert.equal(f.closed,1);assert.ok(f.store.pending(two));assert.equal(f.store.pending(three),undefined);
});
