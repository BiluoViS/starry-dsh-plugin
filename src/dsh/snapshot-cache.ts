import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { decodeSnapshot, MAX_SNAPSHOT_BYTES, SNAPSHOT_ID, type SnapshotGraph } from "./role-snapshot-reader.js";
import { hostedSkillFiles } from "./skill-package.js";

export interface CacheIdentity {
  profileId: string;
  backendId: string;
  accountId: string;
}

export interface SnapshotRef extends CacheIdentity {
  id: string;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameIdentity(a: CacheIdentity, b: CacheIdentity): boolean {
  return a?.profileId === b.profileId && a.backendId === b.backendId && a.accountId === b.accountId;
}

export class SnapshotCorruption extends Error {}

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
    this.directory = join(dshHome, "starry", "role-snapshots", hash(identity.profileId), hash(identity.backendId), hash(identity.accountId));
  }

  private async initialize(): Promise<void> {
    for (const directory of [this.directory, join(this.directory, "snapshots"), join(this.directory, "staging")]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid Starry cache directory");
    }
  }

  async publish(id: string, bytes: Buffer, signal: AbortSignal): Promise<SnapshotRef> {
    signal.throwIfAborted();
    const ref = { ...this.identity, id };
    const graph = decodeSnapshot(bytes, ref);
    await this.initialize();
    const existing = await this.find(id);
    if (existing !== null) {
      signal.throwIfAborted();
      return ref;
    }
    const staging = join(this.directory, "staging", `prepare-${randomUUID()}`);
    // `mkdtemp` fails above MAX_PATH on Windows; `mkdir` reaches the same
    // directory through Node's long-path handling, so the name is generated
    // here and creation still refuses an existing directory.
    await mkdir(staging, { mode: 0o700 });
    try {
      await writeDurable(join(staging, "package.json"), bytes);
      for (const skill of graph.skills) {
        if (!skill.enabled) continue;
        const directory = join(staging, "skills", skill.id);
        for (const file of hostedSkillFiles(skill)) {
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
        // Windows reports a rename onto an existing directory as EPERM; the
        // other platforms use EEXIST/ENOTEMPTY. All three mean a concurrent
        // publisher won, so loading the winner is the safe next step.
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM") throw error;
        // Concurrent publication of identical bytes is safe only after validation.
        await this.load(ref);
      }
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
    const payloadPath = join(directory, "package.json");
    const payloadStat = await lstat(payloadPath);
    if (!payloadStat.isFile() || payloadStat.isSymbolicLink() || payloadStat.size > MAX_SNAPSHOT_BYTES) {
      throw new SnapshotCorruption("Invalid snapshot cache file");
    }
    let graph: SnapshotGraph;
    try { graph = decodeSnapshot(await readFile(payloadPath), ref); }
    catch (error) { throw new SnapshotCorruption("Snapshot cache integrity mismatch", { cause: error }); }
    for (const skill of graph.skills) {
      if (!skill.enabled) continue;
      const files = hostedSkillFiles(skill);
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
    const staging = join(this.directory, "staging", `lease-${randomUUID()}`);
    await mkdir(staging, { mode: 0o700 });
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

  async savedIds(): Promise<string[]> {
    const entries = await readdir(join(this.directory, "snapshots"), { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    return entries.filter(entry => entry.isDirectory() && SNAPSHOT_ID.test(entry.name))
      .map(entry => entry.name).sort();
  }

  /** Only an invalid immutable snapshot in this plugin account cache is removed. */
  async discard(ref: SnapshotRef): Promise<void> {
    if (!sameIdentity(ref, this.identity) || !/^[a-f0-9]{64}$/.test(ref.id)) {
      throw new Error("Snapshot belongs to another account, backend or profile");
    }
    await rm(join(this.directory, "snapshots", ref.id), { recursive: true, force: true });
  }

  /** This cache object can only clear its own hashed account directory. */
  async clear(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }
}
