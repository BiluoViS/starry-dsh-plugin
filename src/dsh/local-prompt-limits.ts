// DSH's existing UTF-16 bound is independent of the Rust transport ceiling.
export const MAX_PROMPT_TEXT_LENGTH = 24_000;
export const MAX_PROMPT_TOTAL_LENGTH = 96_000;
export class PromptOutputLimitError extends Error {
  constructor() { super("prompt output exceeds limit"); }
}
export function checkPromptTextBudget(texts: readonly string[]): number {
  let total = 0;
  for (const text of texts) {
    total += text.length;
    if (text.length > MAX_PROMPT_TEXT_LENGTH || total > MAX_PROMPT_TOTAL_LENGTH) throw new PromptOutputLimitError();
  }
  return total;
}
