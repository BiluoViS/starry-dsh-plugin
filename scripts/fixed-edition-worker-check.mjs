import assert from "node:assert/strict";
import { InjectionCoreWorker } from "../lib/dsh/core-worker.js";

export async function verifyFixedEditionWorker() {
  const editionId = "4".repeat(64);
  const characterId = "d3043bfe-6d4c-4f22-8a38-7ac3a8e55275";
  const bookId = "2d52238d-71d8-4754-a649-40b715375041";
  const character = { id: characterId, name: "Fixed edition release check",
    description: "The captain always locks the lantern." };
  const book = { id: bookId, name: "Fixed harbor", entries: [
    { uid: "fixed-lore", keys: ["harbor"], content: "The harbor gate is violet.",
      enabled: true, use_probability: false, position: 0 },
    { uid: "disabled-lore", keys: ["harbor"], content: "Disabled entry must stay out.",
      enabled: false, use_probability: false, position: 0 },
  ] };
  const assetLocators = [`edition:${editionId}#character/${characterId}`, `edition:${editionId}#worldbook/${bookId}`];
  const snapshot = { schemaVersion: 1, editionId, assets: [
    { locator: assetLocators[0], content: character },
    { locator: assetLocators[1], content: book },
  ] };
  const request = { model: "release-check", probe: "harbor", assetLocators };
  const worldInfo = { history: [request.probe], appendableDepth: 1, personaDescription: "" };
  const invalid = { message: /^invalid_(input|snapshot)$/ };
  const worker = new InjectionCoreWorker(6_000);
  try {
    // The production thread verifies the packaged JS digest before it resolves the graph.
    const result = await worker.resolve(snapshot, request, worldInfo);
    assert.equal(result.card?.name, character.name);
    assert.ok(result.card.systemText.includes(character.description));
    assert.deepEqual(result.entries.map(({ book, uid, content, placement }) =>
      ({ book, uid, content, placement })), [{
      book: assetLocators[1], uid: "fixed-lore", content: "The harbor gate is violet.",
      placement: { position: "before", role: "system" },
    }]);
    await assert.rejects(worker.resolve(snapshot, { ...request, assetLocators: [assetLocators[0]] }, worldInfo),
      invalid);
    const otherEdition = "5".repeat(64);
    await assert.rejects(worker.resolve(snapshot, { ...request,
      assetLocators: assetLocators.map(locator => locator.replace(editionId, otherEdition)) }, worldInfo),
      invalid);
    await assert.rejects(worker.resolve({ ...snapshot, accountId: "7" }, request, worldInfo), invalid);
  } finally {
    worker.reset();
  }
}
