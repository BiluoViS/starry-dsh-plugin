/**
 * @starry/dsh-plugin — DeepSeek Harness adapter.
 *
 * Hangs a listener on DSH's official `llm/stream` waterfall (the one seam
 * every LLM call passes through — agent loop, subagents, no bypass), sends
 * the request to the local Starry service for full-prompt injection and
 * reordering, and restores the rewritten result. Never breaks the request:
 * any failure falls back to the original options (CONTRACT.md §7).
 *
 * Seam rules (verified against dsh-llm):
 * - The agent loop consumes `for await (const chunk of stream)` — the
 *   listener MUST return an async generator synchronously, never an async
 *   function (a Promise would break iteration).
 * - `options` is deep-frozen — restore builds a NEW object, never mutates.
 * - Adapter selection happens before the waterfall, so provider/model routing
 *   is untouched; only content is rewritten.
 */
import { dirname, join } from "node:path";
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import { installSettingsSection, settingsNamespace } from "@deepseek-ai/dsh-settings";
import {
  DEFAULT_INJECT_RATIO,
  EndpointDiscovery,
  callRewrite,
  pluginFingerprint,
  splitSystemMessages,
  writePendingAuth,
} from "../client/index.js";
import type {
  CanonicalMessage,
  RewriteFailure,
  RewriteResult,
  RewriteBudget,
} from "../client/index.js";
import {
  isEmptyBinding,
  resolveBinding,
} from "./session-binding.js";
import type { BindableSession, StarryBinding } from "./session-binding.js";

export const name = "starry";
/**
 * Only the service whose seam this middleware hangs on.
 *
 * `settings` is deliberately absent: `installSettingsSection` opens its own
 * `ctx.inject(["settings"], ...)` sub-scope, so the namespace is registered
 * without this fiber having to depend on the service.
 *
 * `tokenMeter` / `sessions` are absent for a harder reason — this deployment
 * exposes neither, and cordis leaves a fiber PENDING forever while a declared
 * service never arrives, which would stop `apply` from ever running. Budget
 * measurement reads both defensively and degrades when they are missing.
 */
export const inject = ["llm"];

/** Settings namespace carrying the Starry middleware configuration. */
const STARRY_SETTINGS_NAMESPACE = settingsNamespace("starry");
/**
 * Schema of the Starry settings section (schema defaults → cordis base → user).
 *
 * These are DEFAULTS FOR NEW SESSIONS, not a global injection source: a session
 * copies them into its own binding when it is created, and editing them later
 * leaves existing sessions untouched. Per-session bindings live on the session
 * itself (see `session-binding.ts`).
 *
 * The legacy single-value keys (`characterCardId` / `worldbookId`) are still
 * accepted so an existing configuration keeps working; `migrateSettings`
 * folds them into the new fields. They are marked deprecated rather than
 * removed because a user's `cordis.patch.yml` may still carry them, and a
 * schema that rejects unknown-but-previously-valid keys would fail the whole
 * namespace validation rather than the one stale field.
 */
