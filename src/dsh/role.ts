import type { BindableSession } from "./inject.js";
import type { SnapshotRef } from "./snapshot-cache.js";
import { backendOrigin } from "./oauth.js";
import { accountLibrary, locatorTarget, MAX_ROLE_ASSETS } from "./catalog-reader.js";

export const ROLE_RECORD = "plugin:starry/role";
export const ROLE_PROJECTION = "starry.role";

export interface RoleSelection {
  version: 2;
  title: string;
  backendId: string;
  accountId: string;
  assetLocators: string[];
  expectedVersions: Record<string, string>;
}

export interface PreparedConversationRole {
  version: 2;
  title: string;
  assetLocators: string[];
  snapshot: SnapshotRef;
  requestId?: string;
}

export type ConversationRole = PreparedConversationRole;

export function roleCharacter(role: ConversationRole) {
  const character = role.assetLocators.map(locatorTarget).find(target => target.type === "character")!;
  return { id: character.id, library: accountLibrary(role.snapshot.accountId) };
}

function title(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 256) throw new Error("角色名称无效");
  return raw.trim();
}

export function parseRoleSelection(raw: unknown): RoleSelection {
  if (!raw || typeof raw !== "object") throw new Error("角色参数无效");
  const value = raw as RoleSelection;
  if (value.version !== 2 || typeof value.accountId !== "string" || !/^[0-9]+$/.test(value.accountId) ||
      typeof value.backendId !== "string" || !Array.isArray(value.assetLocators) ||
      value.assetLocators.length > MAX_ROLE_ASSETS || value.assetLocators.length === 0 ||
      value.assetLocators.filter(locator => typeof locator === "string" && locator.includes("#character/")).length !== 1 ||
      new Set(value.assetLocators).size !== value.assetLocators.length ||
      !value.expectedVersions || typeof value.expectedVersions !== "object" || Array.isArray(value.expectedVersions)) {
    throw new Error("角色准备参数无效，请更新 Starry 网页");
  }
  for (const locator of value.assetLocators) {
    locatorTarget(locator);
    if (!locator.startsWith(accountLibrary(value.accountId) + "#")) throw new Error("角色库与网页账号不一致");
  }
  const versions: Record<string, string> = {};
  for (const [locator, version] of Object.entries(value.expectedVersions)) {
    if (!value.assetLocators.includes(locator) || typeof version !== "string" || !/^[0-9]+$/.test(version)) {
      throw new Error("角色保存版本无效");
    }
    versions[locator] = version;
  }
  return { version: 2, title: title(value.title), backendId: backendOrigin(value.backendId),
    accountId: value.accountId, assetLocators: [...value.assetLocators], expectedVersions: versions };
}

/** Detach and validate the only data accepted from the Starry page. */
export function parseConversationRole(value: unknown): ConversationRole {
  if (typeof value !== "object" || value === null) throw new Error("角色参数无效");
  const data = value as { version?: number; title?: string; assetLocators?: string[];
    snapshot?: SnapshotRef; requestId?: string };
  if (data.version === 1) throw new Error("旧角色会话需要从 Starry 页面重新准备");
  if (data.version !== 2 || typeof data.title !== "string"
    || !data.title.trim() || data.title.length > 256
    || !Array.isArray(data.assetLocators) || data.assetLocators.length > MAX_ROLE_ASSETS) {
    throw new Error("角色参数无效");
  }
  const locators = data.assetLocators;
  if (locators.length === 0 || locators.some(locator =>
    typeof locator !== "string" || locator.length > 1024
    || !/^(local|account:[^#/:\s]+)#(character|worldbook)\/[^#/\s]+$/.test(locator))
    || locators.filter(locator => locator.includes("#character/")).length !== 1
    || new Set(locators).size !== locators.length) {
    throw new Error("角色资源地址无效");
  }
  const ref = data.snapshot;
  if (!ref || typeof ref.profileId !== "string" || !ref.profileId || ref.profileId.length > 4096 ||
      typeof ref.backendId !== "string" || backendOrigin(ref.backendId) !== ref.backendId ||
      typeof ref.accountId !== "string" || !/^[0-9]+$/.test(ref.accountId) ||
      typeof ref.id !== "string" || !/^[a-f0-9]{64}$/.test(ref.id) ||
      locators.some(locator => !locator.startsWith(accountLibrary(ref.accountId) + "#"))) {
    throw new Error("角色快照引用无效，请重新准备角色");
  }
  locators.forEach(locatorTarget);
  if (data.requestId !== undefined && !/^[a-zA-Z0-9-]{1,128}$/.test(data.requestId)) throw new Error("角色请求标识无效");
  return { version: 2, title: data.title.trim(), assetLocators: [...locators], snapshot: { ...ref },
    ...(data.requestId === undefined ? {} : { requestId: data.requestId }) };
}

/** Replay session-owned selection; a corrupt record must never select default. */
export function conversationRole(session: BindableSession): ConversationRole | null {
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === ROLE_RECORD) return parseConversationRole(event.data);
  }
  return null;
}

function roleTitle(value: unknown): string {
  try { return parseConversationRole(value).title; }
  catch { return "角色需要重新准备"; }
}

function parseRoleTitle(value: unknown): string | null {
  if (value === null || typeof value === "string") return value;
  throw new Error("invalid Starry role title");
}

/** Display-only title fold. Invalid selections remain visible and later
 * prepared records can replace them when the complete log is replayed. */
export const roleProjection = {
  key: ROLE_PROJECTION,
  stateVersion: 3,
  stateSchema: { parse: parseRoleTitle },
  init: () => null as string | null,
  apply: (state: string | null, event: { type: string; data?: unknown }) =>
    event.type === ROLE_RECORD ? roleTitle(event.data) : state,
  wire: {
    summary: true,
    viewSchema: { parse: parseRoleTitle },
    view: (state: string | null) => state,
  },
};

type RoleAppearance = ReturnType<typeof roleCharacter>;

function parseRoleAppearance(value: unknown): RoleAppearance | null {
  if (value === null) return null;
  if (!value || typeof value !== "object") throw new Error("invalid Starry role appearance");
  const { id, library } = value as RoleAppearance;
  if (typeof library !== "string" || typeof id !== "string") {
    throw new Error("invalid Starry role appearance");
  }
  locatorTarget(`${library}#character/${id}`);
  return { id, library };
}

/** Editor address only. The delivery route independently reads the owning session. */
export const roleAppearanceProjection = {
  key: "starry.role-appearance",
  stateVersion: 1,
  stateSchema: { parse: parseRoleAppearance },
  init: () => null as RoleAppearance | null,
  apply(state: RoleAppearance | null, event: { type: string; data?: unknown }) {
    if (event.type !== ROLE_RECORD) return state;
    try { return roleCharacter(parseConversationRole(event.data)); }
    catch { return null; }
  },
  wire: {
    summary: true,
    viewSchema: { parse: parseRoleAppearance },
    view: (state: RoleAppearance | null) => state,
  },
};
