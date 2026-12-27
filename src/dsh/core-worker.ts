import { Worker } from "node:worker_threads";
import { checkPromptTextBudget, PromptOutputLimitError } from "./local-prompt-limits.js";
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

export function validateSnapshotResolveResult(value: unknown, requirePlacement: boolean): SnapshotResolveResult {
  const result = value as SnapshotResolveResult;
  if (typeof result !== "object" || result === null || !Array.isArray(result.entries) ||
      (result.card !== null && (typeof result.card?.name !== "string" || typeof result.card?.systemText !== "string")) ||
      result.entries.some(entry => typeof entry?.book !== "string" || typeof entry.uid !== "string" ||
        typeof entry.content !== "string" || (entry.key !== undefined && typeof entry.key !== "string") ||
        !Number.isInteger(entry.insertionOrder) || (requirePlacement && !validPlacement(entry.placement))) ||
      (result.unplaced !== undefined && (!Array.isArray(result.unplaced) ||
        result.unplaced.some(entry => typeof entry?.book !== "string" || typeof entry.uid !== "string" ||
          !validPlacement(entry.placement))))) {
    throw new Error("Starry core returned invalid output");
  }
  return result;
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
 * Standalone snapshot resolution uses POST /v1/core. Local editor operations
 * use the TypeScript helpers. Installed editions resolve and compile through
 * WorkspaceEditionReader on their paired Host.
 */
export class InjectionCoreWorker {
  /** Test seam: overrides discovery for every worker created afterwards. */
  static defaultEndpoint: CoreEndpointSource | null = null;

  private readonly timeoutMs: number;
  private readonly endpoint: CoreEndpointSource;
  private readonly fetchImpl: typeof fetch;
  private readonly discovery = new EndpointDiscovery();
  private readonly regexWorkers = new Set<Worker>();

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
    return validateSnapshotResolveResult(await this.call({ snapshot, request, worldInfo }), worldInfo !== undefined);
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
    const input = localPrompt as unknown as Record<string, unknown>;
    const result = input.rule === undefined ? expandLocalPrompt(input) : await this.editorRegex(input);
    if (!Array.isArray(result?.texts) || result.texts.length !== localPrompt.texts.length ||
        result.texts.some(text => typeof text !== "string") || !Array.isArray(result.warnings) ||
        result.warnings.some(warning => typeof warning !== "string")) {
      throw new Error("Starry core returned invalid prompt output");
    }
    checkPromptTextBudget(result.texts);
    return result;
  }

  // Regex previews are local editing only. Unlike fixed role compilation,
  // JS regular expressions have no synchronous cancellation API, so execute
  // them outside the owner event loop with a finite lifetime and heap.
  private async editorRegex(input: Record<string, unknown>): Promise<LocalPromptResult> {
    const wire = JSON.stringify(input);
    if (Buffer.byteLength(wire) > 2 << 20) throw new Error("Editor regex input exceeds limit");
    const worker = new Worker(new URL("./local-regex-thread.js", import.meta.url), {
      workerData: JSON.parse(wire), resourceLimits: { maxOldGenerationSizeMb: 64 },
    });
    this.regexWorkers.add(worker);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise<LocalPromptResult>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Editor regex timed out")), this.timeoutMs);
        worker.once("message", (result: { ok: boolean; value?: LocalPromptResult; error?: string }) => {
          if (result.ok && result.value) resolve(result.value);
          else if (result.error === "output_limit") reject(new PromptOutputLimitError());
          else reject(new Error("Editor regex rejected input"));
        });
        worker.once("error", () => reject(new Error("Editor regex failed")));
        worker.once("exit", () => reject(new Error("Editor regex worker stopped")));
      });
    } finally {
      clearTimeout(timer);
      this.regexWorkers.delete(worker);
      await worker.terminate();
    }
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
    for (const worker of this.regexWorkers) void worker.terminate();
    this.regexWorkers.clear();
    // HTTP requests remain bounded by the AbortController in `call`.
  }
}
