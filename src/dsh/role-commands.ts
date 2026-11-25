import type { BindableSession } from "./inject.js";
import { LocalRoleRuntime } from "./local-runtime.js";
import { ApiError, AuthorizationRequired, PluginOAuth, backendOrigin, type Credentials } from "./oauth.js";
import { parseConversationRole, parseRoleSelection, ROLE_RECORD, type ConversationRole,
  type PreparedConversationRole, type RoleSelection } from "./role.js";
import type { FrozenRoleStep } from "./local-runtime.js";
import { RoleBackgroundCache } from "./background-cache.js";

interface RequestState {
  agentId: string;
  fingerprint: string;
  selection: RoleSelection;
  status: "preparing" | "authorizing" | "ready" | "error";
  message: string;
  authorizationUrl?: string;
  role?: PreparedConversationRole;
  task?: Promise<void>;
  commit?: Promise<void>;
  controller: AbortController;
  cancelled?: boolean;
}

export interface RoleCommandInput {
  rawInput: string;
  agent: { id: string; session: BindableSession };
  signal?: AbortSignal;
}

const ROLE_COMMAND_GUIDANCE = "这是 Starry 网页自动使用的角色接入命令，不接受聊天文本。请打开左侧 Starry，从角色详情开始对话；普通聊天直接输入消息即可。";

/** An explicit preparation may replace an invalid record; only a validated
 * matching request can short-circuit as already committed. */
function isCommittedRequest(session: BindableSession, requestId: string): boolean {
  const record = [...session.snapshotEvents()].reverse().find(event => event.type === ROLE_RECORD);
  const data = record?.data as { version?: number; requestId?: string } | undefined;
  if (data?.version !== 2 || data.requestId !== requestId) return false;
  return parseConversationRole(data).requestId === requestId;
}

/** The receiving session owns each intent. Browser reloads poll it rather than creating another session. */
export class RoleCommands {
  readonly backgrounds: RoleBackgroundCache;
  private runtimes = new Map<string, LocalRoleRuntime>();
  private requests = new Map<string, RequestState>();
  private disconnected = new Set<string>();

