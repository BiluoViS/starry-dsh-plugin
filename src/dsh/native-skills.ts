import type { Context } from "@deepseek-ai/cordis";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import { DeviceSkillFiles } from "./device-skill-files.js";
import type { DeviceRoleStep, DeviceRoleRuntime } from "./device-role-runtime.js";
import type { FrozenRoleStep, LocalRoleRuntime } from "./local-runtime.js";
import { hostedSkillPaths, textList, type BoundSkill } from "./skill-package.js";
import type { ConversationRole } from "./role.js";
import { CLI_SKILL_NAMES } from "./cli-runtime.js";

export { CLI_SKILL_NAMES } from "./cli-runtime.js";
export interface ConfiguredSkill {
  name: string;
  description: string;
  source: "role" | "cli";
  path?: string;
  enabled: boolean;
  activation?: string;
  mounted: boolean;
  reason?: string;
}

export type UnavailableRoleSkill = { id: string; name: string; reason: string };

interface Definition {
  name: string;
  description: string;
  content: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  source: string;
  provider: string;
  resourceBase: { kind: "directory"; path: string };
  path: string;
}

interface SkillContext extends Context {
  skills: { registerProvider(create: (control: { signal: AbortSignal; invalidate(): void }) => {
    name: string;
    list(options?: { scope?: object; signal?: AbortSignal }): Promise<unknown[] | { candidates: unknown[]; complete: boolean }>;
    get(candidate: any, options?: { scope?: object; signal?: AbortSignal }): Promise<Definition | undefined>;
  }): () => void };
}

interface SkillMountSource {
  id: string;
  skills: BoundSkill[];
  signal: AbortSignal;
  directory(skill: BoundSkill): string | Promise<string>;
  assertFrozen(): void | Promise<void>;
  assertSelected(): void;
  authorize(): Promise<void>;
  disposeFiles?(): Promise<void>;
}

export type HostImporter = (specifier: string) => Promise<any>;

/** Adapt fixed packages into the host registry; parsing, discovery and calls remain native DSH behavior. */
export class NativeSkills {
  private mounts = new Map<object, { id: string; beforeRender(): Promise<void>; scope: { dispose(): Promise<void> };
    always: Definition[]; definitions: Definition[]; byBinding: Map<string, Definition>; toolState: string; unavailable: UnavailableRoleSkill[] }>();
  private pending = new Map<object, Promise<Definition[]>>();
  private readonly generation = new WeakMap<object, number>();
  private disposed = false;
  private modules: Promise<any[]> | undefined;
  private cliDisposer: (() => void) | undefined;
  private cliParser: any;
  private providerSequence = 0;

  constructor(
    private readonly ctx: SkillContext,
    private readonly importer: HostImporter,
    private readonly toolAvailable: (name: string, agent?: object) => boolean,
    private readonly selectedRole?: (agent: object) => ConversationRole | null,
  ) {}

  private hostModules(): Promise<any[]> {
    return this.modules ??= Promise.all([
      this.importer("@deepseek-ai/dsh-scope"),
      this.importer("@deepseek-ai/dsh-skill-filesystem"),
      this.importer("@deepseek-ai/dsh-skill"),
    ]);
  }

  private assertSelected(agent: object, role: ConversationRole): void {
    if (!this.selectedRole) return;
    const current = this.selectedRole(agent);
    if (!current || current.snapshot.id !== role.snapshot.id ||
      current.snapshot.profileId !== role.snapshot.profileId || current.snapshot.backendId !== role.snapshot.backendId ||
      current.snapshot.accountId !== role.snapshot.accountId
      || JSON.stringify(current.assetLocators) !== JSON.stringify(role.assetLocators)) {
      throw new Error("会话角色已变化，请刷新 Skill 列表");
    }
  }

  private missingTools(skill: BoundSkill, agent: object): string[] {
    const tools = new Set(textList(skill.skill_snapshot.required_tools));
    if (skill.activation === "on_demand") tools.add("skill");
    return [...tools].filter(name => !this.toolAvailable(name, agent));
  }

