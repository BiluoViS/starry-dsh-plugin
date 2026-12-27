import assert from 'node:assert/strict';
import { z } from 'zod';
import { openStarryFixedRoleStore } from '../lib/dsh/fixed-role-storage-domain.js';
export async function fixture(){
  let spec,closed=0,opens=0,onPendingWrite=async()=>{};
  const rows={bindings:new Map(),pending:new Map()}, writes=[];
  const native={defineDomain:value=>value,domainTable:schema=>schema};
  const facility={async open(input){
    assert.equal(++opens,1);spec=input;
    return {table(name){
      return {get:key=>rows[name].has(key)?structuredClone(rows[name].get(key)):undefined,
        async put(key,value){const validated=spec.tables[name].parse(value);
          if(name==='pending') await onPendingWrite();
          rows[name].set(key,structuredClone(validated));writes.push([name,key]);
        },async update(key,fn){const validated=spec.tables[name].parse(fn(structuredClone(rows[name].get(key))));
          rows[name].set(key,structuredClone(validated));writes.push([name,key]);return structuredClone(validated);}};
    },async close(){closed++;}};
  }};
  const store=await openStarryFixedRoleStore(facility,native,z);
  return {store,spec,rows,writes,onPendingWrite:fn=>{onPendingWrite=fn;},get closed(){return closed;}};
}
