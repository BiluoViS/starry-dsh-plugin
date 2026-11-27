import { CatalogReader, locatorTarget } from "./catalog-reader.js";
import { decodeSnapshot, RoleSnapshotReader, SNAPSHOT_ID, type SnapshotGraph, type SnapshotSummary } from "./role-snapshot-reader.js";
import { InjectionCoreWorker, type SnapshotResolveResult, type WorldInfoContext } from "./core-worker.js";
import { ApiError, isBackendUnavailable, PluginOAuth, type LocalAuthorization } from "./oauth.js";
import { leaseEnvelope, RENEW_AFTER_MS, trustedLease, verifyLease } from "./offline-lease.js";
import { SnapshotCache } from "./snapshot-cache.js";
import { ROLE_SCHEMA, type PreparedConversationRole, type RoleSelection, type ConversationRole } from "./role.js";
import type { ResolveInjectionsRequest } from "../client/index.js";

export interface FrozenRoleStep {
  role: ConversationRole;
  graph: SnapshotGraph;
  authorization: LocalAuthorization;
  offlineUntil?: number;
}

export type RoleAvailability = { state: "online" | "offline" | "unavailable"; message: string; expiresAt?: number };
type ListedSnapshot = Omit<SnapshotSummary, "createdAt"> & { createdAt?: string; cached: boolean; offlineUntil?: number };

/** The API transfers assets and proves current use rights; conversation text stays in this process. */
export class LocalRoleRuntime {
  private preparing = new Map<string, Promise<PreparedConversationRole>>();
  private checking = new Map<string, Promise<FrozenRoleStep>>();
  private availability = new Map<string, RoleAvailability>();
  private stepPermissions = new Map<string, AbortController>();
  private blockedLeases = new Set<string>();
  private caches = new Map<string, SnapshotCache>();
  private cleanup: Promise<void> = Promise.resolve();
  private cleanupFailed = false;
  private paused = false;
  private readonly unsubscribe: () => void;

