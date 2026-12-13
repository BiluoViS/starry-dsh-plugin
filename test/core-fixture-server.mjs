/**
 * Minimal `/v1/core` stand-in for plugin tests.
 *
 * The real resolver lives in the running injection service; these tests cover
 * the plugin's HTTP client, envelope validation and fail-open behaviour. The
 * handler below implements just enough of the snapshot shape the tests use:
 * one character asset, one worldbook asset, constant entries and probe keys.
 */
import { createServer } from "node:http";
import { once } from "node:events";
import { createHash } from "node:crypto";

const digest = (text) => createHash("sha256").update(text).digest("hex");

const invalid = (kind) => ({ ok: false, error: { kind, message: `fixture rejected ${kind}` } });

function resolveFixture(input) {
  const { snapshot, request } = input;
  if (typeof snapshot !== "object" || snapshot === null || typeof request !== "object" || request === null) {
    return invalid("invalid_input");
  }
  if (snapshot.accountId !== undefined && snapshot.editionId !== undefined) {
    return invalid("invalid_snapshot");
  }
  const assets = snapshot.assets;
  if (!Array.isArray(assets) || assets.some((asset) => typeof asset?.locator !== "string")) {
    return invalid("invalid_snapshot");
  }
  const locators = request.assetLocators;
  if (!Array.isArray(locators) || locators.length === 0 ||
      locators.some((locator) => !assets.some((asset) => asset.locator === locator))) {
    return invalid("invalid_input");
  }
  const character = assets.find((asset) => locators.includes(asset.locator) &&
    typeof asset.content === "object" && asset.content !== null && "name" in asset.content);
  const book = assets.find((asset) => locators.includes(asset.locator) &&
    Array.isArray(asset.content?.entries));
  if (character === undefined || book === undefined) return invalid("invalid_snapshot");
  if (String(character.content.id) !== character.locator.split("/").pop()) return invalid("invalid_snapshot");
  if (!Array.isArray(book.content.entries)) return invalid("invalid_snapshot");
  const seen = new Set();
  const probe = typeof request.probe === "string" ? request.probe : "";
  const already = Array.isArray(request.alreadyInjectedContent) ? request.alreadyInjectedContent : [];
  const injected = new Set();
  for (const value of already) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
        injected.add(`${parsed[0]}:${parsed[1]}:${parsed[2] ?? "*"}`);
      }
    } catch {
      // Ignore a malformed host hint; the resolver is the authority.
    }
  }
  const card = {
    name: String(character.content.name ?? ""),
    systemText: String(character.content.description ?? character.content.system_prompt ?? ""),
  };
  const entries = [];
  for (const entry of book.content.entries) {
    if (typeof entry !== "object" || entry === null) return invalid("invalid_snapshot");
    const uid = String(entry.uid ?? entry.entry_uid ?? "");
    if (uid === "" || seen.has(uid)) return invalid("invalid_snapshot");
    seen.add(uid);
    if (entry.worldbook_id !== undefined && String(entry.worldbook_id) !== String(book.content.id ?? "")) {
      return invalid("invalid_snapshot");
    }
    const constant = entry.constant === true;
    const keys = Array.isArray(entry.keys) ? entry.keys.map(String) : [];
    const haystack = entry.case_sensitive === true ? probe : probe.toLowerCase();
    const hit = keys.some((key) => haystack.includes(entry.case_sensitive === true ? key : key.toLowerCase()));
    if (!constant && !hit) continue;
    const book_id = String(entry.worldbook_id ?? book.content.id ?? book.locator);
    const content = String(entry.content ?? "");
    const contentDigest = digest(content);
    if (injected.has(`${book_id}:${uid}:*`) || injected.has(`${book_id}:${uid}:${contentDigest}`)) continue;
    entries.push({
      book: book_id,
      uid,
      content,
      key: keys[0],
      contentDigest,
      insertionOrder: entries.length,
    });
  }
  return { ok: true, result: { card, entries, unplaced: [] } };
}

export function fixtureCoreEnvelope(input) {
  if (typeof input?.localPrompt === "object" && input.localPrompt !== null) {
    const texts = input.localPrompt.texts;
    if (!Array.isArray(texts) || texts.some((text) => typeof text !== "string")) return invalid("invalid_input");
    return { ok: true, result: { texts: texts.map((text) => `fixture:${text}`), warnings: [] } };
  }
  if (typeof input?.localPreset === "object" && input.localPreset !== null) {
    const blocks = input.localPreset.blocks;
    if (!Array.isArray(blocks)) return invalid("invalid_input");
    const messages = blocks
      .map((block, index) => ({ blockIndex: index, role: block.role ?? "system", text: String(block.text ?? ""),
        position: "beforeHistory" }))
      .filter((message) => message.text.trim() !== "");
    return { ok: true, result: { messages, unparsed: [] } };
  }
  return resolveFixture(input);
}

/**
 * Start a fixture service. Returns the discovery-shaped endpoint plus the
 * recorded requests so a test can assert the wire shape.
 */
export async function startCoreFixture(t, { handler = fixtureCoreEnvelope, delayMs = 0 } = {}) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({ method: request.method, url: request.url, headers: request.headers, body });
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (request.url !== "/v1/core" || request.method !== "POST") {
      response.writeHead(404);
      response.end();
      return;
    }
    let input;
    try {
      input = JSON.parse(body);
    } catch {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(invalid("invalid_input")));
      return;
    }
    let envelope;
    try {
      envelope = await handler(input);
    } catch {
      envelope = invalid("invalid_snapshot");
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(envelope));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // Never keep a test process alive just because the fixture is listening.
  server.unref();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    endpoint: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "fixture-key" },
    requests,
  };
}
