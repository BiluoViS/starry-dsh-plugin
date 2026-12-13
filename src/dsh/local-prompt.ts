/**
 * Host-local prompt preview and preset parsing.
 *
 * The injection service owns snapshot resolution. These two operations are
 * pure text work the DSH UI needs even when the service is not running, so they
 * live here instead of behind an HTTP call. They mirror the service's Dart
 * implementation: same field catalogue, same aliases, same `if::`/`getvar::`
 * semantics and the same warning set.
 */

const MAX_PROMPT_TEXT_LENGTH = 24_000;
const MAX_MACRO_EXPANSIONS = 32_768;

import { randomUUID } from "node:crypto";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Input = Record<string, unknown>;

export type PromptRole = "system" | "user" | "assistant";
export type PresetMessage = {
  blockIndex: number;
  role: PromptRole;
  text: string;
  position: "beforeHistory" | "atDepth" | "afterHistory";
  depth?: number;
};
export type LocalPromptResult = {
  texts: string[];
  warnings: string[];
  variables?: PromptVariable[];
};
export type PromptVariable = {
  name: string;
  macro: string;
  label: string;
  group: string;
  description: string;
  value: string;
  status: "available" | "empty" | "unavailable" | "dynamic";
  aliases: string[];
};

const FIELDS: [string, string, string[]][] = [
  ["name", "角色名称", ["char", "charname"]],
  ["nickname", "角色昵称", []],
  ["description", "角色描述", ["description"]],
  ["personality", "角色性格", ["personality"]],
  ["scenario", "情境", ["scenario"]],
  ["first_message", "开场白", ["first_mes", "greeting"]],
  ["alternate_greetings", "备用开场白", ["alternate_greetings"]],
  ["group_only_greetings", "群聊专用开场白", ["group_only_greetings"]],
  ["example_messages", "示例对话", ["mes_example", "examples"]],
  ["system_prompt", "角色系统提示", ["system_prompt", "char_system_prompt"]],
  ["post_history_instructions", "历史后指令", ["post_history_instructions", "jailbreak"]],
  ["depth_prompt", "深度提示", ["depth_prompt"]],
  ["talkativeness", "话多程度", ["talkativeness"]],
  ["creator_notes", "作者备注", ["creator_notes"]],
  ["character_version", "角色卡内版本文本", ["char_version", "version"]],
  ["tags", "标签", ["tags"]],
  ["id", "角色卡 ID", []],
  ["owner_user_id", "角色所有者 ID", []],
  ["is_system", "是否系统角色", []],
  ["visibility_scope", "可见范围", []],
  ["created_at", "角色创建时间", []],
  ["updated_at", "角色更新时间", []],
];

const CHAT: [string, string, string[]][] = [
  ["chat_id", "会话 ID", ["chatId"]],
  ["message_count", "用户与助手消息数（排除注入与工具消息）", ["messageCount"]],
  ["last_message", "最近一条用户或助手消息", ["lastMessage"]],
  ["last_user_message", "最近一条用户消息", ["lastUserMessage"]],
  ["last_char_message", "最近一条助手消息", ["lastCharMessage"]],
  ["input", "本轮已提交的用户输入", []],
  ["idle_duration", "距最近消息的分钟数", []],
  ["original", "被覆盖的原始提示", []],
  ["snapshot_version", "当前角色保存版（区别于卡内版本文本）", []],
];

const TIME: [string, string][] = [
  ["time", "时间 HH:mm"],
  ["time_12h", "十二小时制时间"],
  ["date", "日期 yyyy-MM-dd"],
  ["date_local", "日期（默认英文格式）"],
  ["weekday", "星期（英文）"],
  ["day", "日"],
  ["month", "月份（英文）"],
  ["year", "年"],
  ["datetime", "日期与时间"],
  ["iso_date", "ISO 日期与时间"],
];

