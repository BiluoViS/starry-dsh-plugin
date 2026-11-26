import { createHash } from "node:crypto";
import { accountLibrary, locatorTarget, MAX_ROLE_ASSETS, type ReadingRequest } from "./catalog-reader.js";
import type { SnapshotPayload } from "./core-worker.js";
import type { RoleSelection } from "./role.js";
import { boundSkill, type BoundSkill } from "./skill-package.js";

const CATALOG = "/api/v1/reading/catalog";
const CHUNK_BYTES = 512 << 10;
export const MAX_SNAPSHOT_BYTES = 32 << 20;
export const SNAPSHOT_ID = /^[a-f0-9]{64}$/;

export interface SnapshotSummary {
  id: string;
  characterId: string;
  characterVersion: string;
  title: string;
  createdAt: string;
}

export interface SnapshotGraph {
  payload: SnapshotPayload;
  assetLocators: string[];
  versions: Record<string, string>;
  title: string;
  bindings: Record<string, unknown>[];
  worldbookIds: string[];
  skills: BoundSkill[];
  backgroundHash?: string;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Starry 快照格式无效");
  return value as Record<string, unknown>;
}

function summary(raw: unknown, id?: string, characterId?: string): SnapshotSummary {
  const data = object(raw);
  if (typeof data.id !== "string" || !SNAPSHOT_ID.test(data.id) || id && data.id !== id ||
      typeof data.characterId !== "string" || characterId && data.characterId !== characterId ||
      typeof data.characterVersion !== "string" || !/^[0-9]+$/.test(data.characterVersion) ||
      typeof data.title !== "string" || typeof data.createdAt !== "string" ||
      !Number.isFinite(Date.parse(data.createdAt))) throw new Error("Starry 快照摘要无效");
  return { id: data.id, characterId: data.characterId, characterVersion: data.characterVersion,
    title: data.title, createdAt: data.createdAt };
}

export function decodeSnapshot(bytes: Buffer, ref: { id: string; backendId: string; accountId: string }): SnapshotGraph {
  if (!bytes.length || bytes.length > MAX_SNAPSHOT_BYTES ||
      createHash("sha256").update(bytes).digest("hex") !== ref.id) throw new Error("Starry 快照摘要不匹配");
  const envelope = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const body = object(envelope.package);
  if (body.schemaVersion !== 1 || body.backendId !== ref.backendId || body.accountId !== ref.accountId ||
      typeof body.title !== "string" || !Array.isArray(body.assets) || !body.assets.length ||
      body.assets.length > MAX_ROLE_ASSETS || !Array.isArray(body.bindings) ||
      body.bindings.length > MAX_ROLE_ASSETS || !Array.isArray(body.worldbookIds) ||
      body.worldbookIds.length >= MAX_ROLE_ASSETS || !Array.isArray(body.skills) ||
      body.skills.length > MAX_ROLE_ASSETS || !Array.isArray(envelope.provenance)) {
    throw new Error("Starry 快照身份或依赖无效");
  }
  const library = accountLibrary(ref.accountId);
  const versions: Record<string, string> = {};
  const assets = body.assets.map((raw, index) => {
    const asset = object(raw), content = object(asset.content);
    const locator = `${library}#${asset.type}/${asset.id}`;
    const target = locatorTarget(locator);
    if (target.type !== (index === 0 ? "character" : "worldbook") || locator in versions ||
        content.id !== target.id || typeof asset.version !== "string" || !/^[0-9]+$/.test(asset.version) ||
        target.type === "worldbook" && (!Array.isArray(content.entries) ||
          content.entries.some(entry => object(entry).worldbook_id !== target.id))) {
      throw new Error("Starry 快照资源无效");
    }
    versions[locator] = asset.version;
    return { locator, content };
  });
  const root = locatorTarget(assets[0]!.locator).id;
  const bindings = body.bindings.map(object);
  if (bindings.some(binding => binding.character_id !== root ||
      binding.enabled !== false && !( `${library}#worldbook/${binding.worldbook_id}` in versions)) ||
      body.worldbookIds.some(id => typeof id !== "string" || !(`${library}#worldbook/${id}` in versions)) ||
      new Set(body.worldbookIds).size !== body.worldbookIds.length) throw new Error("Starry 快照书目不完整");
  const skills = body.skills.map(raw => {
    const skill = object(raw);
    if (typeof skill.id !== "string") throw new Error("Starry 快照 Skill 绑定无效");
    return boundSkill(skill.id, skill, root);
  });
  if (new Set(skills.map(skill => skill.id)).size !== skills.length) throw new Error("Starry 快照 Skill 绑定重复");
  let backgroundHash: string | undefined;
  if (body.background !== undefined) {
    const background = object(body.background);
    if (typeof background.hash !== "string" || !SNAPSHOT_ID.test(background.hash) ||
        typeof background.assetId !== "string" || !background.assetId) throw new Error("Starry 快照背景无效");
    backgroundHash = background.hash;
  }
  return { payload: { schemaVersion: 1, accountId: ref.accountId, assets }, assetLocators: assets.map(asset => asset.locator),
    versions, title: body.title, bindings, worldbookIds: [...body.worldbookIds], skills,
    ...(backgroundHash === undefined ? {} : { backgroundHash }) };
}

