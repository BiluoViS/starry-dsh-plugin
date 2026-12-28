import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DeviceRoleRuntime, InstalledRoleReference } from "./device-role-runtime.js";
import type { BindableSession } from "./inject.js";
import type { FixedRoleScope } from "./fixed-role-sidecar.js";
import type { openStarryFixedRoleStore } from "./fixed-role-storage-domain.js";

type Store = Awaited<ReturnType<typeof openStarryFixedRoleStore>>;
export type OwnedHeader=Readonly<{ id: string; createdAt: number; cwd?: string; origin?: string }>;
type HostSession = BindableSession & {
  readonly id: string;
  readonlyView(): { header: OwnedHeader };
};
type Workspace = { readonly id: string; readonly path: string; readonly sessionIds: readonly string[] };
type NativeMembership = {
  sessions: { get(id:string): HostSession|undefined };
  workspaceRegistry: { list(): readonly Workspace[]; readonly archivedSessionIds:readonly string[] };
};
const hash = (v:unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const plainId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const FIXED_ROLE_UNAVAILABLE = Symbol("starry: known fixed role is unavailable; never fall back");
export type RoleRead = InstalledRoleReference | typeof FIXED_ROLE_UNAVAILABLE | undefined;

/**
 * Owner authority lives in the installed stock exact-route registration. A
 * Request is never evidence of owner in a generic API or called entrypoint;
 * no request field is used as profile, membership, or session incarnation.
 */
export function nativeFixedRoleStore(profilePath:string, host:NativeMembership, store:Store, lifetime:AbortSignal, ownerCurrent:()=>boolean=()=>true) {
  const profileKey=hash(["starry-native-profile-v1",realpathSync(profilePath)]);
  const pendingKey=(id:string)=>hash([profileKey,id]);
  const reserved=(id:string)=>store.pending(pendingKey(id));
  function scopeFromHeader(id:string,h:OwnedHeader, archivedPermit?:string):FixedRoleScope|null {
    try {
      if(lifetime.aborted || !ownerCurrent() || !plainId.test(id) || host.workspaceRegistry.archivedSessionIds.includes(id) && id!==archivedPermit) return null;
      const members=host.workspaceRegistry.list().filter(w=>w.sessionIds.includes(id));
      if(members.length!==1) return null;
      const workspace=members[0]!;
      if(h.id!==id || h.origin==="subagent" || !h.cwd || !Number.isSafeInteger(h.createdAt) || h.createdAt<1 ||
         realpathSync(workspace.path)!==realpathSync(h.cwd)) return null;
      return Object.freeze({profileKey,workspaceId:workspace.id,sessionId:id,sessionAnchor:hash([h.id,h.createdAt])});
    } catch { return null; }
  }
  function scope(session:HostSession, archivedPermit?:string):FixedRoleScope|null {
    if(host.sessions.get(session.id)!==session) return null;
    return scopeFromHeader(session.id,session.readonlyView().header,archivedPermit);
  }
  function entry(sessionId:string,header?:OwnedHeader,archivedPermit?:string) {
    const current=()=>{
      const live=host.sessions.get(sessionId);
      return live ? scope(live,archivedPermit) : header ? scopeFromHeader(sessionId,header,archivedPermit) : null;
    };
    return store.read({current,signal:lifetime});
  }
  function read(sessionId:string, archivedPermit?:string, header?:OwnedHeader):RoleRead {
    if(!plainId.test(sessionId)) return FIXED_ROLE_UNAVAILABLE;
    try {
      if(!store.owns(profileKey,sessionId)) return reserved(sessionId) ? FIXED_ROLE_UNAVAILABLE : undefined;
      return entry(sessionId,header,archivedPermit)?.selection ?? FIXED_ROLE_UNAVAILABLE;
    } catch { return FIXED_ROLE_UNAVAILABLE; }
  }
  function readForSession(session:BindableSession,id:string):RoleRead {
    const row=read(id);
    if(typeof row!=="object") return row;
    const live=host.sessions.get(id);
    if(!live || live!==session || !scope(live)) return FIXED_ROLE_UNAVAILABLE;
    return row;
  }
  function intended(id:string,operationId:string,header?:OwnedHeader):RoleRead {
    // This is for the serialized operation only, not the runtime read: that
    // path must keep the durably reserved session closed until commit.
    if(!store.owns(profileKey,id) && reserved(id)?.operationId===operationId) return undefined;
    return read(id,id,header);
  }
  function summary(sessionId:string,header?:OwnedHeader) {
    const item=entry(sessionId,header);
    const role=item?.selection;
    if(!role) return undefined;
    return Object.freeze({editionId:role.editionId,pairingId:role.pairingId,titleAtSelection:role.titleAtSelection,
      targetRevision:hash([item.scope.sessionAnchor,item.scope.workspaceId,item.revision,role.operationId])});
  }
  async function commit(role:InstalledRoleReference, sessionId:string, runtime:DeviceRoleRuntime,
    parent:AbortSignal, guard:()=>void, initialize:()=>void, archivedPermit?:string) {
    const session=host.sessions.get(sessionId);
    if(!session) throw new Error("未核实原版 DSH 会话");
    const signal=AbortSignal.any([lifetime,parent]);
    guard();
    const current=()=>scope(session,archivedPermit);
    const pending=reserved(sessionId);
    const before=current();
    if(!before || pending && !store.owns(profileKey,sessionId) &&
      (pending.operationId!==role.operationId || pending.workspaceId!==before.workspaceId) ||
      archivedPermit && (!pending || pending.operationId!==role.operationId)) {
      throw new Error("会话与当前工作区不匹配");
    }
    const captured=store.read({current,signal});
    let configFailed=false;
    const result=await store.apply({operationId:role.operationId,expectedRevision:captured?.revision??0,selection:role},{
      current,signal,beforeWrite:()=>{
        guard();
        // Persist a first-time session configuration only after selection and
        // owner checks succeed, before the binding can become visible. Retry
        // remains safe because initialization never overwrites an existing file.
        try { initialize(); } catch(error) { configFailed=true; throw error; }
        guard();
      },checkEdition:async exact=>{
        const step=await runtime.beginStep(exact,signal);
        await runtime.assertStep(step);
        return true;
      },
    });
    if(configFailed) throw new Error("未能持久保存会话初始配置，请重试。");
    if(result.status!=="bound-recorded" && result.status!=="already-recorded") {
      throw new Error("会话或配对已改变，未完成固定版本登记");
    }
    const final=read(session.id,archivedPermit);
    if(typeof final!=="object" || hash(final)!==hash(role)) throw new Error("固定版本登记需要从原会话重新核对");
  }
  return Object.freeze({read,readForSession,commit,intended,summary,
    owns:(id:string)=>store.owns(profileKey,id)||reserved(id)!==undefined,scope,
    async reserve(id:string,workspaceId:string,operationId:string,signal:AbortSignal) {
      if(lifetime.aborted || signal.aborted || !ownerCurrent() || ![id,workspaceId,operationId].every(x=>plainId.test(x)) ||
        host.workspaceRegistry.list().filter(w=>w.id===workspaceId).length!==1) {
        throw new Error("无法在所选 DSH 工作区预留会话");
      }
      await store.reserve(pendingKey(id),{workspaceId,operationId});
      signal.throwIfAborted();
      if(lifetime.aborted || !ownerCurrent()) throw new Error("固定角色所有者已变化");
    }});
}
