import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

export const OFFICIAL_WEB = "https://dustarry.com/";
const RELEASE = /^[a-f0-9]{24}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const MAX_INVENTORY = 8 * 1024 * 1024;
const MAX_FILE = 96 * 1024 * 1024;
const MAX_RELEASE = 160 * 1024 * 1024;
const MAX_DISK = 480 * 1024 * 1024;
const ROUTES = "const routes = window.starryRouteConfig;";

interface Entry { path: string; size: number; sha256: string }
export interface WebRelease { id: string; directory: string; files: Map<string, Entry>; size: number }

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validPath(path: string): boolean {
  return path.length < 1024 && path.split("/").every(part =>
    /^[\w.@+%~-]+$/.test(part) && part !== "." && part !== "..");
}

function inventory(value: unknown, id: string, directory: string): WebRelease {
  const rows = (value as { files?: unknown; schemaVersion?: unknown } | null)?.files;
  if ((value as { schemaVersion?: unknown } | null)?.schemaVersion !== 1 ||
      !Array.isArray(rows) || rows.length > 15_000) throw new Error("Invalid Starry release inventory");
  const files = new Map<string, Entry>();
  const prefix = `releases/${id}/`;
  let size = 0;
  for (const row of rows) {
    if (typeof row?.path !== "string") throw new Error("Invalid Starry release path");
    if (row.path !== "index.html" && !row.path.startsWith(prefix)) continue;
    if (!validPath(row.path) || files.has(row.path) || !DIGEST.test(row.sha256) ||
        !Number.isSafeInteger(row.size) || row.size < 0 || row.size > MAX_FILE) {
      throw new Error("Invalid Starry release resource");
    }
    const entry: Entry = { path: row.path, size: row.size, sha256: row.sha256 };
    files.set(entry.path, entry);
    size += entry.size;
  }
  if (size > MAX_RELEASE || !["index.html", prefix + "flutter_bootstrap.js", prefix + "main.dart.js",
    prefix + "starry-product.json"].every(path => files.has(path))) throw new Error("Incomplete Starry release");
  return { id, directory, files, size };
}

function check(bytes: Buffer, entry: Entry): Buffer {
  if (bytes.length !== entry.size || digest(bytes) !== entry.sha256) throw new Error("Starry release digest mismatch");
  return bytes;
}

export async function readReleaseFile(release: WebRelease, entry: Entry): Promise<Buffer> {
  const path = join(release.directory, entry.path);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size !== entry.size) throw new Error("Missing Starry release resource");
  return check(await readFile(path), entry);
}

async function body(response: Response, limit: number): Promise<Buffer> {
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Starry release download unavailable");
  }
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(parts, size);
      size += value.length;
      if (size > limit) throw new Error("Starry release download exceeds limit");
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
}

function resourceURL(path: string, base: string): URL {
  return new URL(path.split("/").map(encodeURIComponent).join("/"), base);
}

function mirror(html: string, id: string): string | undefined {
  const data = /window\.starryRouteConfig=(\{[^\n]+?\});<\/script>/.exec(html)?.[1];
  if (!data) return;
  const config = JSON.parse(data);
  if (config.release !== id || !Array.isArray(config.sources)) return;
  const raw = config.sources.find((source: { id?: string }) => source?.id === "r2")?.base;
  if (typeof raw !== "string") return;
  const url = new URL(raw);
  if (url.protocol === "https:" && !url.username && !url.password && !url.port && !url.search &&
      !url.hash && url.pathname.endsWith(`/releases/${id}/`)) return url.href;
}

/** Only the served copy changes. Disk bytes remain identical to the official inventory. */
export function localDocument(bytes: Buffer, id: string): string {
  const html = bytes.toString("utf8");
  if (!html.includes(`window.starryReleaseId="${id}";`) || !html.includes(`window.starryResourceBase="/releases/${id}/"`)) {
    throw new Error("Starry release entry does not match its resources");
  }
  if (html.split(ROUTES).length !== 2) throw new Error("Unsupported Starry release bootstrap");
  return html.replace(ROUTES, "const routes = null;");
}

