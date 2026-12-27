// Bounded local DSH preset rule preview; match the signed fixed compiler's
// one-pass replacement grammar, not the retired Dart asset-mode adapter.
import { parentPort, workerData } from "node:worker_threads";
import { MAX_PROMPT_TEXT_LENGTH, MAX_PROMPT_TOTAL_LENGTH, PromptOutputLimitError } from "./local-prompt-limits.js";
import { validPresetRuleContract } from "./local-regex-contract.js";

function appendReplacement(source: string, captures: RegExpExecArray, append: (text: string) => void): void {
  // A captured value is inert; $0 remains literal and named replacement is forbidden.
  for (let at = 0; at < source.length;) {
    if (source.slice(at, at + 9).toLowerCase() === "{{match}}") {
      append(captures[0]); at += 9; continue;
    }
    if (source[at] === "$") {
      if (source[at + 1] === "$") { append("$"); at += 2; continue; }
      if (source[at + 1] === "&") { append(captures[0]); at += 2; continue; }
      const digits = /^[0-9]{1,2}/.exec(source.slice(at + 1, at + 3))?.[0];
      let matched = false;
      if (digits) {
        for (let n = digits.length; n >= 1; n--) {
          const index = Number(digits.slice(0, n));
          if (index > 0 && index < captures.length) {
            append(captures[index] ?? ""); at += n + 1; matched = true; break;
          }
        }
      }
      if (matched) continue;
    }
    const start = at++;
    while (at < source.length && source[at] !== "$" && source[at] !== "{") at++;
    append(source.slice(start, at));
  }
}

try {
  const { texts, rule } = workerData as { texts: unknown[]; rule: { pattern: string; flags: string; replacement: string } };
  if (!Array.isArray(texts) || texts.some(text => typeof text !== "string" || text.length > MAX_PROMPT_TEXT_LENGTH) ||
      !rule || typeof rule.pattern !== "string" || typeof rule.flags !== "string" ||
      typeof rule.replacement !== "string" || !validPresetRuleContract(rule)) throw new Error("Invalid editor input");
  const global = rule.flags.includes("g");
  // Scan with a cursor, stopping after the first match without g. Charge every
  // literal and replacement segment before append, never allocate a partial giant result.
  const expression = new RegExp(rule.pattern, global ? rule.flags : rule.flags + "g");
  let total = 0;
  const output: string[] = [];
  for (const text of texts as string[]) {
    if (/[\uD800-\uDFFF]/u.test(text)) throw new Error("Invalid scalar input");
    expression.lastIndex = 0;
    const parts: string[] = [];
    let length = 0, previousEnd = 0;
    const append = (part: string) => {
      length += part.length; total += part.length;
      if (length > MAX_PROMPT_TEXT_LENGTH || total > MAX_PROMPT_TOTAL_LENGTH) throw new PromptOutputLimitError();
      if (part) parts.push(part);
    };
    let found: RegExpExecArray | null;
    while ((found = expression.exec(text)) !== null) {
      append(text.slice(previousEnd, found.index));
      appendReplacement(rule.replacement, found, append);
      previousEnd = found.index + found[0].length;
      if (!global) break;
      if (found[0].length === 0) {
        const code = text.codePointAt(previousEnd);
        expression.lastIndex = previousEnd + (expression.unicode && code !== undefined && code > 0xFFFF ? 2 : 1);
      }
    }
    append(text.slice(previousEnd));
    const value = parts.join("");
    if (/[\uD800-\uDFFF]/u.test(value)) throw new Error("Invalid scalar output");
    output.push(value);
  }
  parentPort?.postMessage({ ok: true, value: { texts: output, warnings: [] } });
} catch (error) {
  parentPort?.postMessage({ ok: false, error: error instanceof PromptOutputLimitError ? "output_limit" : "invalid_input" });
}