const FUNCTIONS: [string, string, string][] = [
  ["random", "随机数", "每次展开生成 0–100 的整数。"],
  ["random::1::100", "指定范围随机数", "上下限均为非负整数，包含两个端点。"],
  ["roll::2d6", "掷骰", "最多 100 个骰子，返回点数总和。"],
  ["pick::选项一::选项二", "随机选项", "用 :: 分隔候选文本。"],
  ["uuid", "随机 UUID", "每次展开生成新的 UUID。"],
  ["if::条件::成立::不成立", "条件文本", "支持字段、嵌套宏、文本真值、==、!= 与 !；只展开命中的分支。"],
];

const FIELD_DESCRIPTION: Record<string, string> = {
  name: "角色的正式名称，{{char}} 与 {{charname}} 指向同一值。",
  nickname: "角色昵称；不自动替代正式名称。",
  description: "角色背景、外貌与身份等设定正文。",
  personality: "角色性格与行为习惯。",
  scenario: "对话发生的情境与初始关系。",
  first_message: "角色的默认开场白。",
  alternate_greetings: "备用开场白列表；整体为 JSON，用 .0、.1 等读取单条。",
  group_only_greetings: "群聊专用开场白列表；整体为 JSON，用 .0、.1 等读取单条。",
  example_messages: "用于展示角色说话方式的示例对话。",
  system_prompt: "角色卡附带的系统提示正文。",
  post_history_instructions: "角色卡指定的历史后指令正文。",
  depth_prompt: "深度提示对象；用 .text、.depth、.role 分别读取正文、深度与消息角色。",
  talkativeness: "角色卡设置的话多程度，数字原样转换为文本。",
  creator_notes: "作者留给使用者的说明与备注。",
  character_version: "卡内作者填写的版本文本；与服务器角色保存版无关。",
  tags: "角色标签列表；整体为 JSON，用 .0、.1 等读取单个标签。",
  id: "当前角色卡的资源标识，不是会话 ID。",
  owner_user_id: "快照提供的角色所有者标识；没有提供时为空。",
  is_system: "快照提供的系统角色标志，true/false 原样显示。",
  visibility_scope: "快照提供的资源可见范围；仅供读取，不赋予访问权限。",
  created_at: "快照内角色卡的创建时间，不是本次会话创建时间。",
  updated_at: "快照内该版角色卡的更新时间，不读取云端最新值。",
};

