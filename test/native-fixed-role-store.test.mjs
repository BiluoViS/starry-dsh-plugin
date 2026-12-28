import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { nativeFixedRoleStore, FIXED_ROLE_UNAVAILABLE } from '../lib/dsh/native-fixed-role-store.js';
import { fixture } from './fixed-role-store-fixture.mjs';
const hash=c=>c.repeat(64), id='session-1';
const role=(operationId='op-1',edition='d')=>({schema:'starry.installed-role',schemaVersion:1,
  pairingId:hash('c'),editionId:hash(edition),titleAtSelection:'Local fixed role',operationId});
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done});return {promise,resolve};};

async function nativeFixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'starry-native-role-fixture-')));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile=join(root,'profile'),work=join(root,'work'),other=join(root,'other');
  for(const p of [profile,work,other])await mkdir(p);
  const sessionHeader={id,createdAt:1,cwd:work,origin:'user'};
  const session={id,readonlyView:()=>({header:sessionHeader})};
  const sessions=new Map(),archived=[],workspaces=[{id:'workspace-1',path:work,sessionIds:[id]}];
  const host={sessions:{get:id=>sessions.get(id)},workspaceRegistry:{list:()=>workspaces,archivedSessionIds:archived}};
  const f=await fixture(),life=new AbortController(),owner=nativeFixedRoleStore(profile,host,f.store,life.signal);
  const parent=new AbortController(),checks=[];
  const runtime={async beginStep(exact,signal){signal.throwIfAborted();checks.push(['begin',exact.operationId]);return exact;},
    async assertStep(exact){checks.push(['assert',exact.operationId]);}};
  return {...f,owner,life,parent,runtime,checks,session,sessionHeader,sessions,archived,workspaces,work,other,
    reserve:(operation='op-1',workspace='workspace-1')=>owner.reserve(id,workspace,operation,parent.signal),
    async commit(value=role(),permit,initialize=()=>{}){return owner.commit(value,id,runtime,parent.signal,()=>parent.signal.throwIfAborted(),initialize,permit);}};
}

test('reserved fixed session remains closed until owner commit and unarchive; summary changes only with binding revision',async t=>{
  const f=await nativeFixture(t);
  assert.equal(f.owner.read(id),undefined);
  await f.reserve();
  assert.equal(f.owner.owns(id),true);assert.equal(f.owner.read(id),FIXED_ROLE_UNAVAILABLE);
  assert.equal(f.owner.intended(id,'op-1'),undefined);assert.equal(f.owner.intended(id,'different'),FIXED_ROLE_UNAVAILABLE);
  f.sessions.set(id,f.session);f.archived.push(id);
  await assert.rejects(f.commit(role(),undefined),/工作区不匹配/);
  await f.commit(role(),id);
  assert.equal(f.owner.read(id),FIXED_ROLE_UNAVAILABLE);
  assert.deepEqual(f.owner.read(id,id),role());
  assert.equal(f.owner.summary(id),undefined);
  f.archived.length=0;
  assert.deepEqual(f.owner.read(id),role());
  const first=f.owner.summary(id);assert.equal(first.editionId,hash('d'));
  await f.commit(role('op-2','e'));
  assert.deepEqual(f.owner.read(id),role('op-2','e'));
  const second=f.owner.summary(id);assert.equal(second.editionId,hash('e'));
  assert.notEqual(second.targetRevision,first.targetRevision);
  assert.deepEqual(f.checks,[['begin','op-1'],['assert','op-1'],['begin','op-2'],['assert','op-2']]);
  assert.equal(f.rows.bindings.size,1);
});

test('current stock session identity takes priority over a historical header, and wrong membership or reincarnation fails closed',async t=>{
  const f=await nativeFixture(t);f.sessions.set(id,f.session);await f.reserve();await f.commit();
  const captured={...f.sessionHeader};
  f.sessions.delete(id);assert.deepEqual(f.owner.read(id,undefined,captured),role());
  f.sessions.set(id,{id,readonlyView:()=>({header:{...captured,createdAt:2}})});
  assert.equal(f.owner.read(id,undefined,captured),FIXED_ROLE_UNAVAILABLE);
  assert.equal(f.owner.scope(f.session),null);
  f.sessions.set(id,f.session);
  for(const fields of [{cwd:f.other},{origin:'subagent'},{createdAt:0},{id:'other'}]){
    Object.assign(f.sessionHeader,fields);assert.equal(f.owner.read(id),FIXED_ROLE_UNAVAILABLE);
    Object.assign(f.sessionHeader,captured);
  }
  f.workspaces.push({id:'workspace-2',path:f.work,sessionIds:[id]});
  assert.equal(f.owner.read(id),FIXED_ROLE_UNAVAILABLE);f.workspaces.pop();
  assert.deepEqual(f.owner.read(id),role());
  f.life.abort();assert.equal(f.owner.read(id),FIXED_ROLE_UNAVAILABLE);assert.equal(f.owner.summary(id),undefined);
});

test('owner admission and revalidation prevent a replaced live session from committing during edition await',async t=>{
  const f=await nativeFixture(t),entered=deferred(),resume=deferred();
  await assert.rejects(f.reserve('op-1','missing-workspace'),/预留会话/);
  await f.reserve();f.sessions.set(id,f.session);
  f.runtime.beginStep=async exact=>{entered.resolve();await resume.promise;return exact;};
  let initializations=0;
  const pending=f.commit(role(),undefined,()=>{initializations++;});await entered.promise;
  f.sessions.set(id,{id,readonlyView:()=>({header:{...f.sessionHeader,createdAt:2}})});
  const rejected=assert.rejects(pending,/未完成固定版本登记/);
  resume.resolve();await rejected;
  assert.equal(f.rows.bindings.size,0);assert.equal(initializations,0);assert.equal(f.owner.read(id),FIXED_ROLE_UNAVAILABLE);
  f.parent.abort();await assert.rejects(f.reserve('op-1'),/预留会话/);
});