  private toolState(skills: BoundSkill[], agent: object): string {
    return JSON.stringify(skills.filter(skill => skill.enabled).map(skill => this.missingTools(skill, agent)));
  }

  /** Shared management skills use the independent CLI identity, never the character's name or account. */
  async registerCli(binary: string): Promise<void> {
    const [, { FileSystemSkillProvider }] = await this.hostModules();
    if (this.disposed) return;
    this.cliDisposer?.();
    this.cliDisposer = this.ctx.skills.registerProvider(control => {
      const parser = new FileSystemSkillProvider(this.ctx, control, {
        providerName: "starry-cli", includeDefaultRoots: false,
        customSkillDirs: [dirname(binary)], watch: false,
      });
      this.cliParser = parser;
      return {
        name: "starry-cli",
        list: async (options: { scope?: object; signal?: AbortSignal } = {}) => {
          const observation = await parser.list(options);
          const candidates = Array.isArray(observation) ? observation : observation.candidates;
          // Tool visibility can change without a registry revision; do not cache the winning catalog.
          return { complete: false, candidates: this.toolAvailable("starry_cli", options.scope)
            ? candidates.filter((item: Definition) => CLI_SKILL_NAMES.includes(item.name as any))
              .map((item: Definition) => ({ ...item, source: "starry-cli" }))
            : [] };
        },
        get: async (candidate: any, options: { scope?: object; signal?: AbortSignal } = {}) => {
          if (!this.toolAvailable("starry_cli", options.scope)) throw new Error("当前会话未提供 starry_cli 工具");
          const parsed = await parser.get(candidate, options);
          if (!parsed) return undefined;
          if (!this.toolAvailable("starry_cli", options.scope)) throw new Error("当前会话未提供 starry_cli 工具");
          return { ...parsed, source: "starry-cli", content:
            "DSH 执行规则：本 Skill 的所有 Starry CLI 命令必须通过 starry_cli 工具调用，argv 不含可执行文件名。" +
            "不要通过 shell 调用 starry-cli；CLI 登录与当前角色账号独立，不得从角色名称或角色记录推断 CLI 身份。\n\n" + parsed.content };
        },
      };
    });
  }

  async configuredCli(agent?: object): Promise<ConfiguredSkill[]> {
    const observation = this.cliParser ? await this.cliParser.list({}) : [];
    const candidates: Definition[] = Array.isArray(observation) ? observation : observation.candidates;
    const available = this.toolAvailable("starry_cli", agent);
    return CLI_SKILL_NAMES.map(name => {
      const candidate = candidates.find(item => item.name === name);
      return { name, description: candidate?.description ?? "Starry CLI 管理技能", source: "cli",
        path: candidate?.path, enabled: true, mounted: Boolean(candidate && available),
        ...(!candidate ? { reason: "CLI Skill 文件尚未就绪" }
          : !available ? { reason: "当前会话未提供 starry_cli 工具" } : {}) };
    });
  }

  async configuredRole(role: ConversationRole, runtime: LocalRoleRuntime, agent?: object): Promise<ConfiguredSkill[]> {
    const graph = await runtime.configuredGraph(role);
    const [, { FileSystemSkillProvider }] = await this.hostModules();
    const lifecycle = new AbortController();
    const parser = new FileSystemSkillProvider(this.ctx, {
      signal: lifecycle.signal, invalidate: () => undefined,
    }, { providerName: "starry", includeDefaultRoots: false, watch: false });
    try {
      const rows: ConfiguredSkill[] = [];
      for (const skill of graph.skills ?? []) {
        const row: ConfiguredSkill = { name: String(skill.skill_snapshot.display_name ?? skill.skill_id),
          description: skill.purpose, source: "role", enabled: skill.enabled,
          activation: skill.activation, mounted: false };
        if (!skill.enabled) { rows.push({ ...row, reason: "绑定已停用" }); continue; }
        const mount = agent && this.mounts.get(agent);
        const state = mount && mount.id === role.snapshot.id ? mount.unavailable.find(item => item.id === skill.id) : undefined;
        if (state) { rows.push({ ...row, enabled: false, reason: state.reason }); continue; }
        const directory = runtime.configuredSkillDirectory(role, skill.id);
        const path = join(directory, "SKILL.md");
        const parsed = await parser.get({ source: "bundled", locator: { path, directory } }, {});
        if (!parsed) { rows.push({ ...row, reason: "SKILL.md 无法解析，请重新准备角色" }); continue; }
        const canonicalPath = parsed.path;
        const missing = agent ? this.missingTools(skill, agent) : [];
        const mounted = Boolean(mount && mount.id === role.snapshot.id
          && mount.definitions.some(item => item.path === canonicalPath) && !missing.length);
        rows.push({ ...row, enabled: skill.required || !missing.length, name: parsed.name, description: parsed.description, path: canonicalPath, mounted,
          ...missing.length ? { reason: `缺少工具：${missing.join("、")}` }
            : !mounted ? { reason: "已配置；会话运行时核验权限并挂载" } : {} });
      }
      return rows;
    } finally {
      lifecycle.abort();
      await parser.dispose();
    }
  }

