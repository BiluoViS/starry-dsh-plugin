import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FIXED_ROLE_UNAVAILABLE, type OwnedHeader, type RoleRead } from "./native-fixed-role-store.js";
import type { BindableSession } from "./inject.js";
import { ApiError, AuthorizationRequired, backendOrigin } from "./oauth.js";
import { CatalogReader } from "./catalog-reader.js";
import { readRoleImage } from "./role-background.js";
import { lastRoleRecord, parseConversationRole, parseRoleSelection, recoveryRoleIdentity, roleIntent, ROLE_RECORD,
  type ConversationRole, type RoleSelection } from "./role.js";
import { RolePreviewChanged, type RoleCommands } from "./role-commands.js";
import type { UnavailableRoleSkill } from "./native-skills.js";
import type { SnapshotGraph } from "./role-snapshot-reader.js";
import { dedicatedInstalledRoleWorkspace, dedicatedRoleWorkspace, type RoleWorkspaceRegistry } from "./role-workspace.js";
import { isInstalledRoleRecord, readInstalledRole, type InstalledRoleReference } from "./device-role-runtime.js";
import { isEditionClientId } from "./workspace-edition-reader.js";

export const ROLE_OPERATIONS_ROUTE = "/api/starry.role-operations";
export const ROLE_SOURCE_ROUTE = "/api/starry.role-source";
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const REQUEST_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
type Agent = { id: string; status: string; session: BindableSession };
type Workspace = { id: string; path: string; sessionIds: readonly string[]; attachSession(id: string): Promise<unknown> };
type Event = ReturnType<BindableSession["snapshotEvents"]>[number];
interface Observation {
  header?: OwnedHeader;
  cwd?: string;
  events: readonly Event[];
}
export interface RoleOperationHost {
  workspaceRegistry: RoleWorkspaceRegistry & {
    get(id: string): Workspace | undefined;
    list(): Workspace[];
    archivedSessionIds: readonly string[];
    archiveSession(id: string): Promise<unknown>;
    unarchiveSession(id: string): Promise<unknown>;
  };
  agents: { get(id: string): Agent | undefined };
  sessions: { flush(session: BindableSession): Promise<boolean> };
  sessionController: {
    create(request: { sessionId: string; workspaceId: string }): Promise<{ sessionId: string }>;
    rename(request: { sessionId: string; title: string }): Promise<unknown>;
    resolveAgent(id: string): Promise<{ agent: Agent } | { error: Error }>;
  };
  sessionQuery: {
    observeSession(id: string, options: { projectionMode: "none" }): Promise<{
      events: readonly Event[];
      header: { cwd?: string; id?: string; createdAt?: number; origin?: string };
      [Symbol.dispose](): void;
    }>;
  };
}

type DeviceSelection = { pairingId: string; editionId: string };
type SelectedRole = ConversationRole | InstalledRoleReference;
interface DeviceOperations {
  list(after: string, signal: AbortSignal): Promise<{ roles: { id: string; title: string }[]; next: string; pairingId: string; clientId: string }>;
  installTarget(signal: AbortSignal): Promise<{ pairingId: string; clientId: string }>;
  ensureCharacter(target: DeviceSelection, clientId: string, accountId: string, requestKey: string, signal: AbortSignal, installing: () => void): Promise<void>;
  check(role: InstalledRoleReference, signal: AbortSignal): Promise<void>;
  prepare(selection: DeviceSelection, operationId: string, signal: AbortSignal): Promise<InstalledRoleReference>;
  confirm(role: InstalledRoleReference, signal: AbortSignal): Promise<void>;
  referenceOwner(role: InstalledRoleReference, signal: AbortSignal): Promise<string>;
  matchInstallDevice(device: { workspaceId: string; instanceId: string }, signal: AbortSignal, pairingId?: string):
    Promise<{ pairingId: string; clientId: string }>;
  maintainReference(role: InstalledRoleReference, clientId: string, key: string,
    action: "register" | "release", signal: AbortSignal): Promise<void>;
  commit(agent: Agent, role: InstalledRoleReference, signal: AbortSignal, guard: () => void, parked?:boolean): Promise<void>;
  owned?: {
    read(id:string,header?:OwnedHeader,operationId?:string):RoleRead;
    reserve(id:string,workspaceId:string,operationId:string,signal:AbortSignal):Promise<void>;
    summary(id:string,header?:OwnedHeader):{
      editionId:string;pairingId:string;titleAtSelection:string;targetRevision:string;
    }|undefined;
  };
}

type Intent = {
  kind: "new" | "update";
  role?: RoleSelection;
  installed?: DeviceSelection;
  webUpdate?: { workspaceId: string; instanceId: string; priorEditionId: string };
  sourceId?: string;
  workspaceId?: string;
  dedicatedWorkspace?: true;
  snapshotId?: string;
  recoveryOnly?: true;
};
type Phase = "received" | "prepared" | "committing" | "ready" | "cancelled";
type BookState = { version?: string; order?: number; bindings: { enabled: boolean; order?: number }[] };
type SkillState = { enabled: boolean; activation: string; required: boolean; order: number; purpose: string };
type Change<T> = { id: string; name: string; before?: T; after?: T };
interface RoleUpdatePreview {
  currentVersion?: string;
  priorAvailable: boolean;
  books: Change<BookState>[];
  skills: Change<SkillState>[];
  unavailable: UnavailableRoleSkill[];
  localConfig: string[];
}
interface Journal {
  intent: Intent;
  acquisition?: { accountId: string; requestKey: string };
  phase: Phase;
  selection?: RoleSelection;
  base?: string;
  role?: SelectedRole;
  preview?: RoleUpdatePreview;
  priorTitle?: string;
  priorReference?: InstalledRoleReference;
  reusedReference?: InstalledRoleReference;
  referenceClientId?: string;
  sessionId?: string;
  workspaceId?: string;
  parked?: boolean;
}
interface Active {
  controller: AbortController;
  selection?: RoleSelection;
  status: "preparing" | "authorizing" | "error";
  code?: "preview_required";
  stage?: "installing" | "opening";
  message: string;
  authorizationUrl?: string;
  done: boolean;
}

