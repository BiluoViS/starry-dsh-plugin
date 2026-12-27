import { Worker } from "node:worker_threads";
import type { ResolveInjectionsRequest, ResolveInjectionsResult, ResolvedEntry } from "../client/index.js";

export type PromptRole = "system" | "user" | "assistant";
export type PresetMessage = { blockIndex: number; role: PromptRole; text: string;
  position: "beforeHistory" | "atDepth" | "afterHistory"; depth?: number };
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

export interface LocalPromptResult {
  texts: string[];
  warnings: string[];
  variables?: PromptVariable[];
}

export interface PromptVariable {
  name: string;
  macro: string;
  label: string;
  group: string;
  description: string;
  value: string;
  status: "available" | "empty" | "unavailable" | "dynamic";
  aliases: string[];
}

export class InjectionCoreWorker {
  private worker: Worker | undefined;
  private sequence = 0;
  private pending = new Map<number, {
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  constructor(
    private readonly timeoutMs = 2_000,
    private readonly workerUrl = new URL("./core-worker-thread.js", import.meta.url),
  ) {}

  async resolve(snapshot: SnapshotPayload, request: ResolveInjectionsRequest, worldInfo?: WorldInfoContext): Promise<SnapshotResolveResult> {
    return validateSnapshotResolveResult(await this.call({ snapshot, request, worldInfo }), worldInfo !== undefined);
  }

  async preset(localPreset: { blocks: { kind: string; text: string; role?: PromptRole }[];
    character: string; user: string; depthPrompt?: Record<string, unknown> }) {
    const result = await this.call({ localPreset }) as { messages: PresetMessage[]; unparsed: number[] };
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
    const result = await this.call({ localPrompt }) as LocalPromptResult;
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
    const worker = this.worker ?? this.start();
    const id = ++this.sequence;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => this.reset(new Error("Starry core timed out")), this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      worker.ref();
      worker.postMessage({ id, input });
    });
  }

  private start(): Worker {
    const worker = new Worker(this.workerUrl);
    this.worker = worker;
    worker.unref();
    worker.on("message", (message: { id: number; output: string }) => {
      const pending = this.pending.get(message.id);
      if (pending === undefined || this.worker !== worker) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      try {
        const envelope = JSON.parse(message.output);
        if (envelope.ok !== true) {
          throw new Error(typeof envelope.error?.kind === "string" ? envelope.error.kind : "Starry core rejected input");
        }
        pending.resolve(envelope.result);
      } catch (error) {
        pending.reject(error instanceof Error ? error : new Error("Starry core invalid response"));
      }
      if (this.pending.size === 0) worker.unref();
    });
    worker.on("error", () => {
      if (this.worker === worker) this.reset(new Error("Starry core worker failed"));
    });
    worker.on("exit", () => {
      if (this.worker === worker) this.reset(new Error("Starry core worker exited"));
    });
    return worker;
  }

  reset(error = new Error("Starry core disposed")): void {
    const worker = this.worker;
    this.worker = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (worker !== undefined) void worker.terminate();
  }
}
