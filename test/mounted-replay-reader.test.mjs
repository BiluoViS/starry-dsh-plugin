import assert from "node:assert/strict";
import test from "node:test";
import { createMountedReplayReader } from "../lib/dsh/mounted-replay-reader.js";
import { inspectLastRequest } from "../lib/dsh/prompt-inspection.js";

function fixture(){
  const prefix=[{type:"request/start",time:1},{type:"user/message",time:2}];
  const events=[...prefix,{type:"assistant/message",time:3,data:{turn:1,step:2}},{type:"user/message",time:4}];
  const header={id:"s",cwd:"fixture"};
  const session={snapshotEvents:()=>events,readonlyView:()=>({header,inheritedEventCount:9})};
  class DataService {getState(){}}
  const state=new DataService();
  class SessionStore { messageProjections=["projection"]; get(id){return id==="s"?session:undefined;} }
  const sessions=new SessionStore(),calls=[];
  class ArraySessionData {constructor(log,source){assert.equal(source,state);this.log=log;}}
  class NativeSession {static fromData(data,options){
    assert.deepEqual(options,{mode:"restore",projections:sessions.messageProjections});
    calls.push(data.log);
    return {requestHeader:()=>({config:{model:"fixture-model"},tools:[]}),
      deriveMessages:()=>[{role:"system",content:[{type:"text",text:"system"}]},
        {role:"user",source:{kind:"runtime-context"},content:[{type:"text",text:"runtime"}]},
        {role:"user",source:{kind:"starry"},content:[{type:"text",text:"injection"}]}]};
  }}
  const modules={
    "@deepseek-ai/dsh-session":{SessionId:id=>id,checkSessionLog(id,h,rows,count,mode){
      assert.equal(id,"s");assert.equal(h,header);assert.deepEqual(rows,prefix);assert.equal(count,prefix.length);assert.equal(mode,"snapshot");
      return {header:h,events:rows,inheritedEventCount:count};}},
    "@deepseek-ai/dsh-session-data":{ArraySessionData},
  };
  const tree={import:async name=>modules[name]};
  const store={options:{name:"@deepseek-ai/dsh-session-store"},fiber:{state:2},parent:{tree},moduleNamespace:{SessionStore,default:SessionStore,Session:NativeSession}};
  const data={options:{name:"@deepseek-ai/dsh-session-data-persisted"},fiber:{state:2},parent:{tree},moduleNamespace:{PersistedSessionDataService:DataService}};
  const rows=[store,data];let active=true;
  const read=createMountedReplayReader({loader:{entries:()=>rows},sessions,sessionData:state},()=>active);
  return {session,events,read,rows,store,data,calls,tree,modules,stop:()=>{active=false;}};
}

test("mounted owner replay restores only the settled request prefix and leaves source events intact",async()=>{
  const f=fixture(),before=structuredClone(f.events);
  const host=await f.read(f.session,"s");
  const value=inspectLastRequest(f.session,"s",host);
  assert.deepEqual(value,{time:3,turn:1,step:2,model:"fixture-model",system:"system",runtime:["runtime"],injections:["injection"],tools:[],messageCount:3});
  assert.equal(f.calls.length,1);assert.deepEqual(f.events,before);
});

test("mounted replay rejects another owner/session or changed owner during import",async()=>{
  const f=fixture();
  await assert.rejects(f.read({...f.session},"s"),/请求回放/);
  f.rows.push({...f.store});
  await assert.rejects(f.read(f.session,"s"),/请求回放/);
  f.rows.pop();
  let resume;
  const wait=new Promise(done=>{resume=done;});
  f.tree.import=async name=>{await wait;return f.modules[name];};
  const reading=f.read(f.session,"s");
  f.rows[0]={...f.store,fiber:{state:2}};
  resume();
  await assert.rejects(reading,/请求回放/);
  assert.equal(f.calls.length,0);
  f.stop();await assert.rejects(f.read(f.session,"s"),/请求回放/);
});