const STARRY_SETTINGS_SCHEMA = z.object({
  defaultCharacterCardId: z.string().default(""),
  defaultWorldbookIds: z.array(z.string()).default([]),
  injectRatio: z.number().min(0).max(1).default(DEFAULT_INJECT_RATIO),
  /**
   * Manual endpoint override. Normally BOTH SHOULD STAY EMPTY: the Starry app
   * writes `{ port, apiKey }` to its discovery file and the adapter picks that
   * up automatically (CONTRACT.md §4-5), which is why there is no HTTP route to
   * mint a key — creation lives inside the app.
   *
   * These exist for the cases discovery cannot cover: Starry reachable at
   * another host or port, an installation whose discovery file is somewhere
   * non-standard, or a compatible service run by hand.
   *
   * Both are required together. A half-filled override (base URL but no key,
   * or the reverse) is IGNORED rather than half-applied, because sending a
   * keyless request would just draw a 401 that fail-open would swallow — the
   * user would see "no injection" with nothing explaining why. `resolveEndpoint`
   * logs that case instead of silently degrading.
   */
  baseUrl: z.string().default(""),
  apiKey: z.string().default(""),
  /**
   * Per-session bindings, keyed by session id.
   *
   * Declared in the schema (rather than relying on the settings layer tolerating
   * undeclared keys) so the shape is validated on write and survives a future
   * tightening of that tolerance. The browser writes one entry through
   * `settings.mutate` with `path: ["bindings", sessionId]`, which is the only
   * host-reachable write channel available to a plugin: the RPC method table is
   * hardcoded like the settings whitelist, so no `session.append`-style method
   * can be contributed from here.
   */
  bindings: z.dict(z.object({
    characterCardId: z.string().default(""),
    worldbookIds: z.array(z.string()).default([]),
  })).default({}),
  /** @deprecated migrated into `defaultCharacterCardId`. */
  characterCardId: z.string().default(""),
  /** @deprecated migrated into `defaultWorldbookIds`. */
  worldbookId: z.string().default(""),
});
/** Resolved Starry settings section, after legacy migration. */
interface StarrySettings {
  /** Character card a NEW session starts bound to. */
  defaultCharacterCardId: string;
  /** Worldbooks a NEW session starts bound to; order = entry flatten order, not a book-level priority. */
  defaultWorldbookIds: string[];
  injectRatio: number;
  /** Manual endpoint override; empty means "use discovery". */
  baseUrl: string;
  apiKey: string;
  /** Per-session bindings written by the browser, keyed by session id. */
  bindings: Record<string, StarryBinding>;
}

/** The raw section as stored, which may still carry the pre-migration keys. */
interface StoredStarrySettings {
  defaultCharacterCardId?: string;
  defaultWorldbookIds?: string[];
  injectRatio?: number;
  baseUrl?: string;
  apiKey?: string;
  bindings?: Record<string, { characterCardId?: string; worldbookIds?: string[] }>;
  characterCardId?: string;
  worldbookId?: string;
}

/**
 * Fold the legacy single-value keys into the per-session default fields.
 *
 * An explicit new-field value always wins: once the user edits the settings
 * card (or writes the new keys by hand) the stale keys stop mattering, so a
 * left-over `characterCardId` cannot resurrect itself over a deliberate empty
 * default. Migration is read-time only — nothing is written back, so a
 * downgrade keeps working and the user's file is never rewritten behind their
 * back.
 */
function migrateSettings(stored: StoredStarrySettings): StarrySettings {
  const legacyCard = stored.characterCardId ?? "";
  const legacyWorldbook = stored.worldbookId ?? "";
  const newCard = stored.defaultCharacterCardId ?? "";
  const newWorldbooks = stored.defaultWorldbookIds;

  const bindings: Record<string, StarryBinding> = {};
  const storedBindings = stored.bindings;
  if (storedBindings !== undefined && storedBindings !== null) {
    for (const [sessionId, raw] of Object.entries(storedBindings)) {
      if (raw === undefined || raw === null) continue;
      bindings[sessionId] = {
        characterCardId: raw.characterCardId ?? "",
        worldbookIds: Array.isArray(raw.worldbookIds)
          ? raw.worldbookIds.filter((id) => typeof id === "string" && id.length > 0)
          : [],
      };
    }
  }

  return {
    defaultCharacterCardId: newCard.length > 0 ? newCard : legacyCard,
    defaultWorldbookIds: newWorldbooks !== undefined && newWorldbooks.length > 0
      ? newWorldbooks.filter((id) => id.length > 0)
      : legacyWorldbook.length > 0 ? [legacyWorldbook] : [],
    injectRatio: stored.injectRatio ?? DEFAULT_INJECT_RATIO,
    // Carried through untouched: no legacy equivalent to fold in, and trimming
    // is left to `resolveEndpoint` so the stored value stays what the user typed.
    baseUrl: stored.baseUrl ?? "",
    apiKey: stored.apiKey ?? "",
    bindings,
  };
}

