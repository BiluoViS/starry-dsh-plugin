import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogReader, accountLibrary } from "../lib/dsh/catalog-reader.js";
import { SnapshotCache } from "../lib/dsh/snapshot-cache.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { serveRoleSelection } from "../lib/dsh/role-selection.js";
import { archiveBytes, publishGraph, selectionRecord } from "./role-fixtures.mjs";
import { decodeSnapshot, RoleSnapshotReader } from "../lib/dsh/role-snapshot-reader.js";

const cardId = "10000000-0000-4000-8000-000000000001";
const bookId = "10000000-0000-4000-8000-000000000002";
const entryId = "10000000-0000-4000-8000-000000000003";
const bindingId = "10000000-0000-4000-8000-000000000004";
const library = accountLibrary("1001");
const card = `${library}#character/${cardId}`, book = `${library}#worldbook/${bookId}`;
const signal = new AbortController().signal;
const complete = { hasMore: false, nextCursor: "", endReason: "complete" };
function pageContent(id, fields, readingVersion = "5", cursor = "") {
  const schemas = Object.entries(fields).map(([path, value]) => ({
    path, encoding: typeof value === "string" ? "text" : "json",
    text: typeof value === "string" ? value : JSON.stringify(value),
  }));
  return { id, readingVersion, version: 1,
    fields: schemas.map(({ path, encoding, text }) => ({ path, encoding, length: [...text].length })),
    items: schemas.map(({ path, encoding, text }) => ({ path, encoding, length: [...text].length, offset: 0, text })),
    page: cursor ? { hasMore: true, nextCursor: cursor, endReason: "limit" } : complete };
}
function fixtureGraph() {
  return {
    title: "角色", worldbookIds: [], assetLocators: [card, book], versions: { [card]: "5", [book]: "6" },
    bindings: [{ id: bindingId, character_id: cardId, worldbook_id: bookId, enabled: true, reference_type: "embedded" }],
    skills: [],
    payload: { schemaVersion: 1, accountId: "1001", assets: [
      { locator: card, content: { id: cardId, name: "角色", description: "完整正文" } },
      { locator: book, content: { id: bookId, name: "世界书", entries: [{
        id: entryId, worldbook_id: bookId, entry_uid: "星河", content: "完整条目😀", keys: ["星河"], use_probability: false,
      }] } },
    ] },
  };
}

test("pinned snapshot download preserves a large graph and recapture includes only explicit roots", async () => {
  const backendId = "https://fixture", accountId = "1001";
  const bookIds = Array.from({ length: 255 }, (_, i) => "20000000-0000-4000-8000-" + String(i).padStart(12, "0"));
  const archive = {
    backendId, accountId, title: "角色", worldbookIds: [bookIds.at(-1)],
    bindings: bookIds.slice(0, -1).map(id => ({ character_id: cardId, worldbook_id: id, enabled: true })),
    skills: [],
    assets: [{ type: "character", id: cardId, version: "5", content: { id: cardId, description: "星河😀".repeat(79000) } },
      ...bookIds.map(id => ({ type: "worldbook", id, version: "6", content: { id, entries: [] } }))],
  };
  const { bytes, id } = archiveBytes(archive);
  const chunkSize = 512 << 10;
  const offsets = [];
  const metadata = { id, title: archive.title, characterId: cardId, characterVersion: "5", createdAt: "2026-11-25T00:00:00Z" };
  const reader = new RoleSnapshotReader(async (path, _, body) => {
    const url = new URL(path, backendId);
    if (url.pathname.endsWith(`/role-snapshots/${id}`)) {
      const offset = Number(url.searchParams.get("offset"));
      offsets.push(offset);
      return { id, offset, total: bytes.length, bytes: bytes.subarray(offset, offset + chunkSize).toString("base64") };
    }
    assert.ok(url.pathname.endsWith("/role-snapshots"));
    assert.deepEqual(body, { characterId: cardId, worldbookIds: [bookIds.at(-1)], expectedVersions: [] });
    return metadata;
  }, signal);
  const graph = decodeSnapshot(await reader.download(id), { id, backendId, accountId });
  assert.deepEqual(offsets, [0, chunkSize]);
  assert.equal(graph.assetLocators.length, 256);
  assert.equal(graph.payload.assets[0].content.description, archive.assets[0].content.description);
  const response = serveRoleSelection(new Request("http://fixture/api/starry.role-selection?session=large"),
    () => ({ snapshotEvents: () => [{ type: ROLE_RECORD, data: selectionRecord({
      id, characterId: cardId, assetLocators: graph.assetLocators, worldbookIds: graph.worldbookIds, backendId,
    }) }] }));
  assert.equal(response.status, 200);
  const selection = await response.json();
  assert.equal(selection.snapshot.id, id);
  assert.deepEqual(await reader.capture(selection.role), metadata);
  const oversized = archiveBytes({ ...archive, assets: [...archive.assets, {
    type: "worldbook", id: bookId, version: "1", content: { id: bookId, entries: [] },
  }] });
  assert.throws(() => decodeSnapshot(oversized.bytes, { id: oversized.id, backendId, accountId }), /快照/);
});

