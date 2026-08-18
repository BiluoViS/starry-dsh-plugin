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
 * - `id`/`source` are opaque host bookkeeping; the core must not read or modify them.
 * - Note: tool results are NOT a standalone `role:"tool"` — they are
 *   `tool-result` blocks inside a `user` message (wire-level expansion is the
 *   host adapter's job, not the contract's).
 */
export interface CanonicalMessage {
  id?: string;
  role: CanonicalRole;
  content: CanonicalBlock[];
  source?: unknown;
}

/** Budget the host hands to the core so it can stay inside the window. */
export interface RewriteBudget {
  /** Model context window in tokens. */
  contextWindow: number;
  /** Host's own estimate of the request before injection (chars/4 heuristic). */
  currentEstimate: number;
  /** Injection budget ratio; defaults to 0.7. */
  injectRatio?: number;
}

export interface RewriteRequest {
  characterCardId?: string;
  /**
   * Worldbooks to inject, in priority order (CONTRACT.md §2).
   *
   * Array order IS the injection priority: earlier books assemble first and win
   * position conflicts, and trimming (§3.5) drops entries from the tail first.
   * Empty array / absent = no worldbook injection.
   */
  worldbookIds?: string[];
  /**
   * @deprecated Superseded by {@link worldbookIds} (CONTRACT.md §2.1). Kept in
   * the type so a caller pinned to the old shape still typechecks; the core
   * treats a lone `worldbookId` as a single-element `worldbookIds`.
   */
  worldbookId?: string;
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
