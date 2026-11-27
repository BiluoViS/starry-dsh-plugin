/**
 * @starry/dsh-plugin — DeepSeek Harness adapter.
 *
 * Injects character cards and worldbook entries through DSH's OWN durable
 * channels, so injected content reaches the model the same way the host's own
 * context providers do:
 *
 * - role preset (or a Gateway card) → a `system-prompt/assemble` section,
 *   which the loop renders into durable `system/message` events;
 * - role worldbook system entries surround the preset in that same section;
 *   supported user entries go through `agent/pre-step`, which appends durable
 *   `user/message` events. Gateway worldbooks keep their flat user channel.
 *
 * WHY NOT `llm/stream` (the previous design): rewriting the request there cannot
 * work on DSH. Cordis' waterfall `next()` discards its arguments, the llm
 * service's terminal callback closes over the ORIGINAL options, and the
 * agent-loop invariant requires `options.messages` to equal
 * `session.deriveMessages()` byte for byte — the host's model-visible ⟺ logged
 * rule. Do not reintroduce that seam.

 *
 * Failure policy is unchanged (CONTRACT.md §7): timeout / 4xx / 5xx /
 * network error / a thrown listener → inject nothing and let the step proceed.
 * The middleware must never break the user's conversation.
 */
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import {
  DEFAULT_INJECT_RATIO,
  DEFAULT_TIMEOUT_MS,
  EndpointDiscovery,
  checkHealth,
  fetchBindings,
  isBindingsFailure,
  defaultEndpointFilePaths,
  pluginFingerprint,
  resolveInjections,
  writePendingAuth,
} from "../client/index.js";
import type {
  InjectionBudget,
  InjectionFailure,
  InjectionHealth,
  InjectionRecall,
  ResolveInjectionsResult,
  ResolvedCard,
} from "../client/index.js";
import type { BindableSession } from "./inject.js";
import { conversationRole, lastRoleRecord, recoveryRoleIdentity, roleAppearanceProjection, roleProjection } from "./role.js";
import { ROLE_BACKGROUND_ROUTE, serveRoleBackground } from "./role-background.js";
import { ROLE_SELECTION_ROUTE, serveRoleSelection } from "./role-selection.js";
import { RoleCommands } from "./role-commands.js";
import { ROLE_OPERATIONS_ROUTE, ROLE_SOURCE_ROUTE, RoleOperations, type RoleOperationHost } from "./role-operations.js";
import { accountLibrary, CatalogReader } from "./catalog-reader.js";
import { CONVERSATION_CONFIG_ROUTE, ConversationConfig } from "./conversation-config.js";
import { inspectLastRequest, type HostReplay } from "./prompt-inspection.js";
import type { Credentials } from "./oauth.js";
import type { FrozenRoleStep } from "./local-runtime.js";
import type { SnapshotResolveResult } from "./core-worker.js";
import { NativeSkills } from "./native-skills.js";
import { WebReleaseCache } from "./web-release.js";
import { WEB_PREVIEW_ROUTE, WebPreview } from "./web-preview.js";
import { registerCliTool } from "./cli-tool.js";
import { SKILL_CATALOG_ROUTE, serveSkillCatalog, listHostSessionSkills,
  type HostSkillSummary, type HostSkillServices, type HostSkillPresets } from "./skill-catalog.js";
import {
  appendRoleLore,
  entryToUserMessage,
  flattenText,
  insertionIndex,
  sanitizeCardText,
  scanInjectedKeys,
  realUserMessage,
  worldInfoHistory,
  wrapEntryText,
} from "./inject.js";

export const name = "starry";
/**
 * No required top-level service dependencies.
 *
 * Both seams are plain event listeners, so nothing has to exist for `apply` to
 * register them. This is deliberate rather than incidental: cordis leaves a
 * fiber PENDING FOREVER while a declared service never arrives, and this
 * deployment exposes neither `tokenMeter` nor `sessions`. A declaration we do
 * not strictly need is one more way for the plugin to silently never load.
 *
 * Optional services are captured in their own injected sub-scopes. Reading a
 * service directly from the outer context is forbidden by current Cordis.
 * Settings presentation is mounted in an optional injected scope. Budget
 * measurement reads its inputs defensively when services are missing.
 */
export const inject: string[] = [];

/** Settings namespace carrying endpoint, budget, and health configuration. */
const STARRY_SETTINGS_NAMESPACE = "starry";
/**
 * Schema of the Starry settings section (schema defaults → cordis base → user).
 *
 * Bindings deliberately do not exist here. The Gateway chooses ordinary
 * workspace resources; role sessions use their own durable prepared snapshot.
 */
const STARRY_SETTINGS_SCHEMA = z.object({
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
  // DSH redacts by field presence. An absent Key must stay absent in the form.
  apiKey: z.string().role("secret"),
  /**
   * Lexical-recall reach, forwarded to the service per request.
   *
   * The service already parses and honours these; the plugin simply had no way
   * to express them, so the CONTRACT.md promise that a host may tune recall
   * centrally was unreachable from the only host there is.
   *
   * Both default to -1 meaning "say nothing", because 0 is a MEANINGFUL value
   * on the wire: minScore 0 keeps near-zero noise, and maxCandidates 0 stops
   * recall-only entries entirely. Defaulting to 0 would silently impose a
   * policy the user never chose and override each book's own recallPolicy.
   *
   * There is deliberately no enabled flag: recall always runs, because it fixes
   * Chinese keyword matching rather than adding an optional feature, and the
   * service rejects a stale one with 400 instead of ignoring it.
   */
  recallMinScore: z.number().min(-1).default(-1),
  recallMaxCandidates: z.number().min(-1).default(-1),
  /**
   * Last health reading, written by this adapter and read by the settings card.
   *
   * Runtime state living in a settings namespace looks odd until you see the
   * constraint: the browser bundle has no `fetch` to 127.0.0.1 (it is a web
   * platform module, and the service is loopback-only), while this side has no
   * UI. The settings scope is the only channel both ends already share, so the
   * side that can measure publishes for the side that can render.
   *
   * Declared in the schema rather than relying on tolerance for undeclared
   * would fail namespace validation if the settings layer ever tightens.
   */
  health: z.object({
    state: z.string().default("offline"),
    displayName: z.string().default(""),
    accountRef: z.string().default(""),
    characterCards: z.number().default(0),
    worldbooks: z.number().default(0),
    message: z.string().default(""),
    checkedAt: z.number().default(0),
  }).default({
    state: "offline",
    displayName: "",
    accountRef: "",
    characterCards: 0,
    worldbooks: 0,
    message: "",
    checkedAt: 0,
  }),
  /**
   * What the current workspace resolves to, published for the settings card.
   *
   * Health answers "can I reach Starry"; this answers the question right after
   * it -- "is anything actually bound here". A healthy service that injects
   * nothing is indistinguishable from a broken one without this, so the card
   * could only report a problem it could not explain.
   *
   * Flattened to scalars rather than nesting the wire view: the card only needs
   * to render a line, and a settings document is a poor place to mirror a
   * structure whose shape belongs to the protocol.
   */
  bindings: z.object({
    /** `resolved` | `noBinding` | `unknown` -- never a wire enum verbatim. */
    state: z.string().default("unknown"),
    /** Name of the profile serving this workspace, when one does. */
    profileName: z.string().default(""),
    /** Whether the serving profile is the catch-all rather than an explicit bind. */
    isDefault: z.boolean().default(false),
    cards: z.number().default(0),
    worldbooks: z.number().default(0),
    /**
     * Assets whose library is closed: configured correctly, unusable right now.
     * Separated because the advice is "open the library", not "bind something".
     */
    unavailable: z.number().default(0),
    /**
     * Count of broken bindings the service ignored rather than applied.
     *
     * Diagnostics only: injection still uses the profiles/workspaces that
     * parsed. Surfaced as a single number because the settings card renders a
     * line; the per-entry reason/safeId is logged (never a path or key) so the
     * user can quote it back in support.
     */
    broken: z.number().default(0),
    message: z.string().default(""),
    checkedAt: z.number().default(0),
  }).default({
    state: "unknown",
    profileName: "",
    isDefault: false,
    cards: 0,
    worldbooks: 0,
    unavailable: 0,
    broken: 0,
    message: "",
    checkedAt: 0,
  }),
});
/**
 * One bindings reading, before it is flattened into the settings document.
 *
 * `state` is this adapter's own vocabulary, not the wire enum: `unknown`
 * means "could not ask", which has no wire counterpart because the wire only
 * speaks when the question got through.
 */
