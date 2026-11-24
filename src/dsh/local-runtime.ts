import { CatalogReader, type SnapshotGraph } from "./catalog-reader.js";
import { InjectionCoreWorker } from "./core-worker.js";
import { PluginOAuth, type Authorization } from "./oauth.js";
import { SnapshotCache, SnapshotCorruption } from "./snapshot-cache.js";
import type { PreparedConversationRole, RoleSelection, ConversationRole } from "./role.js";
import type { ResolveInjectionsRequest, ResolveInjectionsResult } from "../client/index.js";

export interface FrozenRoleStep {
  role: PreparedConversationRole;
  graph: SnapshotGraph;
  authorization: Authorization;
}

/** The API transfers assets and proves current use rights; conversation text stays in this process. */
export class LocalRoleRuntime {
  private preparing = new Map<string, Promise<PreparedConversationRole>>();
  private caches = new Map<string, SnapshotCache>();
  private cleanup: Promise<void> = Promise.resolve();
  private cleanupFailed = false;
  private paused = false;
  private readonly unsubscribe: () => void;

  constructor(
    readonly dshHome: string,
    readonly auth: PluginOAuth,
    private readonly core = new InjectionCoreWorker(),
  ) {
    this.unsubscribe = auth.onInvalidated(accounts => {
      this.core.reset();
      for (const account of accounts) this.cache(account);
      this.scheduleCleanup();
    });
  }

  private scheduleCleanup(): void {
    const pending = [...this.preparing.values()];
    const caches = [...this.caches.values()];
    const previous = this.cleanup;
    this.cleanupFailed = false;
    const cleanup = (async () => {
      // A failed removal must not prevent the next serialized attempt.
      await previous.catch(() => undefined);
      await Promise.allSettled(pending);
      for (const cache of caches) await cache.clear();
    })();
    this.cleanup = cleanup;
    void cleanup.catch(() => {
      if (this.cleanup === cleanup) this.cleanupFailed = true;
    });
  }

  private async waitForCleanup(): Promise<void> {
    if (this.cleanupFailed) this.scheduleCleanup();
    let current: Promise<void>;
    do {
      current = this.cleanup;
      await current;
    } while (current !== this.cleanup);
  }

  private cache(accountId: string): SnapshotCache {
    let cache = this.caches.get(accountId);
    if (!cache) {
      cache = new SnapshotCache(this.dshHome, {
        profileId: this.auth.profileId, backendId: this.auth.backendId, accountId,
      });
      this.caches.set(accountId, cache);
    }
    return cache;
  }

  private async checkGraph(reader: CatalogReader, graph: SnapshotGraph): Promise<void> {
    for (const locator of graph.assetLocators) {
      if (await reader.currentVersion(locator) !== graph.versions[locator]) {
        throw new Error("角色或世界书已有新版本，请重新准备角色");
      }
    }
    const coverage = await reader.checkAccess(graph.assetLocators);
    if (JSON.stringify(coverage) !== JSON.stringify(graph.accessResources)) {
      throw new Error("角色使用授权或依赖范围已变化，请重新准备");
    }
  }

  async prepare(selection: RoleSelection, signal?: AbortSignal): Promise<PreparedConversationRole> {
    if (this.paused || selection.backendId !== this.auth.backendId) throw new Error("Starry 后端已变化，请重新授权");
    const generation = this.auth.generation;
    await this.waitForCleanup();
    if (this.paused) throw new Error("Starry 插件已停用");
    this.auth.assertCurrent(generation);
    const key = JSON.stringify([generation, selection]);
    const existing = this.preparing.get(key);
    if (existing) return await existing;
    const request = this.prepareOnce(selection, signal);
    this.preparing.set(key, request);
    try { return await request; }
    finally { if (this.preparing.get(key) === request) this.preparing.delete(key); }
  }

