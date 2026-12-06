/**
 * External injection allowance helpers (CONTRACT.md §3.5).
 *
 * The endpoint allocates whole worldbook entries within the supplied share.
 * Its fixed cost is ceil(content.trim().length / 4) + 4 in UTF-16 code units;
 * optional wire estimation constants do not change that cost. The model host
 * remains responsible for its final context budget.
 */

/** Fixed text-density estimate used until exact tokenization is needed. */
export const CHARS_PER_TOKEN = 4;
/** Per-block structural overhead for JSON framing and type tags. */
export const BLOCK_OVERHEAD = 4;
/** Per-message structural overhead. */
export const MESSAGE_OVERHEAD = 4;
/** Host policy reference only; not deducted from the endpoint allowance. */
export const SAFETY_MARGIN_RATIO = 0.05;
/** Host policy reference only; not a cap on the endpoint allowance. */
export const HOST_THRESHOLD_RATIO = 0.8;
/** Default injection budget ratio when the request carries none. */
export const DEFAULT_INJECT_RATIO = 0.7;

export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD;
}

/**
 * Worldbook allowance for valid endpoint budget inputs, in tokens.
 * `max(0, floor(injectRatio × window) − currentEstimate)`.
 * Zero rejects budgeted entries; ignoreBudget entries can bypass the share.
 * This is not a guarantee that the final model request fits its context.
 */
export function availableInjectionTokens(
  contextWindow: number,
  currentEstimate: number,
  injectRatio: number = DEFAULT_INJECT_RATIO,
): number {
  const cap = Math.floor(injectRatio * contextWindow);
  return Math.max(0, cap - currentEstimate);
}
