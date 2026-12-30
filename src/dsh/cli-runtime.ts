import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, posix, relative, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { releaseInputs } from './release-inputs.js';
import { V1_CONTRACT_DIGEST } from "../client/discovery.js";

const REPOSITORY = "BiluoViS/starry-cli";
export const CLI_RELEASE = releaseInputs.cli;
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
  requireVerifiedManaged?: boolean;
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

export async function cliExecutableDigest(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size <= 0 || info.size > MAX_ARCHIVE) throw new Error("Invalid local CLI executable");
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += (chunk as Buffer).length;
    if (size > MAX_ARCHIVE) throw new Error("Invalid local CLI executable size");
    hash.update(chunk);
  }
  if (size !== info.size) throw new Error("Local CLI executable changed during verification");
  return hash.digest("hex");
}

/** Read-only startup. Do not execute PATH candidates or download an archive. */
export async function findVerifiedLocalCli(options: CliOptions = {}): Promise<{ binary: string; sha256: string } | undefined> {
  const env = options.env ?? process.env;
  const validDigest = (value: unknown): value is string =>
    typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (env.STARRY_CLI_BIN) {
    if (!isAbsolute(env.STARRY_CLI_BIN) || !validDigest(env.STARRY_CLI_SHA256)) {
      throw new Error("显式 CLI 路径必须同时提供校验后的 STARRY_CLI_SHA256");
    }
    const binary = await realpath(env.STARRY_CLI_BIN);
    if (await cliExecutableDigest(binary) !== env.STARRY_CLI_SHA256) throw new Error("显式 CLI 摘要不匹配");
    return { binary: await verifyCli(binary, options), sha256: env.STARRY_CLI_SHA256 };
  }
  const root = cliInstallRoot(options);
  const current = await readOptional(join(root, "current.json"));
  if (!current) return undefined;
  const pointer = JSON.parse(current) as { binary?: unknown; release?: unknown; sha256?: unknown; binarySha256?: unknown } | null;
  if (!pointer || pointer.release !== CLI_RELEASE || !validDigest(pointer.sha256) ||
      !validDigest(pointer.binarySha256) || typeof pointer.binary !== "string" || !isAbsolute(pointer.binary)) return undefined;
  const target = cliTarget(options);
  if (pointer.sha256 !== pinnedArchive(target)) throw new Error('已安装 CLI 发行摘要不匹配');
  const executable = target.startsWith("windows-") ? "starry-cli.exe" : "starry-cli";
  const versions = await realpath(join(root, "versions"));
  const expectedName = `${CLI_RELEASE}-${target}-${pointer.sha256.slice(0, 16)}`;
  const binary = await realpath(pointer.binary);
  if (relative(versions, binary) !== join(expectedName, executable) ||
      await cliExecutableDigest(binary) !== pointer.binarySha256) throw new Error("已安装 CLI 摘要或目录不匹配");
  return { binary: await verifyCli(binary, options, true), sha256: pointer.binarySha256 };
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

function pinnedArchive(target: string): string {
  const digest = releaseInputs.archives[target as keyof typeof releaseInputs.archives];
  if (!digest) throw new Error('Missing CLI release pin');
  return digest;
}

/** Shared by the manual installer and prepack. Confirm the persisted pointer, not just the download. */
export async function ensureVerifiedCli(options: CliOptions = {}): Promise<string> {
  const binary = await ensureCli({ ...options, requireVerifiedManaged: true });
  const verified = await findVerifiedLocalCli(options);
  if (verified?.binary !== binary) throw new Error("安装后的 CLI 不是当前已验证版本");
  return binary;
}

export async function ensureCli(options: CliOptions = {}): Promise<string> {
  const found = options.requireVerifiedManaged ? (await findVerifiedLocalCli(options))?.binary : await findInstalledCli(options);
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
    const existing = options.requireVerifiedManaged ? (await findVerifiedLocalCli(options))?.binary : await findInstalledCli(options);
    if (existing) return existing;
    const target = cliTarget(options), prefix = `starry-cli-${target}`, asset = `${prefix}.tar.gz`;
    const base = `https://github.com/${REPOSITORY}/releases/download/${CLI_RELEASE}`;
    const fetcher = options.fetch ?? fetch;
    const sums = (await download(`${base}/SHA256SUMS`, 64 * 1024, fetcher)).toString("utf8");
    const matches = sums.split(/\r?\n/).filter(line => line.trim().split(/\s+/)[1] === asset);
    if (matches.length !== 1) throw new Error("Release has no unique platform checksum");
    const digest = matches[0]!.trim().split(/\s+/)[0]!;
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid release checksum");
    if (options.requireVerifiedManaged && digest !== pinnedArchive(target)) throw new Error('CLI release checksum drift');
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
    if ((options.requireVerifiedManaged && version?.sourceCommit !== releaseInputs.cliCommit) ||
        manifest.version !== CLI_RELEASE.slice(1) || manifest.releaseId !== CLI_RELEASE ||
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
    const binarySha256 = await cliExecutableDigest(binary);
    const versions = join(root, "versions");
    await mkdir(versions, { recursive: true, mode: 0o700 });
    const installed = join(versions, `${CLI_RELEASE}-${target}-${digest.slice(0, 16)}`);
    // A verified immutable directory may survive an interrupted pointer update.
    try { await rename(directory, installed); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if (await cliExecutableDigest(join(installed, executable)) !== binarySha256) {
        throw new Error("Existing CLI binary differs from the verified archive");
      }
      await verifyCli(join(installed, executable), options);
    }
    const absolute = await verifyCli(join(installed, executable), options);
    const pointer = join(staging, "current.json");
    await writeFile(pointer, JSON.stringify({ binary: absolute, release: CLI_RELEASE, sha256: digest, binarySha256 }) + "\n", { mode: 0o600 });
    await rename(pointer, join(root, "current.json"));
    return absolute;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(lock, { force: true });
  }
}

// Match the POSIX owner and directory checks used by device host-install.
// Its private active.json is the receipt for the independently pinned install.
// Never take a pin or an executable location from the selected workspace.
async function checkInstalledFile(path: string, programs: string, maxSize: number): Promise<void> {
  const uid = process.geteuid?.();
  const file = await lstat(path);
  if (uid === undefined || !file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o077) ||
      file.size < 1 || file.size > maxSize) throw new Error("工作区安装文件不受保护或大小异常");
  let privateDir = true;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const info = await lstat(dir);
    const protectedDir = privateDir
      ? info.uid === uid && (info.mode & 0o077) === 0
      : (info.uid === uid || info.uid === 0) && ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0);
    if (!info.isDirectory() || !protectedDir) {
      throw new Error("工作区程序目录不受保护或已重定向");
    }
    if (dir === programs) privateDir = false;
    if (dirname(dir) === dir) break;
  }
}

