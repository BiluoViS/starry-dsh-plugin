import { pathToFileURL } from "node:url";
import { z } from "zod";

// The adapter checks both ownership and pending reservations before it can
// use Gateway bindings. Simulate an empty, available owner domain, never
// permission to fall back if the actual domain is missing.
export function ordinaryRoleStorage(root) {
  class DomainFacility {
    async open() {
      return { table: () => ({ get: () => undefined }), close: async () => {} };
    }
  }
  return {
    [Symbol.for("cordis.root")]: { baseUrl: pathToFileURL(root).href },
    get(service) {
      if (service === "systemPrompt") {
        return { getSectionOrder: name => name === "DEPLOYMENT_PERSONA_SUFFIX" ? 100 : undefined };
      }
    },
    dshHomePath: () => root,
    connection: { fetch: { register: () => () => {} } },
    sessionController: {}, sessionQuery: {}, agents: {}, sessions: {}, workspaceRegistry: {},
    storageDomain: new DomainFacility(),
    loader: {
      entries: () => [{
        options: { name: "@deepseek-ai/dsh-storage-domain" },
        fiber: { state: 2 },
        moduleNamespace: { DomainFacility, defineDomain: spec => spec, domainTable: schema => schema },
        parent: { tree: { import: async () => ({ z }) } },
      }],
    },
  };
}
