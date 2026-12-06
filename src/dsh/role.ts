import type { BindableSession } from "./inject.js";
import type { SnapshotRef } from "./snapshot-cache.js";
import { backendOrigin } from "./oauth.js";
import { accountLibrary, locatorTarget, MAX_ROLE_ASSETS } from "./catalog-reader.js";
import { isInstalledRoleRecord, readInstalledRole } from "./device-role-runtime.js";

export const ROLE_RECORD = "plugin:starry/role";
export const ROLE_PROJECTION = "starry.role";
export const ROLE_SCHEMA = "starry.conversation-role";

export interface RoleIdentity {
  backendId: string;
  accountId: string;
  characterId: string;
}

export interface RoleSelection {
  version: 2;
  title: string;
  backendId: string;
  accountId: string;
  assetLocators: string[];
  expectedVersions: Record<string, string>;
  snapshotId?: string;
}

export interface PreparedConversationRole {
  schema: typeof ROLE_SCHEMA;
  schemaVersion: 1;
  identity: RoleIdentity;
  titleAtSelection: string;
  characterVersion: string;
  worldbookIds: string[];
  assetLocators: string[];
  snapshot: SnapshotRef & { manifestDigest: string };
}

export interface ConversationRole extends PreparedConversationRole {
  operationId: string;
}

export function roleCharacter(role: PreparedConversationRole) {
  const { backendId, accountId, characterId } = role.identity;
  return { id: characterId, library: accountLibrary(accountId), backendId, accountId };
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
  if (value.snapshotId !== undefined && (typeof value.snapshotId !== "string" || !/^[a-f0-9]{64}$/.test(value.snapshotId))) {
    throw new Error("角色快照标识无效");
  }
  return { version: 2, title: title(value.title), backendId: backendOrigin(value.backendId),
    accountId: value.accountId, assetLocators: [...value.assetLocators], expectedVersions: versions,
    ...(value.snapshotId === undefined ? {} : { snapshotId: value.snapshotId }) };
}

/** Detach and validate the only data accepted from the Starry page. */
export function parseConversationRole(value: unknown): ConversationRole {
  if (typeof value !== "object" || value === null) throw new Error("角色参数无效");
  const data = value as Partial<ConversationRole> & { status?: string };
  if (data.schema !== ROLE_SCHEMA || data.schemaVersion !== 1 || data.status === "unverified") {
    throw new Error("历史角色快照未认证，请选择可用版本");
  }
  const identity = parseRoleIdentity(data.identity);
  if (!Array.isArray(data.assetLocators) || data.assetLocators.length > MAX_ROLE_ASSETS ||
      typeof data.characterVersion !== "string" || !/^[0-9]+$/.test(data.characterVersion)) throw new Error("角色参数无效");
  const locators = data.assetLocators;
  const library = accountLibrary(identity.accountId);
  if (locators[0] !== `${library}#character/${identity.characterId}` ||
      locators.slice(1).some(locator => typeof locator !== "string" || !locator.startsWith(`${library}#worldbook/`)) ||
      new Set(locators).size !== locators.length ||
      !Array.isArray(data.worldbookIds) || data.worldbookIds.some(id => typeof id !== "string" ||
        !locators.includes(`${library}#worldbook/${id}`)) ||
      new Set(data.worldbookIds).size !== data.worldbookIds.length) {
    throw new Error("角色资源地址无效");
  }
  const ref = data.snapshot;
  if (!ref || typeof ref.profileId !== "string" || !ref.profileId || ref.profileId.length > 4096 ||
      ref.backendId !== identity.backendId || ref.accountId !== identity.accountId ||
      typeof ref.id !== "string" || !/^[a-f0-9]{64}$/.test(ref.id) || ref.manifestDigest !== ref.id) {
    throw new Error("角色快照引用无效，请重新准备角色");
  }
  locators.forEach(locatorTarget);
  if (typeof data.operationId !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(data.operationId)) throw new Error("角色操作标识无效");
  return { schema: ROLE_SCHEMA, schemaVersion: 1, identity, titleAtSelection: title(data.titleAtSelection),
    characterVersion: data.characterVersion, worldbookIds: [...data.worldbookIds], assetLocators: [...locators],
    snapshot: { id: ref.id, manifestDigest: ref.id, profileId: ref.profileId, backendId: ref.backendId,
      accountId: ref.accountId }, operationId: data.operationId };
}

