import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, realpath, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BindableSession } from "./inject.js";
import { ApiError, AuthorizationRequired, backendOrigin } from "./oauth.js";
import { CatalogReader } from "./catalog-reader.js";
import { readRoleImage } from "./role-background.js";
import { lastRoleRecord, parseConversationRole, parseRoleSelection, recoveryRoleIdentity, roleIntent, ROLE_RECORD,
  type ConversationRole, type RoleSelection } from "./role.js";
import { RolePreviewChanged, type RoleCommands } from "./role-commands.js";
import type { UnavailableRoleSkill } from "./native-skills.js";
import type { SnapshotGraph } from "./role-snapshot-reader.js";
import { dedicatedRoleWorkspace, type RoleWorkspaceRegistry } from "./role-workspace.js";

export const ROLE_OPERATIONS_ROUTE = "/api/starry.role-operations";
export const ROLE_SOURCE_ROUTE = "/api/starry.role-source";
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const REQUEST_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;
const HASH = /^[a-f0-9]{64}$/;
type Agent = { id: string; status: string; session: BindableSession };
type Workspace = { id: string; path: string; sessionIds: readonly string[]; attachSession(id: string): Promise<unknown> };
type Event = ReturnType<BindableSession["snapshotEvents"]>[number];
interface Observation {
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
      header: { cwd?: string };
      [Symbol.dispose](): void;
    }>;
  };
}

type Intent = {
  kind: "new" | "update";
  role?: RoleSelection;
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
  phase: Phase;
  selection?: RoleSelection;
  base?: string;
  role?: ConversationRole;
  preview?: RoleUpdatePreview;
  sessionId?: string;
  workspaceId?: string;
  parked?: boolean;
}
interface Active {
  controller: AbortController;
  selection?: RoleSelection;
  status: "preparing" | "authorizing" | "error";
  code?: "preview_required";
  message: string;
  authorizationUrl?: string;
  done: boolean;
}

