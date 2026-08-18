/**
 * Canonical wire types for the Starry rewrite contract (CONTRACT.md §2).
 *
 * Host-agnostic: `messages` is the normalized shape every host adapter
 * converts into and out of. Blocks are opaque to the client — the Starry
 * core may reorder messages and rearrange system text blocks, but must not
 * parse or modify tool-call / tool-result / reasoning internals.
 */

/** Opaque content block. The client never inspects beyond `type`/`text`. */
export type CanonicalBlock =
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  // opaque: id/name/arguments pass through untouched
  | { type: "tool-call"; id: string; name: string; arguments: string }
  // opaque: toolCallId/content/isError pass through untouched
  | { type: "tool-result"; toolCallId: string; content: unknown; isError?: boolean };

export type CanonicalRole = "system" | "user" | "assistant";

/**
 * One normalized message.
 * - `id` is REQUIRED: it is the host's message identity and the plugin always
 *   supplies one (synthesizing a stable id when DSH itself has none).
 * - Synthetic ids (`starry:<sessionId|nosession>:<arrayIndex>`, produced by
 *   `ensureMessageIds` when the host gives none or an empty one) are POSITIONAL
 *   PLACEHOLDERS, not durable identities: unique within a single request, and
 *   stable across repeated requests of the same session only while positions do
 *   not move. Editing, deleting or reordering the history changes the synthetic
 *   id of the same logical message, silently and without any error. Therefore a
 *   synthetic id MUST NOT be used as a cross-request persistent identity —
 *   never as a cache key, a variable-scope key, or a ledger/persistence primary
 *   key. Only host-provided ids may back those uses; a host-provided id always
 *   wins and is never rewritten by the plugin.
 * - `id`/`source` are opaque host bookkeeping: the core must not interpret or
 *   modify them, but MUST pass them through verbatim, so the host can match a
 *   rewritten message back to its own record.
 * - Note: tool results are NOT a standalone `role:"tool"` — they are
 *   `tool-result` blocks inside a `user` message (wire-level expansion is the
 *   host adapter's job, not the contract's).
 */
export interface CanonicalMessage {
  id: string;
  role: CanonicalRole;
  content: CanonicalBlock[];
  source?: unknown;
}

/** Budget the host hands to the core so it can stay inside the window. */
export interface RewriteBudget {
  /** Model context window in tokens. */
  contextWindow: number;
  /** Host's own estimate of the request before injection, in the host's own yardstick (see below). */
  currentEstimate: number;
  /** Injection budget ratio; defaults to 0.7. */
  injectRatio?: number;
  /**
   * Characters per token. Default 4 (the DSH rule).
   *
   * This and the two overheads below are token-estimation constants that travel
   * as DATA rather than being baked into the core: the core must measure with
   * the host's yardstick, and a different host means a different yardstick.
   */
  charsPerToken?: number;
  /** Structural overhead counted per content block. Default 4 (the DSH rule). */
  blockOverhead?: number;
  /** Structural overhead counted per message. Default 4 (the DSH rule). */
  messageOverhead?: number;
}

export interface RewriteRequest {
  characterCardId?: string;
  /**
   * Worldbooks to inject (CONTRACT.md §2).
   *
   * Array order is NOT a book-level priority: it does not decide which book
   * survives, and it does not carve the budget up between books.
   *
   * It is ONLY the order in which entries are flattened. That flattening order
   * becomes each entry's `sourceOrder`, which sits second-to-last in the
   * admission comparator (§3.5), so array order takes effect purely as a
   * tie-break between entries that share the same `insertion_order`.
   *
   * Hard requirement on the endpoint shell: flatten STRICTLY in array order.
   * Loading entries by iterating a map/set leaves `sourceOrder` unstable, so the
   * same input can produce different injection orders — and fail-open (§7)
   * silently hides the drift instead of surfacing an error.
   *
   * Empty array / absent = no worldbook injection.
   */
  worldbookIds?: string[];
  messages: CanonicalMessage[];
  budget?: RewriteBudget;
}

export interface RewriteResult {
  /** Rewritten messages; all system entries belong to the system section group. */
  messages: CanonicalMessage[];
  /** True when injection actually happened this call. */
  injected?: boolean;
  /** True when injection was trimmed to fit the budget. */
  trimmed?: boolean;
}

/** Outcome classification the host adapter uses to decide fail-open behavior. */
export type RewriteFailureKind =
  /** Network error, timeout, or 5xx — silent fail-open. */
  | "unavailable"
  /** 400 schema/version mismatch — fail-open + warn. */
  | "bad-request"
  /** 401 bad key — fail-open + warn (re-authorize hint). */
  | "unauthorized"
  /** 404 unknown card/worldbook — fail-open + warn. */
  | "not-found";

export interface RewriteFailure {
  kind: RewriteFailureKind;
  status?: number;
  message: string;
}