/** Plugin config schema shown by Cordis tooling / validation. */
export const Config = z.object({
  defaultCharacterCardId: z.string().default(""),
  defaultWorldbookIds: z.array(z.string()).default([]),
  injectRatio: z.number().min(0).max(1).default(DEFAULT_INJECT_RATIO),
  endpointFile: z.string().default(""),
  baseUrl: z.string().default(""),
  apiKey: z.string().default(""),
  timeoutMs: z.number().min(50).max(5000).default(300),
  /** @deprecated migrated into `defaultCharacterCardId`. */
  characterCardId: z.string().default(""),
  /** @deprecated migrated into `defaultWorldbookIds`. */
  worldbookId: z.string().default(""),
});

export interface Config {
  /** Character card a NEW session starts bound to. Empty = none. */
  defaultCharacterCardId?: string;
  /** Worldbooks a NEW session starts bound to; order = entry flatten order, not a book-level priority. */
  defaultWorldbookIds?: string[];
  /** Injection budget ratio (CONTRACT.md §3.5, §9). Default 0.7. */
  injectRatio?: number;
  /** Override discovery-file path (defaults per platform). */
  endpointFile?: string;
  /** Manual base URL fallback when no discovery file exists. */
  baseUrl?: string;
  /** Manual key fallback (only with baseUrl). */
  apiKey?: string;
  /** Rewrite call timeout. Default 300ms. */
  timeoutMs?: number;
  /** @deprecated pre-session-binding key; folded into `defaultCharacterCardId`. */
  characterCardId?: string;
  /** @deprecated pre-session-binding key; folded into `defaultWorldbookIds`. */
  worldbookId?: string;
}

/** The llm/stream request envelope as observed by the waterfall. */
interface LlmStreamOptions {
  provider?: string;
  model?: string;
  system?: string;
  messages?: unknown[];
  tools?: unknown;
  sessionId?: string;
  signal?: AbortSignal;
  [key: string]: unknown;
}

interface SessionLike {
  requestContext(): { provider?: string; model?: string; contextWindow?: number } | undefined;
}

/** A token meter able to price a session like DSH's `ctx.tokenMeter`. */
interface TokenMeterLike {
  measure(session: unknown): { totalTokens: number } | undefined;
}

/** The subset of the Cordis context this adapter uses. */
interface AdapterCtx {
  on: (event: string, listener: (...args: any[]) => unknown) => unknown;
  logger: { warn: (msg: string) => void; info: (msg: string) => void };
  tokenMeter?: TokenMeterLike;
  sessions?: { get(id: string): SessionLike | undefined };
}

/** `next` from the llm/stream waterfall: an async iterable of chunks. */
type WaterfallNext = (nextOptions: LlmStreamOptions) => AsyncIterable<unknown>;

const PENDING_WRITE_INTERVAL_MS = 60_000;