function unpack(archive: Buffer, entries: Map<string, Entry>): Map<string, Buffer> {
  const maximum = [...entries.values()].reduce((total, entry) => total + Math.ceil(entry.size / 512) * 512 + 512, 10_240);
  const tar = gunzipSync(archive, { maxOutputLength: maximum });
  const files = new Map<string, Buffer>();
  const text = (offset: number, length: number) =>
    tar.subarray(offset, offset + length).toString("utf8").split("\0", 1)[0] ?? "";
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = text(offset, 100);
    if (!name && tar.subarray(offset).every(byte => byte === 0)) break;
    const prefix = text(offset + 345, 155);
    const path = prefix ? `${prefix}/${name}` : name;
    const entry = entries.get(path);
    const length = text(offset + 124, 12).trim();
    if (!entry || files.has(path) || (tar[offset + 156] !== 48 && tar[offset + 156] !== 0) ||
        !/^[0-7]+$/.test(length) || parseInt(length, 8) !== entry.size ||
        offset + 512 + entry.size > tar.length) throw new Error("Invalid Starry Gitee archive");
    files.set(path, check(tar.subarray(offset + 512, offset + 512 + entry.size), entry));
    offset += 512 + Math.ceil(entry.size / 512) * 512;
  }
  if (files.size !== entries.size) throw new Error("Incomplete Starry Gitee archive");
  return files;
}

export class WebReleaseCache {
  private readonly directory: string;
  private readonly lifetime = new AbortController();
  private pending?: Promise<void>;
  private initialized?: Promise<void>;
  private active?: WebRelease;
  private readonly retained = new Map<string, WebRelease>();
  private readonly opened = new Set<string>();
  private checkAfter = 0;
  constructor(directory: string, private readonly transport: typeof fetch = fetch) {
    this.directory = directory;
  }

  dispose(): void { this.lifetime.abort(); }

