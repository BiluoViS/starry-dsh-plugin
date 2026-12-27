import { checkPromptTextBudget } from "./local-prompt-limits.js";

/** Only this projection crosses the fixed-edition compile boundary. No card, session, or history. */
export interface FixedCompileInput {
  blocks: { kind: string; text: string }[];
  user: string;
  description: string;
  variables: Record<string, string>;
  chat: Record<string, string | number>;
  now: string;
  rules: { pattern: string; flags: string; replacement: string }[];
}

export interface FixedCompileResult {
  texts: string[];
  description: string;
  warnings: string[];
}

export type FixedCompiler = (input: FixedCompileInput) => Promise<FixedCompileResult>;

export class FixedCompileError extends Error {}

const chatFields = ["message_count", "idle_duration", "last_message", "last_user_message",
  "last_char_message", "input", "snapshot_version"] as const;
const aliases = new Map(chatFields.flatMap(key => [[key, key] as const, [key.replaceAll("_", ""), key] as const]));

function string(value: unknown): string {
  if (typeof value !== "string") throw new FixedCompileError("本机编译输入格式无效");
  return value;
}

// Rust str::trim uses Unicode White_Space (not JavaScript's BOM-inclusive trim).
const trimRust = (value: string) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");

export function projectFixedCompile(input: FixedCompileInput, edition: string): FixedCompileInput {
  const chat: FixedCompileInput["chat"] = Object.create(null);
  const variables: FixedCompileInput["variables"] = Object.create(null);
  const blocks = input.blocks.map(block => ({ kind: string(block.kind), text: string(block.text) }));
  const description = string(input.description);
  // This is a disclosure filter, NOT a macro evaluator. Never follow references
  // in card content, variable values, chat text, replacements or inactive branches.
  for (const template of [...blocks.map(block => block.text), description]) {
    const stack: number[] = [];
    for (const match of template.matchAll(/\{\{(?!\{)|\}\}/gu)) {
      if (match[0] === "{{") {
        if (stack.length >= 64) throw new FixedCompileError("本机编译的宏嵌套过深");
        stack.push(match.index + 2);
        continue;
      }
      const start = stack.pop();
      if (start === undefined) continue;
      const macro = template.slice(start, match.index);
      const lower = trimRust(macro).replace(/[A-Z]/g, letter => letter.toLowerCase());
      if (lower === "chat_id" || lower === "chatid") throw new FixedCompileError("本机编译不传送会话 ID，请移除会话 ID 引用");
      const field = aliases.get(lower);
      const arg = /^getvar::([\s\S]*)$/i.exec(macro)?.[1];
      const variable = arg === undefined ? undefined : trimRust(arg);
      const directVariable = variable !== undefined && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(variable) ? variable : undefined;
      if (!field && !directVariable) continue;
      if (stack.length) throw new FixedCompileError("本机编译不传送条件或嵌套宏中的会话字段和变量，请改用直接引用");
      if (directVariable && Object.hasOwn(input.variables, directVariable)) variables[directVariable] = string(input.variables[directVariable]);
      if (!field) continue;
      if (field === "snapshot_version") { chat[field] = edition; continue; }
      if (!Object.hasOwn(input.chat, field)) continue;
      const value = input.chat[field];
      if (field === "message_count" || field === "idle_duration") {
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new FixedCompileError("会话计数无效");
        chat[field] = value;
      } else {
        const content = string(value);
        if (Buffer.byteLength(content) > 128 << 10) throw new FixedCompileError("本机编译引用的消息超过 128 KiB，请缩短文本");
        chat[field] = content;
      }
    }
  }
  const rules = input.rules.map(rule => ({
    pattern: string(rule.pattern), flags: string(rule.flags), replacement: string(rule.replacement),
  }));
  return { blocks, user: string(input.user), description, variables, chat, now: string(input.now), rules };
}

// Re-project at serialization even if a caller bypasses ConversationConfig.
export function fixedCompileBody(input: FixedCompileInput, edition: string): string {
  const body = JSON.stringify(projectFixedCompile(input, edition));
  if (Buffer.byteLength(body) > 1 << 20) throw new FixedCompileError("本机编译请求超过 1 MiB，请缩短预设或引用的文本");
  return body;
}

export function fixedCompileResult(response: Record<string, unknown>, blocks: FixedCompileInput["blocks"]): FixedCompileResult {
  const result = response.result as Partial<FixedCompileResult> | null;
  if (response.ok !== true || Object.keys(response).length !== 2 || !result || Object.keys(result).length !== 3 ||
      !Array.isArray(result.texts) || result.texts.length !== blocks.length ||
      !result.texts.every((text, index) => typeof text === "string" && (blocks[index]?.kind !== "role" || text.trim())) ||
      typeof result.description !== "string" || !Array.isArray(result.warnings) || !result.warnings.every(text => typeof text === "string")) {
    throw new FixedCompileError("本机 Rust 编译返回格式无效，请确认组件版本一致");
  }
  checkPromptTextBudget(result.texts);
  checkPromptTextBudget([result.description]);
  return { texts: result.texts, description: result.description, warnings: result.warnings };
}
