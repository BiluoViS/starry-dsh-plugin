import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";

const REPOSITORY = "BiluoViS/starry-cli";
export const CLI_RELEASE = "v1.1.0";
export const CLI_SKILL_NAMES = ["starry-character", "starry-worldbook", "starry-assets", "starry-community"] as const;
const MAX_ARCHIVE = 128 * 1024 * 1024;
const MAX_OUTPUT = 16 * 1024 * 1024;
const TERMINATION_GRACE_MS = 1000;
type Environment = NodeJS.ProcessEnv;
export interface CliOptions {
  env?: Environment;
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetch?: typeof fetch;
}
export interface CliResult { exitCode: number; stdout: string; stderr: string }

export function cliInstallRoot(options: CliOptions = {}): string {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const platform = options.platform ?? process.platform;
  // The target platform decides the separator, not the host running this code.
  // A Windows host resolving a darwin root must still produce `/user/Library/...`.
  const joinPath = platform === "win32" ? win32.join : posix.join;
  switch (platform) {
    case "darwin": return joinPath(home, "Library", "Application Support", "starry-cli", "runtime");
    case "win32": return joinPath(env.LOCALAPPDATA || joinPath(home, "AppData", "Local"), "starry-cli", "runtime");
    case "linux": return joinPath(env.XDG_DATA_HOME || joinPath(home, ".local", "share"), "starry-cli", "runtime");
    default: throw new Error("Starry CLI does not support this operating system");
  }
}

export function cliTarget(options: CliOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const os = platform === "win32" ? "windows" : platform;
  if (!["darwin", "linux", "windows"].includes(os) || !["x64", "arm64"].includes(arch)) {
    throw new Error("Starry CLI requires macOS/Linux/Windows on x64 or arm64");
  }
  return `${os}-${arch === "x64" ? "amd64" : arch}`;
}

