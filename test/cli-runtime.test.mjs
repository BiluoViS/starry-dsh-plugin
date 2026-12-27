import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, realpath, rename } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { CLI_RELEASE, CLI_SKILL_NAMES, cliInstallRoot, cliTarget, createVerifiedCliInstaller, ensureVerifiedCli, extractCliArchive, findVerifiedLocalCli, runCli, verifiedWorkspaceDiscoveryCli, cliExecutableDigest, workspaceDistributionTarget, checkWorkspaceDistributionVersion } from "../lib/dsh/cli-runtime.js";

const version = { version: CLI_RELEASE.slice(1), os: process.platform === "win32" ? "windows" : process.platform, arch: process.arch === "x64" ? "amd64" : "arm64",
  releaseId: CLI_RELEASE, sourceDigest: "a".repeat(64), sourceCommit: "b".repeat(40), sourceDirty: "false",
  deviceHostDiscovery: 1, workspaceHostLayout: 2, workspaceCompilerReceiptAbi: 1 };
const TAR = process.env.STARRY_TEST_TAR ?? (process.platform === "win32" ? "C:\\Windows\\System32\\tar.exe" : "tar");
const windows = process.platform === "win32";
const executableName = windows ? "starry-cli.exe" : "starry-cli";
const formatHostName = windows ? "starry-format-host.exe" : "starry-format-host";
// The production installer executes a native file without a shell. On Windows
// the OS's existing framework compiler can create a tiny synthetic executable;
// no new SDK or runtime is installed. If unavailable, retain an explicit skip.
const windowsCompiler = windows && ["Framework64", "Framework"].map(arch =>
  join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", arch, "v4.0.30319", "csc.exe"))
  .find(candidate => existsSync(candidate));
const installTest = (name, fn) => test(name,
  { skip: windows && !windowsCompiler ? "Windows native fixture compiler is unavailable" : false }, fn);

async function nativeWindowsFixture(directory, executable, info) {
  const source = join(directory, "starry-cli-fixture.cs");
  // The original POSIX fixture embeds the version JSON; preserve the same
  // data and argv/env/exit semantics in the native Windows fixture. No host
  // or user configuration is consulted, and the C# source is not a package member.
  const encoded = Buffer.from(JSON.stringify(info), "utf8").toString("base64");
  await writeFile(source, `using System;
using System.Text;
using System.Web.Script.Serialization;
public static class StarryCliFixture {
  public static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    if (args.Length > 0 && args[0] == "--version") {
      Console.WriteLine("{\\"data\\":" + Encoding.UTF8.GetString(Convert.FromBase64String("${encoded}")) + "}");
      return 0;
    }
    if (args.Length > 0 && args[0] == "--help") { Console.WriteLine("Starry CLI"); return 0; }
    Console.WriteLine(new JavaScriptSerializer().Serialize(new { args = args,
      config = Environment.GetEnvironmentVariable("STARRY_CLI_CONFIG"),
      bin = Environment.GetEnvironmentVariable("STARRY_CLI_BIN") }));
    return args.Length > 0 && args[0] == "unknown-result" ? 2 : 0;
  }
}`);
  try {
    execFileSync(windowsCompiler, ["/nologo", "/target:exe", "/optimize+", "/reference:System.Web.Extensions.dll", `/out:${executable}`, source],
      { windowsHide: true, stdio: "pipe" });
  } finally {
    await rm(source);
  }
}
async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "starry-cli-test-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { PATH: "", HOME: home, ...(windows ? { USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), SystemRoot: process.env.SystemRoot } : {}) };
  return { home, env };
}
async function binary(directory, complete = true, info = version) {
  await mkdir(directory, { recursive: true });
  const path = join(directory, executableName);
  if (windows) await nativeWindowsFixture(directory, path, info);
  else await writeFile(path, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--version") console.log(JSON.stringify({data:${JSON.stringify(info)}}));
else if (args[0] === "--help") console.log("Starry CLI");
else { console.log(JSON.stringify({args, config:process.env.STARRY_CLI_CONFIG ?? null, bin:process.env.STARRY_CLI_BIN})); process.exitCode = args[0] === "unknown-result" ? 2 : 0; }
`);
  await chmod(path, 0o755);
  if (complete) {
    await writeFile(join(directory, "release-manifest.json"), JSON.stringify({
      version: info.version, releaseId: info.releaseId, source: { sourceDigest: info.sourceDigest },
      skills: CLI_SKILL_NAMES,
    }));
    await writeFile(join(directory, "file-capabilities.json"), JSON.stringify({
      fileImportExport: true, imagePreparation: true, host: formatHostName,
    }));
    await writeFile(join(directory, formatHostName), "companion");
    await chmod(join(directory, formatHostName), 0o755);
    for (const name of CLI_SKILL_NAMES) {
      await mkdir(join(directory, name, "references"), { recursive: true });
      await writeFile(join(directory, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: CLI fixture\n---\n[Commands](references/commands.md)\n`);
      await writeFile(join(directory, name, "references", "commands.md"), "Packaged commands");
    }
  }
  return path;
}
async function release(t, options, info = version) {
  const prefix = `starry-cli-${cliTarget()}`, stage = join(options.home, "package");
  const dir = join(stage, prefix);
  await binary(dir, true, info);
  await writeFile(join(dir, "release-manifest.json"), JSON.stringify({ version: version.version, releaseId: version.releaseId,
    source: { sourceDigest: version.sourceDigest, baseCommit: version.sourceCommit, dirty: false }, skills: CLI_SKILL_NAMES }));
  await writeFile(join(dir, "file-capabilities.json"), JSON.stringify({ fileImportExport: true, imagePreparation: true, host: formatHostName }));
  await writeFile(join(dir, formatHostName), "companion");
  const archive = join(options.home, "release.tar.gz");
  execFileSync(TAR, ["--format=ustar", "-czf", archive, "-C", stage, prefix], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = await readFile(archive), digest = createHash("sha256").update(bytes).digest("hex");
  let downloads = 0;
  const installer = createVerifiedCliInstaller({ cli: CLI_RELEASE, cliCommit: version.sourceCommit, archives: { [cliTarget()]: digest } });
  return { bytes, prefix, digest, installer, get downloads() { return downloads; },
    fetch: async url => {
      assert.equal(url, `https://github.com/BiluoViS/starry-cli/releases/download/${CLI_RELEASE}/${url.endsWith("/SHA256SUMS") ? "SHA256SUMS" : `${prefix}.tar.gz`}`);
      downloads++;
      return new Response(url.endsWith("/SHA256SUMS") ? `${digest}  ${prefix}.tar.gz\n` : bytes);
    } };
}
test("installation roots belong to the local user across all platforms", () => {
  assert.equal(cliInstallRoot({ home: "/user", platform: "darwin" }), "/user/Library/Application Support/starry-cli/runtime");
  assert.equal(cliInstallRoot({ home: "/user", platform: "linux", env: { XDG_DATA_HOME: "/data" } }), "/data/starry-cli/runtime");
  assert.equal(cliInstallRoot({ home: "/user", platform: "win32", env: { LOCALAPPDATA: "/local" } }), "\\local\\starry-cli\\runtime");
  assert.equal(cliTarget({ platform: "win32", arch: "x64" }), "windows-amd64");
  assert.throws(() => cliTarget({ platform: "linux", arch: "ia32" }), /requires/);
});
installTest("explicit digest is checked; PATH is never executed and config is unchanged", async t => {
  const options = await fixture(t), path = await binary(join(options.home, "existing cli"));
  const fetch = async () => { throw new Error("must not download"); };
  const sha256 = await cliExecutableDigest(path);
  await assert.rejects(ensureVerifiedCli({ ...options, fetch, env: { ...options.env, STARRY_CLI_BIN: path } }), /STARRY_CLI_SHA256/);
  await assert.rejects(ensureVerifiedCli({ ...options, fetch, env: { ...options.env, STARRY_CLI_BIN: path, STARRY_CLI_SHA256: "0".repeat(64) } }), /摘要不匹配/);
  assert.equal(await ensureVerifiedCli({ ...options, fetch, env: { ...options.env, STARRY_CLI_BIN: path, STARRY_CLI_SHA256: sha256 } }), path);
  assert.equal(await findVerifiedLocalCli({ ...options, fetch, env: { ...options.env, PATH: dirname(path) } }), undefined);
  const result = await runCli(path, ["unknown-result", "$(touch forbidden)", "中文"], { env: options.env });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(JSON.parse(result.stdout), { args: ["unknown-result", "$(touch forbidden)", "中文"], config: null, bin: path });
});
installTest("registered CLI tool revalidates the chosen digest before every execution", async t => {
  const options = await fixture(t);
  const path = await binary(join(options.home, "cli-tool"));
  const { registerCliTool } = await import("../lib/dsh/cli-tool.js");
  const restore = new Map(["STARRY_CLI_BIN", "STARRY_CLI_SHA256"].map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of restore) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }});
  process.env.STARRY_CLI_BIN = path;
  process.env.STARRY_CLI_SHA256 = await cliExecutableDigest(path);
  let definition;
  const ctx = { tools: { register(value) { definition = value; return () => {}; } }, effect: callback => callback() };
  const signal = new AbortController().signal;
  assert.equal(await registerCliTool(ctx, async name => {
    assert.equal(name, "@deepseek-ai/dsh-tools");
    return { defineTool: value => value };
  }, signal), path);
  assert.equal(definition.name, "starry_cli");
  const result = await definition.execute({ argv: ["unknown-result"], workingDirectory: options.home }, { signal });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(JSON.parse(result.stdout).args, ["unknown-result"]);
  await writeFile(path, "changed");
  await assert.rejects(definition.execute({ argv: ["unknown-result"] }, { signal }), /已改变/);
});
installTest("concurrent install verifies release and retains companion in shared user directory", async t => {
  const options = await fixture(t), asset = await release(t, options);
  const [first, second] = await Promise.all([asset.installer.ensure({ ...options, fetch: asset.fetch }), asset.installer.ensure({ ...options, fetch: asset.fetch })]);
  assert.equal(first, second);
  assert.equal(asset.downloads, 2);
  assert.equal(await readFile(join(dirname(first), formatHostName), "utf8"), "companion");
  for (const name of CLI_SKILL_NAMES) {
    assert.match(await readFile(join(dirname(first), name, "SKILL.md"), "utf8"), /references\/commands.md/);
    assert.equal(await readFile(join(dirname(first), name, "references", "commands.md"), "utf8"), "Packaged commands");
  }
  assert.equal(await asset.installer.ensure({ ...options, fetch: async () => { throw new Error("must reuse"); } }), first);
  const pointer = JSON.parse(await readFile(join(cliInstallRoot(options), "current.json"), "utf8"));
  assert.equal(pointer.binary, first);
  assert.equal(pointer.sha256, asset.digest);
  assert.equal(pointer.binarySha256, await cliExecutableDigest(first));
  assert.deepEqual(await asset.installer.find(options), { binary: first, sha256: pointer.binarySha256 });
  await assert.rejects(findVerifiedLocalCli(options), /发行摘要不匹配/);
  // A locally altered executable never reaches its version command.
  await writeFile(first, "changed");
  await assert.rejects(asset.installer.find(options), /摘要或目录不匹配/);
});

