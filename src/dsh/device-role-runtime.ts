import { createHash } from "node:crypto";
import type { WorldInfoContext } from "./core-worker.js";
import { loadInstalledRole, type InstalledRoleGraph } from "./installed-role.js";
import { discoverEditionHost, normalizeEditionBinding, type EditionHostBinding } from "./device-host-discovery.js";
import { EditionGrantRejected, EditionHostChanged, EditionHostUnavailable, isEditionRegistration, normalizeEditionHost, WorkspaceEditionReader } from "./workspace-edition-reader.js";
import type { ResolveInjectionsRequest } from "../client/index.js";
import type { FixedCompileInput } from "./fixed-compile.js";

export const INSTALLED_ROLE_SCHEMA = "starry.installed-role";
const digest = /^[a-f0-9]{64}$/;
const operation = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
type Grant = { kind: "grant"; payload: unknown };
export interface DevicePairingGrant {
  kind: "grant";
  payload: { schemaVersion: 1; host: Readonly<EditionHostBinding>; clientId: string; credential: string };
}
type CredentialRecord = Grant | { kind: "api-key" };

/** Structural subset of the DSH credentials record service (not environment fallback refs). */
export interface DeviceCredentials {
  readRecord(key: string): Promise<CredentialRecord | undefined>;
  modifyRecord(key: string, modify: (prior: CredentialRecord | undefined) => Promise<Grant>): Promise<unknown>;
  deleteRecord(key: string): Promise<unknown>;
}
export interface InstalledRoleReference {
  schema: typeof INSTALLED_ROLE_SCHEMA;
  schemaVersion: 1;
  pairingId: string;
  editionId: string;
  titleAtSelection: string;
  operationId: string;
}
export interface DeviceRoleStep {
  role: InstalledRoleReference;
  graph: InstalledRoleGraph;
  signal: AbortSignal;
}

function object(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid device role state");
  return raw as Record<string, unknown>;
}

export function isInstalledRoleRecord(raw: unknown): boolean {
  return raw !== null && typeof raw === "object" && (raw as {schema?: unknown}).schema === INSTALLED_ROLE_SCHEMA;
}

export function readInstalledRole(raw: unknown): InstalledRoleReference {
  const record = object(raw);
  const { schema, schemaVersion, pairingId, editionId, titleAtSelection, operationId } = record;
  if (Object.keys(record).length !== 6 || schema !== INSTALLED_ROLE_SCHEMA || schemaVersion !== 1 ||
      typeof pairingId !== "string" || !digest.test(pairingId) || typeof editionId !== "string" || !digest.test(editionId) ||
      typeof titleAtSelection !== "string" || !titleAtSelection.trim() || [...titleAtSelection].length > 256 ||
      typeof operationId !== "string" || !operation.test(operationId)) throw new Error("Invalid installed role reference");
  return { schema, schemaVersion, pairingId, editionId, titleAtSelection, operationId };
}

function fingerprint(parts: unknown): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** A role reference cannot contain a Host address, credential, or account identity. */
export class DeviceRoleRuntime {
  readonly credentialKey: string;
  #active = new AbortController();
  #closed = false;
  #writes: Promise<unknown> = Promise.resolve();
  #authorized?: { digest: string; origin: string; instanceId: string; reader: WorkspaceEditionReader };
  #stepRecords = new WeakMap<DeviceRoleStep, string>();
  readonly #profileId: string;
  readonly #credentials: DeviceCredentials;

  readonly #discover: typeof discoverEditionHost;

  constructor(profileId: string, credentials: DeviceCredentials, discover = discoverEditionHost) {
    this.#profileId = profileId;
    this.#credentials = credentials;

    this.#discover = discover;
    this.credentialKey = `starry/workspace-device-${fingerprint(profileId)}`;
  }

