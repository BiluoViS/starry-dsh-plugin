/** Isolated backed store factory; mounted by the rc.3 host with an owned lifetime. */
import type { z as Z } from "zod";
import { readInstalledRole } from "./device-role-runtime.js";
import { privateFixedRoleBindings, type FixedRoleBindingRow, type FixedRoleBindingTable } from "./fixed-role-sidecar.js";

type Reservation={workspaceId:string;operationId:string};
type DomainHandle={table(name:"bindings"):FixedRoleBindingTable;
  table(name:"pending"):{get(id:string):Reservation|undefined;put(id:string,v:Reservation):Promise<void>};close():Promise<void>};
type Facility={open(input:object):Promise<DomainHandle>};
// The profile supplies its own domain factory and schema runtime.
export type StorageDomainExports = {
  domainTable(schema: Z.ZodType): object;
  defineDomain(spec: { name: string; version: number; tables: Record<string, object> }): object;
};
export async function openStarryFixedRoleStore(facility:Facility,native:StorageDomainExports,z:typeof Z) {
  const {defineDomain,domainTable}=native;
  const digest=z.string().regex(/^[a-f0-9]{64}$/);
const key=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const scope=z.strictObject({profileKey:digest,workspaceId:key,sessionId:key,sessionAnchor:digest});
const selection=z.strictObject({schema:z.literal("starry.installed-role"),schemaVersion:z.literal(1),
  pairingId:z.string(),editionId:z.string(),titleAtSelection:z.string(),operationId:z.string()})
  .refine(value=>{try { readInstalledRole(value); return true; } catch { return false; }},
    {message:"Invalid installed role reference"});
const receipt=z.strictObject({operationId:key,fingerprint:digest,revision:z.number().int().positive()});
const record=z.strictObject({schema:z.literal(1),scope,revision:z.number().int().positive(),
  selection:selection.nullable(),receipts:z.array(receipt).min(1).max(16)});
const reservation=z.strictObject({workspaceId:key,operationId:key});
const spec=defineDomain({name:"starry_fixed_role_bindings",version:1,tables:{
  bindings:domainTable(record), pending:domainTable(reservation),
}});
  const domain=await facility.open(spec);
  const backend=domain.table("bindings");
  const bindings=privateFixedRoleBindings(backend);
  const pending=domain.table("pending");
  // One mounted domain owns the durable reservation queue. Read/compare/write
  // must share that queue, not merely the backend write queue.
  let reservationTail:Promise<unknown>=Promise.resolve();
  let closing:Promise<void>|undefined;
  function reserve(rawKey:string,raw:Reservation):Promise<void> {
    const key=digest.parse(rawKey), requested=reservation.parse(raw);
    const next=reservationTail.then(async()=>{
      if(closing) throw new Error("固定角色存储已关闭");
      const existing=pending.get(key);
      if(existing && (existing.operationId!==requested.operationId || existing.workspaceId!==requested.workspaceId))
        throw new Error("新会话已由另一操作预留");
      if(!existing) await pending.put(key,requested);
    });
    reservationTail=next.catch(()=>undefined);
    return next;
  }
  return Object.freeze({...bindings,
    pending:(key:string)=>pending.get(key),
    reserve,
    close:()=>closing??=(reservationTail.then(()=>domain.close()))});
}
export type {FixedRoleBindingRow};
