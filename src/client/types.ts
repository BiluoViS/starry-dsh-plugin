/**
 * Canonical wire types for the Starry injection contract (CONTRACT.md §2).
 *
 * Host-agnostic: nothing here mentions DSH. A host adapter converts its own
 * session shape into an {@link ResolveInjectionsRequest} and places the returned
 * content into its own channels.
 *
 * Note what is NOT here: there is no message array, and no "rewritten messages"
 * response. The service answers *what to inject*; it never sees or rewrites the
 * conversation. That asymmetry is the whole design — see §3.6.
 */

/** Budget the host hands to the core so it can stay inside the window. */
export interface InjectionBudget {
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

/**
 * Request for the injection resolve call (CONTRACT.md §2, §3.6).
 *
 * NO history travels. The core answers "what should be injected", and the host
 * places that content in its own durable channels. On DSH the card text becomes
 * a system-prompt section and each entry becomes a session event, which is what
 * makes the injection satisfy the host's model-visible ⟺ logged invariant.
 */
export interface ResolveInjectionsRequest {
  /** Explicit conversation selection, with its library scope retained. */
  assetLocators?: string[];
  /** Character card to render. Empty/absent = no card in the response. */
  /**
   * Absolute directory this step is running in.
   *
   * The preferred form: the planner owns binding resolution, so the host says
   * only where it is and never decides which card applies. Mutually exclusive
   * with `characterCardId` / `worldbookIds` -- the service REJECTS a request
   * carrying both rather than picking one, because a precedence rule would be
   * a second binding authority and the symptom of two authorities disagreeing
   * is the model answering as the wrong character.
   *
   * Send the path as the host knows it. Normalization and longest-segment
   * matching happen in the planner; a host pre-folding case would lose real
   * matches on POSIX, where case is significant.
   */
  workspacePath?: string;
  /**
   * Host-native workspace id, when the host has one. Diagnostics and
   * recognising a moved workspace only -- never the lookup key. Requires
   * `workspacePath`; sent alone the service rejects it.
   */
  workspaceId?: string;
  /**
   * Model for this step, when known. Does NOT replace `budget`: a budget
   * needs `currentEstimate`, which only the host can measure.
   */
  model?: string;
  /**
   * @deprecated Prefer `workspacePath`. Naming resources directly makes the
   * caller the binding authority, which is what 9.1 moved into the planner.
   */
  characterCardId?: string;
  /**
   * Worldbooks to draw entries from.
   *
   * Array order is NOT a book-level priority: it does not decide which book
   * survives, and it does not carve the budget up between books.
   *
   * It is ONLY the order in which entries are flattened. That flattening order
   * becomes each entry's `sourceOrder`, which sits second-to-last in the
   * admission comparator (§3.5), so array order takes effect purely as a
   * tie-break between entries that share the same `insertion_order`.
   *
   * Hard requirement on the service: flatten STRICTLY in array order. Loading
   * entries by iterating a map/set leaves `sourceOrder` unstable, so the same
   * input can produce different injection orders — and fail-open (§7) silently
   * hides the drift instead of surfacing an error.
   *
   * Empty array / absent = no worldbook injection.
   */
  worldbookIds?: string[];
  /**
   * The NEW user text of this step — the only thing keyword matching looks at
   * by default.
   *
   * Absent/empty means "no fresh text", so only constant entries can apply.
   * This replaces the full message array: positions inside the history belong
   * to the host's own log, so the core never needs to see the conversation.
   */
  probe?: string;
  /**
   * Entries already injected, as `"<book>:<uid>"` — excluded from the response.
   *
   * `uid` is the entry's IDENTITY; `key` is merely the keyword that matched
   * this time, so the same entry hit through a different keyword would produce
   * a different token and be injected twice. Constant entries are excluded
   * too: once an entry is in the durable log, re-injecting it is duplication,
   * not persistence (CONTRACT.md §3.6).
   */
  alreadyInjected?: string[];
  /** Versioned role exclusions: JSON arrays of book, UID and body digest (null if the old body is unknown). */
  alreadyInjectedContent?: string[];
  budget?: InjectionBudget;
  recall?: InjectionRecall;
}

/**
 * Per-request override of the book-level lexical-recall knobs (CONTRACT.md 3.7).
 *
 * The service already parsed and honoured these; the plugin simply had no way to
 * express them, so the contract's promise that a host may tune recall centrally
 * was unreachable from the only host there is. Omitted fields fall back to the
 * book-level values.
 *
 * There is deliberately no `enabled` flag: recall always runs, because it fixes
 * Chinese keyword matching rather than adding an optional feature. The service
 * REJECTS a stale `enabled` with 400 instead of ignoring it -- silently
 * accepting it would let a host believe recall was off while entries kept being
 * injected.
 */
export interface InjectionRecall {
  /** Drops near-zero-score noise. Must be >= 0. */
  minScore?: number;
  /** Caps how many recall-only entries one turn may add. Must be >= 0. */
  maxCandidates?: number;
}
/** One worldbook entry the core selected for injection. */
export interface ResolvedEntry {
  /** Book the entry came from (`card:embedded` for card-attached entries). */
  book: string;
  /**
   * The entry's identity within its book; half of the dedupe token.
   *
   * Always a string, never a number. SillyTavern writes small integers, but
   * hand-authored books use slugs like `"intro-a"`, so the identity is free-form
   * text and must be compared as text — parsing it as a number would collapse
   * distinct entries.
   */
  uid: string;
  /** Model-facing entry text, ready to use verbatim. */
  content: string;
  /** Digest of the emitted body, present for a versioned role resolve. */
  contentDigest?: string;
  /** The entry's `insertion_order`, ascending (CONTRACT.md §3.5). */
  insertionOrder: number;
  /**
   * The keyword that matched, or absent for a constant entry.
   *
   * Presentation only — never an identity. Dedupe keys off `uid` because the
   * same entry can match through different keywords on different turns.
   */
  key?: string;
}

/** The rendered character card. `systemText` is finished text, not a template to assemble. */
export interface ResolvedCard {
  name: string;
  systemText: string;
}

/**
 * Why a resolve produced what it produced (CONTRACT.md 6).
 *
 * An empty result has two very different causes, and only the host can tell the
 * user which: nothing is bound to this workspace (a configuration state), or
 * something is bound and no entry matched this turn (normal operation).
 */
export type ResolveOutcome = "noBinding" | "resolved";

/** Response of the resolve call: what to inject, in injection order. */
export interface ResolveInjectionsResult {
  /** The card to place in the host's system prompt, or null when none applies. */
  card: ResolvedCard | null;
  /** Entries to append, already ordered; may be empty. */
  entries: ResolvedEntry[];
  /**
   * Optional so an older service that predates the field still parses; treat an
   * absent value as unknown rather than as "resolved", which would assert a
   * configuration state nobody reported.
   *
   * Diagnostics only. Never branch injection on this -- what to inject is still
   * decided by `card` and `entries` alone.
   */
  outcome?: ResolveOutcome;
}

/** Outcome classification the host adapter uses to decide fail-open behavior. */
export type InjectionFailureKind =
  /** Network error, timeout, or 5xx — silent fail-open. */
  | "unavailable"
  /** 400 schema/version mismatch — fail-open + warn. */
  | "bad-request"
  /** 401 bad key — fail-open + warn (re-authorize hint). */
  | "unauthorized"
  /** 404 unknown card/worldbook — fail-open + warn. */
  | "not-found";

export interface InjectionFailure {
  kind: InjectionFailureKind;
  status?: number;
  message: string;
}

/**
 * What the health probe learned about the local service (CONTRACT.md §3.7).
 *
 * Four states, because four different things go wrong and each needs different
 * advice from the user:
 *
 *   * `offline`      — nothing answered. Starry is not running.
 *   * `not-signed-in`— answered, but nothing is bound to serve from.
 *   * `unauthorized` — answered 401. The key no longer matches; re-authorize.
 *   * `ready`        — serving. `account` names who, when signed in.
 *
 * The middle state is only reachable because the service outlives the session,
 * and since the device library became permanent it no longer means "signed out":
 * a signed-out app with cards answers `ready`, with no account named.
 */
export type InjectionHealthState =
  | "ready"
  | "not-signed-in"
  | "unauthorized"
  | "offline";

export interface InjectionHealthAccount {
  /** Shown so the user can confirm *which* account is connected. */
  displayName: string;
  /**
   * Opaque per-account handle.
   *
   * Compared, never parsed: a change means "different account, drop caches".
   */
  accountRef: string;
}

export interface InjectionHealthAssets {
  characterCards: number;
  worldbooks: number;
}

/** A health reading, ready to render. */
export interface InjectionHealth {
  state: InjectionHealthState;
  /** Present only when `state === "ready"`. */
  account?: InjectionHealthAccount;
  /** Present only when `state === "ready"`. */
  assets?: InjectionHealthAssets;
  /** Diagnostic detail for the non-ready states; never shown as primary copy. */
  message?: string;
  /** When the reading was taken, epoch ms. */
  checkedAt: number;
}

/**
 * One asset a profile binds (CONTRACT.md 7).
 *
 * `locator` is carried whole rather than as a bare id: the same character id
 * can exist in both the device library and an account library, so "use whichever
 * library is open" is precisely the path that quietly serves the wrong card.
 */
export interface BindingAsset {
  locator: string;
  role: string;
  resourceType?: string;
  resourceId?: string;
}

/** A named set of assets that can be attached to workspace paths. */
export interface BindingProfile {
  id: string;
  name: string;
  /** Whether this profile answers workspaces matching no explicit binding. */
  isDefault: boolean;
  assets: BindingAsset[];
}

/**
 * One workspace path bound to a profile.
 */
export interface WorkspaceBinding {
  /** The normalization key matching compares against; not for display. */
  normalizedPath: string;
  profileId: string;
  /**
   * The path as the user typed it. Shown instead of `normalizedPath` because
   * the key is case-folded on Windows and stripped of trailing separators --
   * showing that back would look like the app had mangled their path.
   */
  displayPath?: string;
  workspaceId?: string;
}

/**
 * One broken binding the service chose to ignore rather than act on.
 *
 * These are bindings the writer could not apply (a missing profile, a missing
 * asset, an unreadable locator, …). The service still serves from the rest of
 * the view, so this is a *diagnostic* row, not a failure: the host should say
 * "N bindings were ignored" without ever echoing what they pointed at.
 *
 * Deliberately narrow fields. The wire entry may carry paths, resource keys,
 * or asset content; the host boundary keeps only what a status line needs:
 *   - `safeId`    an opaque 12-hex handle the user can quote back in support;
 *   - `reason`     a short stable machine string the service owns;
 *   - `profileId` the profile the binding pointed at, when the writer had one.
 *
 * Never carry a locator, path, key, or asset body off this boundary. An unknown
 * `reason` is accepted as a plain string: the service may add new reasons
 * without breaking an older host, which should surface the count and the raw
 * reason rather than drop the row.
 */
export interface IgnoredBrokenBinding {
  /** Opaque 12-hex handle; safe to log and show, not a path or a key. */
  safeId: string;
  /**
   * Stable machine string from the service (e.g. `missing_profile`).
   *
   * Free-form on purpose: a host must not reject a reason it has not heard of,
   * because that would turn a forward-compatible diagnostic into a
   * bad-response and hide every broken binding behind "service offline".
   */
  reason: string;
  /** Profile the binding pointed at, when the writer had one. */
  profileId?: string;
}

/**
 * Aggregate of broken bindings the service chose to ignore.
 *
 * Optional on the wire so an older service that predates the field still
 * parses; treat an absent value as "no broken bindings" rather than as unknown.
 */
export interface IgnoredBrokenBindings {
  /** Total number of ignored bindings. MUST equal `entries.length` when both travel. */
  count: number;
  /** The ignored bindings themselves, desensitized by the host boundary. */
  entries: IgnoredBrokenBinding[];
}

/**
 * The read-only bindings view served on the loopback port.
 *
 * Read-only is structural, not a policy note: there is exactly one writer of
 * bindings -- the Flutter control plane -- and the endpoint offers no way to
 * become a second one. A host that wants a binding changed goes to the control
 * plane that owns it.
 */
export interface BindingsView {
  profiles: BindingProfile[];
  workspaces: WorkspaceBinding[];
  /**
   * Wire values of the libraries currently open.
   *
   * A binding whose locator names a library absent from this list is the
   * `library_unavailable` case: correctly configured, temporarily unusable.
   * Carried so a diagnostics row can say *why* without probing.
   */
  openLibraries: string[];
  /**
   * Broken bindings the service ignored rather than applied.
   *
   * Optional: an older service omits this entirely, which reads as "no broken
   * bindings". When present, the host boundary has already stripped every
   * field except `count` and per-entry `safeId`/`reason`/`profileId` -- never a
   * path, locator, key, or asset body.
   */
  ignoredBrokenBindings?: IgnoredBrokenBindings;
}