interface BindingsReading {
  state: "resolved" | "noBinding" | "unknown";
  profileName?: string;
  isDefault?: boolean;
  cards?: number;
  worldbooks?: number;
  unavailable?: number;
  /** Count of broken bindings the service ignored (desensitized by the client). */
  broken?: number;
  message?: string;
  checkedAt: number;
}
/** Runtime settings read from either the composition entry or live settings. */
interface StarrySettings {
  injectRatio: number;
  recallMinScore: number;
  recallMaxCandidates: number;
  /** Manual endpoint override; empty means "use discovery". */
  baseUrl: string;
  apiKey: string;
}

type LiveValue<T> = T | { get(): T };

interface StoredStarrySettings {
  injectRatio?: LiveValue<number>;
  recallMinScore?: LiveValue<number>;
  recallMaxCandidates?: LiveValue<number>;
  baseUrl?: LiveValue<string>;
  apiKey?: LiveValue<string>;
}

function liveValue<T extends string | number>(value: LiveValue<T> | undefined): T | undefined {
  return value !== null && typeof value === "object" ? value.get() : value;
}

function resolveSettings(stored: StoredStarrySettings): StarrySettings {
  return {
    injectRatio: liveValue(stored.injectRatio) ?? DEFAULT_INJECT_RATIO,
    recallMinScore: liveValue(stored.recallMinScore) ?? -1,
    recallMaxCandidates: liveValue(stored.recallMaxCandidates) ?? -1,
    baseUrl: liveValue(stored.baseUrl) ?? "",
    apiKey: liveValue(stored.apiKey) ?? "",
  };
}

/** Plugin config schema shown by Cordis tooling / validation. */
export const Config = z.object({
  ...Object.fromEntries(Object.entries(STARRY_SETTINGS_SCHEMA.dict!)
    .map(([key, schema]) => {
      Object.assign(schema.meta, { volatile: true });
      return [key, schema];
    })),
  oauthClientId: z.string().default("starry-dsh"),
  endpointFile: z.string().default(""),
  timeoutMs: z.number().min(50).max(5000).default(DEFAULT_TIMEOUT_MS),
});

export interface Config extends StoredStarrySettings {
  /** Injection budget ratio (CONTRACT.md §3.5, §9). Default 0.7. */
  oauthClientId?: string;
  /** Override discovery-file path (defaults per platform). */
  endpointFile?: string;
  /** Manual base URL fallback when no discovery file exists. */
  /** Manual key fallback (only with baseUrl). */
  /**
   * Resolve call timeout, in ms. Default 2000.
   *
   * Sized for the cold start, not the steady state: the first request after the
   * service starts measured 379ms (JIT, asset reads, JSON parse) against 1.9-2.6ms
   * for every one after it. Lowering this mainly buys silent fail-open on the
   * first turn of a session, which presents as a character that forgets its own
   * card and then works fine.
   */
  timeoutMs?: number;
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
  /**
   * Used only to publish the health reading.
   *
   * Optional: headless deployments still read the composition config.
   */
  settings?: {
    update: (ns: unknown, patch: object) => Promise<void>;
  };
  /**
   * Read face of the host's workspaces service, used to turn a session id into
   * the directory the planner resolves bindings against.
   *
   * Optional for the same reason as `tokenMeter`: a deployment that does not
   * publish it still injects, it just cannot report where it is -- and the
   * planner's default profile covers that case. Absent is NOT an error.
   */
  workspaces?: {
    list?: { get?: () => { items?: readonly WorkspaceLike[] } | undefined };
  };
}

/** The slice of a host Workspace this adapter reads. */
interface WorkspaceLike {
  workspaceId?: string;
  /** Canonical directory path, per the host's own realpath canon. */
  path?: string;
  sessionIds?: readonly string[];
}

/**
 * The slice of a host agent both seams need.
 *
 * `id` is the session id (the agent and its session share one identity), used
 * to find which workspace this session belongs to. `session` is the durable
 * log used for dedupe and role replay. The role command commits its record
 * through the public host API; the adapter owns no independent binding store.
 */
interface AgentLike {
  id: string;
  session: BindableSession & {
    requestContext?: () => { contextWindow?: number } | undefined;
  };
}

const PENDING_WRITE_INTERVAL_MS = 60_000;

/**
 * How often the health reading is refreshed.
 *
 * The status bar is a diagnostic, not a monitor: a minute-stale reading costs
 * the user nothing, while a tight loop would put steady traffic on the service
 * for a panel nobody is looking at most of the time. What actually needs to be
 * prompt — noticing that Starry went away mid-session — is covered by the
 * re-probe on resolve failure, which fires exactly when it matters.
 */
const HEALTH_INTERVAL_MS = 60_000;