export function parseRoleIdentity(raw: unknown): RoleIdentity {
  if (!raw || typeof raw !== "object") throw new Error("角色身份无效");
  const value = raw as Partial<RoleIdentity>;
  if (typeof value.backendId !== "string" || backendOrigin(value.backendId) !== value.backendId ||
      typeof value.accountId !== "string" || !/^[0-9]+$/.test(value.accountId) ||
      typeof value.characterId !== "string") throw new Error("角色身份无效");
  locatorTarget(`${accountLibrary(value.accountId)}#character/${value.characterId}`);
  return { backendId: value.backendId, accountId: value.accountId, characterId: value.characterId };
}

export function recoveryRoleIdentity(raw: unknown): RoleIdentity | null {
  const data = raw as { schema?: unknown; schemaVersion?: unknown; status?: unknown; identity?: unknown } | undefined;
  if (data?.schema !== ROLE_SCHEMA || data.schemaVersion !== 1 || data.status !== "unverified") return null;
  return parseRoleIdentity(data.identity);
}

export function lastRoleRecord(session: BindableSession): unknown {
  const events = session.snapshotEvents();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === ROLE_RECORD) return event.data ?? null;
  }
  return undefined;
}

/** An explicit replacement may use migrated identity, but never a migrated snapshot. */
export function roleIntent(record: unknown): RoleSelection {
  const migrated = recoveryRoleIdentity(record);
  const role = migrated ? null : parseConversationRole(record);
  const identity = migrated ?? role!.identity;
  const library = accountLibrary(identity.accountId);
  return parseRoleSelection({ version: 2, backendId: identity.backendId, accountId: identity.accountId,
    title: migrated ? (record as { titleAtSelection: string }).titleAtSelection : role!.titleAtSelection,
    assetLocators: [`${library}#character/${identity.characterId}`,
      ...(role?.worldbookIds ?? []).map(id => `${library}#worldbook/${id}`)], expectedVersions: {},
  });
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
  try {
    if (isInstalledRoleRecord(value)) return readInstalledRole(value).titleAtSelection;
    if (recoveryRoleIdentity(value)) return title((value as { titleAtSelection: unknown }).titleAtSelection);
    return parseConversationRole(value).titleAtSelection;
  }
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
  stateVersion: 5,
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

type CloudRoleAppearance = ReturnType<typeof roleCharacter> & { pendingRecovery?: true };
type RoleAppearance = CloudRoleAppearance | { kind: "installed_role"; id: string; pairingId: string };

function parseRoleAppearance(value: unknown): RoleAppearance | null {
  if (value === null) return null;
  if (!value || typeof value !== "object") throw new Error("invalid Starry role appearance");
  const device = value as { kind?: unknown; id?: unknown; pairingId?: unknown };
  if (device.kind === "installed_role") {
    const hash = /^[a-f0-9]{64}$/;
    if (typeof device.id !== "string" || !hash.test(device.id) || typeof device.pairingId !== "string" || !hash.test(device.pairingId)) {
      throw new Error("invalid installed role appearance");
    }
    return { kind: "installed_role", id: device.id, pairingId: device.pairingId };
  }
  const { id, library, backendId, accountId, pendingRecovery } = value as CloudRoleAppearance;
  parseRoleIdentity({ backendId, accountId, characterId: id });
  if (library !== accountLibrary(accountId)) throw new Error("invalid Starry role appearance");
  return { id, library, backendId, accountId, ...(pendingRecovery === true ? { pendingRecovery } : {}) };
}

/** Editor address only. The delivery route independently reads the owning session. */
export const roleAppearanceProjection = {
  key: "starry.role-appearance",
  stateVersion: 5,
  stateSchema: { parse: parseRoleAppearance },
  init: () => null as RoleAppearance | null,
  apply(state: RoleAppearance | null, event: { type: string; data?: unknown }) {
    if (event.type !== ROLE_RECORD) return state;
    try {
      if (isInstalledRoleRecord(event.data)) {
        const role = readInstalledRole(event.data);
        return { kind: "installed_role", id: role.editionId, pairingId: role.pairingId };
      }
      const identity = recoveryRoleIdentity(event.data);
      if (identity) return { id: identity.characterId, library: accountLibrary(identity.accountId),
        backendId: identity.backendId, accountId: identity.accountId, pendingRecovery: true };
      return { ...roleCharacter(parseConversationRole(event.data)), pendingRecovery: true };
    }
    catch { return null; }
  },
  wire: {
    summary: true,
    viewSchema: { parse: parseRoleAppearance },
    view: (state: RoleAppearance | null) => state,
  },
};
