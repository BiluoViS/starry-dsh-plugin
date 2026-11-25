import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SnapshotGraph } from "./catalog-reader.js";
import { accountLibrary, locatorTarget } from "./catalog-reader.js";
import { boundSkill, skillFiles } from "./skill-package.js";

export interface CacheIdentity {
  profileId: string;
  backendId: string;
  accountId: string;
}

export interface SnapshotRef extends CacheIdentity {
  id: string;
}

interface Manifest {
  schemaVersion: 1;
  identity: CacheIdentity;
  id: string;
  payloadSha256: string;
  payloadBytes: number;
}

function hash(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameIdentity(a: CacheIdentity, b: CacheIdentity): boolean {
  return a?.profileId === b.profileId && a.backendId === b.backendId && a.accountId === b.accountId;
}

export class SnapshotCorruption extends Error {}

function validateGraph(graph: SnapshotGraph, identity: CacheIdentity): void {
  if (graph?.payload?.schemaVersion !== 1 || graph.payload.accountId !== identity.accountId ||
      !Array.isArray(graph.payload.assets) || !Array.isArray(graph.assetLocators) ||
      graph.assetLocators.length === 0 || graph.assetLocators.length > 256 ||
      new Set(graph.assetLocators).size !== graph.assetLocators.length ||
      typeof graph.versions !== "object" || graph.versions === null || Array.isArray(graph.versions) ||
      !Array.isArray(graph.accessResources) || !Array.isArray(graph.bindings)) {
    throw new SnapshotCorruption("Invalid snapshot schema");
  }
  const library = accountLibrary(identity.accountId);
  const targets = graph.assetLocators.map(locator => {
    try {
      if (!locator.startsWith(library + "#")) throw new Error("account mismatch");
      return locatorTarget(locator);
    } catch { throw new SnapshotCorruption("Invalid snapshot resource identity"); }
  });
  if (targets[0]?.type !== "character" || targets.slice(1).some(target => target.type !== "worldbook") ||
      graph.payload.assets.length !== targets.length || Object.keys(graph.versions).length !== targets.length ||
      targets.some((target, index) => {
        const asset = graph.payload.assets[index];
        return asset === undefined || asset.locator !== graph.assetLocators[index] || asset.content?.id !== target.id ||
          !/^[0-9]+$/.test(graph.versions[asset.locator] ?? "") ||
          target.type === "worldbook" && (!Array.isArray(asset.content.entries) ||
            asset.content.entries.some((entry: any) => entry?.worldbook_id !== target.id));
      }) ||
      graph.bindings.some(binding => !binding || binding.character_id !== targets[0]!.id ||
        binding.enabled !== false && !targets.some(target => target.type === "worldbook" && target.id === binding.worldbook_id))) {
    throw new SnapshotCorruption("Incomplete snapshot dependencies");
  }
  if (graph.skills !== undefined) {
    if (!Array.isArray(graph.skills) || graph.skills.length > 256) throw new SnapshotCorruption("Invalid Skill graph");
    try {
      for (const skill of graph.skills) boundSkill(skill.id, skill, targets[0]!.id);
    } catch { throw new SnapshotCorruption("Invalid fixed Skill package"); }
  }
}

function identityKey(identity: CacheIdentity): string {
  return JSON.stringify([identity.profileId, identity.backendId, identity.accountId]);
}

async function writeDurable(path: string, bytes: string | Buffer): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(bytes);
    await file.sync();
  } finally {
    await file.close();
  }
}

/** Only immutable, fully published snapshots can be selected by session records. */
export class SnapshotCache {
  readonly directory: string;
  readonly identity: CacheIdentity;
  constructor(dshHome: string, identity: CacheIdentity) {
    if (!identity.profileId || !identity.backendId || !identity.accountId) throw new Error("Incomplete cache identity");
    this.identity = Object.freeze({ ...identity });
    this.directory = join(dshHome, "starry", hash(identity.profileId), hash(identity.backendId), hash(identity.accountId));
  }

  private async initialize(): Promise<void> {
    for (const directory of [this.directory, join(this.directory, "snapshots"), join(this.directory, "staging")]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid Starry cache directory");
    }
  }