installTest("explicit incomplete packages fail with a local diagnostic and never download", async t => {
  const options = await fixture(t);
  const cases = [
    async directory => await binary(directory, false),
    async directory => {
      const path = await binary(directory);
      await rm(join(directory, CLI_SKILL_NAMES[0], "SKILL.md"));
      return path;
    },
    async directory => {
      const path = await binary(directory);
      await rm(join(directory, CLI_SKILL_NAMES[1], "references", "commands.md"));
      return path;
    },
    async directory => {
      const path = await binary(directory);
      await rm(join(directory, formatHostName));
      return path;
    },
    async directory => {
      const path = await binary(directory);
      await writeFile(join(directory, "release-manifest.json"), JSON.stringify({
        version: version.version, releaseId: "different-release", source: { sourceDigest: version.sourceDigest },
        skills: CLI_SKILL_NAMES,
      }));
      return path;
    },
  ];
  for (const [index, create] of cases.entries()) {
    const path = await create(join(options.home, "incomplete-" + index));
    await assert.rejects(ensureVerifiedCli({ ...options, env: { ...options.env, STARRY_CLI_BIN: path, STARRY_CLI_SHA256: await cliExecutableDigest(path) },
      fetch: async () => assert.fail("an explicit override must not silently install elsewhere"),
    }), /incomplete|manifest|ENOENT/);
  }
});

