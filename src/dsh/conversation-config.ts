import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { InjectionCoreWorker, isPromptRole, type LocalPromptResult, type PresetMessage, type PromptRole, type UnplacedEntry } from "./core-worker.js";
import { FixedCompileError, projectFixedCompile, type FixedCompiler } from "./fixed-compile.js";
import { checkPromptTextBudget, PromptOutputLimitError } from "./local-prompt-limits.js";
import { validPresetRuleContract } from "./local-regex-contract.js";
import { flattenText, USER_PLACEHOLDER_VALUE, type BindableSession } from "./inject.js";
import { conversationRole, lastRoleRecord, type ConversationRole } from "./role.js";
import type { inspectLastRequest } from "./prompt-inspection.js";
import { INSTALLED_ROLE_SCHEMA, isInstalledRoleRecord, readInstalledRole, type InstalledRoleReference } from "./device-role-runtime.js";

export const CONVERSATION_CONFIG_ROUTE = "/api/starry.conversation-config";
const MAX_BODY = 384 * 1024;
const MAX_STORE = 1024 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const sessionId = (value: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(value);

type BlockKind = "role" | "persona" | "scenario" | "examples" | "system" | "depth" | "history" | "custom";
type Block = { name: string; text: string; enabled: boolean; kind: BlockKind; role?: PromptRole };
function presetDelivery(message: PresetMessage): "system" | "unsupported" {
  return message.role === "system" && message.position === "beforeHistory" ? "system" : "unsupported";
}
type Preset = { schemaVersion: 1; name: string; blocks: Block[] };
function legacyRoleMaterials(): Block[] {
  return [
    { kind: "system", name: "角色卡系统提示", text: "{{char.system_prompt}}", enabled: true },
    { kind: "role", name: "角色核心", text: "你将扮演「{{char.name}}」。\n{{char.nickname}}\n\n{{char.description}}\n\n{{char.personality}}", enabled: true },
    { kind: "persona", name: "用户人设", text: "【用户人设：{{user}}】\n{{persona_description}}", enabled: true },
    { kind: "scenario", name: "场景", text: "【场景】\n{{char.scenario}}", enabled: true },
    { kind: "examples", name: "对话示例", text: "【对话示例】\n{{char.example_messages}}", enabled: true },
    { kind: "depth", name: "角色提示", text: "【角色提示】\n{{char.depth_prompt.text}}", enabled: true },
    { kind: "history", name: "重要指令", text: "{{char.post_history_instructions}}", enabled: true },
  ];
}
type Persona = { name: string; description: string };
type Rule = { name: string; pattern: string; flags: string; replacement: string; enabled: boolean };
type Reply = { name: string; group: string; text: string; enabled: boolean };
type Variable = { name: string; value: string };
export type PromptEnvironment = {
  now: string;
  chat: Record<string, string | number>;
};
type LibraryItem<T> = { id: string; value: T };
export type AppliedConfig = {
  preset: Preset | null; persona: Persona | null; rules: Rule[]; replies: Reply[]; variables: Variable[];
};
type Library = {
  presets: LibraryItem<Preset>[]; personas: LibraryItem<Persona>[]; defaults: Variable[]; starter: Preset | null;
};
const empty = (): AppliedConfig => ({ preset: null, persona: null, rules: [], replies: [], variables: [] });
const library = (): Library => ({ presets: [], personas: [], defaults: [], starter: null });
export function promptEnvironment(session: BindableSession, id: string, now = new Date()): PromptEnvironment {
  const chat: PromptEnvironment["chat"] = { chat_id: id };
  let messageCount = 0;
  let lastId: string | undefined;
  for (const raw of session.deriveMessages?.() ?? []) {
    const message = raw as { id?: string; role?: string; source?: { kind?: string } } | null;
    const user = message?.role === "user" && message.source?.kind === "user";
    const assistant = message?.role === "assistant" && message.source?.kind === "model";
    if (!user && !assistant) continue;
    const text = flattenText(raw);
    if (!text.trim()) continue;
    messageCount++;
    lastId = message?.id;
    chat.last_message = text;
    chat[user ? "last_user_message" : "last_char_message"] = text;
  }
  chat.message_count = messageCount;
  // Membership and content come from the replay. Use the active node's log event
  // only for its timestamp; a replacement can reuse a shadowed message's ID.
  const nodes = session.surface?.nodes;
  if (lastId !== undefined && nodes) {
    const events = session.snapshotEvents();
    for (let index = nodes.length - 1; index >= 0; index--) {
      const seq = nodes[index];
      const event = seq === undefined ? undefined : events[seq];
      if (event?.type !== "user/message" && event?.type !== "assistant/message") continue;
      const data = event.data as { id?: string; message?: { id?: string } } | undefined;
      if ((event.type === "user/message" ? data?.id : data?.message?.id) !== lastId) continue;
      if (typeof event.time === "number" && Number.isFinite(event.time)) {
        chat.idle_duration = Math.max(0, Math.floor((now.getTime() - event.time) / 60000));
      }
      break;
    }
  }
  return { now: now.toISOString(), chat };
}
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
  if (raw === null) return defaultRolePreset();
  const input = obj(raw);
  requireValue(input.schemaVersion === undefined || input.schemaVersion === 1, "不支持此预设版本");
  const blocks = list(input.blocks, input.schemaVersion === undefined ? 30 : 40, raw => {
    const block = obj(raw);
    const kind = input.schemaVersion === undefined ? "custom" : block.kind;
    requireValue(["role", "persona", "scenario", "examples", "system", "depth", "history", "custom"].includes(kind as string), "预设分段类型无效");
    const name = text(block.name, 120, true);
    const role = block.role;
    requireValue(role === undefined || (kind === "custom" && isPromptRole(role)), "仅自定义分段可指定消息角色");
    return { kind: kind as BlockKind, name: kind === "system" && name === "角色系统提示" ? "角色卡系统提示" : name,
      text: text(block.text, 6000), enabled: enabled(block.enabled), ...(isPromptRole(role) ? { role } : {}) };
  });
  if (input.schemaVersion === undefined) {
    const defaults = legacyRoleMaterials();
    blocks.unshift(...defaults.filter(block => block.kind !== "history"));
    blocks.push(...defaults.filter(block => block.kind === "history"));
  }
  requireValue(blocks.filter(block => block.kind === "role").length === 1, "预设必须保留一个角色核心分段");
  const core = blocks.find(block => block.kind === "role")!;
  requireValue(core.enabled && ["name", "description", "personality"].every(field =>
    new RegExp(`\\{\\{\\s*char\\.${field}\\s*\\}\\}`).test(core.text)), "角色核心必须启用并保留名称、描述与性格变量");
  for (const kind of ["persona", "scenario", "examples", "system", "depth", "history"]) {
    requireValue(blocks.filter(block => block.kind === kind).length <= 1, "角色材料分段不能重复");
  }
  return { schemaVersion: 1, name: text(input.name, 120, true), blocks };
}
const bundledPresets = ["natural-chat", "scene-roleplay", "longform-interactive", "novel-writing", "screenplay-writing"]
  .map(id => ({ id, value: preset(JSON.parse(readFileSync(new URL(`../../presets/${id}.json`, import.meta.url), "utf8"))) }));