  private async prepareOnce(selection: RoleSelection, signal?: AbortSignal): Promise<PreparedConversationRole> {
    const auth = await this.auth.operation(selection.accountId, signal, 120_000);
    const reader = new CatalogReader(auth.request, auth.signal);
    const cache = this.cache(auth.accountId);
    let graph: SnapshotGraph | undefined;
    let snapshot;
    for (const ref of await cache.list()) {
      let candidate: SnapshotGraph;
      try { candidate = await cache.load(ref); }
      catch (error) {
        if (!(error instanceof SnapshotCorruption)) throw error;
        await cache.discard(ref);
        continue;
      }
      const bound = candidate.bindings.filter(binding => binding.enabled !== false)
        .sort((a, b) => Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0))
        .map(binding => candidate.assetLocators[0]!.split("#")[0] + "#worldbook/" + binding.worldbook_id);
      const selectedGraph = [...new Set([
        selection.assetLocators.find(locator => locator.includes("#character/")),
        ...bound, ...selection.assetLocators.filter(locator => locator.includes("#worldbook/")),
      ])];
      if (JSON.stringify(candidate.assetLocators) !== JSON.stringify(selectedGraph) ||
          candidate.assetLocators[0] !== selection.assetLocators.find(locator => locator.includes("#character/")) ||
          Object.entries(selection.expectedVersions).some(([locator, version]) => candidate.versions[locator] !== version)) continue;
      // An old snapshot is reusable only when every dependency and its current use rights still match.
      let stale = false;
      for (const locator of candidate.assetLocators) {
        if (await reader.currentVersion(locator) !== candidate.versions[locator]) stale = true;
      }
      if (stale) continue;
      await this.checkGraph(reader, candidate);
      graph = candidate;
      snapshot = ref;
      break;
    }
    graph ??= await reader.graph(auth.accountId, selection.assetLocators, selection.expectedVersions);
    const resolved = await this.core.resolve(graph.payload, { assetLocators: graph.assetLocators });
    if (resolved.card === null || !resolved.card.systemText.trim()) throw new Error("角色正文不完整");
    this.auth.assertCurrent(auth.generation);
    auth.signal.throwIfAborted();
    snapshot ??= await cache.publish(graph, auth.signal);
    this.auth.assertCurrent(auth.generation);
    auth.signal.throwIfAborted();
    return { version: 2, title: selection.title, assetLocators: [...graph.assetLocators], snapshot };
  }

  async beginStep(role: ConversationRole): Promise<FrozenRoleStep> {
    if (this.paused) throw new Error("Starry 插件已停用");
    const generation = this.auth.generation;
    await this.waitForCleanup();
    if (this.paused) throw new Error("Starry 插件已停用");
    this.auth.assertCurrent(generation);
    const authorization = await this.auth.operation(role.snapshot.accountId);
    const graph = await this.cache(authorization.accountId).load(role.snapshot);
    if (JSON.stringify(graph.assetLocators) !== JSON.stringify(role.assetLocators)) throw new Error("角色记录与快照不一致");
    await this.checkGraph(new CatalogReader(authorization.request, authorization.signal), graph);
    this.auth.assertCurrent(authorization.generation);
    return { role, graph, authorization };
  }

  /** Read metadata from the selected local snapshot; this does not grant permission to invoke it. */
  async configuredGraph(role: ConversationRole): Promise<SnapshotGraph> {
    if (this.paused) throw new Error("Starry 插件已停用");
    const generation = this.auth.generation;
    await this.waitForCleanup();
    this.auth.assertCurrent(generation);
    const graph = await this.cache(role.snapshot.accountId).load(role.snapshot);
    if (JSON.stringify(graph.assetLocators) !== JSON.stringify(role.assetLocators)) throw new Error("角色记录与快照不一致");
    this.auth.assertCurrent(generation);
    if (this.paused) throw new Error("Starry 插件已停用");
    return graph;
  }

  configuredSkillDirectory(role: ConversationRole, bindingId: string): string {
    return this.cache(role.snapshot.accountId).skillDirectory(role.snapshot, bindingId);
  }

  async resolve(step: FrozenRoleStep, request: Omit<ResolveInjectionsRequest, "assetLocators">): Promise<ResolveInjectionsResult> {
    this.auth.assertCurrent(step.authorization.generation);
    step.authorization.signal.throwIfAborted();
    const result = await this.core.resolve(step.graph.payload, { ...request, assetLocators: step.graph.assetLocators });
    this.auth.assertCurrent(step.authorization.generation);
    step.authorization.signal.throwIfAborted();
    return result;
  }

  skillDirectory(step: FrozenRoleStep, bindingId: string): string {
    return this.cache(step.authorization.accountId).skillDirectory(step.role.snapshot, bindingId);
  }

  /** Await cancellation and publication before clearing; late prepares cannot republish after logout. */
  async disconnect(accountId: string): Promise<void> {
    this.paused = true;
    this.auth.invalidate();
    try {
      await this.auth.disconnect(accountId);
    } finally {
      await this.waitForCleanup();
    }
  }

  dispose(): void {
    this.paused = true;
    this.unsubscribe();
    this.auth.invalidate();
    this.core.reset();
  }
}
