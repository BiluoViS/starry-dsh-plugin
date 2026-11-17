import { parentPort } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { runInThisContext } from "node:vm";

const runtime = globalThis as unknown as {
  self: typeof globalThis;
  starryResolveSnapshot: (input: string) => Promise<string>;
};
// Dart's async JS runtime expects `self`; keep it inside this isolated worker.
runtime.self = globalThis;
const script = readFileSync(new URL("../../core/injection_core.js", import.meta.url));
const manifest = JSON.parse(readFileSync(new URL("../../core/manifest.json", import.meta.url), "utf8"));
if (manifest.schemaVersion !== 1 ||
    manifest.sha256 !== createHash("sha256").update(script).digest("hex")) {
  throw new Error("Starry core artifact integrity mismatch");
}
runInThisContext(script.toString("utf8"), { filename: "starry-injection-core.js" });
if (typeof runtime.starryResolveSnapshot !== "function") throw new Error("Starry core entrypoint missing");
if (parentPort === null) throw new Error("Starry core requires a worker");
const port = parentPort;
port.on("message", (message: { id: number; input: string }) => {
  void runtime.starryResolveSnapshot(message.input)
    .then(output => port.postMessage({ id: message.id, output }))
    .catch(() => port.postMessage({
      id: message.id,
      output: JSON.stringify({ ok: false, error: { kind: "core_failed", message: "Starry core failed" } }),
    }));
});
