import { EndpointDiscovery, type DiscoveredEndpoint } from "../client/index.js";
import type { ResolveInjectionsRequest, ResolveInjectionsResult, ResolvedEntry } from "../client/index.js";
import { expandLocalPreset, expandLocalPrompt, type LocalPromptResult, type PresetMessage, type PromptRole } from "./local-prompt.js";

export type { PromptRole, PresetMessage, LocalPromptResult, PromptVariable } from "./local-prompt.js";
export type WorldInfoPlacement = { role: PromptRole;
  position: "before" | "after" | "atDepth" | "anTop" | "anBottom" | "emTop" | "emBottom" | "outlet";
  depth?: number; outlet?: string };
export type UnplacedEntry = Pick<ResolvedEntry, "book" | "uid"> & { placement: WorldInfoPlacement };
export type SnapshotResolveResult = Omit<ResolveInjectionsResult, "entries"> & {
  entries: (ResolvedEntry & { placement?: WorldInfoPlacement })[];
  unplaced?: UnplacedEntry[];
};
export type WorldInfoContext = { history: string[]; appendableDepth: number; personaDescription: string };
export function isPromptRole(value: unknown): value is PromptRole {
  return value === "system" || value === "user" || value === "assistant";
}
function validPlacement(value: WorldInfoPlacement | undefined): boolean {
  return !!value && isPromptRole(value.role) &&
    ["before", "after", "atDepth", "anTop", "anBottom", "emTop", "emBottom", "outlet"].includes(value.position) &&
    (value.position === "atDepth" ? Number.isInteger(value.depth) : value.depth === undefined) &&
    (value.outlet === undefined || (value.position === "outlet" && typeof value.outlet === "string"));
}

export type SnapshotPayload = {
  schemaVersion: 1;
  assets: { locator: string; content: Record<string, unknown> }[];
} & ({ accountId: string; editionId?: never } | { editionId: string; accountId?: never });

/** Endpoint the running injection service publishes in its discovery file. */
export type CoreEndpoint = Pick<DiscoveredEndpoint, "baseUrl" | "apiKey">;
export type CoreEndpointSource = () => CoreEndpoint | null;
export interface InjectionCoreOptions {
  timeoutMs?: number;
  endpoint?: CoreEndpointSource;
  fetchImpl?: typeof fetch;
}

export const CORE_PATH = "/v1/core";

/**
 * Calls the running injection service for every core operation.
 *
 * The plugin used to bundle a Dart-to-JS build of the resolver and run it in a
 * worker thread. That build is gone: the service already owns the assets, the
 * codecs and the Rust matcher, and it answers the same `{ok, result}` envelope
 * on `POST /v1/core`. Prompt expansion and preset previews run locally in
 * TypeScript, so no Dart code has to be shipped, compiled or kept in sync here.
 */
export class InjectionCoreWorker {
  /** Test seam: overrides discovery for every worker created afterwards. */
  static defaultEndpoint: CoreEndpointSource | null = null;

  private readonly timeoutMs: number;
  private readonly endpoint: CoreEndpointSource;
  private readonly fetchImpl: typeof fetch;
  private readonly discovery = new EndpointDiscovery();

  constructor(options: InjectionCoreOptions | number = {}) {
    if (typeof options === "number") {
      this.timeoutMs = options;
      this.endpoint = () => InjectionCoreWorker.defaultEndpoint?.() ?? this.discovery.discover();
      this.fetchImpl = fetch;
    } else {
      this.timeoutMs = options.timeoutMs ?? 2_000;
      this.endpoint = options.endpoint ?? (() => InjectionCoreWorker.defaultEndpoint?.() ?? this.discovery.discover());
      this.fetchImpl = options.fetchImpl ?? fetch;
    }
  }

  async resolve(snapshot: SnapshotPayload, request: ResolveInjectionsRequest, worldInfo?: WorldInfoContext): Promise<SnapshotResolveResult> {
    const result = await this.call({ snapshot, request, worldInfo }) as SnapshotResolveResult;
    if (typeof result !== "object" || result === null || !Array.isArray(result.entries) ||
        (result.card !== null && (typeof result.card?.name !== "string" || typeof result.card?.systemText !== "string")) ||
        result.entries.some(entry => typeof entry?.book !== "string" || typeof entry.uid !== "string" ||
          typeof entry.content !== "string" || (entry.key !== undefined && typeof entry.key !== "string") ||
          !Number.isInteger(entry.insertionOrder) || (worldInfo !== undefined && !validPlacement(entry.placement))) ||
        (result.unplaced !== undefined && (!Array.isArray(result.unplaced) ||
          result.unplaced.some(entry => typeof entry?.book !== "string" || typeof entry.uid !== "string" ||
            !validPlacement(entry.placement))))) {
      throw new Error("Starry core returned invalid output");
    }
    return result;
  }

  async preset(localPreset: { blocks: { kind: string; text: string; role?: PromptRole }[];
    character: string; user: string; depthPrompt?: Record<string, unknown> }) {
    const result = expandLocalPreset(localPreset as unknown as Record<string, unknown>) as { messages: PresetMessage[]; unparsed: number[] };
    const index = (value: number) => Number.isInteger(value) && value >= 0 && value < localPreset.blocks.length;
    if (!Array.isArray(result?.messages) || !Array.isArray(result.unparsed) ||
        result.messages.some(message => !message || !index(message.blockIndex) || !isPromptRole(message.role) ||
          typeof message.text !== "string" || !["beforeHistory", "atDepth", "afterHistory"].includes(message.position) ||
          (message.position === "atDepth" ? !Number.isInteger(message.depth) || message.depth! < 0 : message.depth !== undefined)) ||
        result.unparsed.some(value => !index(value))) {
      throw new Error("Starry core returned invalid preset output");
    }
    return result;
  }

  async prompt<T extends { texts: string[] }>(localPrompt: T): Promise<LocalPromptResult> {
    const result = expandLocalPrompt(localPrompt as unknown as Record<string, unknown>);
    if (!Array.isArray(result?.texts) || result.texts.length !== localPrompt.texts.length ||
        result.texts.some(text => typeof text !== "string") || !Array.isArray(result.warnings) ||
        result.warnings.some(warning => typeof warning !== "string")) {
      throw new Error("Starry core returned invalid prompt output");
    }
    return result;
  }

  private async call(data: object): Promise<unknown> {
    const input = JSON.stringify(data);
    if (Buffer.byteLength(input) > 32 << 20) throw new Error("Starry snapshot exceeds core limit");
    const endpoint = this.endpoint();
    if (endpoint === null) throw new Error("Starry core endpoint unavailable");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${endpoint.baseUrl}${CORE_PATH}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${endpoint.apiKey}`,
          "X-Starry-Api-Version": "1",
          "Content-Type": "application/json",
        },
        body: input,
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Starry core HTTP ${response.status}`);
      const envelope = await response.json() as {
        ok?: unknown; result?: unknown; error?: { kind?: unknown };
      };
      if (envelope.ok !== true) {
        throw new Error(typeof envelope.error?.kind === "string" ? envelope.error.kind : "Starry core rejected input");
      }
      return envelope.result;
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Starry core timed out");
      throw error instanceof Error ? error : new Error("Starry core invalid response");
    } finally {
      clearTimeout(timer);
    }
  }

  reset(): void {
    // HTTP requests are bounded by the AbortController in `call`; nothing to
    // terminate between calls.
  }
}
