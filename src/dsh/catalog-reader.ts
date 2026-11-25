import { createHash } from "node:crypto";
import type { SnapshotPayload } from "./core-worker.js";
import { boundSkill, type BoundSkill } from "./skill-package.js";

export type ReadingRequest = (path: string, signal: AbortSignal) => Promise<Record<string, unknown>>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_GRAPH_BYTES = 32 << 20;
export const MAX_ROLE_ASSETS = 256;

export interface SnapshotGraph {
  payload: SnapshotPayload;
  assetLocators: string[];
  versions: Record<string, string>;
  bindings: Record<string, unknown>[];
  accessResources: { type: string; id: string }[];
  skills?: BoundSkill[];
}

function object(raw: unknown, field: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`Invalid ${field}`);
  return raw as Record<string, unknown>;
}

function version(data: Record<string, unknown>): string {
  if (typeof data.readingVersion !== "string" || !/^[0-9]+$/.test(data.readingVersion)) {
    throw new Error("Missing catalog reading version");
  }
  return data.readingVersion;
}

function scalarLength(text: string): number {
  let count = 0;
  for (const scalar of text) {
    const point = scalar.codePointAt(0)!;
    if (point >= 0xd800 && point <= 0xdfff) throw new Error("Invalid Unicode scalar in content");
    count++;
  }
  return count;
}

function nextCursor(data: Record<string, unknown>, cursors: Set<string>): string | null {
  const page = object(data.page, "page");
  if (page.hasMore === false && page.nextCursor === "" && page.endReason === "complete") return null;
  if (page.hasMore !== true || typeof page.nextCursor !== "string" || !page.nextCursor ||
      page.endReason !== "limit" || cursors.has(page.nextCursor)) {
    throw new Error("Invalid catalog page continuation");
  }
  cursors.add(page.nextCursor);
  return page.nextCursor;
}

/** Unicode scalar offsets and complete JSON fields follow the existing CLI contract. */
export class CatalogReader {
  private bytes = 0;
  constructor(private readonly request: ReadingRequest, private readonly signal: AbortSignal) {}

  async readContent(path: string): Promise<{ metadata: Record<string, unknown>; content: Record<string, unknown> }> {
    const chunks = new Map<string, { encoding: string; length: number; offset: number; chunks: string[] }>();
    const cursors = new Set<string>([""]);
    let cursor = "";
    let schema = "";
    let metadata: Record<string, unknown> | undefined;
    for (let page = 0; page < 8192; page++) {
      this.signal.throwIfAborted();
      const data = await this.request(`${path}?bodyLimit=12000&cursor=${encodeURIComponent(cursor)}`, this.signal);
      if (!Array.isArray(data.fields) || !Array.isArray(data.items) || data.fields.length > 128) {
        throw new Error("Invalid catalog content fields");
      }
      const currentSchema = JSON.stringify(data.fields);
      if (metadata === undefined) {
        metadata = data;
        version(data);
        schema = currentSchema;
        for (const raw of data.fields) {
          const field = object(raw, "field");
          if (typeof field.path !== "string" || field.path.length > 256 || chunks.has(field.path) ||
              (field.encoding !== "text" && field.encoding !== "json") ||
              !Number.isSafeInteger(field.length) || (field.length as number) < 0) {
            throw new Error("Invalid catalog field schema");
          }
          chunks.set(field.path, { encoding: field.encoding, length: field.length as number, offset: 0, chunks: [] });
        }
      } else if (schema !== currentSchema || version(metadata) !== version(data) ||
          metadata.version !== data.version || metadata.id !== data.id) {
        throw new Error("Catalog content changed during read");
      }
      for (const raw of data.items) {
        const segment = object(raw, "segment");
        const field = typeof segment.path === "string" ? chunks.get(segment.path) : undefined;
        if (field === undefined || segment.encoding !== field.encoding || segment.length !== field.length ||
            segment.offset !== field.offset || typeof segment.text !== "string") {
          throw new Error("Invalid catalog field offset");
        }
        const length = scalarLength(segment.text);
        if (field.offset + length > field.length) throw new Error("Catalog field exceeds declared length");
        this.bytes += Buffer.byteLength(segment.text);
        if (this.bytes > MAX_GRAPH_BYTES) throw new Error("Catalog graph exceeds content limit");
        field.chunks.push(segment.text);
        field.offset += length;
      }
      const next = nextCursor(data, cursors);
      if (next === null) {
        const fields: [string, unknown][] = [];
        for (const [path, field] of chunks) {
          if (field.offset !== field.length) throw new Error("Incomplete catalog field");
          const text = field.chunks.join("");
          fields.push([path, field.encoding === "json" ? JSON.parse(text) : text]);
        }
        return { metadata, content: Object.fromEntries(fields) };
      }
      cursor = next;
    }
    throw new Error("Catalog content pagination exceeds limit");
  }

