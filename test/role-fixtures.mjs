import { createHash } from "node:crypto";
import { accountLibrary } from "../lib/dsh/catalog-reader.js";
import { ROLE_SCHEMA } from "../lib/dsh/role.js";

export const defaultCharacter = "11111111-1111-4111-8111-111111111111";

export function selectionRecord({ accountId = "1001", backendId = "https://api.starry.example",
  profileId = "desktop", id = "a".repeat(64), characterId = defaultCharacter, titleAtSelection = "Ada",
  operationId = "previous", characterVersion = "5", worldbookIds = [], assetLocators } = {}) {
  const library = accountLibrary(accountId);
  return {
    schema: ROLE_SCHEMA, schemaVersion: 1, identity: { backendId, accountId, characterId },
    titleAtSelection, characterVersion, worldbookIds,
    assetLocators: assetLocators ?? [`${library}#character/${characterId}`,
      ...worldbookIds.map(book => `${library}#worldbook/${book}`)],
    snapshot: { id, manifestDigest: id, profileId, backendId, accountId }, operationId,
  };
}

export function archiveBytes(body) {
  const bytes = Buffer.from(JSON.stringify({ package: { schemaVersion: 1, ...body }, provenance: [] }));
  return { bytes, id: createHash("sha256").update(bytes).digest("hex") };
}

export function publishGraph(cache, graph, signal) {
  const { bytes, id } = archiveBytes({
    backendId: cache.identity.backendId, accountId: cache.identity.accountId,
    title: graph.title ?? "Character", worldbookIds: graph.worldbookIds ?? [],
    assets: graph.payload.assets.map(({ locator, content }) => {
      const [type, id] = locator.split("#")[1].split("/");
      return { type, id, version: graph.versions[locator], content };
    }),
    bindings: graph.bindings, skills: graph.skills,
  });
  return cache.publish(id, bytes, signal).then(() => ({ ...cache.identity, id, manifestDigest: id }));
}