export function apply(ctx: Context, config: Config) {
  const adapter: AdapterCtx = {
    on: ctx.on.bind(ctx) as AdapterCtx["on"],
    logger: ctx.logger,
  };
  void ctx.inject(["connection", "dshHomePath"], webCtx => {
    const root = ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string };
    const profile = root.root?.baseUrl ?? root.baseUrl;
    if (!profile?.startsWith("file:")) return;
    const { connection, dshHomePath } = webCtx as unknown as {
      dshHomePath(...segments: string[]): string;
      connection: { fetch: { register(route: {
        path: string; methods: string[]; requestBody: "buffered"; fetch(request: Request): Promise<Response>;
      }): () => void } };
    };
    const profileKey = createHash("sha256").update(fileURLToPath(profile)).digest("hex");
    const preview = new WebPreview(new WebReleaseCache(dshHomePath("starry", profileKey, "web-release")));
    webCtx.effect(() => connection.fetch.register({
      path: WEB_PREVIEW_ROUTE, methods: ["GET"], requestBody: "buffered",
      fetch: request => preview.status(new URL(request.url).searchParams.get("open") === "1"),
    }));
    webCtx.effect(() => () => preview.dispose());
  });
  void ctx.inject(["sessionProjections"], async (projectionCtx) => {
    const { sessionProjections } = projectionCtx as unknown as {
      sessionProjections: {
        register(definition: typeof roleProjection | typeof roleAppearanceProjection): Promise<unknown>;
      };
    };
    await sessionProjections.register(roleProjection);
    await sessionProjections.register(roleAppearanceProjection);
  });
  for (const service of ["settings", "workspaces", "tokenMeter"] as const) {
    void ctx.inject([service], (serviceCtx) => {
      const scoped = serviceCtx as unknown as AdapterCtx;
      Object.assign(adapter, { [service]: scoped[service] });
      serviceCtx.effect(() => () => { delete adapter[service]; });
    });
  }

  // rc.5 keeps volatile Config references live across profile edits.
  const source = () => resolveSettings(config);
  void ctx.inject(["settings"], settingsCtx => {
    const settings = (settingsCtx as unknown as {
      settings: { configure(policy: { auto: boolean }, owner: unknown): () => void };
    }).settings;
    settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber));
  });

  const discovery = new EndpointDiscovery(
    config.endpointFile ? [config.endpointFile] : undefined,
    {
      // A candidate that exists but cannot be read or parsed is reported once
      // and then SKIPPED: the next candidate (e.g. the ~/.starry dev fallback)
      // may still be valid. Without this, a corrupt %APPDATA%/Starry/endpoint.json
      // made discovery return null forever — "no injection" with no log line.
      // The message carries no path and no key, only the candidate index.
      onBadCandidate: (d) => {
        adapter.logger.warn(
          `starry: endpoint discovery candidate #${d.index} is ${d.kind}; `
          + `ignoring it and trying the next candidate.`,
        );
      },
    },
  );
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
      // No absolute path in the log line: pendingPath is a discovery-file
      // location, and warn/info logs are read far wider than this machine.
      adapter.logger.info("starry: requested authorization — approve in the Starry app to enable injection");
    } catch {
      adapter.logger.warn("starry: could not write pending-auth marker");
    }
  };

  /**
   * Publish the current health reading for the settings card to render.
   *
   * The browser bundle cannot make this measurement itself: it is a web-platform
   * module with no route to a loopback port, so the side that can reach the
   * service publishes for the side that can draw. Failures here are swallowed —
   * a status bar that cannot update must never disturb injection, which is the
   * only thing the user actually depends on.
   */
  let lastHealthKey = "";
  const publishHealth = async (health: InjectionHealth): Promise<void> => {
    const settings = adapter.settings;
    if (settings === undefined) return;
    // Skip no-op writes: each one commits the document and wakes every watcher,
    // and the steady state is the same reading once a minute forever.
    const key = [
      health.state,
      health.account?.displayName ?? "",
      health.account?.accountRef ?? "",
      health.assets?.characterCards ?? -1,
      health.assets?.worldbooks ?? -1,
      health.message ?? "",
    ].join("\u0000");
    if (key === lastHealthKey) return;
    lastHealthKey = key;
    try {
      await settings.update(STARRY_SETTINGS_NAMESPACE, {
        health: {
          state: health.state,
          displayName: health.account?.displayName ?? "",
          accountRef: health.account?.accountRef ?? "",
          characterCards: health.assets?.characterCards ?? 0,
          worldbooks: health.assets?.worldbooks ?? 0,
          message: health.message ?? "",
          checkedAt: health.checkedAt,
        },
      });
    } catch (error) {
      adapter.logger.warn(`starry: could not publish health: ${message(error)}`);
    }
  };

  const probeHealth = async (): Promise<void> => {
    const endpoint = resolveEndpoint(source(), config, discovery, adapter);
    if (endpoint === null) {
      // No discovery file and no override: Starry has never published itself
      // here, which reads to the user exactly like "not running".
      await publishHealth({
        state: "offline",
        message: "no endpoint published",
        checkedAt: Date.now(),
      });
      await publishBindings({ state: "unknown", checkedAt: Date.now() });
      return;
    }
    const health = await checkHealth({
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
    });
    await publishHealth(health);
    // Only ask what is bound once the service answered at all: on an offline
    // endpoint the bindings read would fail the same way and overwrite a
    // specific reason ("no endpoint published") with a vaguer one.
    if (health.state === "ready") {
      await probeBindings(endpoint);
    } else {
      await publishBindings({
        state: "unknown",
        message: `service ${health.state}`,
        checkedAt: Date.now(),
      });
    }
  };

  /**
   * Publish what the current workspace resolves to.
   *
   * Deliberately does NOT re-implement path matching. `normalizedPath` is
   * case-folded and separator-stripped by the side that owns the binding
   * database, so comparing a raw host path against it here would be a second
   * normalizer -- and the two would disagree on exactly the inputs that matter
   * (a drive-letter case difference, a trailing separator). Instead this reports
   * the default profile plus the total counts, which is what the card can state
   * truthfully without owning normalization.
   */
  let lastBindingsKey = "";
  const publishBindings = async (reading: BindingsReading): Promise<void> => {
    const settings = adapter.settings;
    if (settings === undefined) return;
    const key = [
      reading.state,
      reading.profileName ?? "",
      reading.isDefault ?? false,
      reading.cards ?? -1,
      reading.worldbooks ?? -1,
      reading.unavailable ?? -1,
      reading.broken ?? -1,
      reading.message ?? "",
    ].join("\u0000");
    if (key === lastBindingsKey) return;
    lastBindingsKey = key;
    try {
      await settings.update(STARRY_SETTINGS_NAMESPACE, {
        bindings: {
          state: reading.state,
          profileName: reading.profileName ?? "",
          isDefault: reading.isDefault ?? false,
          cards: reading.cards ?? 0,
          worldbooks: reading.worldbooks ?? 0,
          unavailable: reading.unavailable ?? 0,
          broken: reading.broken ?? 0,
          message: reading.message ?? "",
          checkedAt: reading.checkedAt,
        },
      });
    } catch (error) {
      adapter.logger.warn(`starry: could not publish bindings: ${message(error)}`);
    }
  };

  const probeBindings = async (endpoint: { baseUrl: string; apiKey: string }): Promise<void> => {
    const view = await fetchBindings({
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
    });
    const checkedAt = Date.now();
    if (isBindingsFailure(view)) {
      await publishBindings({
        state: "unknown",
        ...(view.message === undefined ? {} : { message: view.message }),
        checkedAt,
      });
      return;
    }

    // The catch-all is what an unbound workspace actually gets, so it is the
    // honest thing to name when this side cannot match paths. Derived before the
    // emptiness check so the guard and the value are the same expression:
    // `profiles.length === 0` does not narrow `profiles[0]`, and asserting
    // it away would be the same shortcut that hid the endpoint-path bug.
    const serving = view.profiles.find((profile) => profile.isDefault) ?? view.profiles[0];
    if (serving === undefined) {
      // Reachable and answering, with nothing configured. Distinct from
      // `unknown`: the advice is "bind a card", not "check the connection".
      await publishBindings({ state: "noBinding", checkedAt });
      return;
    }

    const open = new Set(view.openLibraries);
    const assets = serving.assets;

    // Broken bindings the service ignored. The client has already stripped
    // every field except `count` and per-entry `safeId`/`reason`/`profileId`,
    // so logging here cannot leak a path, locator, or key.
    const ignored = view.ignoredBrokenBindings;
    if (ignored !== undefined && ignored.count > 0) {
      const summary = ignored.entries
        .map((e) => `${e.reason}#${e.safeId}`)
        .join(", ");
      adapter.logger.warn(
        `starry: ${ignored.count} broken binding(s) ignored by the service: ${summary}`,
      );
    }

    await publishBindings({
      state: "resolved",
      profileName: serving.name,
      isDefault: serving.isDefault,
      cards: assets.filter((asset) => asset.role === "card").length,
      worldbooks: assets.filter((asset) => asset.role === "worldbook").length,
      // A locator naming a closed library is configured correctly but unusable
      // now; counted separately because the fix is to open the library.
      unavailable: assets.filter((asset) => {
        const library = libraryOfLocator(asset.locator);
        // An unparseable locator is not "closed" -- it is broken, and counting
        // it here would send the user to open a library that does not exist.
        return library !== null && !open.has(library);
      }).length,
      ...(ignored === undefined ? {} : { broken: ignored.count }),
      checkedAt,
    });
  };

  /** The call options for this moment, or null when Starry is not reachable (fail-open). */
  const endpointOrFailOpen = (): { baseUrl: string; apiKey: string; timeoutMs?: number } | null => {
    const endpoint = resolveEndpoint(source(), config, discovery, adapter);
    if (endpoint === null) {
      maybeWritePendingAuth();
      return null;
    }
    return {
      baseUrl: endpoint.baseUrl,
      apiKey: endpoint.apiKey,
      ...config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs },
    };
  };

  let conversationConfig: ConversationConfig | undefined;
  let roleCommands: RoleCommands | undefined;
  let roleOperations: RoleOperations | undefined;
  const recoverRoleOperations = () => {
    if (roleCommands && roleOperations) void roleOperations.recover().catch(error =>
      adapter.logger.warn(`starry: role recovery: ${message(error)}`));
  };
  void ctx.inject(["connection", "dshHomePath", "sessionController", "sessionQuery", "agents", "sessions", "workspaceRegistry"],
    operationCtx => {
      const profile = (ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string });
      const profileUrl = profile.root?.baseUrl ?? profile.baseUrl;
      if (!profileUrl?.startsWith("file:")) return;
      const services = operationCtx as unknown as RoleOperationHost & {
        dshHomePath(): string;
        connection: { fetch: { register(route: {
          path: string; methods: string[]; requestBody: "buffered"; fetch(request: Request): Promise<Response>;
        }): () => void } };
      };
      const operations = new RoleOperations(services.dshHomePath(), fileURLToPath(profileUrl), services, () => {
        if (!roleCommands) throw new Error("角色授权服务尚未就绪");
        return roleCommands;
      }, error => adapter.logger.warn(`starry: role draft cleanup: ${message(error)}`), undefined,
      (role, id) => conversationConfig?.retainedFields(role, id) ?? []);
      roleOperations = operations;
      operationCtx.effect(() => services.connection.fetch.register({ path: ROLE_OPERATIONS_ROUTE,
        methods: ["POST"], requestBody: "buffered", fetch: request => operations.serve(request) }));
      operationCtx.effect(() => services.connection.fetch.register({ path: ROLE_SOURCE_ROUTE,
        methods: ["GET"], requestBody: "buffered", fetch: request => operations.source(request) }));
      operationCtx.effect(() => () => {
        operations.dispose();
        if (roleOperations === operations) roleOperations = undefined;
      });
      recoverRoleOperations();
    });
  void ctx.inject(["dshHomePath"], stateCtx => {
    const root = ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string };
    const profile = root.root?.baseUrl ?? root.baseUrl;
    if (!profile?.startsWith("file:")) return;
    const scoped = stateCtx as unknown as { dshHomePath(): string };
    const store = new ConversationConfig(scoped.dshHomePath(), fileURLToPath(profile));
    conversationConfig = store;
    stateCtx.effect(() => () => { store.dispose(); if (conversationConfig === store) conversationConfig = undefined; });
  });
  let nativeSkills: NativeSkills | undefined;
  let cliBinary: string | undefined;
  let findAgent: ((id: string) => object | undefined) | undefined;
  let hostSkills: ((id: string, signal: AbortSignal) => Promise<HostSkillSummary[]>) | undefined;
  void ctx.inject(["agents"], agentsCtx => {
    const agents = (agentsCtx as unknown as { agents: { get(id: string): object | undefined } }).agents;
    findAgent = id => agents.get(id);
    agentsCtx.effect(() => () => { findAgent = undefined; });
  });
  void ctx.inject(["skills", "agents", "sessionQuery", "workingDirectory"], catalogCtx => {
    const services = catalogCtx as unknown as HostSkillServices;
    hostSkills = (id, signal) => listHostSessionSkills(services,
      catalogCtx.get("agentPresets") as HostSkillPresets | undefined, id, signal);
    catalogCtx.effect(() => () => { hostSkills = undefined; });
  });
  let replayHost: (() => Promise<HostReplay>) | undefined;
  void ctx.inject(["loader"], replayCtx => {
    const root = ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string };
    const parent = root.root?.baseUrl ?? root.baseUrl;
    if (!parent) return;
    const loader = (replayCtx as unknown as {
      loader: { internal: { import(specifier: string, parent: string, options: object): Promise<unknown> } };
    }).loader;
    replayHost = async () => await loader.internal.import("@deepseek-ai/dsh-session", parent, {}) as HostReplay;
    replayCtx.effect(() => () => { replayHost = undefined; });
  });
  void ctx.inject(["connection", "sessions"], (mediaCtx) => {
    const { connection, sessions } = mediaCtx as unknown as {
      connection: { fetch: { register(route: {
        path: string; methods: string[]; requestBody: "buffered"; fetch(request: Request): Promise<Response>;
      }): () => void } };
      sessions: { get(id: string): BindableSession | undefined };
    };
    mediaCtx.effect(() => connection.fetch.register({
      path: CONVERSATION_CONFIG_ROUTE, methods: ["GET", "POST"], requestBody: "buffered",
      fetch: request => {
        const store = conversationConfig;
        if (!store) return Promise.resolve(Response.json({ message: "本地对话配置不可用" }, { status: 503 }));
        return store.serve(request, id => sessions.get(id), async (role, signal, sourceId) => {
          if (!roleCommands) throw new Error("角色授权服务未就绪");
          const runtime = roleCommands.runtime(role.snapshot.backendId);
          if (runtime.auth.profileId !== role.snapshot.profileId) throw new Error("角色会话不属于当前 DSH 配置");
          const locator = sourceId ? `${accountLibrary(role.snapshot.accountId)}#character/${sourceId}`
            : role.assetLocators.find(item => item.includes("#character/"))!;
          if (sourceId === null) {
            const graph = await runtime.configuredGraph(role);
            const content = graph.payload.assets.find(asset => asset.locator === locator)?.content;
            const name = content?.name;
            if (typeof name !== "string" || !name.trim()) throw new Error("本地角色快照缺少名称");
            return { ...content, name, __snapshotVersion: graph.versions[locator] };
          }
          const authorization = await runtime.auth.operation(role.snapshot.accountId, signal);
          return await new CatalogReader(authorization.request, authorization.signal).personaSource(locator);
        }, () => adapter.logger.warn("starry: 本地对话配置操作失败"), async (session, id) => {
          if (!replayHost) throw new Error("当前宿主回放服务不可用");
          return inspectLastRequest(session, id, await replayHost());
        });
      },
    }));
    mediaCtx.effect(() => connection.fetch.register({
      path: ROLE_BACKGROUND_ROUTE, methods: ["GET"], requestBody: "buffered",
      fetch: request => {
        const commands = roleCommands;
        if (!commands) return Promise.resolve(new Response(null, { status: 503 }));
        return serveRoleBackground(request, id => sessions.get(id), commands.backgrounds,
          (backend, account, signal) => commands.runtime(backend).auth.operation(account, signal),
          async role => (await commands.runtime(role.identity.backendId).configuredGraph(role)).backgroundHash);
      },
    }));
    mediaCtx.effect(() => connection.fetch.register({
      path: ROLE_SELECTION_ROUTE, methods: ["GET"], requestBody: "buffered",
      fetch: request => Promise.resolve(serveRoleSelection(request, id => sessions.get(id),
        role => roleCommands?.runtime(role.snapshot.backendId).roleAvailability(role))),
    }));
    mediaCtx.effect(() => connection.fetch.register({
      path: SKILL_CATALOG_ROUTE, methods: ["GET"], requestBody: "buffered",
      fetch: request => serveSkillCatalog(request, {
        findSession: id => sessions.get(id),
        configured: async (role, id) => {
          if (!roleCommands || !nativeSkills) throw new Error("角色 Skill 服务尚未就绪");
          return await nativeSkills.configuredRole(role, roleCommands.runtime(role.snapshot.backendId), findAgent?.(id));
        },
        cli: async id => {
          if (!nativeSkills) throw new Error("Skill 服务尚未就绪");
          return await nativeSkills.configuredCli(findAgent?.(id));
        },
        host: async (id, signal) => {
          if (!hostSkills) throw new Error("宿主 Skill 目录尚未就绪");
          return await hostSkills(id, signal);
        },
      }),
    }));
  });
  let toolLookup: ((name: string, agent?: object) => unknown) | undefined;
  void ctx.inject(["tools", "loader"], cliCtx => {
    const root = ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string };
    const profileUrl = root.root?.baseUrl ?? root.baseUrl;
    if (!profileUrl) return;
    const loader = (cliCtx as unknown as { loader: { internal: {
      import(specifier: string, parent: string, attributes: object): Promise<any>;
    } } }).loader;
    const controller = new AbortController();
    cliCtx.effect(() => () => { controller.abort(); cliBinary = undefined; });
    void registerCliTool(cliCtx, specifier => loader.internal.import(specifier, profileUrl, {}), controller.signal)
      .then(async binary => {
        if (controller.signal.aborted) return;
        cliBinary = binary;
        await nativeSkills?.registerCli(binary);
      })
      .catch(error => {
        if (!controller.signal.aborted) adapter.logger.warn(`starry: CLI unavailable: ${message(error)}`);
      });
  });
  void ctx.inject(["tools"], toolsCtx => {
    const tools = (toolsCtx as unknown as { tools: { get(name: string, agent?: object): unknown } }).tools;
    toolLookup = (name, agent) => tools.get(name, agent);
    toolsCtx.effect(() => () => { toolLookup = undefined; });
  });
  void ctx.inject(["skills", "loader"], skillsCtx => {
    const root = ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string };
    const profileUrl = root.root?.baseUrl ?? root.baseUrl;
    if (!profileUrl) return;
    const loader = (skillsCtx as unknown as { loader: { internal: {
      import(specifier: string, parent: string, attributes: object): Promise<any>;
    } } }).loader;
    const bridge = new NativeSkills(skillsCtx as ConstructorParameters<typeof NativeSkills>[0],
      specifier => loader.internal.import(specifier, profileUrl, {}),
      (name, agent) => Boolean(toolLookup?.(name, agent)),
      agent => conversationRole((agent as AgentLike).session));
    nativeSkills = bridge;
    if (cliBinary) void bridge.registerCli(cliBinary).catch(error =>
      adapter.logger.warn(`starry: CLI Skills unavailable: ${message(error)}`));
    skillsCtx.effect(() => async () => {
      if (nativeSkills === bridge) nativeSkills = undefined;
      await bridge.dispose();
    });
  });
  (ctx.on as AdapterCtx["on"])("agent/disposed", ({ agent }: { agent: object }) => {
    void nativeSkills?.remove(agent).catch(error => adapter.logger.warn(`starry: Skill cleanup: ${message(error)}`));
  });
  (ctx.on as AdapterCtx["on"])("agent/created", async ({ agent }: { agent: AgentLike }) => {
    try {
      const role = conversationRole(agent.session);
      if (!role || !roleCommands || !nativeSkills) return;
      const runtime = roleCommands.runtime(role.snapshot.backendId);
      await nativeSkills.mount(agent, await runtime.beginStep(role), runtime);
    } catch (error) {
      adapter.logger.warn(`starry: restored Skill catalog unavailable: ${message(error)}`);
    }
  });
  void ctx.inject(["credentials", "dshHomePath", "loader"], (roleCtx) => {
    const scoped = roleCtx as unknown as {
      credentials: Credentials;
      dshHomePath: (...segments: string[]) => string;
      loader: { internal?: {
        import(specifier: string, parentURL: string, attributes: Record<string, string>): Promise<{
          appendPluginRecord(session: BindableSession, type: string, data: unknown): void;
        }>;
      } };
    };
    // The boot root's config directory is the real selected profile. Never infer it from this linked package.
    const root = ctx as unknown as { root?: { baseUrl?: string }; baseUrl?: string };
    const profileUrl = root.root?.baseUrl ?? root.baseUrl;
    if (!profileUrl || !profileUrl.startsWith("file:")) {
      adapter.logger.warn("starry: DSH profile identity unavailable; role preparation disabled");
      return;
    }
    const controller = new RoleCommands(scoped.dshHomePath(), fileURLToPath(profileUrl), scoped.credentials,
      config.oauthClientId ?? "starry-dsh", async (session, type, data, guard, after) => {
        const importer = scoped.loader.internal;
        if (!importer) throw new Error("DSH 会话模块加载器不可用");
        const { appendPluginRecord } = await importer.import("@deepseek-ai/dsh-session", profileUrl, {});
        guard?.();
        appendPluginRecord(session, type, data);
        after?.();
      }, (role, id) => {
        try { conversationConfig?.initialize(role, id); }
        catch { adapter.logger.warn("starry: 无法为新角色会话保存默认预设"); }
      }, async (agent, step, runtime) => {
        if (nativeSkills) return await nativeSkills.stage(agent, step, runtime);
        const enabled = step.graph.skills.filter(skill => skill.enabled);
        const reason = "DSH 原生 Skill 服务尚未启用";
        if (enabled.some(skill => skill.required)) throw new Error(reason);
        return { unavailable: enabled.map(skill => ({ id: skill.id,
          name: String(skill.skill_snapshot.display_name ?? skill.skill_id), reason })),
          activate: async () => {}, dispose: async () => {} };
      });
    roleCommands = controller;
    recoverRoleOperations();
    roleCtx.effect(() => () => {
      controller.dispose();
      if (roleCommands === controller) roleCommands = undefined;
    });
  });
  (ctx.on as AdapterCtx["on"])("credentials/updated", (ref: string) => roleCommands?.credentialUpdated(ref));

  /**
   * Report one classified failure, or null when the outcome was a usable plan.
   *
   * Centralised so both seams log a failure the same way and neither can
   * accidentally treat an `InjectionFailure` as a plan (their shapes differ only
   * by which fields are present).
   */
  const planOrNull = (
    result: ResolveInjectionsResult | InjectionFailure | null,
    seam: string,
  ): ResolveInjectionsResult | null => {
    if (result === null) return null;
    if (isFailure(result)) {
      const hint = result.kind === "unauthorized" ? " (key revoked? re-authorize in the Starry app)" : "";
      adapter.logger.warn(
        `starry: resolve ${result.kind}${result.status === undefined ? "" : ` (${result.status})`}: `
        + `${result.message}${hint}; ${seam} proceeds without injection`,
      );
      // Re-probe now rather than waiting out the interval: this is the moment
      // the user is about to notice something is wrong, and a status bar still
      // showing "connected" from 50 seconds ago would contradict what they see.
      void probeHealth();
      return null;
    }
    return result;
  };

  // Re-resolve on each assembly: bindings, payloads and account grants can
  // change between steps. Only simultaneous requests to the same authority
  // share a promise; no resolved text survives the request.
  const cardInFlight = new Map<string, Promise<ResolvedCard | null>>();

  const fetchCardForWorkspace = async (
    agent: AgentLike,
    model: string,
  ): Promise<ResolvedCard | null> => {
    const fields = workspaceFields(adapter, agent);
    const options = endpointOrFailOpen();
    if (options === null) return null;
    const key = JSON.stringify([
      options.baseUrl,
      options.apiKey,
      JSON.stringify([fields, model]),
    ]);
    const inFlight = cardInFlight.get(key);
    if (inFlight !== undefined) return await inFlight;

    const request = (async (): Promise<ResolvedCard | null> => {
      // No probe and no worldbooks: this call's sole purpose is the card text,
      // so the service does no entry selection for it.
      const plan = planOrNull(
        await resolveInjections({ ...fields, model }, options),
        "system prompt",
      );
      return plan?.card ?? null;
    })();
    cardInFlight.set(key, request);
    try {
      return await request;
    } finally {
      cardInFlight.delete(key);
    }
  };

  // Carries the host's assembly-time model snapshot to the immediately
  // following pre-step seam. It is deleted in that seam's finally block, so it
  // never becomes a previous-step fallback or a second authority.
  const stepModels = new WeakMap<AgentLike, string>();
  const roleSteps = new WeakMap<AgentLike, { selection: string; frozen?: FrozenRoleStep;
    claimed: Parameters<typeof worldInfoHistory>[1]; lore?: SnapshotResolveResult }>();
  const turnConfigs = new WeakMap<AbortSignal, { owner: AgentLike; selection: string;
    state: ReturnType<ConversationConfig["runtime"]> | null;
    compiled?: Awaited<ReturnType<ConversationConfig["compile"]>>;
    lore?: SnapshotResolveResult }>();

  const on = ctx.on as (event: string, listener: (...args: any[]) => unknown) => unknown;
  const submittedInputs = new WeakMap<AgentLike, { turn: number; messages: Parameters<typeof worldInfoHistory>[1][number][] }>();
  on("agent/inbox/claimed", (payload: { agent: AgentLike; message: unknown; turn: number }) => {
    if (!realUserMessage(payload.message)) return;
    const previous = submittedInputs.get(payload.agent);
    const current = previous?.turn === payload.turn ? previous : { turn: payload.turn, messages: [] };
    current.messages.push(payload.message);
    submittedInputs.set(payload.agent, current);
  });
  on("agent/turn-stopping", (payload: { agent: AgentLike }) => { submittedInputs.delete(payload.agent); });

  // ---- character card → system prompt ------------------------------------
  //
  // The loop records changed system prompts on its durable message surface.
  // Role presets own every role/persona contribution; Gateway cards remain
  // finished service-rendered text.
  on("system-prompt/assemble", async (assembly: any, context: any, next: any) => {
    const result = await next();
    const agent = context?.agent as AgentLike | undefined;
    try {
      // No agent means a diagnostic assembly, not a model request: injecting a
      // persona into it would misreport what an agent would actually send.
      if (agent === undefined || result === undefined || result === null) return result;
      const claimed = submittedInputs.get(agent)?.messages ?? [];
      submittedInputs.delete(agent);
      roleSteps.delete(agent);
      stepModels.delete(agent);
      if (!Array.isArray(result.sections)) return result;
      conversationConfig?.observeNative(agent.session, result);
      const model = typeof result.variables?.model === "string"
        ? result.variables.model.trim()
        : "";
      // Model selection is captured by the host at prompt assembly. Without
      // that authoritative current-step value, fail open rather than guessing a
      // default or reusing a previous request's context.
      if (model.length === 0) return result;
      stepModels.set(agent, model);
      // Session records choose prepared roles; otherwise the Gateway chooses
      // workspace resources. Neither route may fall back into the other.
      const role = conversationRole(agent.session);
      if (role !== null) {
        const active = source();
        const step: NonNullable<ReturnType<typeof roleSteps.get>> = { selection: JSON.stringify(role), claimed };
        roleSteps.set(agent, step);
        const store = conversationConfig;
        const signal = context.signal instanceof AbortSignal ? context.signal : undefined;
        let turn = signal ? turnConfigs.get(signal) : undefined;
        if (store && (!turn || turn.owner !== agent || turn.selection !== step.selection)) {
          turn = { owner: agent, selection: step.selection, state: null };
          if (signal) turnConfigs.set(signal, turn);
          try { turn.state = store.runtime(role, agent.id, agent.session); }
          catch { adapter.logger.warn("starry: 无法读取本次会话配置"); }
          const submitted = claimed.map(flattenText).join("\n");
          if (turn.state && submitted) turn.state.environment.chat.input = submitted;
        }
        if (!roleCommands) throw new Error("DSH 插件授权服务尚未准备好");
        const runtime = roleCommands.runtime(role.snapshot.backendId);
        const frozen = await runtime.beginStep(role);
        if ((frozen.graph.skills ?? []).some(skill => skill.enabled)) {
          if (!nativeSkills && frozen.graph.skills.some(skill => skill.enabled && skill.required)) {
            throw new Error("DSH 原生 Skill 服务尚未启用");
          }
          await nativeSkills?.mount(agent, frozen, runtime);
        } else {
          await nativeSkills?.remove(agent);
        }
        if (!store || !turn?.state) throw new Error("角色预设配置不可用");
        const locator = role.assetLocators.find(item => item.includes("#character/"))!;
        const content = frozen.graph.payload.assets.find(asset => asset.locator === locator)?.content;
        if (!content) throw new Error("角色快照缺少字段");
        const configured = turn.compiled ??= await store.compile(turn.state.config, turn.state.defaults, content,
          { ...turn.state.environment, chat: { ...turn.state.environment.chat,
            snapshot_version: frozen.graph.versions[locator]! } }, false);
        if (configured.warnings.length) adapter.logger.warn(`starry: 对话配置有 ${configured.warnings.length} 条展开或正则提示`);
        if (claimed.length > 0) {
          delete turn.lore;
          try {
            if (!agent.session.deriveMessages) throw new Error("宿主未提供会话回放");
            const budget = buildBudget(adapter, agent, active.injectRatio);
            const recall = recallFields(active);
            turn.lore = await runtime.resolve(frozen, {
              model, probe: claimed.map(flattenText).join("\n"),
              alreadyInjectedContent: [...scanInjectedKeys(agent.session, true)],
              ...(budget ? { budget } : {}), ...(recall ? { recall } : {}),
            }, {
              history: worldInfoHistory(agent.session.deriveMessages(), claimed),
              appendableDepth: claimed.length,
              personaDescription: configured.description,
            });
          } catch (error) {
            adapter.logger.warn(`starry: local worldbook resolve failed: ${message(error)}`);
          }
        }
        runtime.assertStep(frozen);
        signal?.throwIfAborted();
        if (JSON.stringify(conversationRole(agent.session)) !== step.selection) return result;
        step.frozen = frozen;
        step.lore = turn.lore;
        if (claimed.length) store.observeLore(agent.session, step.selection, step.lore?.unplaced ?? []);
        const lore = (position: "before" | "after") => step.lore?.entries
          .filter(entry => entry.placement?.role === "system" && entry.placement.position === position)
          .map(wrapEntryText) ?? [];
        const text = [...lore("before"), configured.systemText, ...lore("after")].filter(value => value.trim()).join("\n\n");
        if (text) result.sections.push({ name: "starry:conversation-preset", text, interpolate: false });
        return result;
      }
      const card = await fetchCardForWorkspace(agent, model);
      if (card === null) return result;
      // MUST sanitise: section text goes through strict `{{variable}}`
      // interpolation, and a card's `{{char}}` would throw and take the whole
      // agent's prompt down. See `sanitizeCardText`.
      const { text, warnings } = sanitizeCardText(card.systemText, card.name);
      for (const warning of warnings) {
        adapter.logger.warn(`starry: card "${card.name}": ${warning}`);
      }
      if (text.trim()) result.sections.push({ name: "starry:character-card", text, interpolate: false });
      return result;
    } catch (error) {
      if (agent !== undefined && roleSteps.has(agent)) {
        await nativeSkills?.remove(agent).catch(() => undefined);
      }
      adapter.logger.warn(`starry: card section threw: ${message(error)}; system prompt unchanged`);
      return result;
    }
  });

  // ---- worldbook entries → session events --------------------------------
  //
  // Returning them from the pre-step waterfall makes the loop append each one
  // as a `user/message` with `surfaceOp: 'append'`, so the entries are part of
  // the log the request is derived from — the sanctioned injection path.
  on("agent/pre-step", async (payload: any, next: any) => {
    const agent = payload?.agent as AgentLike | undefined;
    try {
      // Keep host errors host errors: `next()` is deliberately outside Starry's
      // fail-open catch, exactly as before this model bridge existed.
      const decision = await next();
      try {
        if (decision?.kind !== "enter" || !Array.isArray(decision.messages)) return decision;
        if (agent === undefined) return decision;
        // Awaiting an explicit version choice is a product state, not an injection failure.
        if (recoveryRoleIdentity(lastRoleRecord(agent.session))) return { kind: "reject" };
        const model = stepModels.get(agent);
        // The only trusted producer is this step's prompt assembly. Never guess
        // a default and never fall back to session.requestContext(), which is
        // populated later and can describe the previous step.
        if (model === undefined) return decision;
        const claimed: unknown[] = Array.isArray(payload?.messages) ? payload.messages : [];
        // Every step reaches this seam, including tool continuations, whose
        // claimed batch is empty. Nothing new was said there, and constant
        // entries are already in the history, so there is nothing to inject.
        if (claimed.length === 0) return decision;
        if (roleSteps.get(agent)?.frozen && nativeSkills) {
          const frozen = roleSteps.get(agent)!.frozen!;
          const runtime = roleCommands?.runtime(frozen.role.snapshot.backendId);
          if (!runtime) return decision;
          runtime.assertStep(frozen);
          const instructions = await nativeSkills.renderAlways(agent);
          runtime.assertStep(frozen);
          decision.messages = [...instructions.map(skill => ({
            id: crypto.randomUUID(),
            role: "user", content: [{ type: "text", text: skill.text }],
            source: { kind: "skill-invocation", name: skill.name, form: "instructions" },
          })), ...decision.messages];
        }

        // Same as the card seam: no host-side binding decision. Skipping the
        // call when the host believes nothing is bound would mean a binding
        // configured in the app never takes effect until the host is restarted.

        const role = conversationRole(agent.session);
        const frozenStep = roleSteps.get(agent);
        if (role !== null || frozenStep !== undefined) {
          if (!roleCommands || !frozenStep?.frozen || JSON.stringify(role) !== frozenStep.selection) {
            throw new Error("角色或授权已变化，本步不注入世界书");
          }
          if (!frozenStep.lore || frozenStep.claimed.length === 0) return decision;
          roleCommands.runtime(frozenStep.frozen.role.snapshot.backendId).assertStep(frozenStep.frozen);
          const appended = appendRoleLore(decision.messages, frozenStep.claimed,
            frozenStep.lore.entries, frozenStep.frozen.role.snapshot.id);
          if (appended.unplaced.length) conversationConfig?.observeLore(agent.session, frozenStep.selection,
            [...(frozenStep.lore.unplaced ?? []), ...appended.unplaced]);
          return { kind: "enter", messages: appended.messages };
        }
        const probe = claimed.map(flattenText).join("\n").trim();
        if (probe.length === 0) return decision;
        const active = source();
        const budget = buildBudget(adapter, agent, active.injectRatio);
        // Recall tuning belongs on this call only: it governs which worldbook
        // entries are selected, and the card call does no entry selection.
        const recall = recallFields(active);
        const request = {
            model,
            probe,
            alreadyInjected: [...scanInjectedKeys(agent.session)],
            ...budget === undefined ? {} : { budget },
            ...recall === undefined ? {} : { recall },
        };
        const options = endpointOrFailOpen();
        if (options === null) return decision;
        const plan = planOrNull(await resolveInjections({ ...workspaceFields(adapter, agent), ...request }, options), "step");
        if (plan === null) return decision;
        // `outcome` is the service's answer to "why is this empty", and the host
        // is the only side that can say it to the user. An empty result has two
        // causes that look identical on screen -- nothing is bound to this
        // workspace, or something is bound and no entry matched this turn -- so
        // without this the settings card could report a problem it could not
        // explain. Measured against the real service: a bound workspace with no
        // match answers `resolved` with zero entries, an unbound one answers
        // `noBinding` with zero entries.
        //
        // Diagnostics only. The injection decision below still reads `entries`
        // alone, which CONTRACT.md requires: branching injection on this field
        // would act on a configuration state rather than on what the service
        // actually selected. Not awaited, and `publishBindings` swallows its own
        // failures, so a diagnostic can never become a path that blocks a
        // conversation (AGENTS.md section 1, fail-open).
        if (plan.outcome === "noBinding") {
          void publishBindings({ state: "noBinding", checkedAt: Date.now() });
        }
        if (plan.entries.length === 0) return decision;

        const at = insertionIndex(decision.messages, claimed);
        const injected = plan.entries.map(entry => entryToUserMessage(entry));
        const messages = [
          ...decision.messages.slice(0, at),
          ...injected,
          ...decision.messages.slice(at),
        ];
        return { kind: "enter", messages };
      } catch (error) {
        adapter.logger.warn(`starry: worldbook injection threw: ${message(error)}; step proceeds unchanged`);
        return decision;
      }
    } finally {
      if (agent !== undefined) {
        stepModels.delete(agent);
        roleSteps.delete(agent);
      }
    }
  });

  // Health probing: one reading at startup, then on a slow timer. Registered as
  // a cordis effect so the fiber's teardown clears the interval — the same
  // reason `apply` must not return a disposer of its own (see below).
  //
  // `unref` keeps a background diagnostic from holding the process open at exit.
  void probeHealth();
  const healthTimer = setInterval(() => void probeHealth(), HEALTH_INTERVAL_MS);
  healthTimer.unref?.();
  const effect = (ctx as unknown as {
    effect?: (fn: () => () => void) => unknown;
  }).effect;
  if (typeof effect === "function") {
    effect.call(ctx, () => () => clearInterval(healthTimer));
  }

  // The host owns this fiber's effects and listeners; apply returns no disposer.
}