export class RoleSnapshotReader {
  constructor(private readonly request: ReadingRequest, private readonly signal: AbortSignal) {}

  async capture(selection: RoleSelection): Promise<SnapshotSummary> {
    const roots = selection.assetLocators.map(locatorTarget);
    const root = roots.find(item => item.type === "character")!;
    return summary(await this.request(`${CATALOG}/role-snapshots`, this.signal, {
      characterId: root.id,
      worldbookIds: roots.filter(item => item.type === "worldbook").map(item => item.id),
      expectedVersions: Object.entries(selection.expectedVersions).map(([locator, version]) =>
        ({ ...locatorTarget(locator), version })),
    }), undefined, root.id);
  }

  async checkUse(id: string): Promise<SnapshotSummary> {
    return summary(await this.request(`${CATALOG}/role-snapshot-use`, this.signal, { snapshot: id }), id);
  }

  async download(id: string): Promise<Buffer> {
    if (!SNAPSHOT_ID.test(id)) throw new Error("Starry 快照标识无效");
    const chunks: Buffer[] = [];
    let total = 0, offset = 0;
    do {
      this.signal.throwIfAborted();
      const part = await this.request(`${CATALOG}/role-snapshots/${id}?offset=${offset}`, this.signal);
      if (part.id !== id || part.offset !== offset || typeof part.total !== "number" ||
          !Number.isSafeInteger(part.total) || part.total <= offset || part.total > MAX_SNAPSHOT_BYTES ||
          (offset > 0 && part.total !== total) || typeof part.bytes !== "string" ||
          part.bytes.length > Math.ceil(CHUNK_BYTES / 3) * 4) throw new Error("Starry 快照分片无效");
      total = part.total;
      const bytes = Buffer.from(part.bytes, "base64");
      if (bytes.length !== Math.min(CHUNK_BYTES, total - offset) || bytes.toString("base64") !== part.bytes) {
        throw new Error("Starry 快照分片不完整");
      }
      chunks.push(bytes);
      offset += bytes.length;
    } while (offset < total);
    return Buffer.concat(chunks, total);
  }

  async list(characterId: string, cursor: string) {
    const result = await this.request(`${CATALOG}/characters/${characterId}/role-snapshots?limit=10&cursor=${encodeURIComponent(cursor)}`,
      this.signal);
    const page = object(result.page);
    if (!Array.isArray(result.items) || result.items.length > 10 || typeof page.hasMore !== "boolean" ||
        typeof page.nextCursor !== "string" || Boolean(page.nextCursor) !== page.hasMore ||
        (page.nextCursor && page.nextCursor === cursor)) throw new Error("Starry 快照版本列表无效");
    return { items: result.items.map(item => summary(item, undefined, characterId)), nextCursor: page.nextCursor };
  }
}