export function apply(ctx: Context, config: Config) {
  const adapter = ctx as unknown as AdapterCtx;

  // Runtime configuration lives in the `starry` settings namespace
  // (schema defaults → this cordis entry as base → user settings). The
  // settings section, when mounted, becomes the live source.
  // The cordis entry is the composition `base` the settings card resets to, so
  // it goes through the same legacy migration as the stored section: a profile
  // that still says `characterCardId` keeps working and shows up as the default.
  const entry: StarrySettings = migrateSettings(config);
  let readSection: () => StarrySettings = () => entry;
  installSettingsSection(ctx, STARRY_SETTINGS_NAMESPACE, STARRY_SETTINGS_SCHEMA, entry, {
    setSource: (current) => {
      // The live section may still carry the pre-migration keys, so every read
      // is migrated rather than trusting the stored shape.
      const live = current as () => StoredStarrySettings;
      readSection = () => migrateSettings(live());
    },
    onChange: () => {},
  });
  const source = () => readSection();

  const discovery = new EndpointDiscovery(config.endpointFile ? [config.endpointFile] : undefined);
  const pendingPath = config.endpointFile
    ? join(dirname(config.endpointFile), "pending-auth.json")
    : join(dirname(discovery.firstExistingPath() ?? defaultFirstEndpointPath()), "pending-auth.json");
  let lastPendingWrite = 0;

  const maybeWritePendingAuth = () => {
    const now = Date.now();
    if (now - lastPendingWrite < PENDING_WRITE_INTERVAL_MS) return;
    lastPendingWrite = now;
    try {
      writePendingAuth(pendingPath, {
        pluginId: pluginFingerprint(name, "0.1.0"),
        pluginName: "DeepSeek Harness",
        timestamp: new Date().toISOString(),
      });
      adapter.logger.info(`starry: wrote ${pendingPath}; authorize in the Starry app to enable injection`);
    } catch (error) {
      adapter.logger.warn(`starry: could not write pending-auth: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const on = ctx.on as (event: string, listener: (...args: any[]) => unknown) => unknown;
  on("llm/stream", (options: LlmStreamOptions, next: WaterfallNext) => {
    return (async function* () {
      let rewritten: LlmStreamOptions;
      try {
        rewritten = await rewriteOnce(options, source, config, adapter, discovery, maybeWritePendingAuth);
      } catch (error) {
        // defensive last resort: never break the request
        adapter.logger.warn(`starry: rewrite threw: ${error instanceof Error ? error.message : String(error)}; passing through`);
        yield* next(options);
        return;
      }
      yield* next(rewritten);
    })();
  });

  // NO RETURN VALUE. Cordis treats whatever `apply` returns as the plugin's
  // disposer and runs the fiber's teardown path against it, which retracts
  // every effect installed here — including `settings.register("starry")`,
  // whose registration IS a `ctx.effect`. Returning even an empty cleanup
  // function therefore unregisters the namespace moments after `apply`
  // finishes: `describe()` stops listing `starry`, and the browser's settings
  // scope reports the namespace as `unavailable` forever. Listeners and
  // effects are already disposed with the fiber, so there is nothing to
  // return.
}

/**
 * Tracks which half-filled override we already complained about, so a misconfig
 * is reported once per distinct value instead of on every single request.
 */
let warnedPartialOverride = "";

/**
 * Resolve the Starry endpoint.
 *
 * Precedence — settings, then cordis config, then discovery:
 *
 *   1. settings (`~/.dsh/settings.yaml`) — editable in the UI, takes effect on
 *      the next request with no restart, so it wins over the file that needs one.
 *   2. cordis config (`cordis.patch.yml`) — set by whoever provisioned the
 *      profile; still honoured, just overridable without editing YAML.
 *   3. discovery file written by the Starry app — the normal path.
 *
 * A half-filled override (one field of the pair) is not applied: see the schema
 * comment on `baseUrl`/`apiKey`. It is logged rather than passed through,
 * because fail-open would otherwise turn the 401 into a silent no-injection.
 */
/**
 * Exported for tests: the precedence between settings, cordis config and the
 * discovery file is a behavioural contract, and the half-pair rule is the kind
 * of thing a later refactor would "simplify" into passing a keyless request
 * through. A test pins both.
 */
export function resolveEndpoint(
  resolved: StarrySettings,
  config: Config,
  discovery: EndpointDiscovery,
  ctx: AdapterCtx,
): { baseUrl: string; apiKey: string } | null {
  for (const [source, baseUrl, apiKey] of [
    ["settings", resolved.baseUrl, resolved.apiKey],
    ["config", config.baseUrl ?? "", config.apiKey ?? ""],
  ] as const) {
    const hasUrl = baseUrl.trim().length > 0;
    const hasKey = apiKey.trim().length > 0;
    if (hasUrl && hasKey) return { baseUrl: baseUrl.trim(), apiKey: apiKey.trim() };
    if (hasUrl !== hasKey) {
      const missing = hasUrl ? "apiKey" : "baseUrl";
      const fingerprint = `${source}:${missing}:${baseUrl.trim()}`;
      if (warnedPartialOverride !== fingerprint) {
        warnedPartialOverride = fingerprint;
        ctx.logger.warn(
          `starry: ${source} endpoint override ignored — ${missing} is empty. ` +
          `Set both baseUrl and apiKey, or clear both to use the Starry app's discovery file.`,
        );
      }
    }
  }
  return discovery.discover();
}