/**
 * The per-request recall override, or undefined when the host states no policy.
 *
 * Omitted entirely unless a knob was actually set: an absent field falls back to
 * each book's own recallPolicy, which is the correct default. Sending a value
 * the user never chose would override an author who deliberately tuned a book.
 *
 * -1 is this adapter's "unset" marker and never reaches the wire. It cannot be
 * 0, which is a real setting the service honours (maxCandidates 0 stops
 * recall-only entries; minScore 0 keeps everything).
 *
 * Exported for the test that pins exactly which combinations travel.
 */
export function recallFields(settings: {
  recallMinScore?: number;
  recallMaxCandidates?: number;
}): InjectionRecall | undefined {
  const recall: InjectionRecall = {};
  const minScore = settings.recallMinScore;
  const maxCandidates = settings.recallMaxCandidates;
  // Negative means unset. Non-finite is a corrupt settings file rather than a
  // policy, and forwarding NaN would draw a 400 the fail-open path would then
  // swallow -- the user would see no injection with nothing explaining why.
  if (typeof minScore === "number" && Number.isFinite(minScore) && minScore >= 0) {
    recall.minScore = minScore;
  }
  if (
    typeof maxCandidates === "number"
    && Number.isFinite(maxCandidates)
    && maxCandidates >= 0
  ) {
    // The service requires an integer count; round rather than reject so a
    // hand-edited 3.0 in YAML still works.
    recall.maxCandidates = Math.round(maxCandidates);
  }
  return Object.keys(recall).length === 0 ? undefined : recall;
}