  private pairingId(workspaceId: string): string {
    return fingerprint(["starry-device-pairing", this.#profileId, workspaceId]);
  }

  private signal(parent?: AbortSignal): AbortSignal {
    if (this.#closed) throw new Error("Device role runtime is not available");
    return parent ? AbortSignal.any([this.#active.signal, parent]) : this.#active.signal;
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(fn, fn);
    this.#writes = next.catch(() => undefined);
    return next;
  }

  /** Discovery is read-only and does not take a ticket. Preserve cancellation across the owner's prompts. */
  async preflightPairing(host: EditionHostBinding, signal?: AbortSignal): Promise<AbortSignal> {
    const current = this.signal(signal);
    await this.discoverPairingHost(normalizeEditionBinding(host), current);
    return current;
  }

  private async discoverPairingHost(identity: EditionHostBinding, signal: AbortSignal) {
    signal.throwIfAborted();
    const address = normalizeEditionHost(await this.#discover(identity, signal));
    signal.throwIfAborted();
    // An invitation describes one exact running Host. Rediscovery of an already
    // stored pairing is separate and may follow that Host to a different port.
    if (address.origin !== identity.origin || address.workspaceId !== identity.workspaceId ||
        address.instanceId !== identity.instanceId || address.componentsDigest !== identity.componentsDigest) {
      throw new Error("Discovered Workspace Host does not match the invitation");
    }
    return address;
  }

  async pair(host: EditionHostBinding, ticket: string, signal?: AbortSignal): Promise<{ pairingId: string }> {
    // Keep the in-process storage adapter; native authorization supplies its own commit.
    return this.finishPairing(host, ticket, signal, async (record, current) => {
      await this.#credentials.modifyRecord(this.credentialKey, async () => {
        current.throwIfAborted();
        return record;
      });
    });
  }

  async pairViaAuthorization(host: EditionHostBinding, ticket: string, signal: AbortSignal,
    commit: (record: DevicePairingGrant) => Promise<void>): Promise<{ pairingId: string }> {
    return this.finishPairing(host, ticket, signal, commit);
  }

  private finishPairing(host: EditionHostBinding, ticket: string, signal: AbortSignal | undefined,
    commit: (record: DevicePairingGrant, current: AbortSignal) => Promise<void>): Promise<{ pairingId: string }> {
    // Called only by an explicit owner action; each ticket is consumed once.
    return this.serialize(async () => {
      const current = this.signal(signal);
      const identity = normalizeEditionBinding(host);
      const address = await this.discoverPairingHost(identity, current);
      const stableAddress = address.protocolVersion === 1
        ? await WorkspaceEditionReader.captureStableIdentity(address, current)
        : address;
      const { clientId, credential, grant } = await WorkspaceEditionReader.pair(stableAddress, ticket, current);
      const reader = new WorkspaceEditionReader(stableAddress, grant);
      await reader.assertRead(current);
      current.throwIfAborted();
      const persistedHost = { ...identity, ...stableAddress };
      await commit({ kind: "grant", payload: { schemaVersion: 1, host: persistedHost, clientId, credential } }, current);
      // A successful host commit may itself emit a credential-update event
      // that aborts this runtime signal. Persistence has already succeeded.
      this.credentialUpdated(this.credentialKey);
      this.#authorized = {
        digest: fingerprint([persistedHost, clientId, credential]),
        origin: stableAddress.origin,
        instanceId: stableAddress.instanceId,
        reader,
      };
      return { pairingId: this.pairingId(identity.workspaceId) };
    });
  }

  async unpair(): Promise<void> {
    this.credentialUpdated(this.credentialKey);
    await this.serialize(async () => {
      if (this.#closed) throw new Error("Device role runtime is not available");
      await this.#credentials.deleteRecord(this.credentialKey);
      this.credentialUpdated(this.credentialKey);
    });
  }

  credentialUpdated(key: string): void {
    if (key !== this.credentialKey) return;
    this.#active.abort(new Error("Workspace Host pairing changed"));
    this.#active = new AbortController();
    this.#authorized = undefined;
  }

  private async credential(signal: AbortSignal, pairingId?: string) {
    signal.throwIfAborted();
    const entry = await this.#credentials.readRecord(this.credentialKey);
    signal.throwIfAborted();
    if (entry?.kind !== "grant") throw new Error("Pair a Workspace Host before using installed roles");
    const payload = object(entry.payload);
    if (payload.schemaVersion !== 1 || !isEditionRegistration(payload)) {
      throw new Error("Pair the Workspace Host again to enable local read registration");
    }
    const { host, clientId, credential } = payload;
    const { origin, workspaceId, instanceId, componentsDigest, workspaceRoot, protocolVersion, contractDigest, nodeId, authorityId, streamId } = object(host);
    if (typeof origin !== "string" || typeof workspaceId !== "string" || typeof instanceId !== "string" ||
        typeof componentsDigest !== "string" || typeof workspaceRoot !== "string") throw new Error("Invalid Workspace pairing record");
    if ((protocolVersion !== undefined || contractDigest !== undefined) &&
        (protocolVersion !== 1 || typeof contractDigest !== "string")) throw new Error("Invalid Workspace execution contract");
    const identity = normalizeEditionBinding({ origin, workspaceId, instanceId, componentsDigest, workspaceRoot,
      ...(protocolVersion === 1 && typeof contractDigest === "string" ? { protocolVersion, contractDigest } : {}),
      ...(typeof nodeId === "string" ? { nodeId } : {}),
      ...(typeof authorityId === "string" ? { authorityId } : {}),
      ...(typeof streamId === "string" ? { streamId } : {}) });
    const selected = this.pairingId(identity.workspaceId);
    if (pairingId !== undefined && selected !== pairingId) throw new Error("The installed role belongs to a different paired workspace");
    return { identity, clientId, credential, pairingId: selected, digest: fingerprint([identity, clientId, credential]) };
  }

  private async authorized(signal: AbortSignal, pairingId?: string, expectedDigest?: string) {
    const selected = await this.credential(signal, pairingId);
    if (expectedDigest !== undefined && expectedDigest !== selected.digest) throw new Error("Workspace Host pairing changed");
    const cached = this.#authorized?.digest === selected.digest ? this.#authorized : undefined;
    let connectionFailure: EditionHostUnavailable | EditionHostChanged | undefined;
    if (cached) {
      try {
        await cached.reader.assertRead(signal);
        return { ...selected, reader: cached.reader };
      } catch (error) {
        if (error instanceof EditionHostUnavailable || error instanceof EditionHostChanged) connectionFailure = error;
        else if (!(error instanceof EditionGrantRejected)) throw error;
      }
    }
    const reader = await this.serialize(async () => {
      if (selected.digest !== (await this.credential(signal, selected.pairingId)).digest) {
        throw new Error("Workspace Host pairing changed");
      }
      if (this.#authorized?.digest === selected.digest && this.#authorized !== cached) {
        await this.#authorized.reader.assertRead(signal);
        return this.#authorized.reader;
      }
      const discovered = normalizeEditionHost(await this.#discover(selected.identity, signal));
      const isV1 = selected.identity.protocolVersion === 1 || discovered.protocolVersion === 1;
      if (discovered.workspaceId !== selected.identity.workspaceId ||
          discovered.componentsDigest !== selected.identity.componentsDigest ||
          (!isV1 && discovered.instanceId !== selected.identity.instanceId) ||
          (isV1 && (discovered.protocolVersion !== 1 || discovered.contractDigest !== selected.identity.componentsDigest)) ||
          (selected.identity.nodeId !== undefined && discovered.nodeId !== undefined && discovered.nodeId !== selected.identity.nodeId) ||
          (selected.identity.authorityId !== undefined && discovered.authorityId !== undefined && discovered.authorityId !== selected.identity.authorityId) ||
          (selected.identity.streamId !== undefined && discovered.streamId !== undefined && discovered.streamId !== selected.identity.streamId)) {
        throw new EditionHostChanged();
      }
      const address = normalizeEditionHost({
        ...discovered,
        ...(selected.identity.nodeId ? { nodeId: selected.identity.nodeId } : {}),
        ...(selected.identity.authorityId ? { authorityId: selected.identity.authorityId } : {}),
        ...(selected.identity.streamId ? { streamId: selected.identity.streamId } : {}),
      });
      if (cached?.origin === address.origin && cached.instanceId === address.instanceId && connectionFailure) {
        throw connectionFailure;
      }
      const grant = await WorkspaceEditionReader.renew(address, selected, signal);
      const renewed = new WorkspaceEditionReader(address, grant);
      await renewed.assertRead(signal);
      signal.throwIfAborted();
      this.#authorized = { digest: selected.digest, origin: address.origin, instanceId: address.instanceId, reader: renewed };
      return renewed;
    });
    return { ...selected, reader };
  }

  async list(after = "", parent?: AbortSignal) {
    const signal = this.signal(parent);
    const selected = await this.authorized(signal);
    const page = await selected.reader.roles(after, signal);
    if (selected.digest !== (await this.credential(signal, selected.pairingId)).digest) {
      throw new Error("Workspace Host pairing changed");
    }
    return { ...page, pairingId: selected.pairingId, clientId: selected.clientId };
  }

  async installTarget(parent: AbortSignal) {
    const { pairingId, clientId } = await this.credential(this.signal(parent));
    return { pairingId, clientId };
  }

  async ensureCharacter(target: { pairingId: string; editionId: string }, clientId: string,
    accountId: string, requestKey: string, parent: AbortSignal, installing?: () => void): Promise<void> {
    const signal = this.signal(parent);
    const binding = await this.authorized(signal, target.pairingId);
    if (binding.clientId !== clientId) throw new Error("本机设备登记已更换，请重新确认");
    if (!await binding.reader.editionReady(target.editionId, signal)) {
      const current = await this.authorized(signal, target.pairingId, binding.digest);
      installing?.();
      await current.reader.installCharacter(current, accountId, target.editionId, requestKey, signal);
      const checked = await this.authorized(signal, target.pairingId, binding.digest);
      if (!await checked.reader.editionReady(target.editionId, signal)) throw new Error("设备库回读未找到已就绪的目标固定版");
    }
    if ((await this.credential(signal, target.pairingId)).digest !== binding.digest) throw new Error("设备配对已变更，请重试");
  }

  async prepare(editionId: string, operationId: string, parent?: AbortSignal, confirmedPairing?: string): Promise<DeviceRoleStep> {
    if (!digest.test(editionId) || !operation.test(operationId)) throw new Error("Invalid fixed role selection");
    const signal = this.signal(parent);
    const binding = await this.authorized(signal, confirmedPairing);
    const graph = await loadInstalledRole(binding.reader, editionId, signal);
    const role = readInstalledRole({ schema: INSTALLED_ROLE_SCHEMA, schemaVersion: 1,
      pairingId: binding.pairingId, editionId, titleAtSelection: graph.title, operationId });
    return await this.freeze(role, graph, signal, binding.digest);
  }

  async confirmReference(role: InstalledRoleReference, parent?: AbortSignal): Promise<void> {
    role = readInstalledRole(role);
    const signal = this.signal(parent);
    const binding = await this.authorized(signal, role.pairingId);
    if (binding.digest !== (await this.credential(signal, role.pairingId)).digest) throw new Error("Workspace Host pairing changed");
  }

  async referenceOwner(role: InstalledRoleReference, parent: AbortSignal): Promise<string> {
    return (await this.credential(this.signal(parent), role.pairingId)).clientId;
  }

  async matchInstallDevice(device: { workspaceId: string; instanceId: string }, parent: AbortSignal, pairingId?: string) {
    const signal = this.signal(parent);
    const selected = await this.credential(signal, pairingId);
    if (selected.identity.workspaceId !== device.workspaceId) {
      throw new Error("网页安装的设备与原会话配对的设备不符");
    }
    if (selected.identity.instanceId !== device.instanceId) {
      if (selected.identity.protocolVersion !== 1) {
        throw new Error("网页安装的设备与原会话配对的设备不符");
      }
      await this.authorized(signal, selected.pairingId, selected.digest);
      if (this.#authorized?.instanceId !== device.instanceId) {
        throw new Error("网页安装的设备与原会话配对的设备不符");
      }
    }
    return { pairingId: selected.pairingId, clientId: selected.clientId };
  }

  async maintainReference(role: InstalledRoleReference, clientId: string, referenceKey: string,
    action: "register" | "release", parent: AbortSignal): Promise<void> {
    const signal = this.signal(parent);
    const selected = await this.credential(signal, role.pairingId);
    if (selected.clientId !== clientId) throw new Error("会话操作原有的本机授权登记已变更");
    const binding = await this.authorized(signal, role.pairingId, selected.digest);
    await binding.reader.maintainReference(binding, action, role.editionId, referenceKey, signal);
    if ((await this.credential(signal, role.pairingId)).digest !== selected.digest) throw new Error("Workspace Host pairing changed");
  }

  async beginStep(role: InstalledRoleReference, parent?: AbortSignal): Promise<DeviceRoleStep> {
    role = readInstalledRole(role);
    const signal = this.signal(parent);
    const binding = await this.authorized(signal, role.pairingId);
    const graph = await loadInstalledRole(binding.reader, role.editionId, signal);
    if (graph.title !== role.titleAtSelection) throw new Error("Installed role reference does not match the fixed version");
    return await this.freeze(role, graph, signal, binding.digest);
  }

  private async freeze(role: InstalledRoleReference, graph: InstalledRoleGraph, signal: AbortSignal, credentialDigest: string) {
    const step = Object.freeze({ role: Object.freeze(role), graph, signal });
    this.#stepRecords.set(step, credentialDigest);
    await this.assertStep(step);
    return step;
  }

  async assertStep(step: DeviceRoleStep): Promise<void> {
    step.signal.throwIfAborted();
    const expected = this.#stepRecords.get(step);
    if (!expected) throw new Error("Invalid installed role step");
    await this.authorized(step.signal, step.role.pairingId, expected);
    step.signal.throwIfAborted();
  }

  async readBackground(role: InstalledRoleReference, parent: AbortSignal): Promise<{ bytes: Uint8Array; hash: string } | null> {
    const step = await this.beginStep(role, parent);
    const item = step.graph.background;
    if (!item) return null;
    // Reuse the profile's exact pairing, not anything found in the media bytes.
    const binding = await this.authorized(step.signal, step.role.pairingId, this.#stepRecords.get(step));
    const bytes = await binding.reader.blob(role.editionId, item.sha, item.bytes, step.signal);
    await this.assertStep(step);
    return { bytes, hash: item.sha };
  }

  async compile(step: DeviceRoleStep, input: FixedCompileInput) {
    step.signal.throwIfAborted();
    const expected = this.#stepRecords.get(step);
    if (!expected) throw new Error("Invalid installed role step");
    const binding = await this.authorized(step.signal, step.role.pairingId, expected);
    const result = await binding.reader.compile(step.role.editionId, input, step.signal);
    await this.assertStep(step);
    return result;
  }

  async resolve(step: DeviceRoleStep, request: Omit<ResolveInjectionsRequest, "assetLocators">, worldInfo?: WorldInfoContext) {
    step.signal.throwIfAborted();
    const expected = this.#stepRecords.get(step);
    if (!expected) throw new Error("Invalid installed role step");
    const binding = await this.authorized(step.signal, step.role.pairingId, expected);
    const result = await binding.reader.resolve(step.role.editionId, request, worldInfo, step.signal);
    await this.assertStep(step);
    return result;
  }

  async assertContinuationReady(step: DeviceRoleStep, model: string): Promise<void> {
    // No new user event was claimed. Ask only for this fixed edition and
    // current model, then discard matches; never re-inject a previous claim.
    await this.resolve(step, { model });
  }

  dispose(): void {
    this.#closed = true;
    this.#authorized = undefined;
    this.#active.abort(new Error("Device role runtime stopped"));

  }
}
