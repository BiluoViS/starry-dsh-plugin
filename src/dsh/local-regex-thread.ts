// The only Node worker here is a bounded local regex editor. It never loads the
// retired Dart bundle and cannot resolve a role or read a Workspace.
import { parentPort, workerData } from "node:worker_threads";

try {
  const { texts, rule } = workerData as { texts: unknown[]; rule: Record<string, unknown> };
  if (!Array.isArray(texts) || texts.some(text => typeof text !== "string" || text.length > 24_000) ||
      !rule || typeof rule.pattern !== "string" || typeof rule.flags !== "string" ||
      typeof rule.replacement !== "string") throw new Error("Invalid editor input");
  const expression = new RegExp(rule.pattern, rule.flags);
  const replacement = rule.replacement.replace(/\{\{match\}\}/gi, "$&");
  const output = (texts as string[]).map(text => {
    const value = text.replace(expression, replacement);
    if (value.length > 24_000) throw new Error("Editor regex output exceeds limit");
    return value;
  });
  parentPort?.postMessage({ ok: true, value: { texts: output, warnings: [] } });
} catch {
  parentPort?.postMessage({ ok: false });
}