installTest("manual installer replaces obsolete pointer without executing PATH or changing data", async t => {
  const options = await fixture(t), asset = await release(t, options);
  const existing = await binary(join(options.home, "binary-only"), false);
  const root = cliInstallRoot(options);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "current.json"), JSON.stringify({ binary: existing }));
  const config = join(dirname(root), "config.json");
  await writeFile(config, '{"identity":"independent-cli"}\n');
  const env = { ...options.env, PATH: dirname(existing) };
  const installed = await asset.installer.ensure({ ...options, env, fetch: asset.fetch });
  assert.notEqual(installed, existing);
  assert.equal(asset.downloads, 2);
  assert.equal((await asset.installer.find({ ...options, env })).binary, installed);
  assert.equal(await asset.installer.ensure({ ...options, env,
    fetch: async () => assert.fail("the repaired installation must be reused"),
  }), installed);
  assert.equal(await readFile(config, "utf8"), '{"identity":"independent-cli"}\n');
  assert.equal((await runCli(existing, ["--help"], { env })).exitCode, 0, "old program is preserved");
});
installTest("checksum mismatch cannot install a CLI or update the pointer", async t => {
  const options = await fixture(t), asset = await release(t, options);
  const fetch = async url => new Response(url.endsWith("SHA256SUMS") ? `${"0".repeat(64)}  ${asset.prefix}.tar.gz\n` : asset.bytes);
  await assert.rejects(asset.installer.ensure({ ...options, fetch }), /checksum drift/);
  await assert.rejects(ensureVerifiedCli({ ...options, fetch: asset.fetch }), /checksum drift/);
  // Published checksum text is valid, but the transferred bytes changed.
  const changed = async url => url.endsWith("SHA256SUMS") ? asset.fetch(url) : new Response(Buffer.from("changed"));
  await assert.rejects(asset.installer.ensure({ ...options, fetch: changed }), /checksum mismatch/);
  await assert.rejects(readFile(join(cliInstallRoot(options), "current.json")), { code: "ENOENT" });
});