  async publish(graph: SnapshotGraph, signal: AbortSignal): Promise<SnapshotRef> {
    signal.throwIfAborted();
    validateGraph(graph, this.identity);
    const bytes = Buffer.from(JSON.stringify(graph));
    if (bytes.length > 32 << 20) throw new Error("Snapshot exceeds cache limit");
    const payloadSha256 = hash(bytes);
    const id = hash(identityKey(this.identity) + "\0" + payloadSha256);
    const ref = { ...this.identity, id };
    await this.initialize();
    const existing = await this.find(id);
    if (existing !== null) {
      signal.throwIfAborted();
      return ref;
    }
    const staging = await mkdtemp(join(this.directory, "staging", "prepare-"));
    try {
      const manifest: Manifest = { schemaVersion: 1, identity: this.identity, id, payloadSha256, payloadBytes: bytes.length };
      await writeDurable(join(staging, "payload.json"), bytes);
      await writeDurable(join(staging, "manifest.json"), JSON.stringify(manifest));
      for (const skill of graph.skills ?? []) {
        if (!skill.enabled) continue;
        const directory = join(staging, "skills", skill.id);
        for (const file of skillFiles(skill.skill_snapshot)) {
          const path = join(directory, file.path);
          await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
          await writeDurable(path, Buffer.from(file.content, "base64"));
        }
      }
      signal.throwIfAborted();
      try {
        await rename(staging, join(this.directory, "snapshots", id));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        // Concurrent publication of identical bytes is safe only after validation.
        await this.load(ref);
      }
      await this.rebuildIndex();
      return ref;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async load(ref: SnapshotRef): Promise<SnapshotGraph> {
    if (!sameIdentity(ref, this.identity) || !/^[a-f0-9]{64}$/.test(ref.id)) {
      throw new Error("Snapshot belongs to another account, backend or profile");
    }
    try {
    const directory = join(this.directory, "snapshots", ref.id);
    const directoryStat = await lstat(directory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new SnapshotCorruption("Invalid snapshot directory");
    const manifestPath = join(directory, "manifest.json"), payloadPath = join(directory, "payload.json");
    const manifestStat = await lstat(manifestPath), payloadStat = await lstat(payloadPath);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.size > 4096 ||
        !payloadStat.isFile() || payloadStat.isSymbolicLink() || payloadStat.size > 32 << 20) {
      throw new SnapshotCorruption("Invalid snapshot cache files");
    }
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
    const bytes = await readFile(payloadPath);
    if (manifest.schemaVersion !== 1 || manifest.id !== ref.id || !sameIdentity(manifest.identity, this.identity) ||
        manifest.payloadBytes !== bytes.length || manifest.payloadSha256 !== hash(bytes) ||
        hash(identityKey(this.identity) + "\0" + manifest.payloadSha256) !== ref.id) {
      throw new SnapshotCorruption("Snapshot cache integrity mismatch");
    }
    const graph = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as SnapshotGraph;
    validateGraph(graph, this.identity);
    for (const skill of graph.skills ?? []) {
      if (!skill.enabled) continue;
      const files = skillFiles(skill.skill_snapshot);
      const expected = new Set(files.map(file => file.path));
      const base = join(directory, "skills", skill.id);
      const inspect = async (relative = ""): Promise<void> => {
        const path = join(base, relative);
        const stat = await lstat(path);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new SnapshotCorruption("Invalid Skill cache directory");
        for (const item of await readdir(path, { withFileTypes: true })) {
          const name = relative ? `${relative}/${item.name}` : item.name;
          if (item.isSymbolicLink()) throw new SnapshotCorruption("Invalid Skill cache symlink");
          if (item.isDirectory()) {
            if (!files.some(file => file.path.startsWith(name + "/"))) throw new SnapshotCorruption("Unexpected Skill cache directory");
            await inspect(name);
          } else if (!item.isFile() || !expected.delete(name)) {
            throw new SnapshotCorruption("Unexpected Skill cache file");
          }
        }
      };
      await inspect();
      if (expected.size) throw new SnapshotCorruption("Missing Skill cache file");
      for (const file of files) {
        const path = join(directory, "skills", skill.id, file.path);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.isSymbolicLink() ||
            !(await readFile(path)).equals(Buffer.from(file.content, "base64"))) {
          throw new SnapshotCorruption("Skill cache integrity mismatch");
        }
      }
    }
    return graph;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof TypeError ||
          (error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SnapshotCorruption("Snapshot cache is incomplete or unreadable");
      }
      throw error;
    }
  }

  private leasePath(ref: SnapshotRef): string {
    if (!sameIdentity(ref, this.identity) || !/^[a-f0-9]{64}$/.test(ref.id)) throw new Error("Invalid lease reference");
    return join(this.directory, "snapshots", ref.id, "offline-lease.json");
  }

  async readLease(ref: SnapshotRef): Promise<unknown> {
    const path = this.leasePath(ref);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 104_000) return;
      return JSON.parse(await readFile(path, "utf8")) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async writeLease(ref: SnapshotRef, envelope: unknown, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const path = this.leasePath(ref);
    const staging = await mkdtemp(join(this.directory, "staging", "lease-"));
    try {
      const file = join(staging, "lease.json");
      await writeDurable(file, JSON.stringify(envelope));
      signal.throwIfAborted();
      await rename(file, path);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async revokeLease(ref: SnapshotRef): Promise<void> {
    await rm(this.leasePath(ref), { force: true });
  }

  skillDirectory(ref: SnapshotRef, bindingId: string): string {
    if (!sameIdentity(ref, this.identity) || !/^[a-f0-9]{64}$/.test(ref.id) ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(bindingId)) throw new Error("Invalid Skill cache reference");
    return join(this.directory, "snapshots", ref.id, "skills", bindingId);
  }

  async find(id: string): Promise<SnapshotGraph | null> {
    try {
      return await this.load({ ...this.identity, id });
    } catch (error) {
      if (error instanceof SnapshotCorruption) {
        await this.discard({ ...this.identity, id });
        return null;
      }
      throw error;
    }
  }

  /** The index is a convenience; immutable manifests and session references are authoritative. */
  async list(): Promise<SnapshotRef[]> {
    await this.initialize();
    const refs: SnapshotRef[] = [];
    for (const id of await readdir(join(this.directory, "snapshots"))) {
      if (!/^[a-f0-9]{64}$/.test(id)) continue;
      const ref = { ...this.identity, id };
      if (await this.find(id) !== null) refs.push(ref);
    }
    return refs;
  }

  /** Only an invalid immutable snapshot in this plugin account cache is removed. */
  async discard(ref: SnapshotRef): Promise<void> {
    if (!sameIdentity(ref, this.identity) || !/^[a-f0-9]{64}$/.test(ref.id)) {
      throw new Error("Snapshot belongs to another account, backend or profile");
    }
    await rm(join(this.directory, "snapshots", ref.id), { recursive: true, force: true });
  }

  async rebuildIndex(): Promise<void> {
    const refs = await this.list();
    const stage = await mkdtemp(join(this.directory, "staging", "index-"));
    try {
      await writeDurable(join(stage, "index.json"), JSON.stringify({ schemaVersion: 1, snapshots: refs }));
      await rename(join(stage, "index.json"), join(this.directory, "index.json"));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  /** This cache object can only clear its own hashed account directory. */
  async clear(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }
}
