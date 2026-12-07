import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readCoreSources } from "./core-source.mjs";
import { verifyFixedEditionWorker } from "./fixed-edition-worker-check.mjs";

const manifest = JSON.parse(readFileSync(new URL("../core/manifest.json", import.meta.url), "utf8"));
assert.equal(manifest.schemaVersion, 1, "Unknown Worker manifest version");
assert.deepEqual(manifest.source, { kind: "git", packages: readCoreSources() },
  "Release Worker must be built from the fixed Git source graph");
try {
  await verifyFixedEditionWorker();
} catch (error) {
  throw new Error("Pinned Worker does not satisfy the fixed-edition V1 contract", { cause: error });
}
console.log(`Verified fixed-edition Worker ${manifest.sha256}`);