/** Flatten any thrown value to a log line. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
 *   1. active profile edits — editable in the UI, take effect on
 *      the next request with no restart, so it wins over the file that needs one.
 *   2. cordis config (`cordis.patch.yml`) — set by whoever provisioned the
 *      profile; still honoured, just overridable without editing YAML.
 *   3. discovery file written by the Starry app — the normal path.
 *
 * A half-filled override (one field of the pair) is not applied: see the schema
 * comment on `baseUrl`/`apiKey`. It is logged rather than passed through,
 * because fail-open would otherwise turn the 401 into a silent no-injection.
 *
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
    ["config", liveValue(config.baseUrl) ?? "", liveValue(config.apiKey) ?? ""],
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

/**
 * The workspace this agent's session belongs to, or null.
 *
 * `agent.id` IS the session id (the agent and its session share one identity),
 * so membership is read off each workspace's `sessionIds`.
 *
 * Returns null rather than throwing on every missing piece -- no service, no
 * snapshot, no match. A session that belongs to no workspace is ordinary (an
 * ungrouped chat), and the planner answers such a request from the default
 * profile. Treating it as an error would fail steps that work today.
 */
/**
 * Identity for simultaneous card requests. Ungrouped sessions ask for the
 * default profile; grouped sessions retain the original path and workspace ID.
 */
