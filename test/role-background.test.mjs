import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ApiError } from "../lib/dsh/oauth.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { serveRoleBackground } from "../lib/dsh/role-background.js";
import { RoleBackgroundCache } from "../lib/dsh/background-cache.js";
import { RoleCommands } from "../lib/dsh/role-commands.js";
import { selectionRecord } from "./role-fixtures.mjs";

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR1sAAAAASUVORK5CYII=", "base64");
const character = "20000000-0000-4000-8000-000000000001";
const role = selectionRecord({ profileId: "file:///local", backendId: "https://api.dustarry.com", characterId: character });
const request = new Request("http://localhost/api/starry.role-background?session=role&character=ignored");
const local = new Request(request.url + "&cache=1");
const media = { role: "background", hash: createHash("sha256").update(bytes).digest("hex"),
  href: "https://tenant.r2.cloudflarestorage.com/private/file?signature=ephemeral" };
const pinnedHash = async () => media.hash;
const selection = { snapshotEvents: () => [{ type: ROLE_RECORD, data: role }] };
const lookup = id => id === "role" ? selection : undefined;
const authorize = request => async (backendId, accountId, signal) => ({
  backendId, accountId, signal, request,
});
const noNetwork = () => assert.fail("Cached display must not contact the API or storage");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "starry-background-cache-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = new RoleBackgroundCache(root, role.snapshot.profileId);
  const store = (selected = role, value = bytes) => cache.store(selected, value,
    createHash("sha256").update(value).digest("hex"), new AbortController().signal, cache.generation(selected));
  return { root, cache, store,
    serve: (value = request, auth = authorize(async () => media), fetcher = async () => new Response(bytes),
      find = lookup, hash = pinnedHash) => serveRoleBackground(value, find, cache, auth, hash, fetcher) };
}

