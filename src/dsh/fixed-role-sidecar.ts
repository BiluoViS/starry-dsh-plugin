// Private state machine over an app-owned, schema-validated StorageDomain row.
// There is no public endpoint and no first-party consent minted here.
import { createHash } from "node:crypto";
import { readInstalledRole, type InstalledRoleReference } from "./device-role-runtime.js";

const id = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const hash = /^[a-f0-9]{64}$/;
const historyLimit = 16;

export type FixedRoleScope = Readonly<{
  profileKey:string; workspaceId:string; sessionId:string; sessionAnchor:string;
}>;
type Selection = Readonly<InstalledRoleReference> | null;
type Receipt = Readonly<{operationId:string; fingerprint:string; revision:number}>;
export type FixedRoleBindingRow = Readonly<{
  schema:1; scope:FixedRoleScope; revision:number; selection:Selection; receipts:readonly Receipt[];
}>;
export interface FixedRoleBindingTable {
  get(key:string):FixedRoleBindingRow|undefined;
  put(key:string,value:FixedRoleBindingRow):Promise<void>;
  update(key:string, transform:(current:FixedRoleBindingRow)=>FixedRoleBindingRow):Promise<FixedRoleBindingRow>;
}
type Request = Readonly<{operationId:string; expectedRevision:number; selection:Selection}>;
type Guard = Readonly<{
  // Must be obtained from a live stock owner Remote and a store-owned Session.
  // Evaluate again inside the durable queue and before returning. Default closed.
  current():FixedRoleScope|null;
  checkEdition(selection:NonNullable<Selection>):Promise<boolean>;
  beforeWrite?():void;
  signal:AbortSignal;
}>;

const digest = (v:unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
function scopeValue(v:FixedRoleScope|null):FixedRoleScope|null {
  if (!v) return null;
  const {profileKey,workspaceId,sessionId,sessionAnchor} = v;
  if (![profileKey,sessionAnchor].every(k=>typeof k==="string"&&hash.test(k)) ||
      ![workspaceId,sessionId].every(k=>typeof k==="string"&&id.test(k))) return null;
  return Object.freeze({profileKey,workspaceId,sessionId,sessionAnchor});
}
function selectionValue(v:Selection):Selection|undefined {
  if(v===null) return null;
  try { return Object.freeze(readInstalledRole(v)); }
  catch { return undefined; }
}
const bucketOf = (profileKey:string,sessionId:string) => digest([profileKey,sessionId]);
const unavailable = Object.freeze({status:"unavailable"} as const);
class BindingConflict extends Error {}
class BindingDenied extends Error {}

/**
 * Use only a single asynchronously opened StorageDomain handle in the current
 * profile. DomainFacility rejects duplicate opens and queues backend durability.
 * A cancelled actor cannot authorize use of a stale row after a backend await.
 * A null selection is a durable closed tombstone, not permission to go plain.
 */
export function privateFixedRoleBindings(table:FixedRoleBindingTable) {
  let tail:Promise<unknown> = Promise.resolve();
  function apply(req:Request, guard?:Guard) {
    const operationId = req?.operationId, expectedRevision = req?.expectedRevision;
    const selection = selectionValue(req?.selection as Selection);
    if (!guard || !id.test(operationId) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
        selection === undefined || selection && selection.operationId!==operationId) return Promise.resolve(unavailable);
    let initial: FixedRoleScope | null;
    try { initial = scopeValue(guard.current()); } catch { return Promise.resolve(unavailable); }
    if (!initial || guard.signal.aborted) return Promise.resolve(unavailable);
    // Physical slot is stable across a session reincarnation; its anchor is not.
    // A replaced session with the same ID cannot adopt the old row.
    const bucket = bucketOf(initial.profileKey,initial.sessionId);
    const scopeHash = digest(initial);
    const live = () => !guard.signal.aborted && digest(scopeValue(guard.current())) === scopeHash;
    const fingerprint = digest({expectedRevision,selection});
    const next = tail.then(async()=>{
      try {
        if(!live()) return unavailable;
        const previous = table.get(bucket);
        if(previous && digest(scopeValue(previous.scope))!==scopeHash) return unavailable;
        const replay = previous?.receipts.find(x=>x.operationId===operationId);
        if(replay) {
          if(replay.fingerprint!==fingerprint) return Object.freeze({status:"conflict"} as const);
          // Historical receipt isn't a statement that this edition is current.
          return Object.freeze({status:"already-recorded",revision:replay.revision} as const);
        }
        if((previous?.revision??0)!==expectedRevision) return Object.freeze({status:"conflict"} as const);
        if(selection && await guard.checkEdition(selection)!==true || !live()) return unavailable;
        if(expectedRevision >= Number.MAX_SAFE_INTEGER) return unavailable;
        const revision=expectedRevision+1;
        const receipt=Object.freeze({operationId,fingerprint,revision});
        const build=(old:FixedRoleBindingRow|undefined):FixedRoleBindingRow=>{
          if(!live()) throw new BindingDenied();
          guard.beforeWrite?.();
          if(!live()) throw new BindingDenied();
          if((old?.revision??0)!==expectedRevision || old && digest(scopeValue(old.scope))!==scopeHash)
            throw new BindingConflict();
          return Object.freeze({schema:1,scope:initial,revision,selection,
            receipts:Object.freeze([...(old?.receipts??[]).slice(1-historyLimit),receipt])});
        };
        if(previous) await table.update(bucket,build);
        else await table.put(bucket,build(undefined));
        if(!live()) return unavailable; // no unsupported retraction or stale success
        return Object.freeze({status:selection===null?"closed-recorded":"bound-recorded",revision} as const);
      } catch(e) {
        return e instanceof BindingConflict ? Object.freeze({status:"conflict"} as const) : unavailable;
      }
    });
    tail=next.catch(()=>undefined);
    return next;
  }
  function read(guard?:Pick<Guard,"current"|"signal">):FixedRoleBindingRow|undefined {
    if(!guard || guard.signal.aborted) return;
    const actual=scopeValue(guard.current());
    if(!actual) return;
    const r=table.get(bucketOf(actual.profileKey,actual.sessionId));
    if(!r || digest(scopeValue(r.scope))!==digest(actual) || guard.signal.aborted) return;
    // Read copies scalars only; a caller cannot edit a backend object by alias.
    const selection=selectionValue(r.selection);
    if(selection===undefined) return;
    return Object.freeze({schema:1,scope:actual,revision:r.revision,selection,
      receipts:Object.freeze(r.receipts.map(x=>Object.freeze({...x})))});
  }
  // A known fixed-session bucket with invalid scope must never look like no selection.
  function owns(profileKey:string,sessionId:string):boolean {
    return hash.test(profileKey) && id.test(sessionId) && table.get(bucketOf(profileKey,sessionId))!==undefined;
  }
  return Object.freeze({apply,read,owns});
}