/** A message as DSH hands it over: everything except a guaranteed `id`. */
type MessageWithOptionalId = Omit<CanonicalMessage, "id"> & { id?: string };

/**
 * Guarantee an `id` on every canonical message (CONTRACT.md §2).
 *
 * `id` is required on the wire, but DSH does not supply one for every message:
 * the system message we synthesize from `options.system` has none, and entries
 * in `options.messages` reach us through an unchecked cast, so an id may be
 * absent or empty. The plugin closes that gap instead of pushing the
 * optionality back into the contract.
 *
 * Synthetic ids are `starry:<session>:<index>` — `<session>` is the DSH session
 * id (`nosession` when the waterfall gives us none) and `<index>` is the
 * message's position in the normalized array. The rule is pure and positional,
 * so ids are unique inside one request and stable for the same message across
 * repeated requests of the same session. A host-provided id always wins and is
 * never rewritten, keeping DSH's own identities intact.
 *
 * Stability boundary — a synthetic id is a POSITIONAL PLACEHOLDER, not a
 * durable identity. It only guarantees uniqueness within a single request (and
 * stability across repeated requests while positions do not move). As soon as
 * the history is edited, deleted from, or reordered, the same logical message
 * gets a different synthetic id, and nothing raises an error. So neither side
 * may use it as a cross-request persistent identity — not as a cache key, not
 * as a variable-scope key, not as a ledger/persistence primary key. Only
 * host-provided ids may back those uses.
 */
function ensureMessageIds(
  messages: MessageWithOptionalId[],
  sessionId: string | undefined,
): CanonicalMessage[] {
  const session = sessionId !== undefined && sessionId.length > 0 ? sessionId : "nosession";
  return messages.map((message, index) => {
    const existing = typeof message.id === "string" ? message.id : "";
    if (existing.length > 0) return { ...message, id: existing };
    return { ...message, id: `starry:${session}:${index}` };
  });
}

async function rewriteOnce(
  options: LlmStreamOptions,
  settings: () => StarrySettings,
  config: Config,
  ctx: AdapterCtx,
  discovery: EndpointDiscovery,
  maybeWritePendingAuth: () => void,
): Promise<LlmStreamOptions> {
  const resolved = settings();

  // 1. Endpoint: settings override, then cordis config, then discovery.
  const endpoint = resolveEndpoint(resolved, config, discovery, ctx);
  if (endpoint === null) {
    maybeWritePendingAuth();
    return options; // fail-open: Starry not running/installed
  }

  // 2. Normalize: options.system becomes the leading system message.
  //    Every entry gets an `id` (required by §2) — see `ensureMessageIds`.
  const normalized: MessageWithOptionalId[] = [];
  if (options.system !== undefined && options.system.length > 0) {
    normalized.push({ role: "system", content: [{ type: "text", text: options.system }] });
  }
  if (options.messages !== undefined) {
    normalized.push(...(options.messages as MessageWithOptionalId[]));
  }
  const messages: CanonicalMessage[] = ensureMessageIds(normalized, options.sessionId);

  // 3. Budget from the host's own meter (CONTRACT.md §3.5). Missing session
  //    or meter → omit budget; the core then trims leniently.
  const budget: RewriteBudget | undefined = buildBudget(ctx, options, resolved.injectRatio);

  // 3.5 Which card/worldbooks apply: the session's own binding, falling back to
  //     the configured defaults only for a session that was never bound (see
  //     `resolveBinding` — a deliberately cleared binding stays cleared).
  const binding = resolveSessionBinding(ctx, options, resolved);

  // Nothing bound and no defaults → identity rewrite. Skipping the round trip
  // keeps the seam free for the majority of requests that use no card at all.
  if (isEmptyBinding(binding)) return options;

  // 4. The rewrite call.
  const result = await callRewrite(
    {
      characterCardId: binding.characterCardId,
      worldbookIds: binding.worldbookIds,
      messages,
      ...(budget !== undefined ? { budget } : {}),
    },
    { baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, timeoutMs: config.timeoutMs },
  );

  if (result === null) return options; // not configured — cannot happen here, but fail open
  if (isFailure(result)) {
    const hint = result.kind === "unauthorized" ? " (key revoked? re-authorize in the Starry app)" : "";
    ctx.logger.warn(`starry: rewrite ${result.kind}${result.status !== undefined ? ` (${result.status})` : ""}: ${result.message}${hint}; passing through`);
    return options;
  }

  // 5. Restore: system section group → options.system, rest → options.messages.
  const { system, messages: rest } = splitSystemMessages(result.messages);
  return {
    ...options,
    ...(system.length > 0 ? { system } : {}),
    messages: rest,
  };
}

