import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout, setImmediate } from "node:timers/promises";
import { z } from "zod";
import { apply } from "../lib/dsh/index.js";
import { ConversationConfig } from "../lib/dsh/conversation-config.js";
import { DeviceRoleRuntime } from "../lib/dsh/device-role-runtime.js";
const hash = c => c.repeat(64), installed={pairingId:hash("a"),editionId:hash("b")};
const role=(operationId="configured",selection=installed)=>({schema:"starry.installed-role",schemaVersion:1,...selection,titleAtSelection:"Synthetic role",operationId});

async function productionFixture(t) {
  const home=await realpath(await mkdtemp(join(tmpdir(),"starry-native-starter-fixture-")));
  const cleanup=[],routes=new Map(),agents=new Map(),rows={bindings:new Map(),pending:new Map()},created=[],archived=[];
  const workspace={id:"workspace-1",path:home,sessionIds:[],async attachSession(id){this.sessionIds.push(id);}};
  class DomainFacility {
    async open(spec) {
      return {table(name){
        return {get:key=>rows[name].has(key)?structuredClone(rows[name].get(key)):undefined,
          async put(key,value){rows[name].set(key,structuredClone(spec.tables[name].parse(value)));},
          async update(key,fn){const next=spec.tables[name].parse(fn(structuredClone(rows[name].get(key))));rows[name].set(key,structuredClone(next));return structuredClone(next);}};
      },async close(){}};
    }
  }
  const owner={options:{name:"@deepseek-ai/dsh-storage-domain"},fiber:{state:2},moduleNamespace:{DomainFacility,defineDomain:x=>x,domainTable:x=>x},
    parent:{tree:{import:async name=>{assert.equal(name,"zod");return {z};}}}};
  const ctx={
    on(){return ()=>{};},inject(names,callback){if(names.every(name=>this[name]!==undefined))callback(this);},
    logger:{info(){},warn(){},error(){},debug(){}},
    effect(fn){const dispose=fn();if(typeof dispose==="function")cleanup.push(dispose);},
    [Symbol.for("cordis.root")]:{baseUrl:pathToFileURL(home).href},dshHomePath:()=>home,
    credentials:{readRecord:async()=>undefined,deleteRecord:async()=>assert.fail("no credential writes")},
    authorization:{registerFlow:()=>()=>{}},loader:{entries:()=>[owner]},storageDomain:new DomainFacility(),
    connection:{fetch:{register(route){routes.set(route.path,route);return ()=>routes.delete(route.path);}}},
    agents:{get:id=>agents.get(id)},sessions:{get:id=>agents.get(id)?.session,async flush(){return true;}},
    workspaceRegistry:{get:id=>id===workspace.id?workspace:undefined,list:()=>[workspace],archivedSessionIds:archived,
      async archiveSession(id){if(!archived.includes(id))archived.push(id);},async unarchiveSession(id){if(archived.includes(id))archived.splice(archived.indexOf(id),1);}},
    sessionController:{
      async create({sessionId,workspaceId}){assert.equal(workspaceId,workspace.id);const events=[];created.push(sessionId);
        const header={id:sessionId,createdAt:created.length,cwd:workspace.path,origin:"user"};
        agents.set(sessionId,{id:sessionId,status:"idle",events,session:{id:sessionId,snapshotEvents:()=>events,deriveMessages:()=>[],readonlyView:()=>({header})}});
        await workspace.attachSession(sessionId);return {sessionId};},
      async rename(){},async resolveAgent(id){return {agent:agents.get(id)};}},
    sessionQuery:{async observeSession(id,{projectionMode}){
      assert.equal(projectionMode,"none");const agent=agents.get(id);
      if(!agent)throw Object.assign(new Error("missing"),{code:"SESSION_QUERY_SESSION_NOT_FOUND"});
      return {header:agent.session.readonlyView().header,events:agent.events.slice(),[Symbol.dispose](){}};
    }},
  };
  t.mock.method(DeviceRoleRuntime.prototype,"prepare",async(editionId,id,_signal,pairingId)=>({role:role(id,{pairingId,editionId})}));
  t.mock.method(DeviceRoleRuntime.prototype,"confirmReference",async()=>{});
  t.mock.method(DeviceRoleRuntime.prototype,"referenceOwner",async()=>"f280d678-2aa1-42e8-93d4-74d39a687255");
  t.mock.method(DeviceRoleRuntime.prototype,"maintainReference",async()=>{});
  t.mock.method(DeviceRoleRuntime.prototype,"beginStep",async(exact,signal)=>({role:exact,signal,graph:{payload:{assets:[{content:{name:"Synthetic role"}}]},skills:[]}}));
  t.mock.method(DeviceRoleRuntime.prototype,"assertStep",async()=>{});
  apply(ctx,{endpointFile:join(home,"no-endpoint.json"),injectRatio:.7,recallMaxCandidates:0});
  await setImmediate();
  const config=new ConversationConfig(home,home);
  t.after(async()=>{config.dispose();for(const dispose of cleanup.reverse())await dispose();await rm(home,{recursive:true,force:true});});
  const post=async(body)=>{const res=await routes.get("/api/starry.role-operations").fetch(new Request("http://local.invalid/api/starry.role-operations",
    {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}));return {http:res.status,...await res.json()};};
  async function settled(requestId){
    for(let i=0;i<200;i++){const current=await post({action:"status",requestId});if(!["preparing","authorizing"].includes(current.status))return current;await setTimeout(3);}
    assert.fail("operation did not settle");
  }
  function open(requestId,selection=installed){return post({action:"start",kind:"new",workspaceId:workspace.id,requestId,installed:selection});}
  function preset(name,text){const template=structuredClone(config.view(role(),"seed").defaultPreset);template.name=name;
    template.blocks.push({kind:"custom",name:"Authored",text,enabled:true});return template;}
  function setApplied(id,presetValue,selection=installed){const selected=role("existing",selection),before=config.view(selected,id);
    return config.update(selected,id,{action:"apply",revision:before.sessionRevision,value:{...before.applied,preset:presetValue}});}
  function starter(presetValue){const selected=role(),saved=setApplied("seed",presetValue);
    return config.update(selected,"seed",{action:"starter",revision:saved.libraryRevision,sessionRevision:saved.sessionRevision});}
  return {config,agents,rows,created,archived,post,settled,open,preset,setApplied,starter};
}

