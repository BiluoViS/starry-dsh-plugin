/**
 * Budget math (CONTRACT.md §3.5).
 *
 * The Starry core measures with the HOST's token yardstick so its trimming
 * decision is authoritative — no post-hoc check, no resend. The yardstick is
 * three constants (chars per token + per-block overhead + per-message
 * overhead); they travel on the wire as the optional `budget.charsPerToken` /
 * `budget.blockOverhead` / `budget.messageOverhead` fields precisely because a
 * different host means a different yardstick. The values below are the DSH
 * defaults those fields fall back to when a request omits them.
 */

/** Fixed text-density estimate used until exact tokenization is needed. */
export const CHARS_PER_TOKEN = 4;
/** Per-block structural overhead for JSON framing and type tags. */
export const BLOCK_OVERHEAD = 4;
/** Per-message structural overhead. */
export const MESSAGE_OVERHEAD = 4;
/** Safety margin absorbing estimate drift (fraction of context window). */
export const SAFETY_MARGIN_RATIO = 0.05;
/** Host-side compression threshold the budget must stay under. */
export const HOST_THRESHOLD_RATIO = 0.8;
/** Default injection budget ratio when the request carries none. */
export const DEFAULT_INJECT_RATIO = 0.7;

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

/**
 * Token headroom available for injection, in tokens.
 * `min(hostThreshold, injectRatio) × window − currentEstimate − margin`.
 * Never negative — zero headroom means "inject nothing".
 */
export function availableInjectionTokens(
  contextWindow: number,
  currentEstimate: number,
  injectRatio: number = DEFAULT_INJECT_RATIO,
): number {
  const cap = Math.min(HOST_THRESHOLD_RATIO, injectRatio) * contextWindow;
  const margin = SAFETY_MARGIN_RATIO * contextWindow;
  return Math.max(0, Math.floor(cap - currentEstimate - margin));
}