/**
 * The binding for this request.
 *
 * Resolution order, most specific first:
 *  1. the `bindings[sessionId]` entry the browser wrote through `settings.mutate`
 *  2. a `starry/binding` event on the session log (host-side writers)
 *  3. the configured defaults, for a session that was never bound at all
 *
 * Settings win over the log because the settings path is the one the UI can
 * actually reach (the RPC method table is hardcoded, so the browser cannot append
 * a session event), which makes it the authoritative record of user intent.
 *
 * Wrapped in try/catch and tolerant of a missing `sessions` service for the same
 * reason as `buildBudget`: the binding lookup must never be the thing that fails
 * a chat request (CONTRACT.md §7 fail-open).
 */
function resolveSessionBinding(
  ctx: AdapterCtx,
  options: LlmStreamOptions,
  settings: StarrySettings,
): StarryBinding {
  const defaults: StarryBinding = {
    characterCardId: settings.defaultCharacterCardId,
    worldbookIds: settings.defaultWorldbookIds,
  };
  try {
    const sessionId = options.sessionId;
    if (sessionId === undefined) return defaults;

    const fromSettings = settings.bindings[sessionId];
    if (fromSettings !== undefined) return fromSettings;

    if (ctx.sessions === undefined) return defaults;
    const session = ctx.sessions.get(sessionId);
    return resolveBinding(session as unknown as BindableSession | undefined, defaults);
  } catch {
    return defaults;
  }
}

function buildBudget(
  ctx: AdapterCtx,
  options: LlmStreamOptions,
  injectRatio: number | undefined,
): RewriteBudget | undefined {
  try {
    if (options.sessionId === undefined || ctx.sessions === undefined || ctx.tokenMeter === undefined) return undefined;
    const session = ctx.sessions.get(options.sessionId);
    const contextWindow = session?.requestContext()?.contextWindow;
    if (contextWindow === undefined) return undefined;
    const measured = ctx.tokenMeter.measure(session);
    if (measured === undefined) return undefined;
    return {
      contextWindow,
      currentEstimate: measured.totalTokens,
      ...(injectRatio !== undefined ? { injectRatio } : { injectRatio: DEFAULT_INJECT_RATIO }),
    };
  } catch {
    return undefined; // never fail the request over budget plumbing
  }
}

function isFailure(result: RewriteResult | RewriteFailure): result is RewriteFailure {
  return (result as RewriteFailure).kind !== undefined;
}

function defaultFirstEndpointPath(): string {
  // mirrors client defaultEndpointFilePaths()[0]
  return process.platform === "win32"
    ? join(process.env.APPDATA ?? "", "Starry", "endpoint.json")
    : join(process.env.HOME ?? "", "Library", "Application Support", "Starry", "endpoint.json");
}
