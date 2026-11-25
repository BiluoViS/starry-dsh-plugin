import type { Context } from "@deepseek-ai/cordis";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import type { FrozenRoleStep, LocalRoleRuntime } from "./local-runtime.js";
import { textList, type BoundSkill } from "./skill-package.js";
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

export type HostImporter = (specifier: string) => Promise<any>;

/** Adapt fixed packages into the host registry; parsing, discovery and calls remain native DSH behavior. */
export class NativeSkills {
  private mounts = new Map<object, { id: string; role: ConversationRole; scope: { dispose(): Promise<void> }; always: Definition[]; definitions: Definition[] }>();
  private pending = new Map<object, Promise<Definition[]>>();
  private disposed = false;
  private modules: Promise<any[]> | undefined;
  private cliDisposer: (() => void) | undefined;
  private cliParser: any;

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
    if (!current || JSON.stringify(current.snapshot) !== JSON.stringify(role.snapshot)
      || JSON.stringify(current.assetLocators) !== JSON.stringify(role.assetLocators)) {
      throw new Error("会话角色已变化，请刷新 Skill 列表");
    }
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
        const directory = runtime.configuredSkillDirectory(role, skill.id);
        const path = join(directory, "SKILL.md");
        const parsed = await parser.get({ source: "bundled", locator: { path, directory } }, {});
        if (!parsed) { rows.push({ ...row, reason: "SKILL.md 无法解析，请重新准备角色" }); continue; }
        const canonicalPath = parsed.path;
        const missing = agent ? textList(skill.skill_snapshot.required_tools)
          .filter(name => !this.toolAvailable(name, agent)) : [];
        if (agent && skill.activation === "on_demand" && !this.toolAvailable("skill", agent)) missing.push("skill");
        const mount = agent && this.mounts.get(agent);
        const mounted = Boolean(mount && mount.id === role.snapshot.id
          && mount.definitions.some(item => item.path === canonicalPath) && !missing.length);
        rows.push({ ...row, name: parsed.name, description: parsed.description, path: canonicalPath, mounted,
          ...missing.length ? { reason: `缺少工具：${missing.join("、")}` }
            : !mounted ? { reason: "已配置；会话运行时核验权限并挂载" } : {} });
      }
      return rows;
    } finally {
      lifecycle.abort();
      await parser.dispose();
    }
  }

  async mount(agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime): Promise<Definition[]> {
    runtime.assertStep(step);
    const previous = this.mounts.get(agent);
    if (previous?.id === step.role.snapshot.id) {
      for (const skill of step.graph.skills ?? []) {
        if (!skill.enabled) continue;
        const missing = textList(skill.skill_snapshot.required_tools).filter(name => !this.toolAvailable(name, agent));
        if (missing.length) {
          await this.remove(agent);
          throw new Error(`Skill 工具授权已变化：${missing.join("、")}`);
        }
      }
      return previous.always;
    }
    const pending = this.pending.get(agent);
    if (pending) {
      await pending;
      return this.mount(agent, step, runtime);
    }
    const task = this.mountOnce(agent, step, runtime);
    this.pending.set(agent, task);
    try { return await task; }
    finally { if (this.pending.get(agent) === task) this.pending.delete(agent); }
  }

  private async mountOnce(agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime): Promise<Definition[]> {
    await this.remove(agent);
    const bindings = (step.graph.skills ?? []).filter(skill => skill.enabled);
    if (!bindings.length) return [];
    const [{ createScope }, { FileSystemSkillProvider }] = await this.hostModules();
    if (this.disposed) throw new Error("DSH Skill 服务已停用");
    const scope = createScope(this.ctx, agent);
    try {
      const scoped = scope.ctx as SkillContext;
      const lifecycle = new AbortController();
      scoped.effect(() => () => lifecycle.abort());
      const parser = new FileSystemSkillProvider(scoped, {
        signal: lifecycle.signal, invalidate: () => undefined,
      }, { providerName: "starry", includeDefaultRoots: false, watch: false });
      const definitions = new Map<string, { skill: BoundSkill; definition: Definition }>();
      for (const skill of bindings) {
        const directory = runtime.skillDirectory(step, skill.id);
        const candidate = { source: "bundled", locator: { path: join(directory, "SKILL.md"), directory } };
        const parsed = await parser.get(candidate, { signal: step.authorization.signal });
        if (!parsed) throw new Error(`Skill「${skill.skill_snapshot.display_name ?? skill.skill_id}」的 SKILL.md 无法由 DSH 解析，请检查 name、description 和 YAML`);
        const missing = textList(skill.skill_snapshot.required_tools).filter(name => !this.toolAvailable(name, agent));
        if (skill.activation === "on_demand" && !this.toolAvailable("skill", agent)) missing.push("skill");
        if (missing.length) throw new Error(`Skill「${parsed.name}」需要当前会话未提供的工具：${missing.join("、")}。请启用对应工具或调整绑定`);
        if (definitions.has(parsed.name)) throw new Error(`角色绑定了同名 Skill「${parsed.name}」，请保留唯一调用名称`);
        if (skill.activation === "always" && !parsed.invocation.modelInvocable) {
          throw new Error(`Skill「${parsed.name}」禁止模型调用，不能设为始终触发`);
        }
        if (skill.activation === "manual" && !parsed.invocation.userInvocable) {
          throw new Error(`Skill「${parsed.name}」禁止手动调用，请调整触发方式`);
        }
        const eager: string[] = [];
        for (const path of textList(skill.skill_snapshot.eager_paths)) {
          if (path === "SKILL.md") continue;
          eager.push(`\n\n<skill_resource path="${path}">\n${new TextDecoder("utf-8", { fatal: true }).decode(
            await readFile(join(directory, path)))}\n</skill_resource>`);
        }
        const definition: Definition = { ...parsed, provider: "starry", source: "starry",
          invocation: { modelInvocable: skill.activation !== "manual" && parsed.invocation.modelInvocable,
            userInvocable: parsed.invocation.userInvocable },
          content: parsed.content + eager.join("") };
        definitions.set(parsed.name, { skill, definition });
      }
      const candidates = [...definitions.values()].map(({ definition }) => ({
        ...definition, content: undefined, rank: 0, locator: definition.name,
      }));
      scoped.skills.registerProvider(() => ({
        name: "starry",
        list: async () => {
          this.assertSelected(agent, step.role);
          await runtime.beginStep(step.role);
          this.assertSelected(agent, step.role);
          return { candidates: candidates.filter(candidate => {
            const binding = definitions.get(candidate.locator)!.skill;
            return textList(binding.skill_snapshot.required_tools).every(name => this.toolAvailable(name, agent))
              && (binding.activation !== "on_demand" || this.toolAvailable("skill", agent));
          }), complete: false };
        },
        get: async candidate => {
          this.assertSelected(agent, step.role);
          await runtime.beginStep(step.role);
          this.assertSelected(agent, step.role);
          const item = definitions.get(candidate.locator);
          if (!item) return undefined;
          const missing = textList(item.skill.skill_snapshot.required_tools).filter(name => !this.toolAvailable(name, agent));
          if (item.skill.activation === "on_demand" && !this.toolAvailable("skill", agent)) missing.push("skill");
          if (missing.length) throw new Error(`Skill 工具授权已变化：${missing.join("、")}`);
          return item.definition;
        },
      }));
      runtime.assertStep(step);
      if (this.disposed) throw new Error("DSH Skill 服务已停用");
      const always = [...definitions.values()].filter(item => item.skill.activation === "always")
        .map(item => item.definition);
      this.mounts.set(agent, { id: step.role.snapshot.id, role: step.role, scope, always,
        definitions: [...definitions.values()].map(item => item.definition) });
      step.authorization.signal.addEventListener("abort", () => {
        if (this.mounts.get(agent)?.scope !== scope) return;
        void this.remove(agent).catch(error => {
          this.ctx.logger.warn(`starry: Skill scope cleanup: ${String(error)}`);
        });
      }, { once: true });
      return always;
    } catch (error) {
      await scope.dispose();
      throw error;
    }
  }

  async renderAlways(agent: object): Promise<{ name: string; text: string }[]> {
    const mount = this.mounts.get(agent);
    if (!mount?.always.length) return [];
    this.assertSelected(agent, mount.role);
    const [, , { renderSkillContent }] = await this.modules!;
    return mount.always.map(skill => ({ name: skill.name, text: renderSkillContent(skill) }));
  }

  async remove(agent: object): Promise<void> {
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
