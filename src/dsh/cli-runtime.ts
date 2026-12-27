import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { releaseInputs } from './release-inputs.js';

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
}
type PublishedCliRelease = Readonly<{ cli: string; cliCommit: string; archives: Readonly<Record<string, string>> }>;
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
  sourceCommit?: string; sourceDirty?: string;
}, options: CliOptions, pin?: PublishedCliRelease): Promise<void> {
  const directory = dirname(binary);
  const manifest = JSON.parse(await packageText(join(directory, "release-manifest.json")));
  if (manifest?.version !== version.version || typeof version.releaseId !== "string" || !version.releaseId ||
      typeof version.sourceDigest !== "string" || !version.sourceDigest ||
      manifest.releaseId !== version.releaseId || manifest.source?.sourceDigest !== version.sourceDigest ||
      !Array.isArray(manifest.skills) || CLI_SKILL_NAMES.some(name => !manifest.skills.includes(name))) {
    throw new Error("Installed CLI package manifest does not match its V1 executable and skills");
  }
  if (pin && (version.version !== pin.cli.slice(1) || version.releaseId !== pin.cli ||
      version.sourceCommit !== pin.cliCommit || version.sourceDirty !== "false" ||
      manifest.source?.baseCommit !== pin.cliCommit || manifest.source?.dirty !== false ||
      !/^[a-f0-9]{64}$/.test(version.sourceDigest ?? ""))) {
    throw new Error("CLI release provenance mismatch");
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

function checkWorkspaceCli(data: { deviceHostDiscovery?: unknown; workspaceHostLayout?: unknown; workspaceCompilerReceiptAbi?: unknown }): void {
  if (data.deviceHostDiscovery !== 1) throw new Error("Upgrade Starry CLI: this package does not support verified Workspace Host discovery (V1)");
  if (data.workspaceHostLayout !== 2) throw new Error("CLI lacks Workspace layout 2 support");
  if (data.workspaceCompilerReceiptAbi !== 1) throw new Error("CLI lacks compiler receipt ABI 1 support");
}
export { checkWorkspaceCli };

async function verifyCli(binary: string, options: CliOptions, pin?: PublishedCliRelease): Promise<string> {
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
  checkWorkspaceCli(data);
  const help = await runCli(path, ["--help"], { env: options.env, timeoutMs: 5000 });
  if (help.exitCode !== 0) throw new Error("Installed CLI help check failed");
  await verifyCliPackage(path, data, options, pin);
  return path;
}

async function readOptional(path: string): Promise<string | undefined> {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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
async function findVerifiedCli(pin: PublishedCliRelease, options: CliOptions): Promise<{ binary: string; sha256: string } | undefined> {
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
  if (!pointer || pointer.release !== pin.cli || !validDigest(pointer.sha256) ||
      !validDigest(pointer.binarySha256) || typeof pointer.binary !== "string" || !isAbsolute(pointer.binary)) return undefined;
  const target = cliTarget(options);
  if (pointer.sha256 !== pinnedArchive(pin, target)) throw new Error('已安装 CLI 发行摘要不匹配');
  const executable = target.startsWith("windows-") ? "starry-cli.exe" : "starry-cli";
  const versions = await realpath(join(root, "versions"));
  const expectedName = `${pin.cli}-${target}-${pointer.sha256.slice(0, 16)}`;
  const binary = await realpath(pointer.binary);
  if (relative(versions, binary) !== join(expectedName, executable) ||
      await cliExecutableDigest(binary) !== pointer.binarySha256) throw new Error("已安装 CLI 摘要或目录不匹配");
  return { binary: await verifyCli(binary, options, pin), sha256: pointer.binarySha256 };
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

function pinnedArchive(pin: PublishedCliRelease, target: string): string {
  const digest = pin.archives[target];
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Missing CLI release pin');
  return digest;
}

/** One immutable release policy. The module-private production instance is bound to
 * published pins; isolated fixture instances exercise precisely the same checks.
 * No runtime environment or package exports can alter the production pins.
 */
export function createVerifiedCliInstaller(source: PublishedCliRelease) {
  if (!/^v1\.\d+\.\d+$/.test(source.cli) || !/^[a-f0-9]{40}$/.test(source.cliCommit)) throw new Error("Invalid published CLI identity");
  const pin = Object.freeze({ cli: source.cli, cliCommit: source.cliCommit, archives: Object.freeze({ ...source.archives }) });
  const find = (options: CliOptions = {}) => findVerifiedCli(pin, options);
  const ensure = async (options: CliOptions = {}) => {
    const binary = await installPinnedCli(pin, options);
    const verified = await find(options);
    if (verified?.binary !== binary) throw new Error("安装后的 CLI 不是当前已验证版本");
    return binary;
  };
  return Object.freeze({ find, ensure });
}
const publishedInstaller = createVerifiedCliInstaller(releaseInputs);
export const findVerifiedLocalCli = publishedInstaller.find;
export const ensureVerifiedCli = publishedInstaller.ensure;

async function installPinnedCli(pin: PublishedCliRelease, options: CliOptions): Promise<string> {
  const found = (await findVerifiedCli(pin, options))?.binary;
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
    const existing = (await findVerifiedCli(pin, options))?.binary;
    if (existing) return existing;
    const target = cliTarget(options), prefix = `starry-cli-${target}`, asset = `${prefix}.tar.gz`;
    const base = `https://github.com/${REPOSITORY}/releases/download/${pin.cli}`;
    const fetcher = options.fetch ?? fetch;
    const sums = (await download(`${base}/SHA256SUMS`, 64 * 1024, fetcher)).toString("utf8");
    const matches = sums.split(/\r?\n/).filter(line => line.trim().split(/\s+/)[1] === asset);
    if (matches.length !== 1) throw new Error("Release has no unique platform checksum");
    const digest = matches[0]!.trim().split(/\s+/)[0]!;
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid release checksum");
    if (digest !== pinnedArchive(pin, target)) throw new Error('CLI release checksum drift');
    const bytes = await download(`${base}/${asset}`, MAX_ARCHIVE, fetcher);
    if (createHash("sha256").update(bytes).digest("hex") !== digest) throw new Error("CLI release checksum mismatch");
    await mkdir(staging, { mode: 0o700 });
    await extractCliArchive(bytes, staging, prefix);
    const directory = join(staging, prefix);
    const executable = target.startsWith("windows-") ? "starry-cli.exe" : "starry-cli";
    const binary = join(directory, executable);
    await chmod(binary, 0o755);
    const capabilities = JSON.parse(await readFile(join(directory, "file-capabilities.json"), "utf8"));
    if (capabilities.fileImportExport || capabilities.imagePreparation) {
      const host = target.startsWith("windows-") ? "starry-format-host.exe" : "starry-format-host";
      if (capabilities.host !== host) throw new Error("Invalid format host name");
      await chmod(join(directory, host), 0o755);
    }
    await verifyCli(binary, options, pin);
    const binarySha256 = await cliExecutableDigest(binary);
    const versions = join(root, "versions");
    await mkdir(versions, { recursive: true, mode: 0o700 });
    const installed = join(versions, `${pin.cli}-${target}-${digest.slice(0, 16)}`);
    // A verified immutable directory may survive an interrupted pointer update.
    try { await rename(directory, installed); }
    catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if (await cliExecutableDigest(join(installed, executable)) !== binarySha256) {
        throw new Error("Existing CLI binary differs from the verified archive");
      }
      await verifyCli(join(installed, executable), options, pin);
    }
    const absolute = await verifyCli(join(installed, executable), options, pin);
    const pointer = join(staging, "current.json");
    await writeFile(pointer, JSON.stringify({ binary: absolute, release: pin.cli, sha256: digest, binarySha256 }) + "\n", { mode: 0o600 });
    await rename(pointer, join(root, "current.json"));
    return absolute;
  } finally {
    await rm(staging, { recursive: true, force: true });
    await rm(lock, { force: true });
  }
}

/** The App manifest uses Dart platform/architecture; CLI version uses Go OS/architecture. */
export function workspaceDistributionTarget(options: Pick<CliOptions,"platform"|"arch"> = {}) {
  const manifestArch=options.arch??process.arch;
  const [cliOS,cliArch]=cliTarget(options).split("-");
  return Object.freeze({manifestOS:cliOS==="darwin"?"macos":cliOS,manifestArch,cliOS,cliArch,
    name:cliOS==="windows"?"starry-cli.exe":"starry-cli"});
}
export function checkWorkspaceDistributionVersion(data: {os?:unknown;arch?:unknown;deviceHostDiscovery?:unknown;
  workspaceHostLayout?:unknown;workspaceCompilerReceiptAbi?:unknown}|null|undefined,
  target: ReturnType<typeof workspaceDistributionTarget>) {
  if (!data || data.os!==target.cliOS || data.arch!==target.cliArch) throw new Error("运行包 CLI 不支持所需的工作区识别");
  checkWorkspaceCli(data);
}

/** Explicitly pins the workspace distribution's native CLI for Host discovery.
 * It is not an alternate source of global Starry skills or CLI tool downloads.
 * The engineering and standalone packages may use different layouts.
 */
export async function verifiedWorkspaceDiscoveryCli(options:CliOptions={}):Promise<string|undefined> {
  const env=options.env??process.env;
  const path=env.STARRY_DISCOVERY_WORKSPACE_PROGRAMS;
  const expected=env.STARRY_DISCOVERY_WORKSPACE_PROGRAMS_SHA256;
  if(path===undefined && expected===undefined) return (await findVerifiedLocalCli(options))?.binary;
  if(!path||!isAbsolute(path)||!expected||!/^[a-f0-9]{64}$/.test(expected)) throw new Error("运行包发现配置需要绝对清单路径和固定校验值");
  const file=await realpath(path);
  if(file!==path||!file.endsWith("workspace-programs.json")) throw new Error("运行包清单不在预期的原目录");
  const raw=await packageText(file);
  if(createHash("sha256").update(raw,"utf8").digest("hex")!==expected) throw new Error("运行包清单校验失败");
  const m=JSON.parse(raw);
  const target=workspaceDistributionTarget(options);
  if(m?.schema_version!==1 || m.platform!==target.manifestOS || m.architecture!==target.manifestArch ||
    typeof m.release!=="string" || !/^starry-agent-[0-9]+\.[0-9]+\.[0-9]+$/.test(m.release) ||
    !Array.isArray(m.files) || m.files.length>256) throw new Error("运行包格式与当前 DSH 平台不匹配");
  const name=target.name;
  const key=`components/${m.release}/bin/${name}`;
  const rows=m.files.filter((row:unknown)=>row!==null && typeof row==="object" && (row as {path?:unknown}).path===key);
  const row=rows[0];
  if(rows.length!==1||row.executable!==true||!/^[a-f0-9]{64}$/.test(row.sha256)||
    !Number.isSafeInteger(row.size)||row.size<1||row.size>MAX_ARCHIVE) throw new Error("运行包未声明经过校验的本机 CLI");
  const binary=join(dirname(file),...key.split("/"));
  if(await realpath(binary)!==binary || (await stat(binary)).size!==row.size || await cliExecutableDigest(binary)!==row.sha256)
    throw new Error("本机 CLI 不匹配固定的运行包清单");
  await access(binary,constants.X_OK);
  const checked=await runCli(binary,["--version"],{env,timeoutMs:5000});
  const data=JSON.parse(checked.stdout)?.data;
  if(checked.exitCode!==0) throw new Error("运行包 CLI 不支持所需的工作区识别");
  checkWorkspaceDistributionVersion(data,target);
  return binary;
}