  async readCollection(path: string, expectedVersion: string): Promise<Record<string, unknown>[]> {
    const items: Record<string, unknown>[] = [];
    const ids = new Set<string>();
    const cursors = new Set<string>([""]);
    let cursor = "";
    for (let page = 0; page < 512; page++) {
      this.signal.throwIfAborted();
      const data = await this.request(`${path}?limit=50&cursor=${encodeURIComponent(cursor)}`, this.signal);
      if (version(data) !== expectedVersion || !Array.isArray(data.items)) {
        throw new Error("Catalog collection changed during read");
      }
      for (const raw of data.items) {
        const item = object(raw, "collection item");
        if (typeof item.id !== "string" || !UUID.test(item.id) || ids.has(item.id) ||
            version(item) !== expectedVersion) throw new Error("Invalid or duplicate catalog item");
        ids.add(item.id);
        items.push(item);
        this.bytes += Buffer.byteLength(JSON.stringify(item));
        if (this.bytes > MAX_GRAPH_BYTES) throw new Error("Catalog graph exceeds content limit");
      }
      const next = nextCursor(data, cursors);
      if (next === null) return items;
      cursor = next;
    }
    throw new Error("Catalog collection pagination exceeds limit");
  }

  async currentVersion(locator: string): Promise<string> {
    const data = await this.request(`${catalogPath(locator)}?group=basic&bodyLimit=1000`, this.signal);
    if (data.id !== locator.slice(locator.lastIndexOf("/") + 1)) throw new Error("Catalog root identity mismatch");
    return version(data);
  }

  async personaSource(locator: string): Promise<{ name: string; description: string }> {
    const target = locatorTarget(locator);
    if (target.type !== "character") throw new Error("用户人设只能从角色卡生成");
    const before = await this.currentVersion(locator);
    await this.checkAccess([locator]);
    const card = await this.readContent(catalogPath(locator));
    if (card.metadata.id !== target.id || version(card.metadata) !== before ||
        await this.currentVersion(locator) !== before) throw new Error("角色卡已变化");
    await this.checkAccess([locator]);
    if (typeof card.content.name !== "string" || typeof card.content.description !== "string")
      throw new Error("角色卡缺少名称或描述");
    return { name: card.content.name, description: card.content.description };
  }

  async checkAccess(locators: string[]): Promise<{ type: string; id: string }[]> {
    const covered = new Map<string, { type: string; id: string }>();
    for (const locator of locators) {
      const target = locatorTarget(locator);
      if (covered.has(`${target.type}/${target.id}`)) continue;
      const access = await this.request(`${catalogPath(locator)}/use-access`, this.signal);
      if (access.allowed !== true || access.purpose !== "use" || !Array.isArray(access.resources)) {
        throw new Error("Catalog resource use was not approved");
      }
      for (const raw of access.resources) {
        const resource = object(raw, "access resource");
        if (!["character", "worldbook", "skill", "collection"].includes(String(resource.type)) ||
            typeof resource.id !== "string" || !UUID.test(resource.id)) throw new Error("Invalid access coverage");
        const target = { type: resource.type as string, id: resource.id };
        covered.set(`${target.type}/${target.id}`, target);
      }
      if (!covered.has(`${target.type}/${target.id}`)) throw new Error("Incomplete access coverage");
    }
    return [...covered.values()].sort((a, b) => `${a.type}/${a.id}`.localeCompare(`${b.type}/${b.id}`));
  }

