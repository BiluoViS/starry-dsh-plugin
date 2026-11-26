import { createHash } from "node:crypto";

export type ReadingRequest = (path: string, signal: AbortSignal, body?: object) => Promise<Record<string, unknown>>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_GRAPH_BYTES = 32 << 20;
export const MAX_ROLE_ASSETS = 256;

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

  async sourceSummary(locator: string): Promise<{ version: string; title?: string }> {
    const data = await this.request(`${catalogPath(locator)}?group=basic&bodyLimit=1000`, this.signal);
    if (data.id !== locator.slice(locator.lastIndexOf("/") + 1)) throw new Error("Catalog root identity mismatch");
    const title = typeof data.title === "string" ? Array.from(data.title.trim()).slice(0, 128).join("") : "";
    return { version: version(data), ...(title ? { title } : {}) };
  }

  private async currentVersion(locator: string): Promise<string> {
    return (await this.sourceSummary(locator)).version;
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

  private async checkAccess(locators: string[]): Promise<void> {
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
