import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

// The production seams fail closed until the profile has opened its owned
// storage domain. This loopback Gateway fixture represents an empty domain;
// it does not simulate persistence or claim to be a running DSH application.
export function withEmptyOwnerDomain(ctx, home) {
  class DomainFacility {
    async open() {
      return { table: () => ({ get: () => undefined }), close: async () => {} };
    }
  }
  const dispose = [];
  Object.assign(ctx, {
    [Symbol.for("cordis.root")]: { baseUrl: pathToFileURL(home).href },
    dshHomePath: (...parts) => join(home, ...parts),
    get: name => name === "systemPrompt" ? { getSectionOrder: key => key === "DEPLOYMENT_PERSONA_SUFFIX" ? 100 : undefined } : undefined,
    sessionController: {}, agents: {}, sessionQuery: {}, sessions: {}, workspaceRegistry: {},
    connection: { fetch: { register: () => () => {} } }, storageDomain: new DomainFacility(),
    loader: { entries: () => [{
      options: { name: "@deepseek-ai/dsh-storage-domain" }, fiber: { state: 2 },
      moduleNamespace: { DomainFacility, defineDomain: spec => spec, domainTable: schema => schema },
      parent: { tree: { import: async () => ({ z }) } },
    }] },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === "function") dispose.push(cleanup);
    },
  });
  return {
    ready: () => setImmediate(),
    async close() {
      for (const cleanup of dispose.reverse()) await cleanup();
    },
  };
}
