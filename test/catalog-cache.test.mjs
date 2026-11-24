import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CatalogReader, accountLibrary } from "../lib/dsh/catalog-reader.js";
import { SnapshotCache } from "../lib/dsh/snapshot-cache.js";
import { ROLE_RECORD } from "../lib/dsh/role.js";
import { serveRoleSelection } from "../lib/dsh/role-selection.js";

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
const resources = [{ type: "character", id: cardId }, { type: "worldbook", id: bookId }];
function fixtureTransport(mutate = value => value, requests = []) {
  return async path => {
    requests.push(path);
    const url = new URL(path, "http://fixture");
    let result;
    if (url.pathname.endsWith("/use-access")) result = { allowed: true, purpose: "use", resources };
    else if (url.pathname.endsWith("/bindings")) result = { readingVersion: "5", items: [{
      id: bindingId, readingVersion: "5", metadata: { character_id: cardId, worldbook_id: bookId, enabled: true, reference_type: "embedded" },
    }], page: complete };
    else if (url.pathname.endsWith("/skills")) result = { readingVersion: "5", items: [], page: complete };
    else if (url.pathname.endsWith("/entries")) result = { readingVersion: "6", items: [{
      id: entryId, readingVersion: "6", metadata: { worldbook_id: bookId },
    }], page: complete };
    else if (url.pathname.endsWith("/entries/" + entryId)) result = pageContent(entryId, {
      worldbook_id: bookId, entry_uid: "星河", content: "完整条目😀", keys: ["星河"], use_probability: false,
    }, "6");
    else if (url.pathname.endsWith("/characters/" + cardId)) result = pageContent(cardId, { name: "角色", description: "完整正文" }, "5");
    else if (url.pathname.endsWith("/worldbooks/" + bookId)) result = pageContent(bookId, { name: "世界书" }, "6");
    else throw new Error("Unexpected fixture request " + path);
    return mutate(structuredClone(result), path);
  };
}

test("complete graph includes authoritative bindings, full entries and one root access check per boundary", async () => {
  const requests = [];
  const graph = await new CatalogReader(fixtureTransport(undefined, requests), signal).graph("1001", [card]);
  assert.deepEqual(graph.assetLocators, [card, book]);
  assert.equal(graph.payload.assets[1].content.entries[0].content, "完整条目😀");
  assert.equal(graph.bindings[0].reference_type, "embedded");
  assert.deepEqual(graph.versions, { [card]: "5", [book]: "6" });
  assert.equal(requests.filter(path => path.endsWith("/use-access")).length, 2, "character coverage includes its worldbook");
  assert.ok(requests.every(path => !path.includes("完整正文") && !path.includes("聊天")));
  await assert.rejects(new CatalogReader(fixtureTransport(), signal).graph("1002", [card]), /账号不一致/);
  await assert.rejects(new CatalogReader(fixtureTransport(), signal).graph("1001", [card], { [card]: "4" }), /版本已变化/);
});