test("authorized download persists verified bytes without credentials or signed links", async t => {
  const f = await fixture(t);
  const response = await f.serve(request, authorize(async path => {
    assert.equal(path, `/api/v1/reading/catalog/role-snapshots/${role.snapshot.id}/background`);
    return media;
  }), async (url, options) => {
    assert.equal(url.href, media.href);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.headers, undefined);
    return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/png");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
  const scope = (await readdir(f.cache.directory))[0];
  const files = await readdir(join(f.cache.directory, scope));
  assert.equal(files.length, 1);
  const payload = await readFile(join(f.cache.directory, scope, files[0]));
  assert.ok(!payload.includes(Buffer.from("signature")));
  assert.ok(!payload.includes(Buffer.from(media.href)));
});

test("a new cache instance restores a background offline without an OAuth operation", async t => {
  const f = await fixture(t);
  await f.serve();
  const restarted = new RoleBackgroundCache(f.root, role.snapshot.profileId);
  const response = await serveRoleBackground(local, lookup, restarted, noNetwork, pinnedHash, noNetwork);
  assert.equal(response.status, 200);
  assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
  const conditional = new Request(local.url, { headers: { "if-none-match": `"${media.hash}"` } });
  assert.equal((await serveRoleBackground(conditional, lookup, restarted, noNetwork, pinnedHash, noNetwork)).status, 304);
});

test("pending recovery displays only the matching pre-snapshot image without granting a snapshot", async t => {
  const f = await fixture(t);
  const { profileId, backendId, accountId } = role.snapshot;
  const sha = value => createHash("sha256").update(value).digest("hex");
  await f.store();
  const file = join(f.cache.directory, sha(JSON.stringify([profileId, backendId, accountId])), `${sha(character)}.image`);
  await writeFile(file, Buffer.concat([Buffer.from(JSON.stringify({
    version: 1, identity: [profileId, backendId, accountId, character], hash: sha(bytes), size: bytes.length,
  }) + "\n"), bytes]));
  let data = { schema: role.schema, schemaVersion: 1, status: "unverified", identity: role.identity,
    titleAtSelection: role.titleAtSelection };
  const pending = { snapshotEvents: () => [{ type: ROLE_RECORD, data }] };
  const find = () => pending;
  for (const req of [local, request]) {
    const response = await f.serve(req, noNetwork, noNetwork, find, noNetwork);
    assert.equal(response.status, 200);
    assert.ok(bytes.equals(Buffer.from(await response.arrayBuffer())));
  }
  data = { ...data, identity: { ...data.identity, accountId: "1002" } };
  assert.equal((await f.serve(local, noNetwork, noNetwork, find, noNetwork)).status, 204);
  data = { ...data, identity: role.identity };
  await f.cache.clearAccount(backendId, accountId);
  assert.equal((await f.serve(local, noNetwork, noNetwork, find, noNetwork)).status, 204);
});

test("a local miss makes no network request; ordinary and absent sessions cannot read cache", async t => {
  const f = await fixture(t);
  assert.equal((await f.serve(local, noNetwork, noNetwork)).status, 204);
  await f.store();
  for (const find of [() => undefined, () => ({ snapshotEvents: () => [] })]) {
    assert.equal((await f.serve(local, noNetwork, noNetwork, find)).status, 404);
  }
});

test("profile, backend, account and role identities isolate persistent backgrounds", async t => {
  const f = await fixture(t);
  await f.store();
  assert.equal(await new RoleBackgroundCache(f.root, "other-profile").load({
    ...role, snapshot: { ...role.snapshot, profileId: "other-profile" },
  }), null);
  await assert.rejects(f.cache.load({ ...role, snapshot: { ...role.snapshot, profileId: "other-profile" } }), /profile/);
  for (const other of [
    { ...role, snapshot: { ...role.snapshot, backendId: "https://other.example" } },
    selectionRecord({ ...role.snapshot, accountId: "1002", characterId: character }),
    selectionRecord({ ...role.snapshot, characterId: "20000000-0000-4000-8000-000000000002" }),
  ]) assert.equal(await f.cache.load(other), null);
});

test("remote denial or outage preserves downloaded cache but cannot fetch new bytes", async t => {
  const f = await fixture(t);
  await f.store();
  for (const code of [401, 403, 502]) {
    assert.equal((await f.serve(request, authorize(async () => { throw new ApiError(code); }), noNetwork)).status, code);
    assert.equal((await f.serve(local, noNetwork, noNetwork)).status, 200);
  }
});

test("a confirmed removal clears only that role's cache", async t => {
  const f = await fixture(t);
  const other = selectionRecord({ ...role.snapshot, characterId: character, id: "b".repeat(64) });
  await f.store();
  await f.store(other);
  assert.equal((await f.serve(request, authorize(async () => { throw new ApiError(404); }), noNetwork)).status, 204);
  assert.equal(await f.cache.load(role), null);
  assert.ok(await f.cache.load(other));
});

test("unchanged online media reuses disk bytes and still checks authorization", async t => {
  const f = await fixture(t);
  await f.store();
  assert.equal((await f.serve(request, authorize(async () => media), noNetwork)).status, 200);
  const conditional = new Request(request.url, { headers: { "if-none-match": `"${media.hash}"` } });
  assert.equal((await f.serve(conditional, authorize(async () => media), noNetwork)).status, 304);
  assert.equal((await f.serve(conditional, authorize(async () => { throw new ApiError(403); }), noNetwork)).status, 403);
});

test("untrusted delivery, bad hashes and invalid images cannot replace an existing cache", async t => {
  const f = await fixture(t);
  await f.store();
  const changed = { ...media, hash: "b".repeat(64) };
  for (const href of ["http://127.0.0.1:8000/private", "https://tenant.r2.cloudflarestorage.com.example/file"]) {
    assert.equal((await f.serve(request, authorize(async () => ({ ...media, href })), noNetwork)).status, 502);
  }
  assert.equal((await f.serve(request, authorize(async () => changed), noNetwork)).status, 502);
  const uncached = selectionRecord({ ...role.snapshot, characterId: character, id: "b".repeat(64) });
  const find = () => uncachedSession;
  const uncachedSession = { snapshotEvents: () => [{ type: ROLE_RECORD, data: uncached }] };
  assert.equal((await f.serve(request, authorize(async () => media), async () => new Response("altered image"), find)).status, 502);
  const invalid = Buffer.from("<html>not an image</html>");
  const hash = createHash("sha256").update(invalid).digest("hex");
  assert.equal((await f.serve(request, authorize(async () => ({
    ...media, hash,
  })), async () => new Response(invalid), find, async () => hash)).status, 502);
  assert.ok((await f.cache.load(role)).bytes.equals(bytes));
});

test("new snapshots use their own background and leave the older background intact", async t => {
  const f = await fixture(t);
  await f.store();
  const changed = Buffer.concat([bytes, Buffer.from("new-image")]);
  const hash = createHash("sha256").update(changed).digest("hex");
  const newer = selectionRecord({ ...role.snapshot, characterId: character, id: "b".repeat(64) });
  const current = { snapshotEvents: () => [{ type: ROLE_RECORD, data: newer }] };
  assert.equal((await f.serve(request, authorize(async () => ({ ...media, hash })),
    async () => new Response(changed), () => current, async () => hash)).status, 200);
  const reopened = new RoleBackgroundCache(f.root, role.snapshot.profileId);
  assert.ok((await reopened.load(newer)).bytes.equals(changed));
  assert.ok((await reopened.load(role)).bytes.equals(bytes));
  const scope = (await readdir(f.cache.directory))[0];
  assert.equal((await readdir(join(f.cache.directory, scope))).length, 2);
});

test("a replaced session cannot publish or receive a late background", async t => {
  const f = await fixture(t);
  let live = selection;
  assert.equal((await f.serve(request, authorize(async () => media), async () => {
    live = undefined;
    return new Response(bytes);
  }, () => live)).status, 404);
  assert.equal(await f.cache.load(role), null);
});

test("logout clears only the selected account and blocks late publication", async t => {
  const f = await fixture(t);
  const other = selectionRecord({ ...role.snapshot, accountId: "1002", characterId: character });
  await f.store();
  await f.store(other);
  const generation = f.cache.generation(role);
  await f.cache.clearAccount(role.snapshot.backendId, role.snapshot.accountId);
  assert.equal(await f.cache.load(role), null);
  assert.ok(await f.cache.load(other));
  await assert.rejects(f.cache.store(role, bytes, media.hash, new AbortController().signal, generation), /cleared/);
  assert.equal(await f.cache.load(role), null);
});

test("logout during a download prevents it from rebuilding cleared cache", async t => {
  const f = await fixture(t);
  const response = await f.serve(request, authorize(async () => media), async () => {
    await f.cache.clearAccount(role.snapshot.backendId, role.snapshot.accountId);
    return new Response(bytes);
  });
  assert.equal(response.status, 502);
  assert.equal(await f.cache.load(role), null);
});

test("disconnect clears persistent background cache", async t => {
  const f = await fixture(t);
  await f.store();
  const commands = new RoleCommands(f.root, role.snapshot.profileId, {
    resolve: async () => undefined,
    unset: async () => undefined,
  }, "starry-dsh", async () => undefined);
  t.after(() => commands.dispose());
  await commands.disconnect(role.snapshot.backendId, role.snapshot.accountId);
  assert.equal(await f.cache.load(role), null);
});

test("corrupt disk bytes are rejected and repaired by a fresh authorized download", async t => {
  const f = await fixture(t);
  await f.store();
  const scope = (await readdir(f.cache.directory))[0];
  const path = join(f.cache.directory, scope, (await readdir(join(f.cache.directory, scope)))[0]);
  await writeFile(path, "broken");
  assert.equal(await f.cache.load(role), null);
  assert.equal((await f.serve()).status, 200);
  assert.ok((await f.cache.load(role)).bytes.equals(bytes));
});

test("symbolic-link cache files are not followed or overwritten", async t => {
  const f = await fixture(t);
  await f.store();
  const scope = (await readdir(f.cache.directory))[0];
  const path = join(f.cache.directory, scope, (await readdir(join(f.cache.directory, scope)))[0]);
  const outside = join(f.root, "unrelated");
  await writeFile(outside, "keep");
  await rm(path);
  try { await symlink(outside, path, "file"); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error?.code)) {
      return t.skip("Windows did not permit this actual file symlink; no privilege was changed");
    }
    throw error;
  }
  await assert.rejects(f.cache.load(role), /cache file/);
  assert.equal((await f.serve()).status, 502);
  assert.equal(await readFile(outside, "utf8"), "keep");
});
