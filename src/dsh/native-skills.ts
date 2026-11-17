import type { Context } from "@deepseek-ai/cordis";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import type { FrozenRoleStep, LocalRoleRuntime } from "./local-runtime.js";
import { textList, type BoundSkill } from "./skill-package.js";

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
    name: string; list(): Promise<unknown[]>; get(candidate: any): Promise<Definition | undefined>;
  }): () => void };
}

export type HostImporter = (specifier: string) => Promise<any>;

/** Adapt fixed packages into the host registry; parsing, discovery and calls remain native DSH behavior. */
export class NativeSkills {
  private mounts = new Map<object, { id: string; scope: { dispose(): Promise<void> }; always: Definition[] }>();
  private pending = new Map<object, Promise<Definition[]>>();
  private disposed = false;
  private modules: Promise<any[]> | undefined;

  constructor(
    private readonly ctx: SkillContext,
    private readonly importer: HostImporter,
    private readonly toolAvailable: (name: string, agent: object) => boolean,
  ) {}

  async mount(agent: object, step: FrozenRoleStep, runtime: LocalRoleRuntime): Promise<Definition[]> {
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
    this.modules ??= Promise.all([
      this.importer("@deepseek-ai/dsh-scope"),
      this.importer("@deepseek-ai/dsh-skill-filesystem"),
      this.importer("@deepseek-ai/dsh-skill"),
    ]);
    const [{ createScope }, { FileSystemSkillProvider }] = await this.modules;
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
          await runtime.beginStep(step.role);
          return candidates;
        },
        get: async candidate => {
          await runtime.beginStep(step.role);
          const item = definitions.get(candidate.locator);
          if (!item) return undefined;
          const missing = textList(item.skill.skill_snapshot.required_tools).filter(name => !this.toolAvailable(name, agent));
          if (missing.length) throw new Error(`Skill 工具授权已变化：${missing.join("、")}`);
          return item.definition;
        },
      }));
      step.authorization.signal.throwIfAborted();
      if (this.disposed) throw new Error("DSH Skill 服务已停用");
      const always = [...definitions.values()].filter(item => item.skill.activation === "always")
        .map(item => item.definition);
      this.mounts.set(agent, { id: step.role.snapshot.id, scope, always });
      runtime.auth.invalidationSignal.addEventListener("abort", () => {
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
    await Promise.allSettled(this.pending.values());
    for (const agent of [...this.mounts.keys()]) await this.remove(agent);
  }
}