function parseIntent(input: Record<string, unknown>): Intent {
  const kind = input.kind;
  if (kind !== "new" && kind !== "update") throw new Error("角色操作无效");
  const { sourceId, workspaceId, snapshotId, dedicatedWorkspace, recoveryOnly, installed, webUpdate } = input;
  const valid = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
  if (installed !== undefined) {
    const selected = installed as Partial<DeviceSelection> | null;
    const dedicated = dedicatedWorkspace === true;
    if (!selected || typeof selected !== "object" || Array.isArray(selected) ||
        Object.keys(selected).length !== 2 || !valid(selected.pairingId, HASH) || !valid(selected.editionId, HASH) ||
        dedicatedWorkspace !== undefined && !dedicated || [snapshotId, recoveryOnly, input.role].some(value => value !== undefined) ||
        (kind === "new"
          ? sourceId !== undefined || (dedicated ? workspaceId !== undefined : !valid(workspaceId, ID))
          : !valid(sourceId, ID) || workspaceId !== undefined || dedicated)) {
      throw new Error("已安装角色操作必须指定配对、版本及目标工作区或原会话");
    }
    const web = webUpdate as Partial<NonNullable<Intent["webUpdate"]>> | null;
    if (web !== undefined && (kind !== "update" || !web || typeof web !== "object" ||
        Object.keys(web).length !== 3 || !valid(web.workspaceId, ID) || !valid(web.instanceId, ID) ||
        !valid(web.priorEditionId, HASH) || web.priorEditionId === selected.editionId)) {
      throw new Error("网页换版必须指定安装设备和当前会话版本");
    }
    return { kind, ...(kind === "new"
        ? (workspaceId === undefined ? { dedicatedWorkspace: true as const } : { workspaceId: workspaceId as string })
        : { sourceId: sourceId as string }),
      installed: { pairingId: selected.pairingId, editionId: selected.editionId },
      ...(web ? { webUpdate: { workspaceId: web.workspaceId!, instanceId: web.instanceId!, priorEditionId: web.priorEditionId! } } : {}) };
  }
  if (webUpdate !== undefined || sourceId !== undefined && !valid(sourceId, ID) || workspaceId !== undefined && !valid(workspaceId, ID) ||
      snapshotId !== undefined && !valid(snapshotId, HASH) ||
      recoveryOnly !== undefined && (recoveryOnly !== true || kind !== "update") ||
      dedicatedWorkspace !== undefined && (dedicatedWorkspace !== true || !sourceId || kind !== "new" || workspaceId !== undefined) ||
      kind === "update" && (!sourceId || input.role !== undefined || workspaceId !== undefined) ||
      kind === "new" && Boolean(sourceId) === (input.role !== undefined) ||
      snapshotId !== undefined && sourceId === undefined) throw new Error("角色会话参数无效");
  return { kind, ...(sourceId === undefined ? {} : { sourceId }), ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(dedicatedWorkspace ? { dedicatedWorkspace } : {}),
    ...(recoveryOnly ? { recoveryOnly } : {}),
    ...(snapshotId === undefined ? {} : { snapshotId }), ...(input.role === undefined ? {} : { role: parseRoleSelection(input.role) }) };
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
}

function referenceKey(sessionId: string, operationId: string) {
  // Different operations can select the same edition. A delayed release must
  // never be able to reach the next selection's pin.
  const session = sessionId.length <= 79 ? sessionId : digest(sessionId);
  return `${session}:${digest(operationId).slice(0, 48)}`;
}

const viewed = (events: readonly Event[]) => ({ snapshotEvents: () => events });
const noTurns = (events: readonly Event[]) => !events.some(event =>
  event.type === "user/message" || event.type === "assistant/message" || event.type === "turn/start" ||
  event.type === "request/header" || event.type === "agent/inbox/spliced");
const recordByOperation = (events: readonly Event[], id: string) => events.some(event => event.type === ROLE_RECORD &&
  (event.data as { operationId?: unknown } | undefined)?.operationId === id);
const sameSnapshot = (record: unknown, role: SelectedRole) => {
  try {
    if (role.schema === "starry.installed-role") {
      const current = readInstalledRole(record);
      return current.pairingId === role.pairingId && current.editionId === role.editionId && current.titleAtSelection === role.titleAtSelection;
    }
    const current = parseConversationRole(record);
    return current.snapshot.id === role.snapshot.id && current.snapshot.profileId === role.snapshot.profileId &&
      digest(current.identity) === digest(role.identity);
  } catch { return false; }
};
const sameReference = (record: unknown, role: InstalledRoleReference) => {
  try { return digest(readInstalledRole(record)) === digest(role); }
  catch { return false; }
};
const absent = (error: unknown) => (error as { code?: unknown } | undefined)?.code === "ENOENT";

/** Owns session allocation and durable intent, independently of windows and renderer storage. */
export class RoleOperations {
  private readonly directory: string;
  private tasks = new Map<string, Active>();
  private tail: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(home: string, profile: string, private readonly host: RoleOperationHost,
    private readonly cloudRoles: (() => RoleCommands) | undefined, private readonly warn: (error: unknown) => void,
    private readonly resolveDocuments?: () => Promise<string>,
    private readonly localConfig?: (role: ConversationRole, sessionId: string) => string[],
    private readonly device?: DeviceOperations) {
    this.directory = join(home, "starry", digest(profile), "role-operations");
  }