async function installedWorkspacePrograms(options: CliOptions) {
  const platform = options.platform ?? process.platform;
  // POSIX permissions cannot establish an NTFS ACL. Windows requires an explicit pin.
  if (platform !== "darwin" && platform !== "linux") return undefined;
  const home = options.home ?? homedir();
  const config = platform === "darwin" ? join(home, "Library", "Application Support")
    : (options.env ?? process.env).XDG_CONFIG_HOME || join(home, ".config");
  if (!isAbsolute(config)) throw new Error("工作区安装目录需要绝对路径");
  const programs = join(config, "starry-workspace", "programs");
  const active = join(programs, "active.json");
  try {
    await checkInstalledFile(active, programs, 4096);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const text = await packageText(active);
  let receipt;
  try { receipt = JSON.parse(text); }
  catch { throw new Error("工作区安装记录格式错误"); }
  const expected = receipt?.programs_sha256;
  if (typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected) ||
      receipt.directory !== join(programs, expected)) throw new Error("工作区安装记录与程序目录不匹配");
  const path = join(receipt.directory, "workspace-programs.json");
  await checkInstalledFile(path, programs, 8 << 20);
  return { path, expected, programs };
}

/** Select a CLI for read-only Host discovery only. Skills and tools stay on the standalone CLI. */
export async function verifiedWorkspaceDiscoveryCli(options: CliOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  let path = env.STARRY_DISCOVERY_WORKSPACE_PROGRAMS;
  let expected = env.STARRY_DISCOVERY_WORKSPACE_PROGRAMS_SHA256;
  let programs: string | undefined;
  if (path === undefined && expected === undefined) {
    const installed = env.STARRY_CLI_BIN ? undefined : await installedWorkspacePrograms(options);
    if (!installed) return (await findVerifiedLocalCli(options))?.binary;
    ({ path, expected, programs } = installed);
  }
  if(!path||!isAbsolute(path)||!expected||!/^[a-f0-9]{64}$/.test(expected)) throw new Error("运行包发现配置需要绝对清单路径和固定校验值");
  const file=await realpath(path);
  if(file!==path||file!==join(dirname(file),"workspace-programs.json")) throw new Error("运行包清单不在预期的原目录");
  const raw = await readFile(file);
  if (createHash("sha256").update(raw).digest("hex") !== expected) throw new Error("运行包清单校验失败");
  const m = JSON.parse(raw.toString("utf8"));
  if (programs) {
    const engine = m?.components?.engine;
    if (m?.components?.release !== m?.release || m?.components?.rust?.package !== "starry-host-desktop" ||
        engine?.protocol !== "starry-engine-v1" || engine.protocol_version !== 1 ||
        engine.contract_digest !== V1_CONTRACT_DIGEST) throw new Error("已安装工作区程序与当前 V1 契约不匹配");
  }
  const platform=options.platform??process.platform,arch=options.arch??process.arch;
  // Node reports win32/darwin; workspace manifests use windows/macos while the native Go CLI reports runtime.GOOS (windows/darwin/linux).
  const manifestPlatform=platform==="win32"?"windows":platform==="darwin"?"macos":platform;
  const cliOs=platform==="win32"?"windows":platform;
  if(m?.schema_version!==1 || m.platform!==manifestPlatform || m.architecture!==arch ||
    typeof m.release!=="string" || !/^starry-agent-[0-9]+\.[0-9]+\.[0-9]+$/.test(m.release) ||
    !Array.isArray(m.files) || m.files.length>256) throw new Error("运行包格式与当前 DSH 平台不匹配");
  const name=platform==="win32"?"starry-cli.exe":"starry-cli";
  const key=`components/${m.release}/bin/${name}`;
  const rows=m.files.filter((row:unknown)=>row!==null && typeof row==="object" && (row as {path?:unknown}).path===key);
  const row=rows[0];
  if(rows.length!==1||row.executable!==true||!/^[a-f0-9]{64}$/.test(row.sha256)||
    !Number.isSafeInteger(row.size)||row.size<1||row.size>MAX_ARCHIVE) throw new Error("运行包未声明经过校验的本机 CLI");
  const binary=join(dirname(file),...key.split("/"));
  if (programs) await checkInstalledFile(binary, programs, MAX_ARCHIVE);
  if(await realpath(binary)!==binary || (await stat(binary)).size!==row.size || await cliExecutableDigest(binary)!==row.sha256)
    throw new Error("本机 CLI 不匹配固定的运行包清单");
  await access(binary,constants.X_OK);
  const checked=await runCli(binary,["--version"],{env,timeoutMs:5000});
  const data=JSON.parse(checked.stdout)?.data;
  if(checked.exitCode!==0 || data?.deviceHostDiscovery!==1 || data.os!==cliOs ||
    data.arch!==(arch==="x64"?"amd64":arch)) throw new Error("运行包 CLI 不支持所需的工作区识别");
  return binary;
}