const json = (value: unknown): string => JSON.stringify(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function render(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  return json(value);
}

class Variables {
  readonly entries: PromptVariable[] = [];
  readonly values = new Map<string, string>();
  readonly aliases = new Map<string, string>();
  readonly unavailable = new Set<string>();
  readonly warnings: string[] = [];
  private remaining = MAX_MACRO_EXPANSIONS;
  private readonly input: Input;
  private readonly clock: Date;
  private readonly variables: Record<string, unknown>;

  constructor(input: Input) {
    this.input = input;
    const now = input.now;
    this.clock = typeof now === "string" ? new Date(now) : new Date();
    if (Number.isNaN(this.clock.getTime())) this.clock = new Date();
    const card = isObject(input.card) ? input.card : null;
    for (const [field, label, fieldAliases] of FIELDS) {
      const value = card?.[field];
      this.add(`char.${field}`, label, "角色字段", value, {
        aliases: fieldAliases,
        missing: card === null ? "角色版本不可读取" : undefined,
        description: FIELD_DESCRIPTION[field] ?? "读取角色卡字段。",
      });
    }
    if (card !== null) {
      for (const [key, value] of Object.entries(card)) {
        if (!FIELDS.some(([field]) => field === key)) this.add(`char.${key}`, key, "角色其他字段", value);
        this.children(`char.${key}`, value);
      }
    }
    for (const field of ["text", "depth", "role"]) {
      const name = `char.depth_prompt.${field}`;
      if (!this.values.has(name)) {
        this.add(name, `深度提示 ${field}`, "角色子字段", null, {
          missing: card === null ? "角色版本不可读取" : undefined,
        });
      }
      this.alias(`depth_prompt.${field}`, name);
    }
    this.add("user", "用户人设名称", "用户人设", input.user);
    this.alias("persona", "user");
    this.add("persona_description", "用户人设描述", "用户人设", input.description, {
      aliases: ["user_description"],
    });
    const chat = isObject(input.chat) ? input.chat : {};
    for (const [field, label, fieldAliases] of CHAT) {
      this.add(field, label, "会话", chat[field], {
        aliases: fieldAliases,
        missing: Object.hasOwn(chat, field) ? undefined : "当前上下文未提供",
      });
    }
    const environment = timeEnvironment(this.clock);
    for (const [name, label] of TIME) {
      this.add(name, label, "日期与时间", environment[name]);
    }
    this.add("newline", "插入换行", "工具", "\n", { aliases: ["nl"] });
    this.add("trim", "移除本宏标记", "工具", "");
    this.add("noop", "空操作，展开为空文本", "工具", "");
    for (const [name, label, description] of FUNCTIONS) {
      this.entries.push({ name, macro: `{{${name}}}`, label, group: "工具", description,
        value: "发送或预览时生成", status: "dynamic", aliases: [] });
    }
    this.variables = isObject(input.variables) ? input.variables : {};
    for (const [name, value] of Object.entries(this.variables)) {
      this.entries.push({ name, macro: `{{getvar::${name}}}`, label: name, group: "自定义变量",
        description: "读取自定义变量；本会话同名覆盖优先，空值也会覆盖默认值。",
        value: render(value), status: render(value) === "" ? "empty" : "available", aliases: [] });
    }
  }

  private alias(name: string, target: string): void {
    this.aliases.set(name.toLowerCase(), target.toLowerCase());
  }

  private add(name: string, label: string, group: string, value: unknown,
    options: { aliases?: string[]; missing?: string | undefined; description?: string } = {}): void {
    const rendered = render(value);
    this.values.set(name.toLowerCase(), rendered);
    for (const nameAlias of options.aliases ?? []) this.alias(nameAlias, name);
    if (options.missing !== undefined) this.unavailable.add(name.toLowerCase());
    this.entries.push({
      name, macro: `{{${name}}}`, label, group,
      description: options.missing ?? options.description ?? `读取${label}；列表和对象以 JSON 文本呈现。`,
      value: rendered,
      status: options.missing !== undefined ? "unavailable"
        : value === null || value === undefined || rendered === "" || (Array.isArray(value) && value.length === 0)
          ? "empty" : "available",
      aliases: (options.aliases ?? []).map((alias) => `{{${alias}}}`),
    });
  }

  private children(path: string, value: unknown, depth = 0): void {
    if (depth >= 8 || this.entries.length >= 512) return;
    const nested: [string, unknown][] = isObject(value)
      ? Object.entries(value)
      : Array.isArray(value) ? value.map((item, index) => [String(index), item]) : [];
    for (const [key, child] of nested) {
      if (!/^[a-zA-Z0-9_-]+$/.test(key)) continue;
      this.add(`${path}.${key}`, `${path}.${key}`, "角色子字段", child);
      this.children(`${path}.${key}`, child, depth + 1);
      if (this.entries.length >= 512) break;
    }
  }

  warning(value: string): void {
    if (this.warnings.length < 64 && !this.warnings.includes(value)) this.warnings.push(value);
  }

  expand(text: string, stack: Set<string> = new Set(), depth = 0): string {
    if (depth >= 32) {
      this.warning("宏嵌套层级过深");
      return text;
    }
    let output = "";
    const limit = text.length > MAX_PROMPT_TEXT_LENGTH ? text.length : MAX_PROMPT_TEXT_LENGTH;
    const write = (part: string) => {
      if (output.length + part.length > limit) throw new Error("prompt output exceeds limit");
      output += part;
    };
    let level = 0;
    let start = 0;
    let cursor = 0;
    const braces = /\{\{|\}\}/g;
    let match: RegExpExecArray | null;
    while ((match = braces.exec(text)) !== null) {
      if (match[0] === "{{") {
        if (level++ === 0) start = match.index;
      } else if (level > 0 && --level === 0) {
        this.remaining -= 1;
        if (this.remaining < 0) throw new Error("prompt macro expansion exceeds limit");
        write(text.slice(cursor, start));
        write(this.macro(text.slice(start, match.index + match[0].length), stack, depth));
        cursor = match.index + match[0].length;
      }
    }
    write(text.slice(cursor));
    return output;
  }

  private macro(value: string, stack: Set<string>, depth: number): string {
    const raw = value.slice(2, -2);
    const body = raw.trim();
    if (body.toLowerCase().startsWith("if::")) {
      const args = splitOuter(raw.trimStart().slice(4), /\{\{|\}\}|::/g, 2);
      if (args.length >= 2) {
        const truth = this.condition(args[0]!, stack, depth + 1);
        if (truth !== null) {
          return this.expand(truth ? args[1]! : args.length === 3 ? args[2]! : "", stack, depth + 1);
        }
        return value;
      }
    }
    const key = this.aliases.get(body.toLowerCase()) ?? body.toLowerCase();
    if (this.values.has(key) && !this.unavailable.has(key)) {
      if (stack.has(key) || stack.size >= 16) {
        this.warning(`${value}：循环引用或引用层级过深`);
        return value;
      }
      return this.expand(this.values.get(key)!, new Set([...stack, key]), depth + 1);
    }
    const read = /^getvar::([a-zA-Z][a-zA-Z0-9_-]*)$/.exec(body);
    if (read !== null && Object.hasOwn(this.variables, read[1]!)) {
      const name = `getvar::${read[1]}`;
      if (stack.has(name) || stack.size >= 16) {
        this.warning(`${value}：循环引用或引用层级过深`);
        return value;
      }
      return this.expand(render(this.variables[read[1]!]), new Set([...stack, name]), depth + 1);
    }
    if (isFunction(body)) return this.functionExpand(body);
    this.warning(value);
    return value;
  }

  private condition(raw: string, stack: Set<string>, depth: number): boolean | null {
    let text = raw.trim();
    let negate = false;
    while (text.startsWith("!")) {
      negate = !negate;
      text = text.slice(1).trimStart();
    }
    const operand = (value: unknown): string | null => {
      const trimmed = String(value).trim();
      const key = this.aliases.get(trimmed.toLowerCase()) ?? trimmed.toLowerCase();
      const expanded = this.expand(this.values.has(key) || key.startsWith("char.") ? `{{${trimmed}}}` : trimmed, stack, depth).trim();
      return expanded.includes("{{") ? null : expanded;
    };
    const parts = splitOuter(text, /\{\{|\}\}|==|!=/g, 1);
    const left = operand(parts[0]!);
    if (left === null) return null;
    let truth: boolean;
    if (parts.length === 3) {
      const right = operand(parts[2]!);
      if (right === null) return null;
      truth = parts[1] === "==" ? left === right : left !== right;
    } else {
      truth = left !== "" && left !== "0" && left.toLowerCase() !== "false";
    }
    return negate ? !truth : truth;
  }

  private functionExpand(body: string): string {
    const lower = body.toLowerCase();
    const name = lower.includes("::") ? lower.slice(0, lower.indexOf("::")) : lower;
    if (name === "random") {
      const range = /^random::(\d{1,9})::(\d{1,9})$/.exec(lower);
      if (range !== null) {
        const low = Number(range[1]);
        const high = Number(range[2]);
        if (low <= high) return String(low + Math.floor(Math.random() * (high - low + 1)));
      }
      return String(Math.floor(Math.random() * 101));
    }
    if (name === "uuid") return randomUUID();
    if (name === "roll") {
      const roll = /^roll::(\d{0,3})d(\d{1,6})$/.exec(lower);
      if (roll !== null) {
        const count = Number(roll[1] || 1);
        const sides = Number(roll[2]);
        let total = 0;
        for (let i = 0; i < Math.min(count, 100); i += 1) total += 1 + Math.floor(Math.random() * sides);
        return String(total);
      }
      return body;
    }
    if (name === "pick") {
      const options = body.slice(body.indexOf("::") + 2).split("::");
      if (options.length > 0) return options[Math.floor(Math.random() * options.length)]!;
      return "";
    }
    return body;
  }

  catalogue(): PromptVariable[] {
    return this.entries.map((entry) => {
      if (entry.status === "unavailable" || entry.status === "dynamic") return entry;
      const value = this.expand(entry.group === "自定义变量" ? entry.macro : this.values.get(entry.name.toLowerCase())!);
      const result: PromptVariable = { ...entry, value };
      if (/\{\{[^{}]+\}\}/.test(value)) {
        result.status = "unavailable";
        result.description = `${entry.description} 当前值含未能展开的变量，请检查引用。`;
      }
      return result;
    });
  }
}

function isFunction(body: string): boolean {
  if (/^(random|uuid)$/i.test(body)) return true;
  if (/^random::\d{1,9}::\d{1,9}$/i.test(body)) return true;
  const roll = /^roll::(\d{0,3})d(\d{1,6})$/i.exec(body);
  if (roll !== null) return Number(roll[1] || 1) <= 100 && Number(roll[2]) > 0;
  return /^pick::[^{}]+$/i.test(body);
}

function splitOuter(text: string, tokens: RegExp, limit: number): string[] {
  const parts: string[] = [];
  let level = 0;
  let cursor = 0;
  let separators = 0;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text)) !== null) {
    const value = match[0];
    if (value === "{{") level += 1;
    else if (value === "}}") level -= 1;
    else if (level === 0) {
      parts.push(text.slice(cursor, match.index));
      if (value !== "::") parts.push(value);
      cursor = match.index + value.length;
      separators += 1;
      if (separators === limit) break;
    }
  }
  parts.push(text.slice(cursor));
  return parts;
}