  private async get(url: URL, signal: AbortSignal, limit: number): Promise<Buffer> {
    return body(await this.transport(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
      credentials: "omit", redirect: "error", headers: { "accept-encoding": "identity" } }), limit);
  }

  private initialize(): Promise<void> {
    return this.initialized ??= (async () => {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const root = await lstat(this.directory);
      if (!root.isDirectory()) throw new Error("Invalid Starry web cache directory");
      try {
        const id = (await readFile(join(this.directory, "active"), "utf8")).trim();
        if (!RELEASE.test(id)) throw new Error("Invalid Starry release pointer");
        const directory = join(this.directory, id);
        if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid Starry release directory");
        const manifest = join(directory, "inventory.json");
        if ((await lstat(manifest)).size > MAX_INVENTORY) throw new Error("Starry release inventory exceeds limit");
        const release = inventory(JSON.parse(await readFile(manifest, "utf8")), id, directory);
        for (const entry of release.files.values()) await readReleaseFile(release, entry);
        localDocument(await readReleaseFile(release, release.files.get("index.html")!), id);
        this.active = release;
        this.retained.set(id, release);
      } catch {
        this.active = undefined;
      }
      // DSH owns a single server per profile. No preview survives this server's restart.
      for (const name of await readdir(this.directory)) {
        if ((RELEASE.test(name) && name !== this.active?.id) || name.startsWith(".prepare-")) {
          await rm(join(this.directory, name), { recursive: true, force: true });
        }
      }
    })();
  }

  async current(): Promise<WebRelease | undefined> {
    await this.initialize();
    return this.active;
  }

  refresh(): Promise<void> {
    if (this.pending) return this.pending;
    if (Date.now() < this.checkAfter || this.lifetime.signal.aborted) return Promise.resolve();
    return this.pending = this.update().then(() => { this.checkAfter = Date.now() + 5 * 60_000; }, error => {
      this.checkAfter = Date.now() + 15_000;
      throw error;
    }).finally(() => { this.pending = undefined; });
  }

  pinPreview(release: WebRelease): void {
    if (this.retained.get(release.id) !== release) throw new Error("Starry release was replaced");
    this.opened.add(release.id);
  }

  unpinPreview(release: WebRelease): void {
    this.opened.delete(release.id);
  }

  private async pruneUnused(): Promise<void> {
    for (const [id, release] of this.retained) {
      if (id === this.active?.id || this.opened.has(id)) continue;
      this.retained.delete(id);
      try {
        await rm(release.directory, { recursive: true, force: true });
      } catch (error) {
        this.retained.set(id, release);
        throw error;
      }
    }
  }

  private async update(): Promise<void> {
    await this.initialize();
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(8 * 60_000)]);
    const get = (name: string, limit: number) => this.get(resourceURL(name, OFFICIAL_WEB), signal, limit);
    const product = JSON.parse((await get("starry-product.json", 64 * 1024)).toString("utf8"));
    const id = product?.releaseId;
    if (typeof id !== "string" || !RELEASE.test(id) || product.resourceDirectory !== `releases/${id}` ||
        product.target !== "web" || product.deploymentMode !== "hosted" || product.releaseChannel !== "stable") {
      throw new Error("Invalid Starry web publication");
    }
    await this.pruneUnused();
    if (this.active?.id === id) return;
    const existing = this.retained.get(id);
    if (existing) {
      await this.activate(existing);
      return;
    }
    const bytes = await get("web-release-manifest.json", MAX_INVENTORY);
    const release = inventory(JSON.parse(bytes.toString("utf8")), id, join(this.directory, id));
    if (release.size + bytes.length + [...this.retained.values()].reduce((total, item) =>
      total + item.size + MAX_INVENTORY, 0) > MAX_DISK) throw new Error("Starry web cache is full");
    const index = check(await get("index.html", release.files.get("index.html")!.size), release.files.get("index.html")!);
    localDocument(index, id);
    const alternate = mirror(index.toString("utf8"), id);
    const stage = await mkdtemp(join(this.directory, ".prepare-"));
    const save = async (path: string, content: Buffer) => {
      const target = join(stage, path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, content, { flag: "wx", mode: 0o600 });
    };
    try {
      await save("index.html", index);
      await save("inventory.json", bytes);
      const prefix = `releases/${id}/`;
      const todo = [...release.files.values()].filter(entry => entry.path !== "index.html");
      const missing = new Set<string>();
      const iterator = todo.values();
      const workers = Array.from({ length: 8 }, async () => {
        for (const entry of { [Symbol.iterator]: () => iterator }) {
          signal.throwIfAborted();
          let found: Buffer | undefined;
          for (const [base, path] of [[OFFICIAL_WEB, entry.path], ...(alternate ? [[alternate, entry.path.slice(prefix.length)]] : [])]) {
            try {
              found = check(await this.get(resourceURL(path!, base!), signal, entry.size), entry);
              break;
            } catch { signal.throwIfAborted(); }
          }
          if (found) await save(entry.path, found);
          else missing.add(entry.path);
        }
      });
      const results = await Promise.allSettled(workers);
      for (const result of results) if (result.status === "rejected") throw result.reason;
      if (missing.size) await this.gitee(release, missing, save, signal);
      signal.throwIfAborted();
      await rename(stage, release.directory);
      this.retained.set(id, release);
      await this.activate(release);
    } finally { await rm(stage, { recursive: true, force: true }); }
  }

  private async activate(release: WebRelease) {
    const temporary = await mkdtemp(join(this.directory, ".prepare-"));
    try {
      const pointer = join(temporary, "active");
      await writeFile(pointer, release.id, { mode: 0o600 });
      this.lifetime.signal.throwIfAborted();
      await rename(pointer, join(this.directory, "active"));
      this.active = release;
      await this.pruneUnused();
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  private async gitee(release: WebRelease, missing: Set<string>,
    save: (path: string, bytes: Buffer) => Promise<void>, signal: AbortSignal) {
    const prefix = `releases/${release.id}/`;
    const manifestEntry = release.files.get(prefix + "starry-gitee.json");
    if (!manifestEntry) throw new Error("Starry Gitee release unavailable");
    const manifest = JSON.parse(check(await this.get(resourceURL(manifestEntry.path, OFFICIAL_WEB),
      signal, manifestEntry.size), manifestEntry).toString("utf8"));
    if (manifest.release !== release.id || !manifest.files || !manifest.packages) throw new Error("Invalid Starry Gitee manifest");
    for (const name of ["app", "assets", "fonts", "renderer"]) {
      const members = new Map<string, Entry>();
      for (const [path, entry] of release.files) {
        if (!path.startsWith(prefix)) continue;
        const relative = path.slice(prefix.length);
        if (manifest.files[relative]?.package === name) members.set(relative, entry);
      }
      if (![...members.values()].some(entry => missing.has(entry.path))) continue;
      const spec = manifest.packages[name];
      if (!spec || !Number.isSafeInteger(spec.size) || spec.size < 0 || spec.size > MAX_FILE || !DIGEST.test(spec.sha256)) {
        throw new Error("Invalid Starry Gitee package");
      }
      const target = JSON.parse((await this.get(resourceURL(`starry-gitee-resolve/${release.id}/${name}`,
        OFFICIAL_WEB), signal, 64 * 1024)).toString("utf8"));
      const url = new URL(target.url);
      if (url.origin !== "https://foruda.gitee.com" || url.username || url.password || url.hash ||
          !/^\/attach_file\/\d+\//.test(url.pathname) || !url.pathname.endsWith(`/${name}.tar.gz`)) {
        throw new Error("Invalid Starry Gitee download");
      }
      const archive = check(await this.get(url, signal, spec.size), { ...spec, path: name });
      for (const [relative, content] of unpack(archive, members)) {
        if (missing.delete(prefix + relative)) await save(prefix + relative, content);
      }
    }
    if (missing.size) throw new Error("Starry release is incomplete");
  }
}