export function cardRequestKey(
  fields: { workspacePath?: string; workspaceId?: string },
  model: string,
): string {
  return JSON.stringify([fields.workspacePath ?? null, fields.workspaceId ?? null, model]);
}

export function workspaceForAgent(ctx: AdapterCtx, agent: AgentLike): WorkspaceLike | null {
  try {
    const items = ctx.workspaces?.list?.get?.()?.items;
    if (!Array.isArray(items)) return null;
    const sessionId = String(agent.id);
    for (const workspace of items) {
      const ids = workspace?.sessionIds;
      if (!Array.isArray(ids)) continue;
      if (ids.some((id) => String(id) === sessionId)) return workspace;
    }
    return null;
  } catch (error) {
    // Resolving where we are must never be the thing that fails a chat step
    // (CONTRACT.md 7, fail-open). It must also not be SILENT: a workspaces
    // service that throws looks identical to "this session is ungrouped", and
    // both degrade to the default profile, so without this line the user sees
    // a character without its card with no log line explaining why.
    //
    // Deliberately NO path and NO raw error.message: the thrown value comes
    // from the host service and its text can carry absolute directories, and a
    // warn log is read far wider than the session that raised it. The error
    // NAME (TypeError, ReferenceError, …) is enough to classify it.
    ctx.logger?.warn?.(
      `starry: workspaces service threw while resolving this session; `
      + `treating it as ungrouped (fail-open). Cause type: ${diagnosticName(error)}.`,
    );
    return null;
  }
}