function timeEnvironment(clock: Date): Record<string, string> {
  const two = (value: number) => String(value).padStart(2, "0");
  const hour = clock.getHours() % 12 === 0 ? 12 : clock.getHours() % 12;
  const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return {
    time: `${two(clock.getHours())}:${two(clock.getMinutes())}`,
    time_12h: `${two(hour)}:${two(clock.getMinutes())} ${clock.getHours() < 12 ? "AM" : "PM"}`,
    date: `${clock.getFullYear()}-${two(clock.getMonth() + 1)}-${two(clock.getDate())}`,
    date_local: `${clock.getMonth() + 1}/${clock.getDate()}/${clock.getFullYear()}`,
    weekday: weekdays[clock.getDay() === 0 ? 6 : clock.getDay() - 1]!,
    day: String(clock.getDate()),
    month: months[clock.getMonth()]!,
    year: String(clock.getFullYear()),
    datetime: `${clock.getFullYear()}-${two(clock.getMonth() + 1)}-${two(clock.getDate())} ${two(clock.getHours())}:${two(clock.getMinutes())}:${two(clock.getSeconds())}`,
    iso_date: `${clock.getFullYear()}-${two(clock.getMonth() + 1)}-${two(clock.getDate())}T${two(clock.getHours())}:${two(clock.getMinutes())}:${two(clock.getSeconds())}.${String(clock.getMilliseconds()).padStart(3, "0")}`,
  };
}