  private roles(): RoleCommands {
    if (!this.cloudRoles) throw new Error("旧云端角色操作已退役，请选择本机已安装版本");
    return this.cloudRoles();
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const next = this.tail.then(action);
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async get(id: string): Promise<Journal | null> {
    try {
      const value = JSON.parse(await readFile(join(this.directory, `${id}.json`), "utf8")) as Journal;
      value.intent = parseIntent(value.intent);
      if (value.acquisition !== undefined && (!value.intent.installed || !value.intent.dedicatedWorkspace ||
          !isEditionClientId(value.referenceClientId) || typeof value.acquisition?.accountId !== "string" ||
          !/^[0-9]{1,64}$/.test(value.acquisition.accountId) || typeof value.acquisition.requestKey !== "string" ||
          !HASH.test(value.acquisition.requestKey))) throw new Error("角色安装操作记录损坏");
      if (!["received", "prepared", "committing", "ready", "cancelled"].includes(value.phase) ||
          value.sessionId !== undefined && !ID.test(value.sessionId) ||
          value.workspaceId !== undefined && !ID.test(value.workspaceId) ||
          value.referenceClientId !== undefined && (!value.intent.installed || !isEditionClientId(value.referenceClientId)) ||
          value.base !== undefined && !HASH.test(value.base)) throw new Error("角色操作记录损坏");
      if (value.priorReference !== undefined) {
        if (value.intent.kind !== "update" || value.intent.installed?.pairingId !== value.priorReference.pairingId ||
            value.base !== digest(value.priorReference)) throw new Error("原会话引用记录不匹配");
        readInstalledRole(value.priorReference);
      }
      if (value.intent.webUpdate && ["prepared", "committing", "ready"].includes(value.phase) &&
          (!value.referenceClientId || value.priorReference?.editionId !== value.intent.webUpdate.priorEditionId)) {
        throw new Error("网页换版预览记录不匹配");
      }
      if (value.selection) value.selection = parseRoleSelection(value.selection);
      if (value.role) {
        value.role = value.intent.installed ? readInstalledRole(value.role) : parseConversationRole(value.role);
        if (value.intent.installed && (value.role.schema !== "starry.installed-role" ||
            value.role.editionId !== value.intent.installed.editionId || value.role.pairingId !== value.intent.installed.pairingId)) {
          throw new Error("已安装版本的操作记录不匹配");
        }
        if (value.role.operationId !== id) throw new Error("角色操作记录不匹配");
      }
      if (value.reusedReference !== undefined) {
        value.reusedReference = readInstalledRole(value.reusedReference);
        if (value.intent.kind !== "new" || !value.sessionId || !value.workspaceId || !value.role ||
            !sameSnapshot(value.reusedReference, value.role)) throw new Error("复用会话与所选角色不匹配");
      }
      return value;
    } catch (error) { if (absent(error)) return null; throw error; }
  }

  private async save(id: string, value: Journal) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const path = join(this.directory, `${id}.json`), temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(value), "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      await rename(temporary, path);
    } finally { await unlink(temporary).catch(() => undefined); }
  }

  private async observe(id: string): Promise<Observation | null> {
    try {
      const view = await this.host.sessionQuery.observeSession(id, { projectionMode: "none" });
      try {
        const {id:sid,createdAt,cwd,origin}=view.header;
        const header=typeof sid==="string" && sid===id && typeof createdAt==="number" ?
          Object.freeze({id:sid,createdAt,...(cwd===undefined?{}:{cwd}),...(origin===undefined?{}:{origin})}) : undefined;
        return { ...(header?{header}:{}), ...(cwd===undefined?{}:{cwd}), events:view.events };
      }
      finally { view[Symbol.dispose](); }
    } catch (error) {
      if ((error as { code?: unknown }).code === "SESSION_QUERY_SESSION_NOT_FOUND") return null;
      throw error;
    }
  }

  private selectedRecord(id:string,view:Observation,operationId?:string):unknown {
    return this.device?.owned?.read(id,view.header,operationId) ?? lastRoleRecord(viewed(view.events));
  }

  private record(id:string,view:Observation,operationId?:string):unknown {
    const selected=this.selectedRecord(id,view,operationId);
    if(selected===FIXED_ROLE_UNAVAILABLE) throw new Error("此会话的本机固定版本不可用；请检查会话或配对。");
    return selected;
  }

  private liveRecord(id:string,session:BindableSession,operationId?:string):unknown {
    return this.record(id,{events:session.snapshotEvents()},operationId);
  }

  private hasOperation(id:string,operationId:string,view:Observation):boolean {
    if(!this.device?.owned) return recordByOperation(view.events,operationId);
    const own=this.device.owned.read(id,view.header,operationId);
    return own!==undefined && own!==FIXED_ROLE_UNAVAILABLE && own.operationId===operationId;
  }

  /** Read a bounded exact session summary from the already owner-admitted route. */
  private async summaries(ids:readonly string[],signal:AbortSignal) {
    const rows=[];
    for(const id of ids) {
      signal.throwIfAborted();
      let found:{sessionId:string;status:string;[key:string]:unknown};
      try {
        const view=await this.observe(id);
        const native=view?.header && this.device?.owned?.summary(id,view.header);
        const role=view && this.device?.owned?.read(id,view.header);
        if(native) found={sessionId:id,status:"active",...native};
        else if(!view || role===FIXED_ROLE_UNAVAILABLE) found={sessionId:id,status:"unavailable"};
        else if(lastRoleRecord(viewed(view.events))!==undefined) found={sessionId:id,status:"recovery"};
        else found={sessionId:id,status:"unbound"};
      } catch { found={sessionId:id,status:"unavailable"}; }
      signal.throwIfAborted();
      rows.push(found);
    }
    return rows;
  }

  /** Resolve navigation media from the source card, independently of the selected snapshot. */
  async source(request: Request): Promise<Response> {
    const headers = new Headers({ "cache-control": "no-store", "x-content-type-options": "nosniff" });
    const empty = (status: number) => new Response(null, { status, headers });
    const id = new URL(request.url).searchParams.get("session");
    if (!id || !ID.test(id)) return empty(400);
    try {
      const view = await this.observe(id);
      const record = view && lastRoleRecord(viewed(view.events));
      if (!record) return empty(404);
      const selection = roleIntent(record);
      const { backendId, accountId, assetLocators: [root] } = selection;
      const authorization = await this.roles().runtime(backendId).auth.operation(accountId, request.signal, 6_000);
      const { request: authorized, signal } = authorization;
      const character = root!.slice(root!.lastIndexOf("/") + 1);
      const source = await new CatalogReader(authorized, signal).sourceSummary(root!);
      if (source.title) headers.set("x-starry-role-title", encodeURIComponent(source.title));
      let media;
      try {
        media = await authorized(`/api/v1/reading/catalog/characters/${character}/media/cover`, signal);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return empty(204);
        throw error;
      }
      if (media.role !== "cover" || typeof media.hash !== "string" || !HASH.test(media.hash) ||
          typeof media.href !== "string") return empty(502);
      const { bytes, type } = await readRoleImage(media.href, backendId, media.hash, signal);
      signal.throwIfAborted();
      if (this.disposed) return empty(503);
      headers.set("content-type", type);
      return new Response(new Uint8Array(bytes), { headers });
    } catch (error) {
      if (error instanceof AuthorizationRequired) return empty(401);
      if (error instanceof ApiError && [401, 403, 404].includes(error.status)) return empty(error.status);
      return empty(502);
    }
  }

  private async selection(value: Journal): Promise<RoleSelection> {
    if (value.selection) return value.selection;
    const intent = value.intent;
    if (intent.role) return intent.role;
    const observation = await this.observe(intent.sourceId!);
    if (!observation) throw new Error("原会话不存在");
    const record = lastRoleRecord(viewed(observation.events));
    if (intent.recoveryOnly && (!recoveryRoleIdentity(record) ||
        this.host.workspaceRegistry.archivedSessionIds.includes(intent.sourceId!))) {
      throw new Error("此会话已恢复或已归档，请重新选择待恢复会话");
    }
    if (intent.kind === "update") value.base = digest(record);
    const selection = roleIntent(record);
    return intent.snapshotId ? { ...selection, snapshotId: intent.snapshotId } : selection;
  }

  private async workspace(value: Journal, role: SelectedRole, signal: AbortSignal): Promise<Workspace> {
    const registry = this.host.workspaceRegistry;
    const { sourceId, workspaceId } = value.intent;
    let id = value.workspaceId ?? workspaceId;
    if (!id && sourceId && !value.intent.dedicatedWorkspace) {
      const memberships = registry.list().filter(workspace => workspace.sessionIds.includes(sourceId));
      const cwd = (await this.observe(sourceId))?.cwd;
      const [member] = memberships;
      const canonical = (path: string) => realpath(path).catch(() => null);
      const [sourcePath, memberPath] = await Promise.all([cwd ? canonical(cwd) : null, member ? canonical(member.path) : null]);
      if (memberships.length !== 1 || !member || !sourcePath || sourcePath !== memberPath) {
        throw new Error("原会话的工作区不可用，请选择其他工作区");
      }
      id = member.id;
    }
    if (!id && role.schema === "starry.installed-role") {
      if (!value.intent.dedicatedWorkspace) throw new Error("已安装角色必须使用已选工作区");
      const installed = value.intent.installed!;
      id = await dedicatedInstalledRoleWorkspace(installed.pairingId, installed.editionId, role.titleAtSelection, registry, signal, this.resolveDocuments);
    }
    id ??= await dedicatedRoleWorkspace({ ...value.selection!, title: role.titleAtSelection }, registry, signal, this.resolveDocuments);
    const workspace = registry.get(id);
    if (!workspace || !await stat(workspace.path).then(info => info.isDirectory(), () => false)) {
      throw new Error("所选工作区不可用，请选择其他工作区");
    }
    return workspace;
  }

  private async changes(value: Journal, role: ConversationRole, unavailable: UnavailableRoleSkill[]): Promise<RoleUpdatePreview> {
    const runtime = this.roles().runtime(role.identity.backendId);
    const candidate = await runtime.configuredGraph(role);
    let prior: typeof candidate | undefined;
    let currentVersion: string | undefined;
    const observed = await this.observe(value.intent.sourceId!);
    if (observed) {
      try {
        const selected = parseConversationRole(lastRoleRecord(viewed(observed.events)));
        currentVersion = selected.characterVersion;
        prior = selected.snapshot.id === role.snapshot.id ? candidate : await runtime.configuredGraph(selected);
      } catch {
        prior = undefined;
      }
    }
    const books = (graph?: SnapshotGraph) => {
      const rows = new Map<string, { name: string; state: BookState; marker?: string }>();
      if (!graph) return rows;
      for (const [order, asset] of graph.payload.assets.slice(1).entries()) {
        const id = asset.locator.split("#worldbook/")[1]!;
        const name = asset.content.name ?? asset.content.title;
        rows.set(id, { name: typeof name === "string" && name ? name : id,
          state: { version: graph.versions[asset.locator], order: order + 1, bindings: [] } });
      }
      for (const binding of graph.bindings) {
        if (typeof binding.worldbook_id !== "string") continue;
        const id = binding.worldbook_id;
        if (!rows.has(id)) rows.set(id, { name: id, state: { bindings: [] } });
        const row = rows.get(id)!;
        row.state.bindings.push({ enabled: binding.enabled !== false,
          order: typeof binding.sort_order === "number" ? binding.sort_order : undefined });
        row.marker = digest([row.marker, binding]);
      }
      for (const row of rows.values()) row.marker = digest([row.name, row.state, row.marker]);
      return rows;
    };
    const skills = (graph?: SnapshotGraph) => new Map((graph?.skills ?? []).map(skill => [skill.id, {
      name: String(skill.skill_snapshot.display_name ?? skill.skill_id), marker: digest(skill),
      state: { enabled: skill.enabled, activation: skill.activation, required: skill.required,
        order: skill.sort_order, purpose: skill.purpose },
    }]));
    const diff = <T>(before: Map<string, { name: string; state: T; marker?: string }>,
      after: Map<string, { name: string; state: T; marker?: string }>): Change<T>[] =>
      [...new Set([...before.keys(), ...after.keys()])].flatMap(id => {
        const from = before.get(id), to = after.get(id);
        if (from && to && (from.marker ?? digest(from)) === (to.marker ?? digest(to))) return [];
        return [{ id, name: (to ?? from)!.name, before: from?.state, after: to?.state }];
      });
    return { currentVersion, priorAvailable: prior !== undefined, books: diff(books(prior), books(candidate)),
      skills: diff(skills(prior), skills(candidate)), unavailable, localConfig: this.localConfig?.(role, value.intent.sourceId!) ?? [] };
  }

  private async reuse(workspace: Workspace, role: SelectedRole): Promise<string | undefined> {
    for (const id of [...workspace.sessionIds].reverse()) {
      if (this.host.workspaceRegistry.archivedSessionIds.includes(id) ||
          this.host.agents.get(id)?.status === "running") continue;
      let view: Observation | null;
      try { view = await this.observe(id); } catch { continue; }
      if (!view?.cwd || !noTurns(view.events)) continue;
      const selected=this.selectedRecord(id,view);
      if (selected===FIXED_ROLE_UNAVAILABLE || !sameSnapshot(selected,role)) continue;
      if (await realpath(view.cwd).catch(() => null) === await realpath(workspace.path) &&
          this.host.agents.get(id)?.status !== "running") return id;
    }
    return undefined;
  }

  private async protect(id: string, value: Journal, sessionId: string, role: InstalledRoleReference,
    signal: AbortSignal, prior?: unknown) {
    const device = this.device;
    if (!device) throw new Error("本机角色服务尚未就绪");
    if (!value.referenceClientId) {
      value.referenceClientId = await device.referenceOwner(role, signal);
      if (isInstalledRoleRecord(prior)) {
        readInstalledRole(prior);
        value.priorReference = prior as InstalledRoleReference;
      }
      // Persist the selected owner and prior pin before any remote or native write.
      await this.save(id, value);
    }
    await device.maintainReference(role, value.referenceClientId, referenceKey(sessionId, role.operationId), "register", signal);
  }

  private async commit(id: string, value: Journal, state: Active) {
    const role = value.role!, signal = state.controller.signal;
    const update = value.intent.kind === "update";
    signal.throwIfAborted();
    if (role.schema === "starry.installed-role") {
      if (!this.device) throw new Error("本机角色服务尚未就绪");
      await this.device.confirm(role, signal);
    }
    if (!update) {
      const workspace = await this.workspace(value, role, signal);
      if (!value.sessionId) {
        const draft = await this.reuse(workspace, role);
        signal.throwIfAborted();
        if (draft && role.schema !== "starry.installed-role") {
          await this.save(id, { ...value, phase: "ready", sessionId: draft, workspaceId: workspace.id });
          return;
        }
        if (draft) {
          const view = await this.observe(draft);
          const record = view && this.record(draft, view);
          if (!sameSnapshot(record, role)) throw new Error("任务准备期间原会话已改变");
          value.reusedReference = readInstalledRole(record);
        }
        value.sessionId = draft ?? randomUUID();
        value.workspaceId = workspace.id;
        await this.save(id, value);
      }
      if (value.reusedReference) {
        const selected = value.reusedReference;
        const sessionId = value.sessionId;
        const check = async () => {
          const current = await this.observe(sessionId);
          const running = this.host.agents.get(sessionId)?.status;
          if (!current?.cwd || !noTurns(current.events) || !sameReference(this.record(sessionId, current), selected) ||
              this.host.workspaceRegistry.archivedSessionIds.includes(sessionId) || !workspace.sessionIds.includes(sessionId) ||
              running && running !== "idle" || await realpath(current.cwd).catch(() => null) !== await realpath(workspace.path)) {
            throw new Error("任务准备期间原会话已改变");
          }
        };
        await check();
        await this.protect(id, value, sessionId, selected, signal);
        await check();
        await this.save(id, { ...value, phase: "ready" });
        return;
      }
      if(role.schema==="starry.installed-role" && this.device?.owned) {
        await this.device.owned.reserve(value.sessionId,workspace.id,id,signal);
      }
      let view = await this.observe(value.sessionId);
      if (role.schema === "starry.installed-role") {
        if (view && this.record(value.sessionId,view,id) && !this.hasOperation(value.sessionId,id,view)) {
          throw new Error("预留会话已被使用");
        }
        await this.protect(id, value, value.sessionId, role, signal);
      }
      if (!view) {
        signal.throwIfAborted();
        const result = await this.host.sessionController.create({ sessionId: value.sessionId, workspaceId: workspace.id });
        if (result.sessionId !== value.sessionId) throw new Error("宿主未使用预留会话，请检查会话状态");
        view = await this.observe(value.sessionId);
      }
      if (!view?.cwd || await realpath(view.cwd).catch(() => null) !== await realpath(workspace.path)) {
        throw new Error("宿主未确认原工作目录，未改变会话归属");
      }
      if (!workspace.sessionIds.includes(value.sessionId)) {
        if (!noTurns(view.events) || this.record(value.sessionId,view,id)) throw new Error("预留会话已被使用，未改变它的工作区");
        await workspace.attachSession(value.sessionId);
      }
      if (!workspace.sessionIds.includes(value.sessionId)) throw new Error("宿主未确认工作区登记");
      // The native archive gate keeps incomplete sessions out of normal lists
      // and rejects prompts until the role selection is durable.
      await this.park(id, value, workspace, view);
    }
    const sessionId = update ? value.intent.sourceId! : value.sessionId!;
    const result = await this.host.sessionController.resolveAgent(sessionId);
    if ("error" in result) throw result.error;
    const { agent } = result;
    if (!this.hasOperation(sessionId,id,{events:agent.session.snapshotEvents()})) {
      const guard = () => {
        signal.throwIfAborted();
        const events = agent.session.snapshotEvents();
        if (agent.status !== "idle") throw new Error("请待当前回合结束后再应用角色");
        const record = this.liveRecord(sessionId,agent.session,id);
        if ((value.intent.recoveryOnly || update && value.intent.installed) && this.host.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
          throw new Error("此会话已归档，未应用角色版本");
        }
        if (update ? digest(record) !== value.base : record !== undefined || !noTurns(events)) {
          throw new Error("会话在准备期间已改变，请重新检查角色版本");
        }
      };
      guard();
      if (update && role.schema === "starry.installed-role") {
        await this.protect(id, value, sessionId, role, signal, this.liveRecord(sessionId,agent.session,id));
      }
      if (!update) await this.host.sessionController.rename({ sessionId, title: role.titleAtSelection });
      if (role.schema === "starry.installed-role") {
        if (!this.device) throw new Error("本机角色服务尚未就绪");
        await this.device.commit(agent, role, signal, guard, !update && value.parked===true);
      } else {
        await this.roles().applySelection(agent, role, signal, guard, value.preview?.unavailable);
      }
    } else if (role.schema === "starry.installed-role") {
      if (!sameReference(this.liveRecord(sessionId,agent.session,id), role)) throw new Error("已安装角色的持久引用已改变");
      if (update) await this.protect(id, value, sessionId, role, signal);
    }
    if (!await this.host.sessions.flush(agent.session)) throw new Error("宿主未确认会话持久化");
    if (role.schema === "starry.installed-role" && value.priorReference) {
      if (!sameReference(this.liveRecord(sessionId,agent.session,id), role)) throw new Error("已安装角色的持久引用已改变");
      const previousKey = referenceKey(sessionId, value.priorReference.operationId);
      if (previousKey !== referenceKey(sessionId, role.operationId)) {
        await this.device!.maintainReference(value.priorReference, value.referenceClientId!, previousKey, "release", signal);
      }
    }
    if (!update && value.parked && this.host.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
      await this.host.workspaceRegistry.unarchiveSession(sessionId);
    }
    await this.save(id, { ...value, phase: "ready", sessionId });
  }

  private async park(id: string, value: Journal, workspace: Workspace, view: Observation) {
    const registry = this.host.workspaceRegistry;
    const sessionId = value.sessionId!;
    if (registry.archivedSessionIds.includes(sessionId)) {
      if (!value.parked) throw new Error("会话已被归档，请检查会话状态");
      return;
    }
    const live = this.host.agents.get(sessionId);
    if (!view.cwd || !noTurns(view.events) ||
        this.record(sessionId,view,id) && !this.hasOperation(sessionId,id,view) ||
        live && live.status !== "idle" ||
        await realpath(view.cwd).catch(() => null) !== await realpath(workspace.path)) {
      throw new Error("分配的会话已被使用，保留原会话等待处理");
    }
    if (!value.parked) {
      value.parked = true;
      await this.save(id, value);
    }
    await registry.archiveSession(sessionId);
  }

  private async compensate(id: string, value: Journal) {
    if (value.intent.kind !== "new" || !value.sessionId || !value.workspaceId || value.reusedReference) return;
    const view = await this.observe(value.sessionId);
    const workspace = this.host.workspaceRegistry.get(value.workspaceId);
    if (view && workspace) await this.park(id, value, workspace, view);
  }

  /** Resume only commits the user already authorized; do not reopen consent at boot. */
  async recover(): Promise<void> {
    const files = await readdir(this.directory).catch(error => {
      if (absent(error)) return [];
      throw error;
    });
    await this.serial(async () => {
      for (const file of files) {
        if (this.disposed) return;
        const id = file.slice(0, -5);
        if (!file.endsWith(".json") || !REQUEST_ID.test(id) || this.tasks.has(id)) continue;
        try {
          const journal = await this.get(id);
          if (journal?.phase === "committing" && (journal.intent.installed || this.cloudRoles)) this.launch(id, journal);
        } catch (error) { this.warn(error); }
      }
    });
  }

  private launch(id: string, value: Journal) {
    const current = this.tasks.get(id);
    if (current && !current.done) return;
    if (this.disposed) throw new Error("DSH 会话服务已暂停");
    if (this.tasks.size >= 64) {
      const victim = [...this.tasks].find(([, state]) => state.done);
      if (!victim) throw new Error("正在进行的角色操作过多，请稍后再试");
      this.tasks.delete(victim[0]);
    }
    const state: Active = { controller: new AbortController(), status: "preparing", message: "正在准备角色…", done: false };
    this.tasks.set(id, state);
    void (async () => {
      try {
        if (value.phase === "received" && value.intent.installed) {
          if (!this.device) throw new Error("本机角色服务尚未就绪");
          const web = value.intent.webUpdate;
          if (value.acquisition) {
            state.message = "正在核对并准备本机固定版…";
            await this.device.ensureCharacter(value.intent.installed, value.referenceClientId!,
              value.acquisition.accountId, value.acquisition.requestKey, state.controller.signal, () => {
                state.stage = "installing";
                state.message = "正在下载并安装固定版…";
              });
            state.controller.signal.throwIfAborted();
            state.stage = "opening";
            state.message = "正在打开角色会话…";
          }
          if (value.intent.kind === "update") {
            const source = value.intent.sourceId!;
            const view = await this.observe(source);
            const record = view && this.record(source,view);
            if (!record || this.host.workspaceRegistry.archivedSessionIds.includes(source)) throw new Error("只能切换当前可见的角色会话");
            const prior = isInstalledRoleRecord(record) ? readInstalledRole(record) : roleIntent(record);
            if ("pairingId" in prior && prior.pairingId !== value.intent.installed.pairingId) {
              throw new Error("此会话属于另一设备库，请重新连接原设备库后更换版本");
            }
            if (web) {
              if (!("editionId" in prior) || prior.editionId !== web.priorEditionId) {
                throw new Error("原会话版本已改变，请重新选择");
              }
              value.priorReference = record as InstalledRoleReference;
              value.referenceClientId = (await this.device.matchInstallDevice(
                web, state.controller.signal, value.intent.installed.pairingId)).clientId;
            }
            value.base = digest(record);
            value.priorTitle = "titleAtSelection" in prior ? prior.titleAtSelection : prior.title;
          }
          const role = await this.device.prepare(value.intent.installed, id, state.controller.signal);
          if ((web || value.acquisition) && await this.device.referenceOwner(role, state.controller.signal) !== value.referenceClientId) {
            throw new Error("设备配对已更换，请重新确认");
          }
          await this.serial(async () => {
            state.controller.signal.throwIfAborted();
            if (role.editionId !== value.intent.installed!.editionId || role.pairingId !== value.intent.installed!.pairingId) {
              throw new Error("已安装角色选择已变化");
            }
            value.role = role;
            value.phase = value.intent.kind === "update" ? "prepared" : "committing";
            await this.save(id, value);
          });
        } else if (value.phase === "received") {
          const selection = await this.selection(value);
          state.selection = selection;
          value.selection = selection;
          if (state.controller.signal.aborted) return;
          const role = await this.roles().prepare(selection, id, state.controller.signal, (message, authorizationUrl) => {
            state.status = authorizationUrl ? "authorizing" : "preparing";
            state.message = message;
            if (authorizationUrl) state.authorizationUrl = authorizationUrl;
            else delete state.authorizationUrl;
          });
          if (value.intent.kind === "update") {
            const resolved = await this.host.sessionController.resolveAgent(value.intent.sourceId!);
            if ("error" in resolved) throw resolved.error;
            const unavailable = await this.roles().preflightSelection(resolved.agent, role, state.controller.signal);
            value.preview = await this.changes(value, role, unavailable);
          }
          await this.serial(async () => {
            state.controller.signal.throwIfAborted();
            value.role = role;
            value.phase = value.intent.kind === "update" ? "prepared" : "committing";
            await this.save(id, value);
          });
        }
        if (value.phase === "committing") {
          if (value.selection) state.selection = value.selection;
          if (value.intent.kind === "update") {
            const sourceId = value.intent.sourceId!;
            // Wait outside the global operation queue; the final guard in
            // commit still checks admission again immediately before writing.
            while ((this.host.agents.get(sourceId)?.status ?? "idle") !== "idle") {
              state.message = "等待当前回合与工具操作结束…";
              await delay(150, undefined, { signal: state.controller.signal });
            }
          }
          await this.serial(() => this.commit(id, value, state));
        }
      } catch (error) {
        if (error instanceof RolePreviewChanged && value.phase === "committing" && !this.disposed) {
          await this.serial(async () => {
            if (state.controller.signal.aborted) return;
            value.phase = "received";
            delete value.preview;
            delete value.role;
            delete value.base;
            delete value.selection;
            await this.save(id, value);
            state.code = "preview_required";
          }).catch(this.warn);
        }
        if (value.phase === "committing" && !this.disposed) {
          await this.serial(() => this.compensate(id, value)).catch(this.warn);
        }
        state.status = "error";
        state.message = error instanceof Error && error.name === "TimeoutError"
          ? "角色准备超时，可用同一请求重试"
          : error instanceof Error ? error.message : "角色操作失败";
        delete state.authorizationUrl;
      } finally { state.done = true; }
    })();
  }

  private result(value: Journal, state?: Active) {
    if (value.phase === "ready") return { status: "committed", sessionId: value.sessionId };
    if (value.phase === "cancelled") return { status: "cancelled", message: "角色准备已取消" };
    if (value.phase === "prepared" && value.role?.schema === "starry.installed-role") return { status: "prepared", installed: true,
      snapshotId: value.role.editionId, titleAtSelection: value.role.titleAtSelection, priorTitle: value.priorTitle };
    if (value.phase === "prepared" && value.role?.schema === "starry.conversation-role") return { status: "prepared", snapshotId: value.role.snapshot.id,
      characterVersion: value.role.characterVersion, ...value.preview };
    return { status: state?.status ?? "preparing", message: state?.message ?? "正在准备角色…",
      ...(state?.status === "preparing" && state.stage ? { stage: state.stage } : {}),
      ...(state?.code ? { code: state.code } : {}),
      authorizationUrl: state?.authorizationUrl };
  }

  async serve(request: Request): Promise<Response> {
    const reply = (data: object, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
    try {
      if (request.method !== "POST") return reply({ message: "角色操作只接受 POST" }, 405);
      if (request.headers.get("content-type")?.split(";", 1)[0] !== "application/json") {
        return reply({ message: "角色操作请求格式无效" }, 415);
      }
      const raw = await request.text();
      if (raw.length > 128 << 10) return reply({ message: "角色操作请求过大" }, 413);
      const input = JSON.parse(raw);
      if (!input || typeof input !== "object") return reply({ message: "角色操作参数无效" }, 400);
      if (input.action === "summaries") {
        if(!this.device?.owned || Object.keys(input).length!==2 || !Array.isArray(input.sessionIds) ||
          input.sessionIds.length<1 || input.sessionIds.length>50 ||
          input.sessionIds.some((id:unknown)=>typeof id!=="string"||!ID.test(id)) ||
          new Set(input.sessionIds).size!==input.sessionIds.length) {
          return reply({message:"会话摘要请求无效"},400);
        }
        return reply({items:await this.summaries(input.sessionIds,request.signal)});
      }
      if (input.action === "installed-list") {
        if (!this.device || (input.cursor !== undefined && (typeof input.cursor !== "string" || !HASH.test(input.cursor)))) {
          return reply({ message: "本机角色库不可用或翻页参数无效" }, 400);
        }
        return reply(await this.device.list(input.cursor ?? "", request.signal));
      }
      if (input.action === "installed-match") {
        if (!this.device || Object.keys(input).length !== 3 ||
            typeof input.workspaceId !== "string" || !ID.test(input.workspaceId) ||
            typeof input.instanceId !== "string" || !ID.test(input.instanceId)) {
          return reply({ message: "安装设备参数无效" }, 400);
        }
        const { pairingId } = await this.device.matchInstallDevice(input, request.signal);
        return reply({ pairingId });
      }
      if (input.action === "installed-check") {
        if (!this.device || Object.keys(input).length !== 2 ||
            typeof input.sourceId !== "string" || !ID.test(input.sourceId)) {
          return reply({ message: "本机角色检查参数无效" }, 400);
        }
        const view = await this.observe(input.sourceId);
        if (!view) return reply({ message: "角色会话不存在" }, 404);
        const record = this.device.owned?.read(input.sourceId,view.header) ?? this.record(input.sourceId,view);
        if (this.device.owned && !this.device.owned.summary(input.sourceId,view.header) || !isInstalledRoleRecord(record)) return reply({ message: "此会话没有选定本机固定版" }, 409);
        const role = readInstalledRole(record);
        await this.device.check(role, request.signal);
        const current = await this.observe(input.sourceId);
        request.signal.throwIfAborted();
        const selected = current && this.record(input.sourceId,current);
        if (!isInstalledRoleRecord(selected) || digest(readInstalledRole(selected)) !== digest(role)) {
          return reply({ message: "会话的角色版本已改变，请重新检查" }, 409);
        }
        return reply({ editionId: role.editionId, status: "readable" });
      }
      if (!this.cloudRoles && (input.action === "versions" || input.action === "disconnect")) {
        return reply({ message: "旧云端角色操作已退役，请选择本机已安装版本" }, 410);
      }
      if (input.action === "versions") {
        if (typeof input.sourceId !== "string" || !ID.test(input.sourceId) ||
            input.cursor !== undefined && (typeof input.cursor !== "string" || input.cursor.length > 1024)) {
          return reply({ message: "角色版本参数无效" }, 400);
        }
        const view = await this.observe(input.sourceId);
        if (!view) return reply({ message: "角色会话不存在" }, 404);
        const record = lastRoleRecord(viewed(view.events));
        const selection = roleIntent(record);
        let active: ConversationRole | undefined;
        try { active = parseConversationRole(record); }
        catch { active = undefined; }
        const page = await this.roles().runtime(selection.backendId).listVersions(selection, input.cursor ?? "", request.signal);
        return reply({ ...page, activeId: active?.snapshot.id, activeVersion: active?.characterVersion });
      }
      if (input.action === "disconnect") {
        if (typeof input.accountId !== "string" || !/^[0-9]+$/.test(input.accountId) ||
            typeof input.backendId !== "string") return reply({ message: "账号无效" }, 400);
        const backend = backendOrigin(input.backendId);
        for (const active of this.tasks.values()) {
          if (active.selection?.backendId === backend && active.selection.accountId === input.accountId) active.controller.abort();
        }
        await this.roles().disconnect(backend, input.accountId);
        return reply({ status: "disconnected" });
      }
      if (input.action === "install-and-open") {
        if (!this.device || Object.keys(input).length !== 5 ||
            typeof input.accountId !== "string" || !/^[0-9]{1,64}$/.test(input.accountId) ||
            typeof input.requestKey !== "string" || !HASH.test(input.requestKey) ||
            typeof input.editionId !== "string" || !HASH.test(input.editionId)) {
          return reply({ message: "本机角色打开参数无效" }, 400);
        }
      }
      const id = input.requestId;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) return reply({ message: "角色操作标识无效" }, 400);
      return await this.serial(async () => {
        let value = await this.get(id);
        const install = input.action === "install-and-open";
        if (install) {
          const { pairingId, clientId } = await this.device!.installTarget(request.signal);
          const acquisition = { accountId: input.accountId, requestKey: input.requestKey };
          if (value) {
            if (value.intent.installed?.pairingId !== pairingId || value.intent.installed.editionId !== input.editionId ||
                value.referenceClientId !== clientId || value.acquisition?.accountId !== acquisition.accountId ||
                value.acquisition?.requestKey !== acquisition.requestKey) return reply({ message: "同一请求不能更换配对、账号或固定版" }, 409);
          } else {
            const intent = parseIntent({ kind: "new", dedicatedWorkspace: true, installed: { pairingId, editionId: input.editionId } });
            value = { intent, acquisition, referenceClientId: clientId, phase: "received" };
            await this.save(id, value);
          }
        } else if (input.action === "start") {
          if (value?.acquisition) return reply({ message: "请用原安装请求重试" }, 409);
          if (!this.cloudRoles && input.installed === undefined) {
            return reply({ message: "旧云端角色操作已退役，请选择本机已安装版本" }, 410);
          }
          const intent = parseIntent(input);
          if(this.device?.owned && intent.webUpdate) return reply({message:"当前仅支持在原版 DSH 本机侧栏更换固定版本"},409);
          if (value && digest(value.intent) !== digest(intent)) return reply({ message: "同一请求不能改变角色或工作区" }, 409);
          if (!value) { value = { intent, phase: "received" }; await this.save(id, value); }
        }
        if (!value) return reply({ message: "角色操作不存在" }, 404);
        if (!this.cloudRoles && !value.intent.installed) {
          if (input.action === "status" && value.phase === "ready") return reply(this.result(value));
          return reply({ message: "旧云端角色操作已退役，请选择本机已安装版本" }, 410);
        }
        if (input.action === "cancel") {
          if (value.intent.installed && value.phase === "committing") {
            return reply({ message: "选版已开始提交。请查询原操作结果或用同一请求重试。" }, 409);
          }
          if (value.phase !== "ready") {
            this.tasks.get(id)?.controller.abort();
            await this.compensate(id, value).catch(this.warn);
            value.phase = "cancelled";
            await this.save(id, value);
          }
        } else if (input.action === "apply") {
          if (value.intent.kind !== "update" || !["prepared", "committing", "ready"].includes(value.phase)) {
            return reply({ message: "角色版本尚未准备好",
              ...(value.intent.kind === "update" && value.phase === "received" ? { code: "preview_required" } : {}) }, 409);
          }
          if (value.phase === "prepared") { value.phase = "committing"; await this.save(id, value); }
          if (value.phase === "committing") this.launch(id, value);
        } else if (install || input.action === "start" || input.action === "status") {
          const active = this.tasks.get(id);
          if ((value.phase === "received" || value.phase === "committing") &&
              (install || input.action === "start" || !active ||
                value.phase === "committing" && active.done && active.status !== "error")) this.launch(id, value);
        } else return reply({ message: "未知角色操作" }, 400);
        const result=this.result(value,this.tasks.get(id));
        if(this.device?.owned && result.status==="committed") {
          const current=value.sessionId && await this.observe(value.sessionId);
          const expected=value.reusedReference??value.role;
          const observed=value.sessionId && current && this.device.owned.read(value.sessionId,current.header);
          const summary=value.sessionId && current && this.device.owned.summary(value.sessionId,current.header);
          // A,B,A may return to the same edition but is a distinct mutation.
          // Use the exact committed operation (or the journal's verified reused
          // reference), never a later operation's fresh targetRevision.
          if(!summary || !expected || expected.schema!=="starry.installed-role" ||
            !sameReference(observed,expected) || summary.editionId!==expected.editionId ||
            summary.pairingId!==expected.pairingId) {
            return reply({message:"原操作已不是此会话的当前固定版本，未打开会话"},409);
          }
          if (value.acquisition) {
            const member = this.host.workspaceRegistry.list().filter(workspace => workspace.sessionIds.includes(result.sessionId!));
            if (!value.workspaceId || member.length !== 1 || member[0]!.id !== value.workspaceId) {
              return reply({message:"Role operation no longer belongs to its selected workspace"},409);
            }
            return reply({...result, targetRevision:summary.targetRevision, pairingId:expected.pairingId, workspaceId:value.workspaceId});
          }
          return reply({...result,targetRevision:summary.targetRevision});
        }
        return reply(result);
      });
    } catch (error) {
      return reply({ message: error instanceof Error ? error.message : "角色操作失败" }, 409);
    }
  }

  dispose() {
    this.disposed = true;
    for (const state of this.tasks.values()) state.controller.abort();
  }
}