/**
 * A short, path-free classifier for a thrown value.
 *
 * Error text is intentionally excluded: it is host-provided and may contain
 * workspace paths or even payload fragments. The constructor name is stable
 * and carries no user data, which is all a diagnostic log needs.
 */
function diagnosticName(error: unknown): string {
  if (error instanceof Error && error.name) return error.name;
  try {
    return typeof error === "object" && error !== null
      ? Object.getPrototypeOf(error)?.constructor?.name ?? typeof error
      : typeof error;
  } catch {
    return "unknown";
  }
}

/**
 * The workspace fields for a resolve request.
 *
 * Omits `workspaceId` when there is no path: the service rejects an id on its
 * own, because the id is not the lookup key and accepting it would resolve
 * nothing while looking like a configured binding.
 */
export function workspaceFields(
  ctx: AdapterCtx,
  agent: AgentLike,
): { workspacePath?: string; workspaceId?: string } {
  const workspace = workspaceForAgent(ctx, agent);
  const path = workspace?.path;
  if (typeof path !== "string" || path.trim().length === 0) return {};
  const id = workspace?.workspaceId;
  return {
    workspacePath: path,
    ...typeof id === "string" && id.length > 0 ? { workspaceId: id } : {},
  };
}

/**
 * The budget for this step, from the host's own meter (CONTRACT.md §3.5).
 *
 * Both inputs are optional at runtime: this deployment publishes no
 * `tokenMeter`, and a session has no `request/context` before its first
 * request. A missing input means "omit budget", and the core then trims
 * leniently — never a failed step.
 */
