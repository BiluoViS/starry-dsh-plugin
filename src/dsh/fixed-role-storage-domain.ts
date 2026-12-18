/** Isolated backed store factory; mounted by the rc.3 host with an owned lifetime. */
import type { z as Z } from "zod";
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
  pairingId:digest,editionId:digest,titleAtSelection:z.string().min(1).max(512),operationId:key});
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
  return Object.freeze({...bindings,
    pending:(key:string)=>pending.get(key),
    reserve:async (key:string,v:Reservation)=>{
      const old=pending.get(key);
      if(old && (old.operationId!==v.operationId || old.workspaceId!==v.workspaceId)) {
        throw new Error("新会话已由另一操作预留");
      }
      if(!old) await pending.put(key,v);
    },close:()=>domain.close()});
}
export type {FixedRoleBindingRow};