  configuredDevice(step: DeviceRoleStep, agent?: object): ConfiguredSkill[] {
    const active = agent && this.mounts.get(agent);
    const mount = active && active.id === `device:${step.role.pairingId}:${step.role.editionId}` ? active : undefined;
    return step.graph.skills.map(skill => {
      const missing = agent && skill.enabled ? this.missingTools(skill, agent) : [];
      const definition = skill.enabled && !missing.length ? mount?.byBinding.get(skill.id) : undefined;
      const unavailable = mount?.unavailable.find(item => item.id === skill.id);
      return { name: definition?.name ?? String(skill.skill_snapshot.display_name ?? skill.skill_id),
        description: definition?.description ?? skill.purpose, source: "role", activation: skill.activation,
        enabled: skill.enabled, mounted: Boolean(definition), ...(definition ? { path: definition.path } : {
          reason: !skill.enabled ? "绑定已停用" : unavailable?.reason ?? (missing.length ? `缺少工具：${missing.join("、")}` : "尚未挂载"),
        }) };
    });
  }

  async mount(agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime): Promise<Definition[]> {
    runtime.assertStep(step);
    const previous = this.mounts.get(agent);
    if (previous?.id === step.role.snapshot.id && previous.toolState === this.toolState(step.graph.skills, agent)) return previous.always;
    const pending = this.pending.get(agent);
    if (pending) {
      await pending;
      return this.mount(agent, step, runtime);
    }
    const task = this.mountOnce(agent, step, runtime);
    this.pending.set(agent, task);
    try { return await task; }
    catch (error) {
      if (previous?.id === step.role.snapshot.id) await this.remove(agent);
      throw error;
    }
    finally { if (this.pending.get(agent) === task) this.pending.delete(agent); }
  }

  private async mountOnce(agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime): Promise<Definition[]> {
    const staged = await this.stage(agent, step, runtime);
    await staged.activate();
    return staged.always;
  }

  /** Mount only verified bytes from this agent's selected fixed device edition. */
  async mountDevice(agent: object, step: DeviceRoleStep, runtime: DeviceRoleRuntime,
    assertSelected: () => void): Promise<Definition[]> {
    const generation = this.generation.get(agent) ?? 0;
    const assertCurrent = () => {
      step.signal.throwIfAborted();
      if (this.disposed || (this.generation.get(agent) ?? 0) !== generation) throw new Error("Skill 挂载已经取消");
      assertSelected();
    };
    const check = async () => { await runtime.assertStep(step); assertCurrent(); };
    const previous = this.pending.get(agent);
    const mount = async () => {
      if (previous) await previous.catch(() => undefined);
      await check();
      const files = new DeviceSkillFiles();
      const staged = await this.stageSource(agent, {
        id: `device:${step.role.pairingId}:${step.role.editionId}`, skills: step.graph.skills,
        signal: step.signal, directory: skill => files.directory(skill), disposeFiles: () => files.dispose(),
        assertFrozen: check, assertSelected: assertCurrent,
        authorize: async () => { await runtime.beginStep(step.role, step.signal); await check(); },
      });
      try { await check(); await staged.activate(); return staged.always; }
      finally { await staged.dispose(); }
    };
    const task = mount();
    this.pending.set(agent, task);
    try { return await task; }
    finally { if (this.pending.get(agent) === task) this.pending.delete(agent); }
  }