export function expandLocalPrompt(input: Input): LocalPromptResult {
  const texts = (input.texts as string[]).map(String);
  const rule = isObject(input.rule) ? input.rule : null;
  if (rule !== null) {
    const pattern = String(rule.pattern ?? "");
    const flags = String(rule.flags ?? "");
    const replacement = String(rule.replacement ?? "").replace(/\{\{match\}\}/gi, "$&");
    const expression = new RegExp(pattern, flags);
    return { texts: texts.map((text) => text.replace(expression, replacement)), warnings: [] };
  }
  const variables = new Variables(input);
  const output = texts.map((text) => variables.expand(text));
  for (const text of output) {
    if (text.length > MAX_PROMPT_TEXT_LENGTH) throw new Error("prompt output exceeds limit");
  }
  return {
    texts: output,
    warnings: variables.warnings,
    ...(input.catalogue === true ? { variables: variables.catalogue() } : {}),
  };
}

function exampleTurns(text: string, character: string, user: string): { role: PromptRole; text: string }[] {
  const speakers = new Map<string, Set<PromptRole>>();
  const label = (name: string, role: PromptRole) => {
    const key = name.trim().toLowerCase();
    if (key === "") return;
    const roles = speakers.get(key) ?? new Set<PromptRole>();
    roles.add(role);
    speakers.set(key, roles);
  };
  label("user", "user");
  label("assistant", "assistant");
  label(character, "assistant");
  label(user, "user");
  const turns: { role: PromptRole; text: string }[] = [];
  let body: string[] = [];
  let role: PromptRole | null = null;
  const flush = (): boolean => {
    if (role === null) return true;
    const content = body.join("\n").trim();
    if (content === "") return false;
    turns.push({ role, text: content });
    body = [];
    role = null;
    return true;
  };
  const speakerLine = /^\s*([^:：]+)[:：]\s*(.*)$/;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.toUpperCase() === "<START>") {
      if (!flush()) return [];
      continue;
    }
    if (role === null && (trimmed === "" || trimmed === "【对话示例】")) continue;
    const match = speakerLine.exec(line);
    const roles = match === null ? undefined : speakers.get(match[1]!.trim().toLowerCase());
    if (roles !== undefined) {
      if (roles.size !== 1 || !flush()) return [];
      role = [...roles][0]!;
      body.push(match![2]!);
    } else if (role !== null) {
      body.push(line);
    } else {
      return [];
    }
  }
  return flush() ? turns : [];
}