installTest("a complete CLI with the pinned version still needs verified device discovery", async t => {
  const options = await fixture(t);
  const incompatible = { ...version, deviceHostDiscovery: undefined };
  const wrong = await binary(join(options.home, "no-discovery"), true, incompatible);
  const good = await binary(join(options.home, "with-discovery"));
  const root = cliInstallRoot(options);
  await mkdir(root, { recursive: true });
  const pointer = JSON.stringify({ binary: wrong, release: CLI_RELEASE });
  await writeFile(join(root, "current.json"), pointer);
  assert.equal(await findVerifiedLocalCli({ ...options, env: { ...options.env, PATH: dirname(good) } }), undefined);
  await assert.rejects(ensureVerifiedCli({
    ...options, env: { ...options.env, STARRY_CLI_BIN: wrong, STARRY_CLI_SHA256: await cliExecutableDigest(wrong) },
    fetch: async () => assert.fail("an explicit override must not download a replacement"),
  }), /Upgrade Starry CLI.*Workspace Host discovery/);
  const asset = await release(t, options, incompatible);
  await assert.rejects(asset.installer.ensure({ ...options, fetch: asset.fetch }), /Upgrade Starry CLI.*Workspace Host discovery/);
  assert.equal(await readFile(join(root, "current.json"), "utf8"), pointer);
  for (const [forged, message] of [[{ sourceDirty: "true" }, /CLI release provenance mismatch/], [{ sourceCommit: "c".repeat(40) }, /CLI release provenance mismatch/], [{ workspaceHostLayout: 1 }, /Workspace layout 2/], [{ workspaceCompilerReceiptAbi: 2 }, /receipt ABI 1/]]) {
    const changed = await release(t, options, { ...version, ...forged });
    await assert.rejects(changed.installer.ensure({ ...options, fetch: changed.fetch }), message);
    assert.equal(await readFile(join(root, "current.json"), "utf8"), pointer);
  }
});
installTest("upgrading a complete older V1 runtime preserves configuration and task data", async t => {
  const options = await fixture(t), asset = await release(t, options);
  const root = cliInstallRoot(options), data = dirname(root);
  await mkdir(root, { recursive: true });
  const saved = {
    "config.json": '{"backendUrl":"https://api.dustarry.com"}\n',
    "inbox.cursor": "42\n",
    "import-progress.json": '{"requestKey":"original-operation"}\n',
  };
  for (const [name, content] of Object.entries(saved)) {
    await writeFile(join(data, name), content, { mode: 0o600 });
  }
  const old = await binary(join(root, "versions", "older"), true, { ...version, version: "1.0.0" });
  const pointer = JSON.stringify({ binary: old, release: "v1.0.0" });
  await writeFile(join(root, "current.json"), pointer);
  const badFetch = async url => new Response(url.endsWith("SHA256SUMS")
    ? `${"0".repeat(64)}  ${asset.prefix}.tar.gz\n` : asset.bytes);
  await assert.rejects(asset.installer.ensure({ ...options, fetch: badFetch }), /checksum drift/);
  assert.equal(await readFile(join(root, "current.json"), "utf8"), pointer);
  const installed = await asset.installer.ensure({ ...options, fetch: asset.fetch });
  assert.notEqual(installed, old);
  assert.equal(JSON.parse((await runCli(old, ["--version"])).stdout).data.version, "1.0.0");
  assert.equal(await asset.installer.ensure({ ...options, fetch: async () => { throw new Error("must reuse"); } }), installed);
  for (const [name, content] of Object.entries(saved)) {
    assert.equal(await readFile(join(data, name), "utf8"), content);
  }
});
installTest("Workspace distribution discovery verifies the explicit manifest and native receipt capabilities", async t => {
  const options = await fixture(t);
  const release = "starry-agent-1.2.0";
  const relative = `components/${release}/bin/${executableName}`;
  const directory = join(options.home, "workspace-distribution");
  const binaryPath = await binary(join(directory, "components", release, "bin"), false);
  const manifest = join(directory, "workspace-programs.json");
  const manifestOS = windows ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
  const invoke = async () => {
    const raw = JSON.stringify({ schema_version: 1, platform: manifestOS, architecture: process.arch, release, files: [
      { path: relative, sha256: await cliExecutableDigest(binaryPath), size: (await readFile(binaryPath)).length, executable: true },
    ] });
    await writeFile(manifest, raw);
    const env = { ...options.env, STARRY_DISCOVERY_WORKSPACE_PROGRAMS: manifest,
      STARRY_DISCOVERY_WORKSPACE_PROGRAMS_SHA256: createHash("sha256").update(raw).digest("hex") };
    return await verifiedWorkspaceDiscoveryCli({ ...options, env });
  };
  assert.equal(await invoke(), binaryPath);
  for (const [info, message] of [[{ workspaceHostLayout: 1 }, /Workspace layout 2/], [{ workspaceCompilerReceiptAbi: 2 }, /receipt ABI 1/]]) {
    await binary(dirname(binaryPath), false, { ...version, ...info });
    await assert.rejects(invoke(), message);
  }
});