test("production fixed role route durably copies the current starter before binding, retains applied changes and retries initialization",async t=>{
  const f=await productionFixture(t);
  const firstPreset=f.preset("Configured starter","Starter body unique");
  const nextPreset=f.preset("Next starter","Another starter body");
  f.starter(firstPreset);
  await f.open("first-native");const first=await f.settled("first-native");
  assert.equal(first.status,"committed",JSON.stringify(first));const id=first.sessionId;
  const initial=f.config.view(role("first-native"),id);
  assert.ok(initial.sessionRevision,"new bound session must have a durable initialized revision");
  assert.deepEqual(initial.applied.preset,firstPreset);
  assert.equal(f.rows.bindings.size,1);assert.equal(f.agents.get(id).events.length,0);
  const edited=f.preset("User applied","User's applied body");
  const saved=f.setApplied(id,edited);
  f.starter(nextPreset);
  const changed={...installed,editionId:hash("c")};
  await f.post({action:"start",kind:"update",sourceId:id,requestId:"switch-native",installed:changed});
  assert.equal((await f.settled("switch-native")).status,"prepared");
  await f.post({action:"apply",requestId:"switch-native"});
  const update=await f.settled("switch-native");assert.equal(update.status,"committed",JSON.stringify(update));
  const after=f.config.view(role("switch-native",changed),id);
  assert.deepEqual(after.applied.preset,edited);assert.equal(after.sessionRevision,saved.sessionRevision);
  assert.equal(f.agents.get(id).events.length,0);
  let failing=true;
  const original=ConversationConfig.prototype.initialize;
  t.mock.method(ConversationConfig.prototype,"initialize",function(...args){
    if(failing){failing=false;throw new Error("synthetic config storage busy");}return original.apply(this,args);
  });
  await f.open("retry-native",installed);
  const failure=await f.settled("retry-native");
  assert.equal(failure.status,"error");assert.match(failure.message,/初始化|配置/);
  assert.equal(f.rows.bindings.size,1);assert.equal(f.created.length,2);
  const pendingId=f.created[1];assert.ok(f.archived.includes(pendingId));
  assert.equal(f.config.view(role("retry-native"),pendingId).sessionRevision,null);
  await f.open("retry-native",installed);
  const retry=await f.settled("retry-native");assert.equal(retry.status,"committed",JSON.stringify(retry));
  assert.equal(retry.sessionId,pendingId);assert.equal(f.rows.bindings.size,2);
  assert.equal(f.created.length,2);assert.ok(!f.archived.includes(pendingId));
  assert.deepEqual(f.config.view(role("retry-native"),pendingId).applied.preset,nextPreset);
  assert.equal(f.agents.get(pendingId).events.length,0);
});
