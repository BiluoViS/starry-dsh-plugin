import type { BindableSession } from "./inject.js";
import type { SnapshotRef } from "./snapshot-cache.js";
import { backendOrigin } from "./oauth.js";
import { accountLibrary, locatorTarget } from "./catalog-reader.js";

export const ROLE_RECORD = "plugin:starry/role";
export const ROLE_PROJECTION = "starry.role";

export interface LegacyConversationRole {
  version: 1;
  title: string;
  assetLocators: string[];
}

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

export type ConversationRole = LegacyConversationRole | PreparedConversationRole;

function title(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 256) throw new Error("角色名称无效");
  return raw.trim();
}

export function parseRoleSelection(raw: unknown): RoleSelection {
  if (!raw || typeof raw !== "object") throw new Error("角色参数无效");
  const value = raw as RoleSelection;
  if (value.version !== 2 || typeof value.accountId !== "string" || !/^[0-9]+$/.test(value.accountId) ||
      typeof value.backendId !== "string" || !Array.isArray(value.assetLocators) ||
      value.assetLocators.length > 128 || value.assetLocators.length === 0 ||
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
  if ((data.version !== 1 && data.version !== 2) || typeof data.title !== "string"
    || !data.title.trim() || data.title.length > 256
    || !Array.isArray(data.assetLocators) || data.assetLocators.length > (data.version === 2 ? 256 : 128)) {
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
  if (data.version === 1) return { version: 1, title: data.title.trim(), assetLocators: [...locators] };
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

/** Catalog presentation is derived from the durable record, never a second map. */
export const roleProjection = {
  key: ROLE_PROJECTION,
  stateVersion: 2,
  stateSchema: { parse: (value: unknown) => value === null ? null : parseConversationRole(value) },
  init: () => null as ConversationRole | null,
  apply: (state: ConversationRole | null, event: { type: string; data?: unknown }) =>
    event.type === ROLE_RECORD ? parseConversationRole(event.data) : state,
  wire: {
    summary: true,
    viewSchema: { parse: (value: unknown) => {
      if (value === null || typeof value === "string") return value;
      throw new Error("invalid Starry role title");
    } },
    view: (state: ConversationRole | null) => state?.title ?? null,
  },
};