// These are host-native synthetic fixtures; their metadata exercises the
// Dart workspace manifest versus Go CLI platform vocabulary, not foreign binaries.
installTest("Workspace distribution accepts Dart platform names and Go CLI OS names independently", async t => {
  const options = await fixture(t);
  for (const [platform, manifestOS, cliOS, arch, cliArch] of [
    ["darwin", "macos", "darwin", "arm64", "arm64"],
    ["win32", "windows", "windows", "x64", "amd64"],
    ["linux", "linux", "linux", "x64", "amd64"],
  ]) {
    const release = "starry-agent-1.2.0";
    const filename = platform === "win32" ? "starry-cli.exe" : "starry-cli";
    const key = ["components", release, "bin", filename].join("/");
    const root = join(options.home, platform);
    const directory = join(root, "components", release, "bin");
    const binaryPath = join(directory, filename);
    const writeFixture = async (os) => {
      const original = await binary(directory, false, { ...version, os, arch: cliArch });
      if (original !== binaryPath) { await rm(binaryPath, { force: true }); await rename(original, binaryPath); }
    };
    const manifest = join(root, "workspace-programs.json");
    const invoke = async (manifestPlatform, removeFixture = false) => {
      const raw = JSON.stringify({ schema_version: 1, platform: manifestPlatform, architecture: arch, release,
        files: [{ path: key, executable: true, sha256: await cliExecutableDigest(binaryPath),
          size: (await readFile(binaryPath)).length }] });
      await writeFile(manifest, raw);
      if (removeFixture) await rm(binaryPath);
      return await verifiedWorkspaceDiscoveryCli({ ...options, platform, arch, env: {
        ...options.env, STARRY_DISCOVERY_WORKSPACE_PROGRAMS: manifest,
        STARRY_DISCOVERY_WORKSPACE_PROGRAMS_SHA256: createHash("sha256").update(raw).digest("hex"),
      } });
    };
    const target = workspaceDistributionTarget({ platform, arch });
    assert.deepEqual(target, { manifestOS, manifestArch: arch, cliOS, cliArch, name: filename });
    const info = { ...version, os: cliOS, arch: cliArch };
    assert.doesNotThrow(() => checkWorkspaceDistributionVersion(info, target));
    assert.throws(() => checkWorkspaceDistributionVersion({ ...info, arch: "wrong" }, target), /工作区识别/);
    if (platform === "darwin") {
      assert.throws(() => checkWorkspaceDistributionVersion({ ...info, os: manifestOS }, target), /工作区识别/);
    }
    await writeFixture(cliOS);
    if (platform === "darwin") await assert.rejects(invoke(cliOS), /平台不匹配/);
    if (windows && platform !== "win32") {
      // Windows cannot spawn an extensionless Unix binary path. Still invoke
      // the genuine verified manifest reader and show it reaches the precise
      // file read after accepting the matching metadata; no foreign execution.
      await assert.rejects(invoke(manifestOS, true),
        error => error.code === "ENOENT" && error.path === binaryPath);
    } else {
      assert.equal(await invoke(manifestOS), binaryPath);
    }
  }
});