function buildBudget(
  ctx: AdapterCtx,
  agent: AgentLike,
  injectRatio: number | undefined,
): InjectionBudget | undefined {
  try {
    if (ctx.tokenMeter === undefined) return undefined;
    const contextWindow = agent.session.requestContext?.()?.contextWindow;
    if (contextWindow === undefined) return undefined;
    const measured = ctx.tokenMeter.measure(agent.session);
    if (measured === undefined) return undefined;
    return {
      contextWindow,
      currentEstimate: measured.totalTokens,
      injectRatio: injectRatio ?? DEFAULT_INJECT_RATIO,
    };
  } catch {
    return undefined; // never fail the step over budget plumbing
  }
}

/** Distinguish a classified failure from a usable result. */
function isFailure(result: ResolveInjectionsResult | InjectionFailure): result is InjectionFailure {
  return (result as InjectionFailure).kind !== undefined;
}

/**
 * Where to drop pending-auth when no discovery file exists yet.
 *
 * Calls the client helper rather than restating its first candidate. The copy
 * this replaces had already drifted: it knew only win32 and a macOS path, so on
 * Linux it wrote the marker under ~/Library, where the app never looks -- and
 * the authorization dialog would simply never appear.
 */
function defaultFirstEndpointPath(): string {
  const [first] = defaultEndpointFilePaths();
  // The list is only ever empty on win32 with APPDATA unset. Falling back to
  // ~/.starry rather than "" keeps this a real directory to write beside: an
  // empty string would resolve pending-auth.json to the process cwd, which the
  // app never reads, reproducing the silent-no-dialog bug on a third platform.
  return first ?? join(homedir(), ".starry", "endpoint.json");
}

/**
 * The library segment of a locator, or null when it does not parse.
 *
 * A locator is `<library>#<type>/<id>` and the library ITSELF may contain a
 * `#` (`account#<hash>`), so the split must come from the right of the type
 * separator rather than the first `#`. Splitting on the first one reports every
 * account-library asset as unavailable, because `account` alone never appears
 * in `openLibraries` -- the wire value is `account#<hash>`.
 *
 * Mirrors `libraryOfLocator` in starry_injection_service. Duplicated rather
 * than derived because the locator grammar is part of the wire contract, not of
 * either implementation; if the grammar changes, both sides change.
 */
export function libraryOfLocator(locator: string): string | null {
  const slash = locator.lastIndexOf("/");
  if (slash <= 0) return null;
  const head = locator.slice(0, slash);
  const hash = head.lastIndexOf("#");
  if (hash <= 0) return null;
  return head.slice(0, hash);
}
