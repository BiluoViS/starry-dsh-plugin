import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/dsh/index.js";
import { withEmptyOwnerDomain } from "./gateway-owner-fixture.mjs";

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};
test("profile storage owner changed during asynchronous schema import remains unavailable",async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),"starry-owner-mount-fixture-")));
  const entered=deferred(),resume=deferred();
  const ctx={on(){return ()=>{};},inject(names,callback){if(names.every(name=>this[name]!==undefined))callback(this);},
    logger:{info(){},warn(){},error(){},debug(){}},effect(fn){return fn();}};
  const owner=withEmptyOwnerDomain(ctx,home,async()=>{entered.resolve();await resume.promise;});
  t.after(async()=>{resume.resolve();await owner.close();await rm(home,{recursive:true,force:true});});
  apply(ctx,{endpointFile:join(home,"no-endpoint.json"),injectRatio:.7,recallMaxCandidates:0});
  await entered.promise;
  owner.replaceOwner();
  resume.resolve();
  await owner.ready();
  assert.equal(owner.opens,0,"stale owner cannot open a storage domain");
  const reply=await owner.routes.get("/api/starry.role-operations").fetch(new Request("http://local.invalid/api/starry.role-operations",{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"summaries",sessionIds:["none"]})
  }));
  assert.equal(reply.status,503);
});

test("ready owner replacement closes the role route instead of serving stale state",async t=>{
  const home=await realpath(await mkdtemp(join(tmpdir(),"starry-owner-ready-fixture-")));
  const ctx={on(){return ()=>{};},inject(names,callback){if(names.every(name=>this[name]!==undefined))callback(this);},
    logger:{info(){},warn(){},error(){},debug(){}},effect(fn){return fn();}};
  const owner=withEmptyOwnerDomain(ctx,home);
  t.after(async()=>{await owner.close();await rm(home,{recursive:true,force:true});});
  apply(ctx,{endpointFile:join(home,"no-endpoint.json"),injectRatio:.7,recallMaxCandidates:0});
  await owner.ready();assert.equal(owner.opens,1);
  const fetch=()=>owner.routes.get("/api/starry.role-operations").fetch(new Request("http://local.invalid/api/starry.role-operations",{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"summaries",sessionIds:["none"]})
  }));
  assert.equal((await fetch()).status,200);
  owner.replaceOwner();assert.equal((await fetch()).status,503);
});