test("Unicode paging reconstructs text and structured JSON without UTF16 offset drift", async () => {
  const text = "😀中".repeat(6500), structured = JSON.stringify({ text: "🪐".repeat(2000) });
  const fields = [
    { path: "description", encoding: "text", length: [...text].length },
    { path: "extensions", encoding: "json", length: [...structured].length },
  ];
  const cut = 6501, split = 701;
  const pages = [
    { fields, items: [{ ...fields[0], offset: 0, text: [...text].slice(0, cut).join("") }],
      page: { hasMore: true, nextCursor: "two", endReason: "limit" } },
    { fields, items: [
      { ...fields[0], offset: cut, text: [...text].slice(cut).join("") },
      { ...fields[1], offset: 0, text: [...structured].slice(0, split).join("") },
    ], page: { hasMore: true, nextCursor: "three", endReason: "limit" } },
    { fields, items: [{ ...fields[1], offset: split, text: [...structured].slice(split).join("") }], page: complete },
  ].map(page => ({ ...page, readingVersion: "99", version: 1, id: cardId }));
  let call = 0;
  const result = await new CatalogReader(async () => pages[call++], signal).readContent("/content");
  assert.equal(result.content.description, text);
  assert.deepEqual(result.content.extensions, JSON.parse(structured));
  for (const mutate of [
    p => { p[1].items[0].offset++; },
    p => { p[1].readingVersion = "100"; },
    p => { p[2].items[0].text = p[2].items[0].text.slice(0, -1); },
    p => { p[2].page = { hasMore: false, nextCursor: "", endReason: "truncated" }; },
    p => { p[1].page.nextCursor = "two"; },
    p => { p[2].items[0].text = "\ud800"; },
  ]) {
    const broken = structuredClone(pages);
    mutate(broken);
    let index = 0;
    await assert.rejects(new CatalogReader(async () => broken[index++], signal).readContent("/content"));
  }
});

test("catalog pagination requires matching continuation and terminal fields", async () => {
  // Mirror the page tuples exercised by the Go transport test.
  const continuation = { hasMore: true, nextCursor: "next", endReason: "limit" };
  for (const page of [complete, continuation]) {
    const requests = [];
    await new CatalogReader(async path => {
      requests.push(path);
      return { ...pageContent(cardId, {}), page: requests.length === 1 ? page : complete };
    }, signal).readContent("/content");
    assert.deepEqual(requests, ["/content?bodyLimit=12000&cursor=",
      ...(page.hasMore ? ["/content?bodyLimit=12000&cursor=next"] : [])]);
  }
  for (const page of [
    { ...complete, endReason: "limit" },
    { ...continuation, endReason: "complete" },
    { ...complete, nextCursor: "next" },
    { ...continuation, nextCursor: "" },
    { hasMore: false, nextCursor: "" },
    { nextCursor: "", endReason: "complete" },
    { hasMore: false, endReason: "complete" },
    { ...complete, nextCursor: null },
    { ...complete, hasMore: "false" },
    null, undefined,
  ]) {
    let requests = 0;
    await assert.rejects(new CatalogReader(async () => {
      requests++;
      return { ...pageContent(cardId, {}), page };
    }, signal).readContent("/content"), /Invalid (catalog page continuation|page)/);
    assert.equal(requests, 1);
  }
});

test("persona source checks access and version before and after reading the character", async () => {
  const read = ({ revoke = false, changed = false } = {}) => {
    let access = 0, version = 0;
    return new CatalogReader(async path => {
      if (path.endsWith("/use-access")) return {
        allowed: ++access === 1 || !revoke, purpose: "use", resources: [{ type: "character", id: cardId }],
      };
      const readingVersion = path.includes("group=basic") && ++version > 1 && changed ? "6" : "5";
      return pageContent(cardId, { name: "角色", description: "完整正文" }, readingVersion);
    }, signal).personaSource(card);
  };
  assert.deepEqual(await read(), { name: "角色", description: "完整正文" });
  await assert.rejects(read({ changed: true }), /角色卡已变化/);
  await assert.rejects(read({ revoke: true }), /use was not approved/);
  await assert.rejects(new CatalogReader(() => assert.fail("must not read a worldbook"), signal).personaSource(book), /角色卡/);
});

