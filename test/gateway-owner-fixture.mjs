import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

// The production seams fail closed until the profile has opened its owned
// storage domain. This loopback Gateway fixture represents an empty domain;
// it does not simulate persistence or claim to be a running DSH application.
export function withEmptyOwnerDomain(ctx, home, beforeImport = async () => {}) {
  let opens=0,closes=0;
  const routes=new Map();
  class DomainFacility {
    async open() {
      opens++;return { table: () => ({ get: () => undefined }), close: async () => {closes++;} };
    }
  }
  let owner={options:{name:"@deepseek-ai/dsh-storage-domain"},fiber:{state:2},
    moduleNamespace:{DomainFacility,defineDomain:spec=>spec,domainTable:schema=>schema},
    parent:{tree:{import:async()=>{await beforeImport();return {z};}}}};
  const dispose = [];
  Object.assign(ctx, {
    [Symbol.for("cordis.root")]: { baseUrl: pathToFileURL(home).href },
    dshHomePath: (...parts) => join(home, ...parts),
    get: name => name === "systemPrompt" ? { getSectionOrder: key => key === "DEPLOYMENT_PERSONA_SUFFIX" ? 100 : undefined } : undefined,
    sessionController: {}, agents: {}, sessionQuery: {}, sessions: {}, workspaceRegistry: {},
    connection: { fetch: { register: route => {routes.set(route.path,route);return ()=>routes.delete(route.path);} } }, storageDomain: new DomainFacility(),
    loader: { entries: () => [owner] },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") dispose.push(cleanup);
    },
  });
  return {
    ready: () => setImmediate(),routes,get opens(){return opens;},get closes(){return closes;},
    replaceOwner(){owner={...owner,fiber:{state:2}};},
    async close() {
      for (const cleanup of dispose.reverse()) await cleanup();
    },
  };
}