function parseIntent(input: Record<string, unknown>): Intent {
  const kind = input.kind;
  if (kind !== "new" && kind !== "update") throw new Error("角色操作无效");
  const { sourceId, workspaceId, snapshotId, dedicatedWorkspace, recoveryOnly } = input;
  const valid = (value: unknown, pattern: RegExp): value is string => typeof value === "string" && pattern.test(value);
  if (sourceId !== undefined && !valid(sourceId, ID) || workspaceId !== undefined && !valid(workspaceId, ID) ||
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

const viewed = (events: readonly Event[]) => ({ snapshotEvents: () => events });
const noTurns = (events: readonly Event[]) => !events.some(event =>
  event.type === "user/message" || event.type === "assistant/message" || event.type === "turn/start" ||
  event.type === "request/header" || event.type === "agent/inbox/spliced");
const recordByOperation = (events: readonly Event[], id: string) => events.some(event => event.type === ROLE_RECORD &&
  (event.data as { operationId?: unknown } | undefined)?.operationId === id);
const sameSnapshot = (record: unknown, role: ConversationRole) => {
  try {
    const current = parseConversationRole(record);
    return current.snapshot.id === role.snapshot.id && current.snapshot.profileId === role.snapshot.profileId &&
      digest(current.identity) === digest(role.identity);
  } catch { return false; }
};
const absent = (error: unknown) => (error as { code?: unknown } | undefined)?.code === "ENOENT";

/** Owns session allocation and durable intent, independently of windows and renderer storage. */
export class RoleOperations {
  private readonly directory: string;
  private tasks = new Map<string, Active>();
  private tail: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(home: string, profile: string, private readonly host: RoleOperationHost,
    private readonly roles: () => RoleCommands, private readonly warn: (error: unknown) => void,
    private readonly resolveDocuments?: () => Promise<string>,
    private readonly localConfig?: (role: ConversationRole, sessionId: string) => string[]) {
    this.directory = join(home, "starry", digest(profile), "role-operations");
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
      if (!["received", "prepared", "committing", "ready", "cancelled"].includes(value.phase) ||
          value.sessionId !== undefined && !ID.test(value.sessionId) ||
          value.workspaceId !== undefined && !ID.test(value.workspaceId) ||
          value.base !== undefined && !HASH.test(value.base)) throw new Error("角色操作记录损坏");
      if (value.selection) value.selection = parseRoleSelection(value.selection);
      if (value.role) {
        value.role = parseConversationRole(value.role);
        if (value.role.operationId !== id) throw new Error("角色操作记录不匹配");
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
      try { return { ...(view.header.cwd === undefined ? {} : { cwd: view.header.cwd }), events: view.events }; }
      finally { view[Symbol.dispose](); }
    } catch (error) {
      if ((error as { code?: unknown }).code === "SESSION_QUERY_SESSION_NOT_FOUND") return null;
      throw error;
    }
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

  private async workspace(value: Journal, role: ConversationRole, signal: AbortSignal): Promise<Workspace> {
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

  private async reuse(workspace: Workspace, role: ConversationRole): Promise<string | undefined> {
    for (const id of [...workspace.sessionIds].reverse()) {
      if (this.host.workspaceRegistry.archivedSessionIds.includes(id) ||
          this.host.agents.get(id)?.status === "running") continue;
      let view: Observation | null;
      try { view = await this.observe(id); } catch { continue; }
      if (!view?.cwd || !noTurns(view.events) || !sameSnapshot(lastRoleRecord(viewed(view.events)), role)) continue;
      if (await realpath(view.cwd).catch(() => null) === await realpath(workspace.path) &&
          this.host.agents.get(id)?.status !== "running") return id;
    }
    return undefined;
  }

  private async commit(id: string, value: Journal, state: Active) {
    const role = value.role!, signal = state.controller.signal;
    const update = value.intent.kind === "update";
    signal.throwIfAborted();
    if (!update) {
      const workspace = await this.workspace(value, role, signal);
      if (!value.sessionId) {
        const draft = await this.reuse(workspace, role);
        signal.throwIfAborted();
        if (draft) { await this.save(id, { ...value, phase: "ready", sessionId: draft, workspaceId: workspace.id }); return; }
        value.sessionId = randomUUID();
        value.workspaceId = workspace.id;
        await this.save(id, value);
      }
      let view = await this.observe(value.sessionId);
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
        if (!noTurns(view.events) || lastRoleRecord(viewed(view.events))) throw new Error("预留会话已被使用，未改变它的工作区");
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
    if (!recordByOperation(agent.session.snapshotEvents(), id)) {
      const guard = () => {
        signal.throwIfAborted();
        const events = agent.session.snapshotEvents();
        if (agent.status !== "idle") throw new Error("请待当前回合结束后再应用角色");
        const record = lastRoleRecord(agent.session);
        if (value.intent.recoveryOnly && this.host.workspaceRegistry.archivedSessionIds.includes(sessionId)) {
          throw new Error("此会话已归档，未应用角色版本");
        }
        if (update ? digest(record) !== value.base : record !== undefined || !noTurns(events)) {
          throw new Error("会话在准备期间已改变，请重新检查角色版本");
        }
      };
      guard();
      if (!update) await this.host.sessionController.rename({ sessionId, title: role.titleAtSelection });
      await this.roles().applySelection(agent, role, signal, guard, value.preview?.unavailable);
    }
    if (!await this.host.sessions.flush(agent.session)) throw new Error("宿主未确认会话持久化");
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
        lastRoleRecord(viewed(view.events)) && !recordByOperation(view.events, id) ||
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
    if (value.intent.kind !== "new" || !value.sessionId || !value.workspaceId) return;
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
          if (journal?.phase === "committing") this.launch(id, journal);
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
        if (value.phase === "received") {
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
    if (value.phase === "prepared") return { status: "prepared", snapshotId: value.role?.snapshot.id,
      characterVersion: value.role?.characterVersion, ...value.preview };
    return { status: state?.status ?? "preparing", message: state?.message ?? "正在准备角色…",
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
      const id = input.requestId;
      if (typeof id !== "string" || !REQUEST_ID.test(id)) return reply({ message: "角色操作标识无效" }, 400);
      if (input.action === "cancel") this.tasks.get(id)?.controller.abort();
      return await this.serial(async () => {
        let value = await this.get(id);
        if (input.action === "start") {
          const intent = parseIntent(input);
          if (value && digest(value.intent) !== digest(intent)) return reply({ message: "同一请求不能改变角色或工作区" }, 409);
          if (!value) { value = { intent, phase: "received" }; await this.save(id, value); }
        }
        if (!value) return reply({ message: "角色操作不存在" }, 404);
        if (input.action === "cancel") {
          if (value.phase !== "ready") {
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
        } else if (input.action === "start" || input.action === "status") {
          const active = this.tasks.get(id);
          if ((value.phase === "received" || value.phase === "committing") &&
              (input.action === "start" || !active ||
                value.phase === "committing" && active.done && active.status !== "error")) this.launch(id, value);
        } else return reply({ message: "未知角色操作" }, 400);
        return reply(this.result(value, this.tasks.get(id)));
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