  /** Parse and register the next catalog while the old selection still owns invocation. */
  async stage(agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime): Promise<{
    always: Definition[];
    unavailable: UnavailableRoleSkill[];
    activate(): Promise<void>;
    dispose(): Promise<void>;
  }> {
    return this.stageSource(agent, {
      id: step.role.snapshot.id, skills: step.graph.skills, signal: step.authorization.signal,
      directory: skill => runtime.skillDirectory(step, skill.id), assertFrozen: () => runtime.assertStep(step),
      assertSelected: () => this.assertSelected(agent, step.role), authorize: async () => { await runtime.beginStep(step.role); },
    });
  }

  private async stageSource(agent: object, source: SkillMountSource) {
    await source.assertFrozen();
    const bindings = (source.skills ?? []).filter(skill => skill.enabled);
    const reportCleanup = (error: unknown) => this.ctx.logger.warn(`starry: Skill scope cleanup: ${String(error)}`);
    if (!bindings.length) return { always: [], unavailable: [], activate: () => this.remove(agent).catch(reportCleanup), dispose: async () => {} };
    const toolState = this.toolState(bindings, agent);
    const [{ createScope }, { FileSystemSkillProvider }] = await this.hostModules();
    if (this.disposed) throw new Error("DSH Skill 服务已停用");
    // DSH keys providers by owner and name. A candidate must coexist with the
    // old scope until the session record has selected it.
    const provider = `starry-role-${++this.providerSequence}`;
    const scope = createScope(this.ctx, agent);
    try {
      const scoped = scope.ctx as SkillContext;
      if (source.disposeFiles) scoped.effect(() => () => source.disposeFiles!());
      const lifecycle = new AbortController();
      scoped.effect(() => () => lifecycle.abort());
      const parser = new FileSystemSkillProvider(scoped, {
        signal: lifecycle.signal, invalidate: () => undefined,
      }, { providerName: provider, includeDefaultRoots: false, watch: false });
      scoped.effect(() => () => parser.dispose());
      const definitions = new Map<string, { skill: BoundSkill; definition: Definition }>();
      const unavailable: UnavailableRoleSkill[] = [];
      for (const skill of bindings) {
        if ((skill.skill_snapshot.hosted_eager_paths !== undefined || skill.load_mode === "conditional_only") &&
            hostedSkillPaths(skill).length === 0) continue;
        const name = String(skill.skill_snapshot.display_name ?? skill.skill_id);
        const skip = (reason: string) => {
          if (skill.required) throw new Error(`必要 Skill「${name}」${reason}`);
          unavailable.push({ id: skill.id, name, reason });
        };
        if (source.disposeFiles) {
           const missing = this.missingTools(skill, agent);
           if (missing.length) { skip(`需要当前会话未提供的工具：${missing.join("、")}`); continue; }
         }
         const directory = await source.directory(skill);
        const candidate = { source: "bundled", locator: { path: join(directory, "SKILL.md"), directory } };
        const parsed = await parser.get(candidate, { signal: source.signal });
        if (!parsed) { skip("的 SKILL.md 无法由 DSH 解析"); continue; }
        const missing = this.missingTools(skill, agent);
        if (missing.length) { skip(`需要当前会话未提供的工具：${missing.join("、")}`); continue; }
        if (definitions.has(parsed.name)) throw new Error(`角色绑定了同名 Skill「${parsed.name}」，请保留唯一调用名称`);
        if (skill.activation === "always" && !parsed.invocation.modelInvocable) {
          skip("禁止模型调用，不能设为始终触发"); continue;
        }
        if (skill.activation === "manual" && !parsed.invocation.userInvocable) {
          skip("禁止手动调用"); continue;
        }
        const eager: string[] = [];
        for (const path of hostedSkillPaths(skill)) {
          if (path === "SKILL.md") continue;
          eager.push(`\n\n<skill_resource path="${path}">\n${new TextDecoder("utf-8", { fatal: true }).decode(
            await readFile(join(directory, path)))}\n</skill_resource>`);
        }
        const definition: Definition = { ...parsed, provider, source: "starry",
          invocation: { modelInvocable: skill.activation !== "manual" && parsed.invocation.modelInvocable,
            userInvocable: parsed.invocation.userInvocable },
          content: parsed.content + eager.join("") };
        definitions.set(parsed.name, { skill, definition });
      }
      const candidates = [...definitions.values()].map(({ definition }) => ({
        ...definition, content: undefined, rank: 0, locator: definition.name,
      }));
      const active = () => this.mounts.get(agent)?.scope === scope;
      scoped.skills.registerProvider(() => ({
        name: provider,
        list: async () => {
          if (!active()) return { candidates: [], complete: false };
          source.assertSelected();
          await source.authorize();
          if (!active()) return { candidates: [], complete: false };
          source.assertSelected();
          return { candidates: candidates.filter(candidate => {
            const binding = definitions.get(candidate.locator)!.skill;
            return this.missingTools(binding, agent).length === 0;
          }), complete: false };
        },
        get: async candidate => {
          if (!active()) return undefined;
          source.assertSelected();
          await source.authorize();
          if (!active()) return undefined;
          source.assertSelected();
          const item = definitions.get(candidate.locator);
          if (!item) return undefined;
          const missing = this.missingTools(item.skill, agent);
          if (missing.length) throw new Error(`Skill 工具授权已变化：${missing.join("、")}`);
          return item.definition;
        },
      }));
      await source.assertFrozen();
      if (toolState !== this.toolState(bindings, agent)) throw new Error("Skill 工具权限在准备期间已变化，请重试");
      if (this.disposed) throw new Error("DSH Skill 服务已停用");
      const always = [...definitions.values()].filter(item => item.skill.activation === "always")
        .map(item => item.definition);
      let activated = false;
      return { always, unavailable, dispose: async () => { if (!activated) await scope.dispose(); }, activate: async () => {
        const previous = this.mounts.get(agent);
        source.signal.throwIfAborted();
        this.mounts.set(agent, { id: source.id, beforeRender: async () => {
          if (source.disposeFiles) {
            await source.authorize();
            if (toolState !== this.toolState(bindings, agent)) throw new Error("Skill 工具权限已变化，请重试");
          }
          source.assertSelected();
        }, scope, always, toolState, unavailable,
          definitions: [...definitions.values()].map(item => item.definition),
           byBinding: new Map([...definitions.values()].map(item => [item.skill.id, item.definition])) });
        activated = true;
        const abort = () => {
          if (!active()) return;
          void this.remove(agent).catch(reportCleanup);
        };
        source.signal.addEventListener("abort", abort, { once: true });
        scoped.effect(() => () => source.signal.removeEventListener("abort", abort));
        await previous?.scope.dispose().catch(reportCleanup);
      } };
    } catch (error) {
      await scope.dispose();
      throw error;
    }
  }

  async renderAlways(agent: object): Promise<{ name: string; text: string }[]> {
    const mount = this.mounts.get(agent);
    if (!mount?.always.length) return [];
    const [, , { renderSkillContent }] = await this.modules!;
    await mount.beforeRender();
    if (this.mounts.get(agent) !== mount) throw new Error("会话角色已变化，请重试");
    return mount.always.map(skill => ({ name: skill.name, text: renderSkillContent(skill) }));
  }

  async remove(agent: object): Promise<void> {
    this.generation.set(agent, (this.generation.get(agent) ?? 0) + 1);
    const mount = this.mounts.get(agent);
    if (!mount) return;
    this.mounts.delete(agent);
    await mount.scope.dispose();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cliDisposer?.();
    this.cliDisposer = undefined;
    this.cliParser = undefined;
    await Promise.allSettled(this.pending.values());
    for (const agent of [...this.mounts.keys()]) await this.remove(agent);
  }
}