test("large bound graphs can be read from a session and prepared again without losing resources", async () => {
  for (const count of [129, 256]) {
    const bookIds = Array.from({ length: count - 1 }, (_, i) =>
      "20000000-0000-4000-8000-" + String(i).padStart(12, "0"));
    // The final explicitly selected book has no current character binding.
    const boundBooks = bookIds.slice(0, -1);
    const bindings = boundBooks.map((id, i) => ({
      id: "30000000-0000-4000-8000-" + String(i).padStart(12, "0"), readingVersion: "5",
      metadata: { character_id: cardId, worldbook_id: id, enabled: true },
    }));
    const coverage = [{ type: "character", id: cardId }, ...bookIds.map(id => ({ type: "worldbook", id }))];
    const transport = async path => {
      const url = new URL(path, "https://fixture");
      if (url.pathname.endsWith("/use-access")) return { allowed: true, purpose: "use", resources: coverage };
      if (url.pathname.endsWith("/bindings")) {
        const start = Number(url.searchParams.get("cursor") || 0), next = start + 50;
        return { readingVersion: "5", items: bindings.slice(start, next),
          page: next < bindings.length ? { hasMore: true, nextCursor: String(next), endReason: "limit" } : complete };
      }
      if (url.pathname.endsWith("/skills") || url.pathname.endsWith("/entries")) {
        return { readingVersion: "5", items: [], page: complete };
      }
      const id = url.pathname.split("/").at(-1);
      assert.ok(id === cardId || bookIds.includes(id));
      return pageContent(id, { name: id });
    };
    const selected = [card, `${library}#worldbook/${bookIds.at(-1)}`];
    const graph = await new CatalogReader(transport, signal).graph("1001", selected);
    assert.equal(graph.assetLocators.length, count);
    const response = serveRoleSelection(new Request("http://fixture/api/starry.role-selection?session=large"),
      () => ({ snapshotEvents: () => [{ type: ROLE_RECORD, data: {
        version: 2, title: "Many books", assetLocators: graph.assetLocators,
        snapshot: { profileId: "desktop", backendId: "https://fixture", accountId: "1001", id: "a".repeat(64) },
      } }] }));
    assert.equal(response.status, 200);
    const selection = (await response.json()).role;
    const prepared = await new CatalogReader(transport, signal).graph("1001",
      selection.assetLocators, selection.expectedVersions);
    assert.deepEqual(prepared.assetLocators, graph.assetLocators);
    assert.deepEqual(prepared.payload, graph.payload);
    if (count === 256) {
      await assert.rejects(new CatalogReader(transport, signal).graph("1001",
        [...graph.assetLocators, `${library}#worldbook/${bookId}`]), /账号不一致/);
    }
  }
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

test("changed versions, duplicate entries, revoked access and unsupported dependencies reject preparation", async () => {
  for (const mutate of [
    (data, path) => { if (path.includes("group=basic")) data.readingVersion = "100"; return data; },
    (data, path) => { if (path.includes("/entries?")) data.items.push(data.items[0]); return data; },
    (data, path) => { if (path.endsWith("use-access")) data.allowed = false; return data; },
    (data, path) => { if (path.includes("/skills?")) data.items.push({ id: entryId, readingVersion: "5", metadata: { enabled: true } }); return data; },
  ]) {
    await assert.rejects(new CatalogReader(fixtureTransport(mutate), signal).graph("1001", [card]));
  }
});

test("bound Skill files are read from the fixed role snapshot, not the independently edited resource", async () => {
  const requests = [];
  const snapshot = { display_name: "Generic skill", files: [
    { path: "SKILL.md", media_type: "text/markdown", content: Buffer.from("---\nname: generic-skill\ndescription: General instructions\n---\nORIGINAL_FIXED_BODY").toString("base64") },
    { path: "references/detail.md", media_type: "text/markdown", content: Buffer.from("REFERENCED_BYTES").toString("base64") },
  ] };
  const transport = fixtureTransport((data, path) => {
    if (path.includes("/skills?")) data.items.push({
      id: entryId, readingVersion: "5", metadata: { enabled: true, skill_id: bindingId },
    });
    return data;
  }, requests);
  const detail = async path => path.includes("/skills/" + entryId)
    ? pageContent(entryId, { character_id: cardId, skill_id: bindingId, skill_snapshot: snapshot,
      recommended_config: { activation: "always", sort_order: 3 }, enabled: true })
    : transport(path);
  const graph = await new CatalogReader(detail, signal).graph("1001", [card]);
  assert.deepEqual(graph.skills[0].skill_snapshot, snapshot);
  assert.equal(graph.skills[0].activation, "always");
  assert.equal(requests.some(path => path.includes("/catalog/skills/")), false);
  const root = await mkdtemp(join(tmpdir(), "starry-skill-cache-"));
  try {
    const cache = new SnapshotCache(root, { profileId: "desktop", backendId: "https://fixture", accountId: "1001" });
    const ref = await cache.publish(graph, signal);
    const directory = cache.skillDirectory(ref, entryId);
    assert.equal(await readFile(join(directory, "references/detail.md"), "utf8"), "REFERENCED_BYTES");
    await writeFile(join(directory, "references/detail.md"), "MODIFIED");
    await assert.rejects(cache.load(ref), /Skill cache integrity/);
    await assert.rejects(new CatalogReader(async path => path.includes("/skills/" + entryId)
      ? pageContent(entryId, { character_id: cardId, skill_id: bindingId, skill_snapshot: { ...snapshot, files: [
        { path: "../escape", media_type: "text/plain", content: "" },
      ] } }) : transport(path), signal).graph("1001", [card]), /路径/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("immutable cache publishes atomically, survives restart and detects corrupt content", async () => {
  const root = await mkdtemp(join(tmpdir(), "starry-cache-"));
  try {
    const identity = { profileId: "desktop", backendId: "https://fixture", accountId: "1001" };
    const cache = new SnapshotCache(root, identity);
    const graph = await new CatalogReader(fixtureTransport(), signal).graph("1001", [card]);
    const [first, second] = await Promise.all([cache.publish(graph, signal), cache.publish(graph, signal)]);
    assert.deepEqual(first, second);
    assert.equal((await cache.list()).length, 1);
    assert.deepEqual(await cache.load(first), graph);
    const restart = new SnapshotCache(root, { accountId: "1001", backendId: "https://fixture", profileId: "desktop" });
    assert.deepEqual(await restart.load(first), graph, "identity does not depend on object property order");
    await writeFile(join(cache.directory, "index.json"), "bad-index");
    await restart.rebuildIndex();
    assert.equal(JSON.parse(await readFile(join(cache.directory, "index.json"), "utf8")).snapshots.length, 1);
    assert.deepEqual(await readdir(join(cache.directory, "staging")), []);
    for (const patch of [{ accountId: "1002" }, { backendId: "https://other" }, { profileId: "web" }]) {
      const other = new SnapshotCache(root, { ...identity, ...patch });
      await assert.rejects(other.load(first), /another account, backend or profile/);
    }
    const canceled = new AbortController();
    canceled.abort();
    await assert.rejects(cache.publish(graph, canceled.signal));
    await writeFile(join(cache.directory, "snapshots", first.id, "payload.json"), "{}");
    await assert.rejects(cache.load(first), /integrity/);
    assert.deepEqual(await cache.list(), [], "preparation prunes this invalid snapshot only");
    const recovered = await cache.publish(graph, signal);
    assert.deepEqual(await cache.load(recovered), graph);
    for (const mutate of [
      graph => { graph.payload.assets[0].content.id = bookId; },
      graph => { graph.assetLocators.pop(); },
      graph => { graph.versions[book] = "bad"; },
      graph => { graph.bindings[0].worldbook_id = entryId; },
      graph => { graph.payload.assets[1].content.entries[0].worldbook_id = cardId; },
    ]) {
      const invalid = structuredClone(graph);
      mutate(invalid);
      await assert.rejects(cache.publish(invalid, signal), /snapshot/i);
    }
    assert.equal((await cache.list()).length, 1, "invalid publication never removes a valid snapshot");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
