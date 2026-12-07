import type { SnapshotPayload } from "./core-worker.js";
import { boundSkill, type BoundSkill } from "./skill-package.js";
import type { WorkspaceEditionReader } from "./workspace-edition-reader.js";

const digest = /^[a-f0-9]{64}(?![\s\S])/;
const locatorTail = /^(character|worldbook)\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(?![\s\S])/;
type Json = Record<string, unknown>;
type Blob = { sha: string; bytes: number };

export interface InstalledRoleGraph {
  payload: SnapshotPayload & { editionId: string };
  assetLocators: string[];
  title: string;
  skills: BoundSkill[];
  background?: Blob;
}

function reject(): never { throw new Error("Invalid installed role projection"); }
function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : reject();
}
function list(value: unknown): unknown[] {
  return Array.isArray(value) && value.length <= 256 ? value : reject();
}
function exact(data: Json, allowed: readonly string[]): void {
  if (Object.keys(data).some(key => !allowed.includes(key))) reject();
}

/** Checks the wire projection; the paired Host validates the complete edition. */
export async function loadInstalledRole(reader: WorkspaceEditionReader, editionId: string, signal?: AbortSignal): Promise<InstalledRoleGraph> {
  const role = await reader.role(editionId, signal);
  exact(role, ["schema", "edition_id", "assets", "skills", "background"]);
  if (role.schema !== "starry.edition-role.v1" || role.edition_id !== editionId) reject();
  const prefix = `edition:${editionId}#`;
  const seen = new Set<string>();
  let characterId: string | undefined;
  let title: string | undefined;
  const assets = list(role.assets).map(raw => {
    const asset = object(raw);
    exact(asset, ["locator", "content"]);
    const { locator } = asset;
    const content = object(asset.content);
    const match = typeof locator === "string" && locator.startsWith(prefix)
      ? locatorTail.exec(locator.slice(prefix.length)) : null;
    if (typeof locator !== "string" || !match || !match[2] || content.id !== match[2] || seen.has(locator)) reject();
    seen.add(locator);
    if (match[1] === "character") {
      if (characterId !== undefined || seen.size !== 1 ||
          typeof content.name !== "string" || !content.name.trim() || [...content.name].length > 256) reject();
      characterId = match[2];
      title = content.name;
    } else if (characterId === undefined || !Array.isArray(content.entries)) reject();
    return { locator, content };
  });
  if (characterId === undefined || title === undefined) reject();
  const selectedCharacterId = characterId;
  const bindingIds = new Set<string>();
  const skills = list(role.skills).map(raw => {
    const binding = object(raw);
    if (typeof binding.id !== "string" || bindingIds.has(binding.id)) reject();
    bindingIds.add(binding.id);
    const skill = boundSkill(binding.id, binding, selectedCharacterId);
    if (!skill.enabled) reject();
    return skill;
  });
  let background: Blob | undefined;
  if ("background" in role) {
    const item = object(role.background);
    exact(item, ["sha256", "size"]);
    if (typeof item.sha256 !== "string" || !digest.test(item.sha256) || typeof item.size !== "number" ||
        !Number.isSafeInteger(item.size) || item.size < 1 || item.size > (128 << 20)) reject();
    background = { sha: item.sha256, bytes: item.size };
  }
  return {
    payload: { schemaVersion: 1, editionId, assets },
    assetLocators: assets.map(item => item.locator), title, skills,
    ...(background === undefined ? {} : { background }),
  };
}
