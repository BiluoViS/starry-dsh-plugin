import { Worker } from "node:worker_threads";
import type { ResolveInjectionsRequest, ResolveInjectionsResult } from "../client/index.js";

export interface SnapshotPayload {
  schemaVersion: 1;
  accountId: string;
  assets: { locator: string; content: Record<string, unknown> }[];
}

export interface LocalPromptResult {
  texts: string[];
  warnings: string[];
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

  async resolve(snapshot: SnapshotPayload, request: ResolveInjectionsRequest): Promise<ResolveInjectionsResult> {
    const result = await this.call({ snapshot, request }) as ResolveInjectionsResult;
    if (typeof result !== "object" || result === null || !Array.isArray(result.entries) ||
        (result.card !== null && (typeof result.card?.name !== "string" || typeof result.card?.systemText !== "string")) ||
        result.entries.some(entry => typeof entry?.book !== "string" || typeof entry.uid !== "string" ||
          typeof entry.content !== "string" || (entry.key !== undefined && typeof entry.key !== "string") ||
          !Number.isInteger(entry.insertionOrder))) {
      throw new Error("Starry core returned invalid output");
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