installTest("extraction rejects path traversal and symlinks", async t => {
  const options = await fixture(t), asset = await release(t, options);
  const raw = gunzipSync(asset.bytes);
  const malformed = (name, type) => {
    const bytes = Buffer.from(raw);
    bytes.fill(0, 0, 100); bytes.write(name);
    bytes[156] = type.charCodeAt(0);
    bytes.fill(32, 148, 156);
    const checksum = bytes.subarray(0, 512).reduce((sum, value) => sum + value, 0);
    bytes.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
    return gzipSync(bytes);
  };
  await assert.rejects(extractCliArchive(malformed("../escape", "5"), join(options.home, "bad1"), asset.prefix), /Unsafe/);
  await assert.rejects(extractCliArchive(malformed(asset.prefix, "2"), join(options.home, "bad2"), asset.prefix), /Unsafe/);
});

for (const mode of ["cancel", "timeout", "output"]) {
  test(`CLI ${mode} waits for an uncooperative process to exit before rejecting`, async t => {
    const { home } = await fixture(t), pidFile = join(home, "pid");
    const controller = new AbortController();
    const script = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => {});
      fs.writeFileSync(process.argv[1], String(process.pid));
      setInterval(() => {}, 1000);
      if (process.argv[2] === "output") process.stdout.write(Buffer.alloc(17 * 1024 * 1024));
    `;
    const running = runCli(process.execPath, ["-e", script, pidFile, mode], {
      signal: controller.signal, timeoutMs: mode === "timeout" ? 1500 : 10000,
    });
    const rejected = assert.rejects(running, mode === "output"
      ? /output exceeded 16 MiB/ : { name: "AbortError", code: "ABORT_ERR" });
    let pid;
    for (let i = 0; i < 500 && !pid; i++) {
      try { pid = Number(await readFile(pidFile, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (!pid) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(pid, "fixture process has started");
    t.after(() => {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    });
    if (mode === "cancel") controller.abort();
    await rejected;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" },
      "rejection must not leave the tool process running");
  });
}

test("CLI preserves split Unicode and handles spawn failures and pre-cancelled requests", async t => {
  const { home } = await fixture(t);
  const result = await runCli(process.execPath, ["-e", `
    const text = Buffer.from("中文😀");
    process.stdout.write(text.subarray(0, 4));
    setTimeout(() => { process.stdout.write(text.subarray(4)); process.stderr.write("错误🪐"); }, 10);
  `]);
  assert.deepEqual(result, { exitCode: 0, stdout: "中文😀", stderr: "错误🪐" });
  await assert.rejects(runCli(join(home, "missing"), []), { code: "ENOENT" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(runCli(process.execPath, ["-e", "process.exit(99)"], {
    signal: controller.signal,
  }), { name: "AbortError" });
});