  constructor(
    private readonly dshHome: string,
    private readonly profileId: string,
    private readonly credentials: Credentials,
    private readonly clientId: string,
    private readonly append: (session: BindableSession, type: string, data: unknown) => Promise<void>,
    private readonly prepareSkills?: (agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime) => Promise<void>,
    private readonly initializeConversation?: (role: ConversationRole, id: string) => void,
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

  async handle({ rawInput, agent, signal }: RoleCommandInput): Promise<{ kind: "success" | "error"; text: string }> {
    try {
      let input;
      try { input = JSON.parse(rawInput); }
      catch (error) {
        if (error instanceof SyntaxError) return { kind: "error", text: ROLE_COMMAND_GUIDANCE };
        throw error;
      }
      if (typeof input !== "object" || input === null || Array.isArray(input)) {
        return { kind: "error", text: ROLE_COMMAND_GUIDANCE };
      }
      if (input.version !== 2 || typeof input.requestId !== "string" ||
          !/^[a-zA-Z0-9-]{1,128}$/.test(input.requestId)) throw new Error("请更新 Starry 网页并重新准备角色");
      const key = agent.id + "\0" + input.requestId;
      if (input.action === "disconnect") {
        if (typeof input.accountId !== "string" || !/^[0-9]+$/.test(input.accountId)) throw new Error("账号标识无效");
        const backend = backendOrigin(input.backendId);
        const runtime = this.runtime(backend);
        // A display message can only remove local access; it never authorizes a different account.
        this.disconnected.add(backend + "\0" + input.accountId);
        for (const state of this.requests.values()) {
          if (state.selection.backendId === backend && state.selection.accountId === input.accountId) {
            state.status = "error";
            state.message = "Starry 已退出或切换账号，请重新准备";
            state.controller.abort();
          }
        }
        try {
          await Promise.all([
            this.backgrounds.clearAccount(backend, input.accountId),
            runtime.disconnect(input.accountId),
          ]);
        }
        finally { if (this.runtimes.get(backend) === runtime) this.runtimes.delete(backend); }
        return { kind: "success", text: JSON.stringify({ status: "disconnected" }) };
      }
      let state = this.requests.get(key);
      if (input.action === "submit") {
        const selection = parseRoleSelection(input.role);
        const fingerprint = JSON.stringify(selection);
        if (state && state.fingerprint !== fingerprint) throw new Error("同一请求不能切换角色");
        if (isCommittedRequest(agent.session, input.requestId)) {
          return { kind: "success", text: JSON.stringify({ status: "committed" }) };
        }
        if (!state || state.status === "error" && !state.cancelled) {
          if (this.requests.size >= 64) {
            const victim = [...this.requests].find(([, value]) => value.status === "ready" || value.status === "error");
            if (!victim) throw new Error("角色准备任务过多，请稍后重试");
            this.requests.delete(victim[0]);
          }
          this.disconnected.delete(selection.backendId + "\0" + selection.accountId);
          const runtime = this.runtime(selection.backendId);
          state = { agentId: agent.id, fingerprint, selection, status: "preparing", message: "正在核实授权…",
            controller: new AbortController() };
          this.requests.set(key, state);
          const current = state;
          // A Remote request may detach while OAuth is open. The task belongs to the plugin and is bounded by OAuth/runtime timeouts.
          current.task = (async () => {
            try {
              try { await runtime.auth.operation(selection.accountId, current.controller.signal); }
              catch (error) {
                if (!(error instanceof AuthorizationRequired) &&
                    !(error instanceof ApiError && (error.status === 401 || error.status === 403))) throw error;
                current.status = "authorizing";
                current.message = "请在 Starry 中批准 DSH 插件授权";
                await runtime.auth.authorize(async url => { current.authorizationUrl = url; }, selection.accountId, current.controller.signal);
              }
              current.authorizationUrl = undefined;
              current.status = "preparing";
              current.message = "正在准备角色、世界书与 Skill…";
              const role = await runtime.prepare(selection, current.controller.signal);
              current.controller.signal.throwIfAborted();
              if (this.disconnected.has(selection.backendId + "\0" + selection.accountId)) throw new Error("账号已退出");
              current.role = { ...role, requestId: input.requestId };
              current.status = "ready";
              current.message = "角色已准备好";
            } catch (error) {
              current.status = "error";
              current.authorizationUrl = undefined;
              current.message = current.cancelled ? "角色准备已取消"
                : error instanceof Error && error.name === "TimeoutError"
                  ? `${current.message.includes("核实授权") ? "Starry 授权核验" : "角色资源准备"}超时，请重试以继续原会话`
                  : error instanceof Error ? error.message : "角色准备失败";
            }
          })();
        }
      }
      if (!state || state.agentId !== agent.id) throw new Error("准备请求不存在，请重新提交");
      if (input.action === "cancel") {
        state.status = "error";
        state.message = "角色准备已取消";
        state.cancelled = true;
        state.authorizationUrl = undefined;
        state.controller.abort();
        return { kind: "success", text: JSON.stringify({ status: "cancelled" }) };
      }
      if (input.action === "commit") {
        if (state.status !== "ready" || !state.role) throw new Error(state.message);
        if (this.disconnected.has(state.selection.backendId + "\0" + state.selection.accountId)) throw new Error("账号已退出");
        const committed = state;
        if (!committed.commit) committed.commit = (async () => {
        signal?.throwIfAborted();
        committed.controller.signal.throwIfAborted();
        const role = committed.role!;
        const runtime = this.runtime(role.snapshot.backendId);
        const step = await runtime.beginStep(role, true);
        await this.prepareSkills?.(agent, step, runtime);
        runtime.auth.assertCurrent(step.authorization.generation);
        signal?.throwIfAborted();
        committed.controller.signal.throwIfAborted();
        if (!isCommittedRequest(agent.session, input.requestId)) {
          if (!agent.session.snapshotEvents().some(event => event.type === ROLE_RECORD)) {
            this.initializeConversation?.(role, agent.id);
          }
          await this.append(agent.session, ROLE_RECORD, role);
        }
        })();
        try { await committed.commit; }
        catch (error) { committed.commit = undefined; throw error; }
        return { kind: "success", text: JSON.stringify({ status: "committed" }) };
      }
      if (input.action !== "submit" && input.action !== "status") throw new Error("未知角色操作");
      return { kind: "success", text: JSON.stringify({
        status: state.status, message: state.message,
        ...(state.authorizationUrl === undefined ? {} : { authorizationUrl: state.authorizationUrl }),
      }) };
    } catch (error) {
      return { kind: "error", text: error instanceof Error ? error.message : "角色操作失败" };
    }
  }

  dispose(): void {
    for (const state of this.requests.values()) state.controller.abort();
    for (const runtime of this.runtimes.values()) runtime.dispose();
    this.runtimes.clear();
  }
}
