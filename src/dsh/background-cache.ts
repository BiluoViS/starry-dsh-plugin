import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ConversationRole, RoleIdentity } from "./role.js";
import { roleCharacter } from "./role.js";

export const BACKGROUND_MAX_BYTES = 12 << 20;

export interface CachedBackground {
  bytes: Buffer;
  hash: string;
  type: string;
}

export function backgroundType(bytes: Buffer): string {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw new Error("Unsupported Starry background type");
}

const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

/** A downloaded display asset outlives network grants; new downloads still require authorization. */
export class RoleBackgroundCache {
  readonly directory: string;
  private generations = new Map<string, number>();
  private writes = new Map<string, Promise<void>>();

  constructor(dshHome: string, private readonly profileId: string) {
    this.directory = join(dshHome, "starry", "backgrounds");
  }

  private scope(backendId: string, accountId: string): string {
    return digest(JSON.stringify([this.profileId, backendId, accountId]));
  }

  private target(role: ConversationRole) {
    if (role.snapshot.profileId !== this.profileId) throw new Error("Background belongs to another DSH profile");
    const scope = this.scope(role.snapshot.backendId, role.snapshot.accountId);
    const character = roleCharacter(role).id, snapshot = role.snapshot.id;
    return { scope, key: scope + ":" + snapshot,
      directory: join(this.directory, scope),
      file: join(this.directory, scope, `${snapshot}.image`),
      identity: [this.profileId, role.snapshot.backendId, role.snapshot.accountId, character, snapshot] };
  }

  generation(role: ConversationRole): string {
    const { scope, key } = this.target(role);
    return `${this.generations.get(scope) ?? 0}:${this.generations.get(key) ?? 0}`;
  }

  private async serialize(scope: string, action: () => Promise<void>): Promise<void> {
    const previous = this.writes.get(scope) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(action);
    this.writes.set(scope, next);
    try { await next; }
    finally { if (this.writes.get(scope) === next) this.writes.delete(scope); }
  }

  private async inspectDirectories(directory: string, create: boolean): Promise<void> {
    for (const path of [join(this.directory, ".."), this.directory, directory]) {
      if (create) await mkdir(path, { recursive: true, mode: 0o700 });
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Invalid Starry background cache directory");
    }
  }

  async load(role: ConversationRole): Promise<CachedBackground | null> {
    const target = this.target(role), generation = this.generation(role);
    const cached = await this.read(target);
    return generation === this.generation(role) ? cached : null;
  }

  /** Read the pre-snapshot format only for a migrated session awaiting recovery. */
  async loadRecoveryBackground(role: RoleIdentity): Promise<CachedBackground | null> {
    const scope = this.scope(role.backendId, role.accountId);
    const generation = this.generations.get(scope);
    const directory = join(this.directory, scope);
    const cached = await this.read({ directory, file: join(directory, `${digest(role.characterId)}.image`),
      identity: [this.profileId, role.backendId, role.accountId, role.characterId] });
    return generation === this.generations.get(scope) ? cached : null;
  }

  private async read(target: { directory: string; file: string; identity: string[] }): Promise<CachedBackground | null> {
    try {
      await this.inspectDirectories(target.directory, false);
      const stat = await lstat(target.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BACKGROUND_MAX_BYTES + 8192) {
        throw new Error("Invalid Starry background cache file");
      }
      const payload = await readFile(target.file);
      const boundary = payload.indexOf(10);
      if (boundary < 0 || boundary > 8192) return null;
      const manifest = JSON.parse(payload.toString("utf8", 0, boundary));
      const bytes = payload.subarray(boundary + 1);
      if (manifest?.version !== 1 || JSON.stringify(manifest.identity) !== JSON.stringify(target.identity) ||
          !bytes.length || bytes.length > BACKGROUND_MAX_BYTES || manifest.size !== bytes.length ||
          manifest.hash !== digest(bytes)) return null;
      return { bytes, hash: manifest.hash, type: backgroundType(bytes) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null;
      throw error;
    }
  }

  async store(role: ConversationRole, bytes: Buffer, hash: string, signal: AbortSignal, generation: string): Promise<void> {
    const target = this.target(role);
    if (!bytes.length || bytes.length > BACKGROUND_MAX_BYTES || digest(bytes) !== hash) {
      throw new Error("Invalid Starry background cache payload");
    }
    backgroundType(bytes);
    await this.serialize(target.scope, async () => {
      signal.throwIfAborted();
      if (generation !== this.generation(role)) throw new Error("Starry background was cleared");
      await this.inspectDirectories(target.directory, true);
      const stage = await mkdtemp(join(target.directory, ".write-"));
      try {
        const path = join(stage, "background");
        const file = await open(path, "wx", 0o600);
        try {
          await file.writeFile(Buffer.concat([
            Buffer.from(JSON.stringify({ version: 1, identity: target.identity, hash, size: bytes.length }) + "\n"),
            bytes,
          ]));
          await file.sync();
        } finally { await file.close(); }
        signal.throwIfAborted();
        if (generation !== this.generation(role)) throw new Error("Starry background was cleared");
        await rename(path, target.file);
      } finally { await rm(stage, { recursive: true, force: true }); }
    });
  }

  async remove(role: ConversationRole): Promise<void> {
    const target = this.target(role);
    this.generations.set(target.key, (this.generations.get(target.key) ?? 0) + 1);
    await this.serialize(target.scope, async () => {
      try { await this.inspectDirectories(target.directory, false); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      await rm(target.file, { force: true });
    });
  }

  async clearAccount(backendId: string, accountId: string): Promise<void> {
    const scope = this.scope(backendId, accountId);
    this.generations.set(scope, (this.generations.get(scope) ?? 0) + 1);
    await this.serialize(scope, async () => {
      const directory = join(this.directory, scope);
      try { await this.inspectDirectories(directory, false); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      await rm(directory, { recursive: true, force: true });
    });
  }
}