  async graph(accountId: string, selected: string[], expectedVersions: Record<string, string> = {}): Promise<SnapshotGraph> {
    const library = accountLibrary(accountId);
    if (selected.some(locator => !locator.startsWith(library + "#")) ||
        selected.filter(locator => locator.includes("#character/")).length !== 1 ||
        selected.length > MAX_ROLE_ASSETS || new Set(selected).size !== selected.length) {
      throw new Error("角色库与插件授权账号不一致");
    }
    selected.forEach(locatorTarget);
    const cardLocator = selected.find(locator => locator.includes("#character/"))!;
    const cardPath = catalogPath(cardLocator);
    const preflightVersion = await this.currentVersion(cardLocator);
    const skills = await this.readCollection(cardPath + "/skills", preflightVersion);
    const fixedSkills: BoundSkill[] = [];
    for (const item of skills) {
      const detail = await this.readContent(cardPath + "/skills/" + item.id);
      if (version(detail.metadata) !== preflightVersion || detail.metadata.id !== item.id) {
        throw new Error("Skill 绑定在准备期间发生变化");
      }
      fixedSkills.push(boundSkill(item.id as string, detail.content, locatorTarget(cardLocator).id));
    }
    fixedSkills.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
    const accessBefore = await this.checkAccess(selected);
    const card = await this.readContent(cardPath);
    const cardVersion = version(card.metadata);
    if (cardVersion !== preflightVersion) throw new Error("角色在准备期间发生变化");
    const bindings = await this.readCollection(cardPath + "/bindings", cardVersion);
    const enabled = bindings.filter(item => object(item.metadata, "binding").enabled !== false);
    enabled.sort((a, b) => {
      const left = object(a.metadata, "binding"), right = object(b.metadata, "binding");
      return Number(left.sort_order ?? 0) - Number(right.sort_order ?? 0);
    });
    const books = [...new Set([
      ...enabled.map(item => {
        const metadata = object(item.metadata, "binding");
        if (metadata.character_id !== locatorTarget(cardLocator).id || typeof metadata.worldbook_id !== "string" ||
            !UUID.test(metadata.worldbook_id)) throw new Error("Incomplete character worldbook binding");
        return `${library}#worldbook/${metadata.worldbook_id}`;
      }),
      ...selected.filter(locator => locator.includes("#worldbook/")),
    ])];
    const locators = [cardLocator, ...books];
    if (locators.length > MAX_ROLE_ASSETS) throw new Error("Character dependency graph exceeds limit");
    const versions = { [cardLocator]: cardVersion };
    const assets: SnapshotPayload["assets"] = [{ locator: cardLocator, content: { ...card.content, id: card.metadata.id } }];
    for (const locator of books) {
      const path = catalogPath(locator);
      const book = await this.readContent(path);
      const bookVersion = version(book.metadata);
      versions[locator] = bookVersion;
      const entries = await this.readCollection(path + "/entries", bookVersion);
      const full: Record<string, unknown>[] = [];
      for (const entry of entries) {
        const content = await this.readContent(path + "/entries/" + entry.id);
        if (version(content.metadata) !== bookVersion || content.metadata.id !== entry.id ||
            content.content.worldbook_id !== locatorTarget(locator).id) throw new Error("Worldbook entry version or identity mismatch");
        full.push({ ...content.content, id: entry.id });
      }
      full.sort((a, b) => Number(a.entry_order ?? 0) - Number(b.entry_order ?? 0));
      assets.push({ locator, content: { ...book.content, id: book.metadata.id, entries: full } });
    }
    for (const [locator, saved] of Object.entries(expectedVersions)) {
      if (versions[locator] !== saved) throw new Error("网页保存版本已变化，请重新准备角色");
    }
    for (const locator of locators) {
      if (await this.currentVersion(locator) !== versions[locator]) throw new Error("角色或世界书在准备期间发生变化");
    }
    const accessAfter = await this.checkAccess(locators);
    if (JSON.stringify(accessBefore) !== JSON.stringify(accessAfter)) throw new Error("角色依赖在准备期间发生变化");
    return { payload: { schemaVersion: 1, accountId, assets }, assetLocators: locators, versions,
      bindings: bindings.map(item => ({ id: item.id, ...object(item.metadata, "binding") })),
      skills: fixedSkills, accessResources: accessAfter };
  }
}

export function accountLibrary(accountId: string): string {
  return "account:" + createHash("sha256").update("starry-account-database-v1\0" + accountId.trim()).digest("hex").slice(0, 32);
}

export function locatorTarget(locator: string): { type: "character" | "worldbook"; id: string } {
  const match = /^account:[a-f0-9]{32}#(character|worldbook)\/([a-f0-9-]+)$/.exec(locator);
  if (match === null || !UUID.test(match[2]!)) throw new Error("Invalid account resource locator");
  return { type: match[1] as "character" | "worldbook", id: match[2]! };
}

export function catalogPath(locator: string): string {
  const target = locatorTarget(locator);
  return `/api/v1/reading/catalog/${target.type}s/${target.id}`;
}