/** Execute an absolute local binary without a shell or DSH credential/config overrides. */
export async function runCli(binary: string, argv: string[], options: {
  env?: Environment; cwd?: string; signal?: AbortSignal; timeoutMs?: number;
} = {}): Promise<CliResult> {
  if (!isAbsolute(binary) || argv.some(arg => typeof arg !== "string" || arg.includes("\0"))) {
    throw new Error("CLI requires an absolute executable path and string arguments");
  }
  if (options.cwd && !isAbsolute(options.cwd)) throw new Error("CLI working directory must be absolute");
  const signal = AbortSignal.any([AbortSignal.timeout(options.timeoutMs ?? 600_000),
    ...(options.signal ? [options.signal] : [])]);
  signal.throwIfAborted();
  return await new Promise((done, reject) => {
    const child = spawn(binary, argv, {
      cwd: options.cwd, env: { ...(options.env ?? process.env), STARRY_CLI_BIN: binary },
      shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "", size = 0;
    const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
    let failure: Error | undefined;
    let terminationTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = (error: Error) => {
      if (failure) return;
      failure = error;
      if (child.pid) {
        // SIGTERM is advisory: even the CLI's signal handler may be blocked on input.
        terminationTimer = setTimeout(() => child.kill("SIGKILL"), TERMINATION_GRACE_MS);
        child.kill("SIGTERM");
      }
    };
    const abort = () => terminate(Object.assign(
      new Error("The operation was aborted", { cause: signal.reason }),
      { name: "AbortError", code: "ABORT_ERR" },
    ));
    const collect = (stream: "stdout" | "stderr", chunk: Buffer) => {
      if (failure) return;
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        terminate(new Error("CLI output exceeded 16 MiB; use bounded commands"));
        return;
      }
      if (stream === "stdout") stdout += decoders.stdout.write(chunk);
      else stderr += decoders.stderr.write(chunk);
    };
    child.stdout.on("data", (chunk: Buffer) => collect("stdout", chunk));
    child.stderr.on("data", (chunk: Buffer) => collect("stderr", chunk));
    child.on("error", terminate);
    child.on("close", code => {
      signal.removeEventListener("abort", abort);
      clearTimeout(terminationTimer);
      if (failure) reject(failure);
      else if (code === null) reject(new Error("CLI process terminated without an exit code"));
      else done({ exitCode: code, stdout: stdout + decoders.stdout.end(), stderr: stderr + decoders.stderr.end() });
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

async function packageText(path: string): Promise<string> {
  try {
    const text = await readFile(path, "utf8");
    if (!text.trim()) throw new Error("Empty package file");
    return text;
  } catch (error) {
    throw new Error(`Installed CLI package is incomplete: ${path}`, { cause: error });
  }
}

async function verifyCliPackage(binary: string, version: {
  version: string; releaseId?: string; sourceDigest?: string;
}, options: CliOptions): Promise<void> {
  const directory = dirname(binary);
  const manifest = JSON.parse(await packageText(join(directory, "release-manifest.json")));
  if (manifest?.version !== version.version || typeof version.releaseId !== "string" || !version.releaseId ||
      typeof version.sourceDigest !== "string" || !version.sourceDigest ||
      manifest.releaseId !== version.releaseId || manifest.source?.sourceDigest !== version.sourceDigest ||
      !Array.isArray(manifest.skills) || CLI_SKILL_NAMES.some(name => !manifest.skills.includes(name))) {
    throw new Error("Installed CLI package manifest does not match its V1 executable and skills");
  }
  for (const name of CLI_SKILL_NAMES) {
    const skill = await packageText(join(directory, name, "SKILL.md"));
    const references = [...skill.matchAll(/\]\((references\/[^)\s#]+)(?:#[^)]*)?\)/g)];
    if (!references.length) throw new Error(`Installed CLI Skill has no packaged references: ${name}`);
    for (const [, reference] of references) {
      if (reference!.split("/").some(part => part === ".." || part.includes("\\") || part.includes(":"))) {
        throw new Error(`Invalid CLI Skill reference: ${name}/${reference}`);
      }
      await packageText(join(directory, name, reference!));
    }
  }
  const capabilities = JSON.parse(await packageText(join(directory, "file-capabilities.json")));
  if (!capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)) {
    throw new Error("Invalid CLI file capabilities");
  }
  if (capabilities.fileImportExport || capabilities.imagePreparation) {
    const host = (options.platform ?? process.platform) === "win32" ? "starry-format-host.exe" : "starry-format-host";
    if (capabilities.host !== host) throw new Error("Invalid CLI format host name");
    await access(join(directory, host), constants.X_OK);
  }
}

export async function verifyCli(binary: string, options: CliOptions = {}, requireCurrent = false): Promise<string> {
  const path = await realpath(binary);
  if (!isAbsolute(path)) throw new Error("CLI path must be absolute");
  await access(path, constants.X_OK);
  const version = await runCli(path, ["--version"], { env: options.env, timeoutMs: 5000 });
  const data = JSON.parse(version.stdout).data;
  const target = cliTarget(options).split("-");
  if (version.exitCode !== 0 || !data || typeof data.version !== "string" || !/^1\.\d+\.\d+$/.test(data.version) ||
      data.os !== target[0] || data.arch !== target[1]) {
    throw new Error("Installed CLI is incompatible with the required V1 platform contract");
  }
  if (data.deviceHostDiscovery !== 1) {
    throw new Error("Upgrade Starry CLI: this package does not support verified Workspace Host discovery (V1)");
  }
  if (requireCurrent) {
    const [, minor = 0, patch = 0] = data.version.split(".").map(Number);
    const [, minimumMinor = 0, minimumPatch = 0] = CLI_RELEASE.slice(1).split(".").map(Number);
    if (minor < minimumMinor || (minor === minimumMinor && patch < minimumPatch)) {
      throw new Error(`Automatically discovered CLI must be at least ${CLI_RELEASE}`);
    }
  }
  const help = await runCli(path, ["--help"], { env: options.env, timeoutMs: 5000 });
  if (help.exitCode !== 0) throw new Error("Installed CLI help check failed");
  await verifyCliPackage(path, data, options);
  return path;
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function findInstalledCli(options: CliOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  if (env.STARRY_CLI_BIN) {
    if (!isAbsolute(env.STARRY_CLI_BIN)) throw new Error("STARRY_CLI_BIN must be absolute");
    return await verifyCli(env.STARRY_CLI_BIN, options);
  }
  const pointer = await readOptional(join(cliInstallRoot(options), "current.json"));
  const candidates: string[] = [];
  if (pointer) {
    const path: unknown = JSON.parse(pointer).binary;
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Invalid managed CLI pointer");
    candidates.push(path);
  }
  const name = (options.platform ?? process.platform) === "win32" ? "starry-cli.exe" : "starry-cli";
  for (const directory of (env.PATH ?? "").split(delimiter).filter(isAbsolute)) {
    candidates.push(join(directory, name));
  }
  for (const candidate of candidates) {
    try { return await verifyCli(candidate, options, true); }
    catch (error) {
      // Automatic discovery can skip absent or incompatible candidates. An explicit override above cannot.
      if (!(error instanceof Error)) throw error;
    }
  }
  return undefined;
}

async function download(url: string, maximum: number, fetcher: typeof fetch): Promise<Buffer> {
  const response = await fetcher(url, { signal: AbortSignal.timeout(120_000),
    headers: { Accept: "application/octet-stream" } });
  if (!response.ok || !response.body) throw new Error(`GitHub CLI download failed: HTTP ${response.status}`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maximum) throw new Error("GitHub CLI download exceeded the allowed size");
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Parse only ordinary files/directories; reject links, traversal and unsupported tar extensions. */
export async function extractCliArchive(compressed: Buffer, destination: string, prefix: string): Promise<void> {
  const archive = gunzipSync(compressed, { maxOutputLength: 256 * 1024 * 1024 });
  const paths = new Set<string>();
  let offset = 0, ended = false;
  const text = (block: Buffer, start: number, length: number) =>
    block.subarray(start, start + length).toString("utf8").split("\0")[0]!;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) { ended = true; break; }
    const checksum = Number.parseInt(text(header, 148, 8).trim(), 8);
    const actual = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (checksum !== actual) throw new Error("Invalid CLI archive header checksum");
    const longPrefix = text(header, 345, 155);
    const name = `${longPrefix ? longPrefix + "/" : ""}${text(header, 0, 100)}`.replace(/\/$/, "");
    const parts = name.split("/");
    const type = text(header, 156, 1);
    const sizeField = text(header, 124, 12).trim();
    const size = /^[0-7]+$/.test(sizeField) ? Number.parseInt(sizeField, 8) : NaN;
    if (parts[0] !== prefix || parts.some(part => !part || part === "." || part === ".." || part.includes("\\") || part.includes(":")) ||
        paths.has(name) || !["", "0", "5"].includes(type) || !Number.isSafeInteger(size) || size < 0 ||
        offset + 512 + size > archive.length || (type === "5" && size !== 0)) {
      throw new Error("Unsafe or unsupported CLI archive member");
    }
    paths.add(name);
    const path = join(destination, ...parts);
    if (type === "5") await mkdir(path, { recursive: true, mode: 0o700 });
    else {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, archive.subarray(offset + 512, offset + 512 + size), { flag: "wx", mode: 0o600 });
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  if (!ended || !paths.size) throw new Error("Incomplete CLI archive");
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export async function ensureCli(options: CliOptions = {}): Promise<string> {
  const found = await findInstalledCli(options);
  if (found) return found;
  const root = cliInstallRoot(options), lock = join(root, "install.lock");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + 150_000;
  while (true) {
    try { await writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 }); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const pid = Number(await readOptional(lock));
      if (Number.isSafeInteger(pid) && pid > 0 && !processAlive(pid)) {
        throw new Error(`Interrupted CLI installation: confirm process ${pid} has exited, then remove ${lock} and retry`);
      }
      if (Date.now() >= deadline) throw new Error("Another Starry CLI installation is still running");
      await delay(250);
    }
  }
  const staging = join(root, `.install-${randomUUID()}`);
  try {
    const existing = await findInstalledCli(options);
    if (existing) return existing;
    const target = cliTarget(options), prefix = `starry-cli-${target}`, asset = `${prefix}.tar.gz`;
    const base = `https://github.com/${REPOSITORY}/releases/download/${CLI_RELEASE}`;
    const fetcher = options.fetch ?? fetch;
    const sums = (await download(`${base}/SHA256SUMS`, 64 * 1024, fetcher)).toString("utf8");
    const matches = sums.split(/\r?\n/).filter(line => line.trim().split(/\s+/)[1] === asset);
    if (matches.length !== 1) throw new Error("Release has no unique platform checksum");
    const digest = matches[0]!.trim().split(/\s+/)[0]!;
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid release checksum");
    const bytes = await download(`${base}/${asset}`, MAX_ARCHIVE, fetcher);
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("CLI release checksum mismatch");
    await mkdir(staging, { mode: 0o700 });
    await extractCliArchive(bytes, staging, prefix);
    const directory = join(staging, prefix);
    const executable = target.startsWith("windows-") ? "starry-cli.exe" : "starry-cli";
    const binary = join(directory, executable);
    await chmod(binary, 0o755);
    const manifest = JSON.parse(await readFile(join(directory, "release-manifest.json"), "utf8"));
    const version = JSON.parse((await runCli(binary, ["--version"], { env: options.env, timeoutMs: 5000 })).stdout).data;
    if (manifest.version !== CLI_RELEASE.slice(1) || manifest.releaseId !== CLI_RELEASE ||
        version?.releaseId !== CLI_RELEASE || version.sourceDirty !== "false" || manifest.source?.dirty !== false ||
        typeof manifest.source.baseCommit !== "string" || !/^[0-9a-f]{40}$/.test(manifest.source.baseCommit) ||
        typeof manifest.source.sourceDigest !== "string" || !/^[0-9a-f]{64}$/.test(manifest.source.sourceDigest) ||
        version.sourceCommit !== manifest.source.baseCommit ||
        version.sourceDigest !== manifest.source.sourceDigest) throw new Error("CLI release provenance mismatch");
    const capabilities = JSON.parse(await readFile(join(directory, "file-capabilities.json"), "utf8"));
    if (capabilities.fileImportExport || capabilities.imagePreparation) {
      const host = target.startsWith("windows-") ? "starry-format-host.exe" : "starry-format-host";
      if (capabilities.host !== host) throw new Error("Invalid format host name");
      await chmod(join(directory, host), 0o755);
    }
    await verifyCli(binary, options);
    const versions = join(root, "versions");
    await mkdir(versions, { recursive: true, mode: 0o700 });
    const installed = join(versions, `${CLI_RELEASE}-${target}-${digest.slice(0, 16)}`);
    // A verified immutable directory may survive an interrupted pointer update.
    try { await rename(directory, installed); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      await verifyCli(join(installed, executable), options);
    }
    const absolute = await verifyCli(join(installed, executable), options);
    const pointer = join(staging, "current.json");
    await writeFile(pointer, JSON.stringify({ binary: absolute, release: CLI_RELEASE, sha256: digest }) + "\n", { mode: 0o600 });
    await rename(pointer, join(root, "current.json"));
    return absolute;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(lock, { force: true });
  }
}