export function expandLocalPreset(input: Input): { messages: PresetMessage[]; unparsed: number[] } {
  const blocks = (input.blocks as Input[]).map((block) => block);
  const character = String(input.character ?? "");
  const user = String(input.user ?? "");
  const depthPrompt = isObject(input.depthPrompt) ? input.depthPrompt : {};
  const messages: PresetMessage[] = [];
  const unparsed: number[] = [];
  blocks.forEach((block, index) => {
    const text = String(block.text ?? "");
    if (text.trim() === "") return;
    const add = (role: PromptRole, position: PresetMessage["position"], body: string, depth?: number) => {
      messages.push({ blockIndex: index, role, position, text: body, ...(depth === undefined ? {} : { depth }) });
    };
    switch (block.kind) {
      case "examples": {
        const turns = exampleTurns(text, character, user);
        if (turns.length === 0) unparsed.push(index);
        else for (const turn of turns) add(turn.role, "beforeHistory", turn.text);
        break;
      }
      case "depth": {
        const depth = Number(depthPrompt.depth ?? -1);
        const role = String(depthPrompt.role ?? "");
        if (!Number.isInteger(depth) || depth < 0 || !["system", "user", "assistant"].includes(role)) unparsed.push(index);
        else add(role as PromptRole, "atDepth", text, depth);
        break;
      }
      case "history":
        add("system", "afterHistory", text);
        break;
      default:
        add((block.role as PromptRole | undefined) ?? "system", "beforeHistory", text);
    }
  });
  return { messages, unparsed };
}