test("bound Skill files come from the fixed role snapshot and reject tampered files and paths", async () => {
  const snapshot = { display_name: "Generic skill", files: [
    { path: "SKILL.md", media_type: "text/markdown", content: Buffer.from("---\nname: generic-skill\ndescription: General instructions\n---\nORIGINAL_FIXED_BODY").toString("base64") },
    { path: "references/detail.md", media_type: "text/markdown", content: Buffer.from("REFERENCED_BYTES").toString("base64") },
  ] };
  const graph = fixtureGraph();
  graph.skills.push({ id: entryId, character_id: cardId, skill_id: bindingId, skill_snapshot: snapshot,
    recommended_config: { activation: "on_demand", sort_order: 3 }, enabled: true });
  const root = await mkdtemp(join(tmpdir(), "starry-skill-cache-"));
  try {
    const cache = new SnapshotCache(root, { profileId: "desktop", backendId: "https://fixture", accountId: "1001" });
    const ref = await publishGraph(cache, graph, signal);
    const verified = await cache.load(ref);
    assert.deepEqual(verified.skills[0].skill_snapshot, snapshot);
    assert.equal(verified.skills[0].activation, "on_demand");
    const directory = cache.skillDirectory(ref, entryId);
    assert.equal(await readFile(join(directory, "references/detail.md"), "utf8"), "REFERENCED_BYTES");
    await writeFile(join(directory, "references/detail.md"), "MODIFIED");
    await assert.rejects(cache.load(ref), /Skill cache integrity/);
    const invalid = structuredClone(graph);
    invalid.skills[0].skill_snapshot.files[1].path = "../escape";
    await assert.rejects(publishGraph(cache, invalid, signal), /路径/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("immutable cache publishes atomically, survives restart and detects corrupt content", async () => {
  const root = await mkdtemp(join(tmpdir(), "starry-cache-"));
  try {
    const identity = { profileId: "desktop", backendId: "https://fixture", accountId: "1001" };
    const cache = new SnapshotCache(root, identity);
    const graph = fixtureGraph();
    const [first, second] = await Promise.all([publishGraph(cache, graph, signal), publishGraph(cache, graph, signal)]);
    assert.deepEqual(first, second);
    assert.deepEqual(await readdir(join(cache.directory, "snapshots")), [first.id]);
    const verified = await cache.load(first);
    assert.deepEqual(verified.payload, graph.payload);
    assert.deepEqual(verified.bindings, graph.bindings);
    const restart = new SnapshotCache(root, { accountId: "1001", backendId: "https://fixture", profileId: "desktop" });
    assert.deepEqual(await restart.load(first), verified, "identity does not depend on object property order");
    assert.deepEqual(await readdir(join(cache.directory, "staging")), []);
    for (const patch of [{ accountId: "1002" }, { backendId: "https://other" }, { profileId: "web" }]) {
      const other = new SnapshotCache(root, { ...identity, ...patch });
      await assert.rejects(other.load(first), /another account, backend or profile/);
    }
    const canceled = new AbortController();
    canceled.abort();
    await assert.rejects(publishGraph(cache, graph, canceled.signal));
    await writeFile(join(cache.directory, "snapshots", first.id, "package.json"), "{}");
    await assert.rejects(cache.load(first), /integrity/);
    assert.equal(await cache.find(first.id), null, "preparation prunes this invalid snapshot only");
    const recovered = await publishGraph(cache, graph, signal);
    assert.deepEqual(await cache.load(recovered), verified);
    for (const mutate of [
      graph => { graph.payload.assets[0].content.id = bookId; },
      graph => { graph.payload.assets.pop(); },
      graph => { graph.versions[book] = "bad"; },
      graph => { graph.bindings[0].worldbook_id = entryId; },
      graph => { graph.payload.assets[1].content.entries[0].worldbook_id = cardId; },
    ]) {
      const invalid = structuredClone(graph);
      mutate(invalid);
      await assert.rejects(publishGraph(cache, invalid, signal), /快照/);
    }
    assert.deepEqual(await readdir(join(cache.directory, "snapshots")), [first.id],
      "invalid publication never removes a valid snapshot");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
