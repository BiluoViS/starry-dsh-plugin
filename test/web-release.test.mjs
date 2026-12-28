import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { WebPreview } from "../lib/dsh/web-preview.js";
import { WebReleaseCache } from "../lib/dsh/web-release.js";

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const row = (path, bytes) => ({ path, size: bytes.length, sha256: hash(bytes) });
const first = "a".repeat(24), second = "b".repeat(24);

function tarGz(name, content) {
  const tar = Buffer.alloc(512 + Math.ceil(content.length / 512) * 512 + 1024);
  tar.write(name);
  tar.write(`${content.length.toString(8).padStart(11, "0")}\0`, 124);
  tar.write("0", 156);
  content.copy(tar, 512);
  return gzipSync(tar);
}

function publication(id) {
  const prefix = `releases/${id}/`;
  const version = Buffer.from(JSON.stringify({
    releaseId: id, resourceDirectory: `releases/${id}`,
    target: "web", deploymentMode: "hosted", releaseChannel: "stable",
  }));
  const entry = name => prefix + name;
  const index = Buffer.from(`<script>window.starryReleaseId="${id}";window.starryResourceBase="/${prefix}";</script>
<script>window.starryRouteConfig=${JSON.stringify({release: id, sources: [{ id: "r2", base: `https://r2.test/${prefix}` }]})};</script>
<script>function start() { const routes = window.starryRouteConfig; }</script>`);
  const main = Buffer.from("/* " + id + " */");
  const archive = tarGz("main.dart.js", main);
  const files = new Map([
    ["index.html", index],
    [entry("flutter_bootstrap.js"), Buffer.from("/* bootstrap */")],
    [entry("starry-product.json"), version],
    [entry("main.dart.js"), main],
    [entry("assets/a%20file.webp"), Buffer.from("cover")],
    [entry("starry-gitee.json"), Buffer.from(JSON.stringify({ release: id,
      packages: { app: row("app", archive) }, files: { "main.dart.js": { package: "app" } },
    }))],
  ]);
  const inventory = Buffer.from(JSON.stringify({ schemaVersion: 1, files: [...files].map(([path, bytes]) => row(path, bytes)) }));
  return { files, version, inventory, main, archive };
}

test("published bytes are pinned across sources, versions, failures and offline restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "starry-web-release-test-"));
  const originalNow = Date.now;
  let now = originalNow(), id = first, mode = "mirror", pending = [];
  t.after(async () => {
    Date.now = originalNow;
    await rm(root, { recursive: true, force: true });
  });
  Date.now = () => now;
  const transport = async (address, options) => {
    const url = new URL(address);
    pending.push(url.origin + url.pathname);
    assert.equal(options.credentials, "omit");
    if (mode === "offline") throw new TypeError("offline");
    const p = publication(id);
    const path = decodeURIComponent(url.pathname.slice(1));
    if (path === "starry-product.json") return new Response(p.version);
    if (path === "web-release-manifest.json") return new Response(p.inventory);
    if (path.startsWith("starry-gitee-resolve/")) {
      return Response.json({ url: "https://foruda.gitee.com/attach_file/123/app.tar.gz?signature=test" });
    }
    if (url.hostname === "foruda.gitee.com") return new Response(mode === "broken" ? "bad archive" : p.archive);
    if (path.endsWith("/main.dart.js")) {
      if (mode === "broken") return new Response("incorrect bytes");
      if (mode === "gitee" || url.hostname === "dustarry.com") return new Response(null, { status: 503 });
    }
    const bytes = p.files.get(path);
    return new Response(bytes, { status: bytes ? 200 : 404 });
  };
  const cache = new WebReleaseCache(root, transport);
  const preview = new WebPreview(cache);
  const restarted = new WebReleaseCache(root, transport);
  const afterRestart = new WebPreview(restarted);
  try {
    assert.equal(await cache.current(), undefined);
    await cache.refresh();
    assert(pending.includes(`https://r2.test/releases/${first}/main.dart.js`));
    const open = async instance => (await (await instance.status(true)).json()).url;
    const old = await open(preview);
    assert(Number(new URL(old).port) >= 49152, "preview must use a browser-compatible dynamic port");
    const document = await fetch(new URL("cluster", old));
    assert.match(await document.text(), /const routes = null;/);
    assert.match(document.headers.get("content-security-policy"), /connect-src 'self'/);
    assert.equal((await fetch(new URL("api/starry.role-selection", old))).status, 404);
    assert.equal((await fetch(new URL(`releases/${first}/assets/a%20file.webp`, old))).status, 200);
    now += 6 * 60_000;
    pending = [];
    await cache.refresh();
    assert.deepEqual(pending, ["https://dustarry.com/starry-product.json"]);
    const unopened = "d".repeat(24);
    now += 6 * 60_000;
    id = unopened;
    await cache.refresh();
    assert.equal((await (await preview.status(false)).json()).available, true);
    assert.ok((await readdir(root)).includes(unopened));
    now += 6 * 60_000;
    id = second;
    mode = "gitee";
    await cache.refresh();
    assert(pending.includes("https://foruda.gitee.com/attach_file/123/app.tar.gz"));
    const latest = await open(preview);
    assert.notEqual(latest, old);
    assert.deepEqual((await readdir(root)).sort(), [first, "active", second]);
    assert.match(await (await fetch(new URL("cluster", old))).text(), new RegExp(first));
    assert.equal((await fetch(new URL(`releases/${second}/main.dart.js`, latest))).status, 200);
    now += 6 * 60_000;
    id = "c".repeat(24);
    mode = "broken";
    // Corrupt the backup too; a failed update must not change the active release.
    await assert.rejects(cache.refresh());
    assert.equal((await cache.current()).id, second);
    now += 60_000;
    mode = "offline";
    await assert.rejects(cache.refresh());
    assert.equal((await cache.current()).id, second);
    preview.dispose();
    assert.equal((await restarted.current()).id, second);
    const local = await open(afterRestart);
    assert.match(await (await fetch(local)).text(), new RegExp(second));
    await writeFile(join(root, second, `releases/${second}/main.dart.js`), Buffer.alloc(publication(second).main.length));
    assert.equal((await fetch(new URL(`releases/${second}/main.dart.js`, local))).status, 503);
  } finally {
    preview.dispose();
    afterRestart.dispose();
  }
});
