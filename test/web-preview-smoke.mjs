// Run after npm run build with a finalized hosted Flutter Web release directory.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkFixedTestSource } from "../scripts/verify-release-inputs.mjs";
import { OFFICIAL_WEB, WebReleaseCache } from "../lib/dsh/web-release.js";
import { WebPreview } from "../lib/dsh/web-preview.js";

const [artifact, output] = process.argv.slice(2);
assert.ok(artifact && output, "Usage: node test/web-preview-smoke.mjs RELEASE_DIRECTORY BROWSER_OUTPUT_DIRECTORY");
const mainRepo = checkFixedTestSource("Web preview smoke", process.env.STARRY_WEB_PERF_SOURCE, process.env.STARRY_WEB_PERF_REVISION, ["tools/web_performance.mjs"]);
const directory = await mkdtemp(join(tmpdir(), "starry-web-preview-smoke-"));
const pagesSource = await readFile(join(artifact, "_worker.js"), "utf8");
const { default: pages } = await import(`data:text/javascript;base64,${Buffer.from(pagesSource).toString("base64")}`);
let cache, preview;
try {
  cache = new WebReleaseCache(directory, (url, init) => {
    assert.equal(url.origin, new URL(OFFICIAL_WEB).origin);
    return pages.fetch(new Request(url, init), {
      ASSETS: { async fetch(request) {
        const path = decodeURIComponent(new URL(request.url).pathname.slice(1));
        try { return new Response(await readFile(join(artifact, path || "index.html"))); }
        catch (error) {
          if (error.code !== "ENOENT") throw error;
          return new Response(null, { status: 404 });
        }
      } },
    });
  });
  await cache.refresh();
  const prepared = await cache.current();
  assert.ok(prepared);
  cache.dispose();

  // New server and empty browser storage, with every release-network request failing.
  cache = new WebReleaseCache(directory, async () => { throw new Error("Starry offline"); });
  preview = new WebPreview(cache);
  const response = await preview.status(true);
  assert.equal(response.status, 200);
  const { url } = await response.json();
  assert.equal((await cache.current()).id, prepared.id);
  const probe = join(mainRepo, "tools/web_performance.mjs");
  await new Promise((accept, reject) => {
    const child = spawn(process.execPath, [probe, url, resolve(output), "1", "1000", "0"], {
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? accept() : reject(new Error(`Chrome probe exited ${code}`)));
  });
  const { results: [first] } = JSON.parse(await readFile(join(output, "measurements.json"), "utf8"));
  assert.ok(first.probe["starry-flutter-first-frame"] > 0 && first.probe["starry-web-interactive"] > 0);
  assert.ok(first.responses.some(item => item.path === `/releases/${prepared.id}/main.dart.js` && item.status === 200));
  console.log(`Verified official release ${prepared.id} renders from the restarted offline cache`);
} finally {
  preview?.dispose();
  cache?.dispose();
  await rm(directory, { recursive: true, force: true });
}
