import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { InjectionCoreWorker } from "./core-worker.js";
import { USER_PLACEHOLDER_VALUE, type BindableSession } from "./inject.js";
import { conversationRole, type ConversationRole } from "./role.js";

export const CONVERSATION_CONFIG_ROUTE = "/api/starry.conversation-config";
const MAX_BODY = 384 * 1024;
const MAX_STORE = 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sessionId = (value: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(value);

type Block = { name: string; text: string; enabled: boolean };
type Preset = { name: string; blocks: Block[] };
type Persona = { name: string; description: string };
type Rule = { name: string; pattern: string; flags: string; replacement: string; enabled: boolean };
type Reply = { name: string; group: string; text: string; enabled: boolean };
type Variable = { name: string; value: string };
type LibraryItem<T> = { id: string; value: T };
export type AppliedConfig = {
  preset: Preset | null; persona: Persona | null; rules: Rule[]; replies: Reply[]; variables: Variable[];
};
type Library = {
  presets: LibraryItem<Preset>[]; personas: LibraryItem<Persona>[]; defaults: Variable[]; starter: Preset | null;
};
const empty = (): AppliedConfig => ({ preset: null, persona: null, rules: [], replies: [], variables: [] });
const library = (): Library => ({ presets: [], personas: [], defaults: [], starter: null });
class InvalidConfig extends Error {}
class ChangedConfig extends Error {}
function requireValue(condition: unknown, text = "配置格式无效"): asserts condition {
  if (!condition) throw new InvalidConfig(text);
}
function obj(value: unknown): Record<string, unknown> {
  requireValue(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function text(value: unknown, size: number, name?: boolean): string {
  requireValue(typeof value === "string" && value.length <= size && (!name || value.trim()), "请检查名称或文本长度");
  return name ? value.trim() : value;
}
function enabled(value: unknown): boolean {
  requireValue(typeof value === "boolean");
  return value;
}
function list<T>(value: unknown, limit: number, map: (value: unknown) => T): T[] {
  requireValue(Array.isArray(value) && value.length <= limit, "条目数量超过限制或格式无效");
  return value.map(map);
}
function preset(raw: unknown): Preset {
  const input = obj(raw);
  return { name: text(input.name, 120, true), blocks: list(input.blocks, 30, raw => {
    const block = obj(raw);
    return { name: text(block.name, 120, true), text: text(block.text, 6000), enabled: enabled(block.enabled) };
  }) };
}
function persona(raw: unknown): Persona {
  const input = obj(raw);
  return { name: text(input.name, 120, true), description: text(input.description, 6000) };
}
function rule(raw: unknown, test = false): Rule {
  const input = obj(raw);
  const output = { name: text(input.name, 120, true), pattern: text(input.pattern, 256),
    flags: text(input.flags, 5), replacement: text(input.replacement, 2000), enabled: enabled(input.enabled) };
  if (test || output.enabled) {
    requireValue(output.pattern && /^[gimsu]*$/.test(output.flags) &&
      new Set(output.flags).size === output.flags.length, `正则「${output.name}」的表达式或标志无效`);
    try { new RegExp(output.pattern, output.flags); }
    catch { throw new InvalidConfig(`正则「${output.name}」无法解析`); }
  }
  return output;
}
function variables(raw: unknown): Variable[] {
  const seen = new Set();
  return list(raw, 50, entry => {
    const input = obj(entry);
    const name = text(input.name, 64, true);
    requireValue(/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) && !seen.has(name), "变量名须以字母开头且在当前范围唯一");
    seen.add(name);
    return { name, value: text(input.value, 2000) };
  });
}
function applied(raw: unknown): AppliedConfig {
  const input = obj(raw);
  return { preset: input.preset === null ? null : preset(input.preset), persona: input.persona === null ? null : persona(input.persona),
    rules: list(input.rules, 12, entry => rule(entry)), variables: variables(input.variables),
    replies: list(input.replies, 30, raw => {
      const entry = obj(raw);
      const output = { name: text(entry.name, 120, true), group: text(entry.group, 80), text: text(entry.text, 4000), enabled: enabled(entry.enabled) };
      requireValue(!output.enabled || !output.text.trimStart().startsWith("/"), "启用的快捷回复不能以斜杠命令开头");
      return output;
    }) };
}
function read<T>(path: string, fallback: () => T): { value: T; revision: string | null } {
  try {
    if (statSync(path).size > MAX_STORE) throw new Error("配置文件过大");
    const bytes = readFileSync(path, "utf8");
    return { value: JSON.parse(bytes) as T, revision: hash(bytes) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { value: fallback(), revision: null };
    throw error;
  }
}
function write(path: string, value: unknown): void {
  const bytes = JSON.stringify(value);
  requireValue(Buffer.byteLength(bytes) <= MAX_STORE, "本地配置超过存储限制");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(descriptor, bytes); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    renameSync(temporary, path);
  } catch (error) { rmSync(temporary, { force: true }); throw error; }
}

export class ConversationConfig {
  private readonly core = new InjectionCoreWorker(650);

  constructor(private readonly home: string, private readonly profileId: string) {}

  private directory(role: ConversationRole): string {
    const { profileId, backendId, accountId } = role.snapshot;
    if (profileId !== this.profileId) throw new ChangedConfig("角色会话不属于当前 DSH 配置");
    return join(this.home, "starry", "conversation-config", hash(JSON.stringify([profileId, backendId, accountId])));
  }

  private paths(role: ConversationRole, id: string) {
    requireValue(sessionId(id));
    const directory = this.directory(role);
    return { library: join(directory, "library.json"), session: join(directory, "sessions", `${hash(id)}.json`) };
  }

  view(role: ConversationRole, id: string) {
    const paths = this.paths(role, id);
    const local = read(paths.library, library);
    const session = read(paths.session, empty);
    return { applied: applied(session.value), library: local.value, sessionRevision: session.revision,
      libraryRevision: local.revision, role: role.titleAtSelection,
      scope: hash(this.directory(role)), selection: hash(JSON.stringify(role)) };
  }

  runtime(role: ConversationRole, id: string) {
    const paths = this.paths(role, id);
    return { config: applied(read(paths.session, empty).value), defaults: variables(read(paths.library, library).value.defaults) };
  }

  retainedFields(role: ConversationRole, id: string): string[] {
    const { config, defaults } = this.runtime(role, id);
    return [
      ...(config.preset ? [`预设「${config.preset.name}」`] : []),
      ...(config.persona ? [`用户人设「${config.persona.name}」`] : []),
      ...(config.variables.length || defaults.length ? ["本地变量"] : []),
      ...(config.rules.length ? ["正则规则"] : []),
      ...(config.replies.length ? ["快捷回复"] : []),
    ];
  }

  initialize(role: ConversationRole, id: string): void {
    const paths = this.paths(role, id);
    if (read(paths.session, empty).revision !== null) return;
    const starter = read(paths.library, library).value.starter;
    if (starter !== null) write(paths.session, { ...empty(), preset: preset(starter) });
  }

  update(role: ConversationRole, id: string, body: Record<string, unknown>) {
    const paths = this.paths(role, id);
    if (body.action === "apply") {
      if (body.revision !== read(paths.session, empty).revision) throw new ChangedConfig("配置已在另一窗口更新，请保留草稿并重新读取");
      write(paths.session, applied(body.value));
    } else {
      const local = read(paths.library, library);
      if (body.revision !== local.revision) throw new ChangedConfig("本地配置库已更新，请重新读取");
      const value = local.value;
      switch (body.action) {
        case "save-preset":
          requireValue(value.presets.length < 50, "本地预设库已满");
          value.presets.push({ id: randomUUID(), value: preset(body.value) }); break;
        case "save-persona":
          requireValue(value.personas.length < 50, "本地人设库已满");
          value.personas.push({ id: randomUUID(), value: persona(body.value) }); break;
        case "delete-preset":
          value.presets = value.presets.filter(item => item.id !== body.value); break;
        case "delete-persona":
          value.personas = value.personas.filter(item => item.id !== body.value); break;
        case "defaults":
          value.defaults = variables(body.value); break;
        case "starter": {
          const current = read(paths.session, empty);
          if (body.sessionRevision !== current.revision) throw new ChangedConfig("会话配置已更新，请重新读取");
          value.starter = body.clear === true ? null : current.value.preset;
          break;
        }
        default: throw new InvalidConfig("未知配置操作");
      }
      write(paths.library, value);
    }
    return this.view(role, id);
  }

  async compile(config: AppliedConfig, defaults: Variable[], character: string) {
    const user = config.persona?.name ?? USER_PLACEHOLDER_VALUE;
    const values = Object.fromEntries([...defaults, ...config.variables].map(item => [item.name, item.value]));
    const blocks = config.preset?.blocks.filter(block => block.enabled && block.text.trim()) ?? [];
    const base = { character, user, description: "", variables: values };
    const warnings: string[] = [];
    let description = config.persona?.description ?? "";
    if (description) {
      const result = await this.core.prompt({ texts: [description], ...base });
      description = result.texts[0]!;
      warnings.push(...result.warnings);
    }
    if (!blocks.length) return { user, description, blocks: [], warnings };
    const result = await this.core.prompt({ texts: blocks.map(block => block.text), ...base, description });
    warnings.push(...result.warnings);
    let texts = result.texts;
    for (const rule of config.rules.filter(rule => rule.enabled)) {
      try { texts = (await this.core.prompt({ texts, rule })).texts; }
      catch {
        warnings.push(`正则「${rule.name}」未能完成，已保留此前文本，后续规则未执行`);
        break;
      }
    }
    return { user, description, blocks: blocks.map((block, index) => ({ name: block.name, text: texts[index]! })), warnings };
  }

  async serve(request: Request, find: (id: string) => BindableSession | undefined,
    card: (role: ConversationRole, signal: AbortSignal, sourceId: string | null) => Promise<Persona>,
    warn: () => void = () => undefined): Promise<Response> {
    const reply = (value: object, status = 200) => Response.json(value, {
      status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
    const id = new URL(request.url).searchParams.get("session");
    if (!id || !sessionId(id)) return reply({ message: "会话标识无效" }, 400);
    try {
      const session = find(id);
      const role = session ? conversationRole(session) : null;
      if (!role) return reply({ message: "此会话未关联 Starry 角色" }, 404);
      const selected = JSON.stringify(role);
      const check = () => {
        const current = find(id);
        if (current !== session || !current || JSON.stringify(conversationRole(current)) !== selected) {
          throw new ChangedConfig("角色会话已变化，请重新打开配置");
        }
        request.signal.throwIfAborted();
      };
      if (request.method === "GET") return reply(this.view(role, id));
      if (request.method !== "POST") return reply({ message: "方法不支持" }, 405);
      requireValue(/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? ""), "需要 JSON 请求");
      const bytes = await request.arrayBuffer();
      requireValue(bytes.byteLength <= MAX_BODY, "配置请求过大");
      const body = obj(JSON.parse(new TextDecoder().decode(bytes)));
      check();
      if (body.selection !== hash(selected)) throw new ChangedConfig("当前角色已变化，请重新打开配置");
      if (body.action === "test") {
        const tested = rule(body.rule, true), sample = text(body.sample, 6000);
        const result = await this.core.prompt({ texts: [sample], rule: tested }).catch(() => {
          throw new InvalidConfig(`正则「${tested.name}」未能完成，请检查表达式或缩短样例`);
        });
        check();
        return reply({ text: result.texts[0] });
      }
      if (body.action === "preview" || body.action === "convert") {
        const sourceId = body.action === "convert" ? text(body.cardId, 64).trim() : null;
        if (sourceId) requireValue(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sourceId), "角色卡 ID 无效");
        const resource = await card(role, request.signal, sourceId);
        check();
        if (body.action === "convert") return reply({ persona: persona(resource) });
        const current = this.runtime(role, id);
        const config = body.value === undefined ? current.config : applied(body.value);
        const result = await this.compile(config, current.defaults, resource.name);
        check();
        return reply(result);
      }
      return reply(this.update(role, id, body));
    } catch (error) {
      if (error instanceof InvalidConfig || error instanceof SyntaxError) return reply({ message: error instanceof InvalidConfig ? error.message : "JSON 配置无效" }, 400);
      if (error instanceof ChangedConfig) return reply({ message: error.message }, 409);
      if (!request.signal.aborted) warn();
      return reply({ message: "无法读写或预览配置，请确认角色资源可用后重试" }, 503);
    }
  }

  dispose(): void { this.core.reset(); }
}