  constructor(
    readonly dshHome: string,
    readonly auth: PluginOAuth,
    private readonly core = new InjectionCoreWorker(),
    private readonly now = Date.now,
  ) {
    this.unsubscribe = auth.onInvalidated(accounts => {
      this.core.reset();
      this.availability.clear();
      this.stepPermissions.clear();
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

  async prepare(selection: RoleSelection, signal?: AbortSignal): Promise<PreparedConversationRole> {
    if (this.paused || selection.backendId !== this.auth.backendId) throw new Error("Starry 后端已变化，请重新授权");
    const generation = this.auth.generation;
    await this.waitForCleanup();
    if (this.paused) throw new Error("Starry 插件已停用");
    this.auth.assertCurrent(generation);
    if (signal) return await this.prepareOnce(selection, signal);
    const key = JSON.stringify([generation, selection]);
    const existing = this.preparing.get(key);
    if (existing) return await existing;
    const request = this.prepareOnce(selection, signal);
    this.preparing.set(key, request);
    try { return await request; }
    finally { if (this.preparing.get(key) === request) this.preparing.delete(key); }
  }

  private async prepareOnce(selection: RoleSelection, signal?: AbortSignal): Promise<PreparedConversationRole> {
    try { return await this.prepareOnline(selection, signal); }
    catch (error) {
      if (!selection.snapshotId || !isBackendUnavailable(error)) throw error;
      const cache = this.cache(selection.accountId);
      const graph = await cache.find(selection.snapshotId);
      if (!graph) throw error;
      const role = this.prepared(selection, graph, { ...cache.identity, id: selection.snapshotId });
      await this.beginStep({ ...role, operationId: "offline-preview" });
      signal?.throwIfAborted();
      return role;
    }
  }

  async listVersions(selection: RoleSelection, cursor: string, signal: AbortSignal): Promise<{
    items: ListedSnapshot[]; nextCursor: string; mode: "online" | "offline"; reset: boolean;
    sourceVersion?: string; sourceTitle?: string;
  }> {
    const generation = this.auth.generation;
    const root = selection.assetLocators[0]!;
    const characterId = locatorTarget(root).id;
    const cache = this.cache(selection.accountId);
    const offlineCursor = cursor.startsWith("offline:");
    if (offlineCursor && !SNAPSHOT_ID.test(cursor.slice(8))) throw new Error("角色版本翻页参数无效");
    const check = () => {
      signal.throwIfAborted();
      this.auth.assertCurrent(generation);
      if (this.paused || selection.backendId !== this.auth.backendId) throw new Error("角色版本不属于当前配置");
    };
    await this.waitForCleanup();
    check();
    try {
      const auth = await this.auth.operation(selection.accountId, signal, 6_000);
      const reader = new RoleSnapshotReader(auth.request, auth.signal);
      const page = await reader.list(characterId, offlineCursor ? "" : cursor);
      const source = await new CatalogReader(auth.request, auth.signal).sourceSummary(root);
      const saved = new Set(await cache.savedIds());
      check();
      return { ...page, items: page.items.map(item => ({ ...item, cached: saved.has(item.id) })),
        sourceVersion: source.version, sourceTitle: source.title, mode: "online", reset: offlineCursor };
    } catch (error) {
      if (!isBackendUnavailable(error)) throw error;
      check();
    }
    const items: ListedSnapshot[] = [];
    let nextCursor = "";
    const identity = await this.auth.offlineIdentity(selection.accountId, generation);
    const keys = new Map<string, boolean>();
    check();
    if (!identity) return { items, nextCursor, mode: "offline", reset: Boolean(cursor && !offlineCursor) };
    for (const id of await cache.savedIds()) {
      check();
      if (offlineCursor && id <= cursor.slice(8) || this.blockedLeases.has(id)) continue;
      const ref = { ...cache.identity, id };
      const saved = await cache.readLease(ref);
      if (!saved) continue;
      let lease: ReturnType<typeof verifyLease>;
      try {
        const envelope = leaseEnvelope(saved);
        let trusted = keys.get(envelope.publicKey);
        if (trusted === undefined) {
          trusted = await this.auth.isTrustedOfflineKey(ref.accountId, envelope.publicKey);
          keys.set(envelope.publicKey, trusted);
        }
        if (!trusted) continue;
        lease = verifyLease(envelope, { ref, ...identity }, this.now());
      } catch {
        continue;
      }
      check();
      if (this.now() >= lease.expiresAt) continue;
      const graph = await cache.find(id);
      if (!graph || graph.assetLocators[0] !== root || this.blockedLeases.has(id) || this.now() >= lease.expiresAt) continue;
      if (items.length === 10) { nextCursor = `offline:${items.at(-1)!.id}`; break; }
      items.push({ id, characterId, characterVersion: graph.versions[root]!, title: graph.title,
        cached: true, offlineUntil: lease.expiresAt });
    }
    check();
    return { items, nextCursor, mode: "offline", reset: Boolean(cursor && !offlineCursor) };
  }

  private async prepareOnline(selection: RoleSelection, signal?: AbortSignal): Promise<PreparedConversationRole> {
    const auth = await this.auth.operation(selection.accountId, signal, 120_000);
    const reader = new RoleSnapshotReader(auth.request, auth.signal);
    const cache = this.cache(auth.accountId);
    const summary = selection.snapshotId ? await reader.checkUse(selection.snapshotId) : await reader.capture(selection);
    const snapshot = { ...cache.identity, id: summary.id };
    this.auth.assertCurrent(auth.generation);
    const cached = await cache.find(snapshot.id);
    const bytes = cached === null ? await reader.download(snapshot.id) : undefined;
    const graph = cached ?? decodeSnapshot(bytes!, snapshot);
    const role = this.prepared(selection, graph, snapshot);
    if (role.identity.characterId !== summary.characterId || role.characterVersion !== summary.characterVersion) {
      throw new Error("角色快照与选择或保存版本不一致");
    }
    const resolved = await this.core.resolve(graph.payload, { assetLocators: graph.assetLocators });
    if (resolved.card === null || !resolved.card.systemText.trim()) throw new Error("角色正文不完整");
    this.auth.assertCurrent(auth.generation);
    auth.signal.throwIfAborted();
    if (bytes !== undefined) await cache.publish(snapshot.id, bytes, auth.signal);
    this.auth.assertCurrent(auth.generation);
    auth.signal.throwIfAborted();
    return role;
  }

  private prepared(selection: RoleSelection, graph: SnapshotGraph, snapshot: Omit<ConversationRole["snapshot"], "manifestDigest">): PreparedConversationRole {
    const root = selection.assetLocators.find(locator => locator.includes("#character/"));
    if (!root || graph.assetLocators[0] !== root ||
        Object.entries(selection.expectedVersions).some(([locator, version]) => graph.versions[locator] !== version)) {
      throw new Error("角色快照与选择或保存版本不一致");
    }
    return { schema: ROLE_SCHEMA, schemaVersion: 1,
      identity: { backendId: snapshot.backendId, accountId: snapshot.accountId, characterId: locatorTarget(root).id },
      titleAtSelection: Array.from(graph.title.trim() || selection.title).slice(0, 128).join(""),
      assetLocators: [...graph.assetLocators], characterVersion: graph.versions[root]!, worldbookIds: graph.worldbookIds,
      snapshot: { ...snapshot, manifestDigest: snapshot.id } };
  }

  roleAvailability(role: ConversationRole): RoleAvailability | undefined {
    return this.availability.get(role.snapshot.id);
  }

  async beginStep(role: ConversationRole, onlineOnly = false): Promise<FrozenRoleStep> {
    const key = role.snapshot.id;
    const prior = this.checking.get(key);
    const check = (prior ? prior.catch(() => undefined) : Promise.resolve()).then(() => this.checkStep(role, onlineOnly));
    this.checking.set(key, check);
    try {
      return await check;
    } finally {
      if (this.checking.get(key) === check) this.checking.delete(key);
    }
  }

  private async checkStep(role: ConversationRole, onlineOnly: boolean): Promise<FrozenRoleStep> {
    if (this.paused) throw new Error("Starry 插件已停用");
    const generation = this.auth.generation;
    await this.waitForCleanup();
    if (this.paused) throw new Error("Starry 插件已停用");
    this.auth.assertCurrent(generation);
    const { accountId, id } = role.snapshot;
    const cache = this.cache(accountId);
    if (role.snapshot.profileId !== cache.identity.profileId || role.snapshot.backendId !== cache.identity.backendId) {
      throw new Error("角色快照不属于当前 DSH 配置");
    }
    let permission = this.stepPermissions.get(id);
    if (!permission) {
      permission = new AbortController();
      this.stepPermissions.set(id, permission);
    }
    const authorization = { accountId, backendId: this.auth.backendId, generation,
      signal: AbortSignal.any([this.auth.invalidationSignal, permission.signal]) };
    const setAvailability = (value: RoleAvailability) => {
      if (this.availability.size >= 256 && !this.availability.has(id)) {
        this.availability.delete(this.availability.keys().next().value!);
      }
      this.availability.set(id, value);
    };
    let graph: SnapshotGraph | undefined;
    try {
      graph = (await cache.find(id)) ?? undefined;
      if (graph && JSON.stringify(graph.assetLocators) !== JSON.stringify(role.assetLocators)) throw new Error("角色记录与快照不一致");
      const online = await this.auth.operation(accountId, undefined, 6_000);
      const reader = new RoleSnapshotReader(online.request, online.signal);
      const summary = await reader.checkUse(id);
      if (summary.characterId !== locatorTarget(role.assetLocators[0]!).id) throw new Error("角色记录与快照不一致");
      if (!graph) {
        const download = await this.auth.operation(accountId, undefined, 120_000);
        const bytes = await new RoleSnapshotReader(download.request, download.signal).download(id);
        const downloaded = decodeSnapshot(bytes, role.snapshot);
        if (JSON.stringify(downloaded.assetLocators) !== JSON.stringify(role.assetLocators)) {
          throw new Error("角色记录与快照不一致");
        }
        await cache.publish(id, bytes, download.signal);
        graph = downloaded;
      }
      let lease;
      try {
        const saved = this.blockedLeases.has(id) ? undefined : await cache.readLease(role.snapshot);
        if (saved) lease = await trustedLease(this.auth, role.snapshot, saved, generation, this.now());
      } catch {
        this.auth.assertCurrent(generation);
        await cache.revokeLease(role.snapshot);
      }
      if (!lease || this.now() - lease.issuedAt >= RENEW_AFTER_MS || this.now() >= lease.expiresAt) {
        try {
          const envelope = leaseEnvelope(await online.offlineLease({ snapshot: id }));
          const issued = verifyLease(envelope, { ref: role.snapshot, installation: online.installation, grant: online.grant }, this.now());
          if (this.now() >= issued.expiresAt) throw new Error("Starry 签发的离线授权已到期");
          await this.auth.trustOfflineKey(accountId, envelope.publicKey, generation);
          await cache.writeLease(role.snapshot, envelope, authorization.signal);
          this.blockedLeases.delete(id);
          lease = issued;
        } catch (error) {
          // Graph verification already succeeded for this turn. A temporary
          // renewal failure does not change the current online decision.
          if (!isBackendUnavailable(error)) throw error;
        }
      }
      this.auth.assertCurrent(generation);
      const expiresAt = lease?.expiresAt;
      setAvailability({ state: "online", message: expiresAt !== undefined && expiresAt > this.now()
        ? `可离线使用至 ${new Date(expiresAt).toLocaleString()}` : "当前可用；离线授权尚未就绪", expiresAt });
      return { role, graph, authorization };
    } catch (error) {
      if (isBackendUnavailable(error) && !onlineOnly && graph) {
        try {
          const saved = this.blockedLeases.has(id) ? undefined : await cache.readLease(role.snapshot);
          const lease = saved ? await trustedLease(this.auth, role.snapshot, saved, generation, this.now()) : undefined;
          if (!lease) throw new Error("Starry 暂不可达，当前角色没有可用的离线授权");
          if (this.now() >= lease.expiresAt) throw new Error("角色离线授权已到期，请联网续期");
          this.auth.assertCurrent(generation);
          setAvailability({ state: "offline", message: `离线使用至 ${new Date(lease.expiresAt).toLocaleString()}`, expiresAt: lease.expiresAt });
          return { role, graph, authorization, offlineUntil: lease.expiresAt };
        } catch (offlineError) {
          setAvailability({ state: "unavailable", message: offlineError instanceof Error ? offlineError.message : "离线授权核验失败" });
          throw offlineError;
        }
      }
      if (!isBackendUnavailable(error)) {
        permission.abort(error);
        if (this.stepPermissions.get(id) === permission) this.stepPermissions.delete(id);
        this.blockedLeases.add(id);
        try {
          await cache.revokeLease(role.snapshot);
          this.blockedLeases.delete(id);
        } catch {
          // Some filesystems may become read-only while the credential store
          // remains writable. Retire the installation identity in that case.
          await this.auth.dropOfflineIdentity(accountId, generation).catch(() => {});
        }
      }
      const message = error instanceof ApiError && [404, 410].includes(error.status)
        ? "角色快照或依赖已不可用，请选择仍可使用的版本"
        : error instanceof Error ? error.message : "角色核验失败";
      setAvailability({ state: "unavailable", message });
      throw new Error(message, { cause: error });
    }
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

  async resolve(step: FrozenRoleStep, request: Omit<ResolveInjectionsRequest, "assetLocators">,
    worldInfo?: WorldInfoContext): Promise<SnapshotResolveResult> {
    this.assertStep(step);
    const result = await this.core.resolve(step.graph.payload, { ...request, assetLocators: step.graph.assetLocators }, worldInfo);
    this.assertStep(step);
    return result;
  }

  assertStep(step: FrozenRoleStep): void {
    this.auth.assertCurrent(step.authorization.generation);
    step.authorization.signal.throwIfAborted();
    if (step.offlineUntil !== undefined && this.now() >= step.offlineUntil) {
      throw new Error("角色离线授权已到期，请联网续期");
    }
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