const naturalChat = bundledPresets[0]!.value;
export function defaultRolePreset(): Preset {
  return structuredClone(naturalChat);
}
export function builtInRolePresets(): LibraryItem<Preset>[] {
  return structuredClone(bundledPresets);
}
function presetFingerprint(value: Preset): string {
  return hash(JSON.stringify([value.name, value.blocks.map(block =>
    [block.kind, block.name, block.text, block.enabled, block.role])]));
}
// Match complete normalized presets so personal variants and applied snapshots stay intact.
const supersededPresets = new Set([
  "9eb48aed9bffb99d276a1a3ccb4c1c8c1eac78dc0f05c40b1c22a479949c72e8", // 默认角色预设
  "a6cea448c548c07a45a100dbdd00096df8d8da259f7b2d6108bc9833c29133fb", // 自然聊天, unversioned six blocks
  "f4479ddcbce845954dcb4ec715da78096d73090e826e0e122eb7761933864daa", // 自然聊天, V1 without Skill
]);
const naturalChatFingerprint = presetFingerprint(naturalChat);
const bundledFingerprints = new Set(bundledPresets.map(item => presetFingerprint(item.value)));
function starterOverride(raw: Preset | null): Preset | null {
  if (raw === null) return null;
  const value = preset(raw);
  const fingerprint = presetFingerprint(value);
  return fingerprint === naturalChatFingerprint || supersededPresets.has(fingerprint) ? null : value;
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
    requireValue(validPresetRuleContract(output), `正则「${output.name}」的表达式、标志或替换模板不受支持`);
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
  return { preset: preset(input.preset), persona: input.persona === null ? null : persona(input.persona),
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

type DialogueRole = ConversationRole | InstalledRoleReference;

export class ConversationConfig {
  private readonly core = new InjectionCoreWorker(650);
  private readonly native = new WeakMap<BindableSession, { time: number; sections: { name: string; text: string }[] }>();
  private readonly lore = new WeakMap<BindableSession, { selection: string; unplaced: UnplacedEntry[] }>();

  observeNative(session: BindableSession, assembly: { sections: { name: string; text: string }[] }): void {
    this.native.set(session, { time: Date.now(), sections: assembly.sections.map(({ name, text }) => ({ name, text })) });
  }

  observeLore(session: BindableSession, selection: string, unplaced: UnplacedEntry[]): void {
    this.lore.set(session, { selection, unplaced });
  }

  constructor(private readonly home: string, private readonly profileId: string) {}

  private directory(role: DialogueRole): string {
    if (role.schema === INSTALLED_ROLE_SCHEMA) {
      return join(this.home, "starry", "conversation-config", hash(JSON.stringify(["device", this.profileId, role.pairingId])));
    }
    const { profileId, backendId, accountId } = role.snapshot;
    if (profileId !== this.profileId) throw new ChangedConfig("角色会话不属于当前 DSH 配置");
    return join(this.home, "starry", "conversation-config", hash(JSON.stringify([profileId, backendId, accountId])));
  }

  private paths(role: DialogueRole, id: string) {
    requireValue(sessionId(id));
    const directory = this.directory(role);
    return { library: join(directory, "library.json"), session: join(directory, "sessions", `${hash(id)}.json`) };
  }

  view(role: DialogueRole, id: string) {
    const paths = this.paths(role, id);
    const local = read(paths.library, library);
    const session = read(paths.session, empty);
    return { applied: applied(session.value), defaultPreset: defaultRolePreset(), builtInPresets: builtInRolePresets(),
      library: { ...local.value, presets: local.value.presets.map(item => ({ ...item, value: preset(item.value) }))
        .filter(item => {
          const fingerprint = presetFingerprint(item.value);
          return !bundledFingerprints.has(fingerprint) && !supersededPresets.has(fingerprint);
        }),
      starter: starterOverride(local.value.starter) }, sessionRevision: session.revision,
      libraryRevision: local.revision, role: role.titleAtSelection,
      scope: hash(this.directory(role)), selection: hash(JSON.stringify(role)) };
  }

  runtime(role: DialogueRole, id: string, session?: BindableSession) {
    const paths = this.paths(role, id);
    return { config: applied(read(paths.session, empty).value), defaults: variables(read(paths.library, library).value.defaults),
      environment: session ? promptEnvironment(session, id) : { now: new Date().toISOString(), chat: { chat_id: id } } };
  }

  retainedFields(role: DialogueRole, id: string): string[] {
    const { config, defaults } = this.runtime(role, id);
    return [
      ...(config.preset ? [`预设「${config.preset.name}」`] : []),
      ...(config.persona ? [`用户人设「${config.persona.name}」`] : []),
      ...(config.variables.length || defaults.length ? ["本地变量"] : []),
      ...(config.rules.length ? ["正则规则"] : []),
      ...(config.replies.length ? ["快捷回复"] : []),
    ];
  }

  initialize(role: DialogueRole, id: string): void {
    const paths = this.paths(role, id);
    if (read(paths.session, empty).revision !== null) return;
    const starter = starterOverride(read(paths.library, library).value.starter);
    write(paths.session, { ...empty(), preset: starter ?? defaultRolePreset() });
  }

  update(role: DialogueRole, id: string, body: Record<string, unknown>) {
    const paths = this.paths(role, id);
    if (body.action === "apply") {
      if (body.revision !== read(paths.session, empty).revision) throw new ChangedConfig("配置已在另一窗口更新，请保留草稿并重新读取");
      write(paths.session, applied(body.value));
    } else {
      const local = read(paths.library, library);
      if (body.revision !== local.revision) throw new ChangedConfig("本地配置库已更新，请重新读取");
      const value = local.value;
      switch (body.action) {
        case "save-preset": {
          const chosen = preset(body.value);
          const fingerprint = presetFingerprint(chosen);
          requireValue(!bundledFingerprints.has(fingerprint), "此预设已内置，可在预设列表直接选用");
          requireValue(!supersededPresets.has(fingerprint), "此预设已被新版「自然聊天」替换");
          requireValue(value.presets.length < 50, "本地预设库已满");
          value.presets.push({ id: randomUUID(), value: chosen }); break;
        }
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
          const chosen = body.clear === true ? null : preset(current.value.preset);
          const fingerprint = chosen && presetFingerprint(chosen);
          requireValue(!fingerprint || !supersededPresets.has(fingerprint), "此预设已被新版「自然聊天」替换");
          value.starter = fingerprint === naturalChatFingerprint ? null : chosen;
          break;
        }
        default: throw new InvalidConfig("未知配置操作");
      }
      write(paths.library, value);
    }
    return this.view(role, id);
  }

  async compile(config: AppliedConfig, defaults: Variable[], character: string | Record<string, unknown> | null,
    environment: PromptEnvironment = { now: new Date().toISOString(), chat: {} }, catalogue = true, fixed?: FixedCompiler) {
    const user = config.persona?.name ?? USER_PLACEHOLDER_VALUE;
    const values = Object.fromEntries([...defaults, ...config.variables].map(item => [item.name, item.value]));
    const chosen = preset(config.preset);
    const { __snapshotVersion, ...fields } = typeof character === "string" ? { name: character } : character ?? {};
    const base = { card: character === null ? null : fields, user, description: config.persona?.description ?? "", variables: values,
      ...environment, chat: { ...environment.chat,
        ...(typeof __snapshotVersion === "string" ? { snapshot_version: __snapshotVersion } : {}) } };
    const warnings: string[] = [];
    let description = config.persona?.description ?? "";
    if (description && !fixed) {
      const result = await this.core.prompt({ texts: [description], ...base });
      description = result.texts[0]!;
      warnings.push(...result.warnings);
    }
    const sources: Partial<Record<BlockKind, unknown>> = { persona: description, system: fields.system_prompt,
      scenario: fields.scenario, examples: fields.example_messages, history: fields.post_history_instructions,
      depth: (fields.depth_prompt as { text?: unknown } | null)?.text };
    const states = chosen.blocks.map(block => ({ ...block, status: !block.enabled ? "disabled"
      : block.kind !== "role" && block.kind !== "custom" && (typeof sources[block.kind] !== "string" || !(sources[block.kind] as string).trim()) ? "empty"
      : !block.text.trim() ? "empty" : "enabled" }));
    const blocks = states.filter(block => block.status === "enabled");
    // The editor catalogue stays available offline. A full fixed-edition preview
    // and real assembly both compile in one paired Rust call, never locally.
    const rules = config.rules.filter(rule => rule.enabled);
    let result: LocalPromptResult;
    if (fixed) {
      const edition = base.chat.snapshot_version;
      if (typeof edition !== "string" || !/^[a-f0-9]{64}$/.test(edition)) throw new FixedCompileError("未选择有效的本机固定版");
      const input = projectFixedCompile({ blocks, user, description, variables: values, chat: base.chat, now: base.now, rules }, edition);
      const compiled = await fixed(input);
      description = compiled.description;
      result = compiled;
    } else {
      result = await this.core.prompt({ texts: blocks.map(block => block.text), ...base,
        card: character === null ? null : { nickname: "", description: "", personality: "", ...fields }, description, catalogue });
    }
    warnings.push(...result.warnings);
    let texts = result.texts;
    checkPromptTextBudget(texts);
    checkPromptTextBudget([description]);
    for (const rule of fixed ? [] : rules) {
      try {
        const editable = blocks.flatMap((block, index) => block.kind === "role" ? [] : [index]);
        const replaced = (await this.core.prompt({ texts: editable.map(index => texts[index]!), rule })).texts;
        const next = texts.map((value, index) => editable.includes(index) ? replaced[editable.indexOf(index)]! : value);
        checkPromptTextBudget(next);
        texts = next;
      }
      catch (error) {
        if (error instanceof PromptOutputLimitError) throw error;
        warnings.push(`正则「${rule.name}」未能完成，已保留此前文本，后续规则未执行`);
        break;
      }
    }
    const compiled = blocks.map((block, index) => ({ kind: block.kind, name: block.name, role: block.role, text: texts[index]! }));
    const structured = await this.core.preset({
      blocks: compiled, character: typeof fields.name === "string" ? fields.name : "", user,
      depthPrompt: fields.depth_prompt && typeof fields.depth_prompt === "object"
        ? fields.depth_prompt as Record<string, unknown> : undefined,
    });
    const messages = structured.messages.map(message => ({ ...message, delivery: presetDelivery(message) }));
    const byBlock = compiled.map((block, index) => ({ ...block, messages: messages.filter(message => message.blockIndex === index),
      unparsed: structured.unparsed.includes(index) }));
    const unsupported = new Set(messages.filter(message => message.delivery === "unsupported").map(message => message.blockIndex));
    return { user, description, preset: chosen.name, variables: result.variables ?? [],
      blocks: byBlock, messages, states: states.map(state => {
        const index = blocks.indexOf(state);
        const { text: _text, ...summary } = state;
        return { ...summary, unavailable: unsupported.has(index) || structured.unparsed.includes(index) };
      }),
      systemText: messages.filter(message => message.delivery === "system").map(message => message.text).join("\n\n"), warnings };
  }

  async serve(request: Request, find: (id: string) => BindableSession | undefined,
    card: (role: DialogueRole, signal: AbortSignal, sourceId: string | null) => Promise<Record<string, unknown>>,
    warn: () => void = () => undefined,
    inspect?: (session: BindableSession, id: string) => Promise<ReturnType<typeof inspectLastRequest>>,
    openFixed?: (role: InstalledRoleReference, signal: AbortSignal) =>
      Promise<{ resource: Record<string, unknown>; compile: FixedCompiler }>): Promise<Response> {
    const reply = (value: object, status = 200) => Response.json(value, {
      status, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
    const id = new URL(request.url).searchParams.get("session");
    if (!id || !sessionId(id)) return reply({ message: "会话标识无效" }, 400);
    try {
      const selectedRole = (session: BindableSession): DialogueRole | null => {
        const record = lastRoleRecord(session);
        return isInstalledRoleRecord(record) ? readInstalledRole(record) : conversationRole(session);
      };
      const session = find(id);
      const role = session ? selectedRole(session) : null;
      if (!role) return reply({ message: "此会话未关联 Starry 角色" }, 404);
      const selected = JSON.stringify(role);
      const check = () => {
        const current = find(id);
        if (current !== session || !current || JSON.stringify(selectedRole(current)) !== selected) {
          throw new ChangedConfig("角色会话已变化，请重新打开配置");
        }
        request.signal.throwIfAborted();
      };
      const lastRequest = async () => {
        let actual = null;
        let actualError: string | null = null;
        try { actual = inspect ? await inspect(session!, id) : null; }
        catch { actualError = "宿主请求记录暂时无法回放"; }
        check();
        return { actual, actualError };
      };
      const decorate = async (view: ReturnType<ConversationConfig["view"]>, config = view.applied, defaults = view.library.defaults) => {
        const environment = promptEnvironment(session!, id);
        let resource: Record<string, unknown> | null;
        try { resource = await card(role, request.signal, null); }
        catch { resource = null; }
        check();
        const compiled = await this.compile({ ...config, rules: [] }, defaults, resource, environment);
        check();
        const lore = this.lore.get(session!);
        return { ...view, variables: compiled.variables, variableWarnings: compiled.warnings,
          blockStates: compiled.states, native: this.native.get(session!) ?? null,
          unplacedLore: lore?.selection === selected ? lore.unplaced : [] };
      };
      if (request.method === "GET") return reply(await decorate(this.view(role, id)));
      if (request.method !== "POST") return reply({ message: "方法不支持" }, 405);
      requireValue(/^application\/json(?:;|$)/i.test(request.headers.get("content-type") ?? ""), "需要 JSON 请求");
      const bytes = await request.arrayBuffer();
      requireValue(bytes.byteLength <= MAX_BODY, "配置请求过大");
      const body = obj(JSON.parse(new TextDecoder().decode(bytes)));
      check();
      if (body.selection !== hash(selected)) throw new ChangedConfig("当前角色已变化，请重新打开配置");
      if (body.action === "inspect-request") return reply(await lastRequest());
      if (body.action === "variables") {
        const current = this.view(role, id);
        return reply(await decorate(current, body.value === undefined ? current.applied : applied(body.value),
          body.defaults === undefined ? current.library.defaults : variables(body.defaults)));
      }
      if (body.action === "test") {
        const tested = rule(body.rule, true), sample = text(body.sample, 6000);
        const result = await this.core.prompt({ texts: [sample], rule: tested }).catch((error: unknown) => {
          if (error instanceof PromptOutputLimitError) throw error;
          throw new InvalidConfig(`正则「${tested.name}」未能完成，请检查表达式或缩短样例`);
        });
        check();
        return reply({ text: result.texts[0] });
      }
      if (body.action === "preview" || body.action === "convert") {
        const sourceId = body.action === "convert" ? text(body.cardId, 64).trim() : null;
        if (sourceId) requireValue(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sourceId), "角色卡 ID 无效");
        const fixedPreview = body.action === "preview" && role.schema === INSTALLED_ROLE_SCHEMA;
        const fixed = fixedPreview && openFixed ? await openFixed(role, request.signal).catch(() => null) : null;
        if (fixedPreview && !fixed) throw new FixedCompileError("完整预览需要原 Workspace Host、有效配对和本机 Rust 组件；仍可离线编辑保存");
        const resource = fixed ? fixed.resource : await card(role, request.signal, sourceId);
        check();
        if (body.action === "convert") return reply({ persona: persona(resource) });
        const current = this.runtime(role, id);
        const config = body.value === undefined ? current.config : applied(body.value);
        const result = await this.compile(config, body.defaults === undefined ? current.defaults : variables(body.defaults),
          resource, promptEnvironment(session!, id), !fixed, fixed ? input => {
            check();
            return fixed.compile(input);
          } : undefined);
        check();
        return reply(result);
      }
      return reply(this.update(role, id, body));
    } catch (error) {
      if (error instanceof InvalidConfig || error instanceof SyntaxError) return reply({ message: error instanceof InvalidConfig ? error.message : "JSON 配置无效" }, 400);
      if (error instanceof ChangedConfig) return reply({ message: error.message }, 409);
      if (error instanceof PromptOutputLimitError) return reply({ message: "预设编译文本超过输出上限，请缩短分段或替换内容" }, 413);
      if (error instanceof FixedCompileError) return reply({ message: error.message }, 503);
      if (!request.signal.aborted) warn();
      return reply({ message: "无法读写或预览配置，请确认角色资源可用后重试" }, 503);
    }
  }

  dispose(): void { this.core.reset(); }
}
