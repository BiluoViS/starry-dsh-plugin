import type { BindableSession } from "./inject.js";
import { LocalRoleRuntime } from "./local-runtime.js";
import { ApiError, AuthorizationRequired, PluginOAuth, backendOrigin, isBackendUnavailable, type Credentials } from "./oauth.js";
import { ROLE_RECORD, type ConversationRole, type RoleSelection } from "./role.js";
import type { FrozenRoleStep } from "./local-runtime.js";
import { RoleBackgroundCache } from "./background-cache.js";
import type { UnavailableRoleSkill } from "./native-skills.js";

interface StagedSkills {
  unavailable: UnavailableRoleSkill[];
  activate(): Promise<void>;
  dispose(): Promise<void>;
}

export class RolePreviewChanged extends Error {}

/** Role preparation and application; RoleOperations owns durable requests and session allocation. */
export class RoleCommands {
  readonly backgrounds: RoleBackgroundCache;
  private runtimes = new Map<string, LocalRoleRuntime>();
  private disconnected = new Set<string>();

  constructor(
    private readonly dshHome: string,
    private readonly profileId: string,
    private readonly credentials: Credentials,
    private readonly clientId: string,
    private readonly append: (session: BindableSession, type: string, data: unknown,
      guard?: () => void, after?: () => void) => Promise<void>,
    private readonly initializeConversation?: (role: ConversationRole, id: string) => void,
    private readonly stageSkills?: (agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime) => Promise<StagedSkills | undefined>,
  ) {
    this.backgrounds = new RoleBackgroundCache(dshHome, profileId);
  }

  runtime(backendId: string): LocalRoleRuntime {
    const backend = backendOrigin(backendId);
    let runtime = this.runtimes.get(backend);
    if (!runtime) {
      runtime = new LocalRoleRuntime(this.dshHome, new PluginOAuth(this.profileId, backend, this.credentials, this.clientId));
      this.runtimes.set(backend, runtime);
    }
    return runtime;
  }

  credentialUpdated(ref: string): void {
    for (const runtime of this.runtimes.values()) runtime.auth.credentialUpdated(ref);
  }

  async prepare(selection: RoleSelection, operationId: string, signal: AbortSignal,
    progress: (message: string, authorizationUrl?: string) => void): Promise<ConversationRole> {
    const key = selection.backendId + "\0" + selection.accountId;
    this.disconnected.delete(key);
    const runtime = this.runtime(selection.backendId);
    progress("正在核实授权…");
    try { await runtime.auth.operation(selection.accountId, signal); }
    catch (error) {
      if (error instanceof AuthorizationRequired || error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        await runtime.auth.authorize(async url => progress("请在 Starry 中批准 DSH 插件授权", url),
          selection.accountId, signal);
      } else if (!selection.snapshotId || !isBackendUnavailable(error)) throw error;
    }
    progress("正在准备角色、世界书与 Skill…");
    const role = await runtime.prepare(selection, signal);
    signal.throwIfAborted();
    if (this.disconnected.has(key)) throw new Error("账号已退出");
    return { ...role, operationId };
  }

  async disconnect(backendId: string, accountId: string): Promise<void> {
    if (!/^[0-9]+$/.test(accountId)) throw new Error("账号标识无效");
    const backend = backendOrigin(backendId);
    const runtime = this.runtime(backend);
    this.disconnected.add(backend + "\0" + accountId);
    try { await Promise.all([this.backgrounds.clearAccount(backend, accountId), runtime.disconnect(accountId)]); }
    finally { if (this.runtimes.get(backend) === runtime) this.runtimes.delete(backend); }
  }

  async preflightSelection(agent: object, role: ConversationRole, signal: AbortSignal) {
    const runtime = this.runtime(role.identity.backendId);
    const step = await runtime.beginStep(role);
    signal.throwIfAborted();
    const staged = await this.stageSkills?.(agent, step, runtime);
    try {
      signal.throwIfAborted();
      runtime.assertStep(step);
      return staged?.unavailable ?? [];
    }
    finally { await staged?.dispose(); }
  }

  async applySelection(agent: { id: string; session: BindableSession }, role: ConversationRole, signal: AbortSignal,
    guard: () => void, expectedUnavailable?: UnavailableRoleSkill[]) {
    const runtime = this.runtime(role.identity.backendId);
    const step = await runtime.beginStep(role);
    const check = () => {
      signal.throwIfAborted();
      runtime.assertStep(step);
      if (this.disconnected.has(role.identity.backendId + "\0" + role.identity.accountId)) throw new Error("账号已退出");
      guard();
    };
    check();
    const first = !agent.session.snapshotEvents().some(event => event.type === ROLE_RECORD);
    const staged = await this.stageSkills?.(agent, step, runtime);
    try {
      if (expectedUnavailable && JSON.stringify(expectedUnavailable) !== JSON.stringify(staged?.unavailable ?? [])) {
        throw new RolePreviewChanged("可用的 Skill 已变化，请重新准备并确认");
      }
      if (first) { check(); this.initializeConversation?.(role, agent.id); }
      let applied: Promise<void> | undefined;
      await this.append(agent.session, ROLE_RECORD, role, check, () => {
        applied = staged?.activate();
      });
      await applied;
    } finally { await staged?.dispose(); }
  }

  dispose(): void {
    for (const runtime of this.runtimes.values()) runtime.dispose();
    this.runtimes.clear();
  }
}
