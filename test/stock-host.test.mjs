import assert from "node:assert/strict";
import test from "node:test";
import { verifyDistributionMembers, verifyPluginFiles } from "../scripts/verify-stock-host.mjs";
import { ensureVerifiedCli, verifiedWorkspaceDiscoveryCli } from '../lib/dsh/cli-runtime.js';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';
import {
  COMPILER_GIT,
  checkPlugin,
  checkHost,
  checkDartPackageGraph,
  checkWorkspaceCli,
  collectHostCompilerManifests,
  parseRustWorkspaceMembers,
} from '../scripts/verify-release-inputs.mjs';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('discovery alone does not qualify a CLI for Workspace installation', () => {
  const version = { deviceHostDiscovery: 1, workspaceHostLayout: 2, workspaceCompilerReceiptAbi: 1 };
  checkWorkspaceCli(version);
  assert.throws(() => checkWorkspaceCli({ deviceHostDiscovery: 1 }), /layout 2/);
  assert.throws(() => checkWorkspaceCli({ ...version, workspaceHostLayout: 1 }), /layout 2/);
  assert.throws(() => checkWorkspaceCli({ ...version, workspaceCompilerReceiptAbi: 2 }), /receipt ABI/);
});

test('release gate rejects peer, package and compiler drift independently', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url)));
  checkPlugin(pkg, lock);
  assert.throws(() => checkPlugin({ ...pkg, version: '0.0.0' }, lock), /version drift/);
  for (const item of [pkg, lock.packages['']]) item.peerDependencies['@deepseek-ai/dsh-session'] = '*';
  assert.throws(() => checkPlugin(pkg, lock), /peer drift/);
  const source = `git+${COMPILER_GIT}?rev=${pins.compiler}#${pins.compiler}`;
  const validCargo = `[dependencies]\nstarry-prompt-compiler = { git = "${COMPILER_GIT}", rev = "${pins.compiler}" }\n`;
  const manifests = {
    'rust/crates/starry-engine/Cargo.toml': validCargo,
    'rust/crates/starry-prompt-preview/Cargo.toml': validCargo,
  };
  const args = [manifests, `source = "${source}"`,
    { source }, { rust: { native_compiler: pins.compilerBuild } }];
  checkHost(...args);
  checkHost(validCargo, ...args.slice(1));
  for (const [i, bad] of [{}, '', { source: 'wrong' }, { rust: {} }].entries()) {
    assert.throws(() => checkHost(...args.with(i, bad)), /drift/);
  }
  assert.throws(() => checkHost({
    ...manifests,
    'rust/crates/starry-engine/Cargo.toml': `[dependencies]\nstarry-prompt-compiler = { git = "${COMPILER_GIT}", rev = "${'0'.repeat(40)}" }\n`,
  }, ...args.slice(1)), /starry-engine\/Cargo\.toml/);
  assert.throws(() => checkHost({
    ...manifests,
    'rust/crates/starry-prompt-preview/Cargo.toml': `[dependencies]\nstarry-prompt-compiler = { git = "${COMPILER_GIT}", rev = "${'0'.repeat(40)}" }\n`,
  }, ...args.slice(1)), /starry-prompt-preview\/Cargo\.toml/);
  for (const badCargo of [
    `[dependencies]\nstarry-prompt-compiler = { git = "https://example.com/fork.git", rev = "${pins.compiler}" }\n`,
    `[dependencies]\nstarry-prompt-compiler = { git = "${COMPILER_GIT}", rev = "${pins.compiler}", path = "../starry_prompt_compiler" }\n`,
    `[dev-dependencies]\nstarry-prompt-compiler = { git = "${COMPILER_GIT}", rev = "${pins.compiler}" }\n`,
    `[dependencies.starry-prompt-compiler]\ngit = "${COMPILER_GIT}"\nrev = "${pins.compiler}"\n`,
    `[dependencies]\nstarry-prompt-compiler = { rev = "${pins.compiler}" }\n`,
  ]) {
    assert.throws(() => checkHost({ ...manifests, 'rust/crates/starry-engine/Cargo.toml': badCargo }, ...args.slice(1)), /drift/);
  }
});

test('workspace release gate reads active V1 compiler manifests without starry-runtime-core', () => {
  const validPin = `[dependencies]\nstarry-prompt-compiler = { git = "${COMPILER_GIT}", rev = "${pins.compiler}" }\n`;
  const workspaceCargo = [
    '[workspace]',
    'resolver = "2"',
    'members = [',
    '  "crates/starry-store",',
    '  "crates/starry-engine",',
    '  "crates/starry-host-desktop", # active desktop host',
    '  "crates/starry-prompt-preview",',
    ']',
  ].join('\n');
  const members = parseRustWorkspaceMembers(workspaceCargo);
  assert.deepEqual(members, [
    'crates/starry-store',
    'crates/starry-engine',
    'crates/starry-host-desktop',
    'crates/starry-prompt-preview',
  ]);

  const files = {
    'crates/starry-store/Cargo.toml': '[package]\nname = "starry-store"\n# mentions starry-prompt-compiler in comment only\n',
    'crates/starry-engine/Cargo.toml': `[package]\nname = "starry-engine"\n${validPin}`,
    'crates/starry-host-desktop/Cargo.toml': '[package]\nname = "starry-host-desktop"\n[dependencies]\nstarry-engine = { workspace = true }\n',
    'crates/starry-prompt-preview/Cargo.toml': `[package]\nname = "starry-prompt-preview"\n${validPin}`,
  };
  const readMember = relPath => {
    assert.notEqual(relPath, 'crates/starry-runtime-core/Cargo.toml', 'must not read retired starry-runtime-core manifest');
    assert.ok(relPath in files, `unexpected manifest read: ${relPath}`);
    return files[relPath];
  };
  const manifests = collectHostCompilerManifests(workspaceCargo, readMember);
  assert.deepEqual(Object.keys(manifests), [
    'rust/crates/starry-engine/Cargo.toml',
    'rust/crates/starry-prompt-preview/Cargo.toml',
  ]);
  const source = `git+${COMPILER_GIT}?rev=${pins.compiler}#${pins.compiler}`;
  checkHost(manifests, `source = "${source}"`, { source }, { rust: { native_compiler: pins.compilerBuild } });

  // Any other workspace crate adding a drifted compiler dependency must also be caught.
  files['crates/starry-host-desktop/Cargo.toml'] =
    `[package]\nname = "starry-host-desktop"\n[dependencies]\nstarry-prompt-compiler = { path = "../starry_prompt_compiler" }\n`;
  const withExtra = collectHostCompilerManifests(workspaceCargo, readMember);
  assert.ok('rust/crates/starry-host-desktop/Cargo.toml' in withExtra);
  assert.throws(
    () => checkHost(withExtra, `source = "${source}"`, { source }, { rust: { native_compiler: pins.compilerBuild } }),
    /starry-host-desktop\/Cargo\.toml/,
  );

  // Retired starry-runtime-core or missing active compiler crates must fail closed.
  assert.throws(
    () => parseRustWorkspaceMembers('[workspace]\nmembers = ["crates/starry-runtime-core", "crates/starry-engine", "crates/starry-prompt-preview"]\n'),
    /retired Cargo workspace member: crates\/starry-runtime-core/,
  );
  assert.throws(
    () => parseRustWorkspaceMembers('[workspace]\nmembers = ["crates/starry-prompt-preview"]\n'),
    /missing active compiler workspace member: crates\/starry-engine/,
  );
  assert.throws(
    () => parseRustWorkspaceMembers('[workspace]\nmembers = ["crates/starry-engine"]\n'),
    /missing active compiler workspace member: crates\/starry-prompt-preview/,
  );
});

test('installation and discovery both reject missing or mismatched explicit digests before execution', async () => {
  for (const read of [ensureVerifiedCli, verifiedWorkspaceDiscoveryCli]) {
    const env = { STARRY_CLI_BIN: process.execPath };
    await assert.rejects(read({ env, fetch: assert.fail }), /STARRY_CLI_SHA256/);
    env.STARRY_CLI_SHA256 = '0'.repeat(64);
    await assert.rejects(read({ env, fetch: assert.fail }), /摘要不匹配/);
  }
});

test('release gate rejects restored Dart compiler packages and bundled worker sources', () => {
  checkDartPackageGraph({ 'pubspec.yaml': 'dependencies:\n  ffi: ^2.1.0' });
  for (const source of [
    'dependencies:\n  starry_prompt_compiler:\n    path: ../starry_prompt_compiler',
    'packages:\n  "starry_prompt_compiler":\n    source: path',
  ]) {
    assert.throws(() => checkDartPackageGraph({ pubspec: source }), /retired Dart compiler dependency/);
  }
  for (const path of ['core/main.js', 'lib/core-source/source.ts', 'lib/dsh/dart-worker.mjs', 'lib/compiler.dart']) {
    assert.throws(() => verifyPluginFiles([{ path }], assert.fail), /bundled compiler artifact/);
  }
});

test("release package requires its browser client and both license notices", () => {
  const members = ["client/index.js", "LICENSE", "NOTICE"].map(path => ({ path }));
  assert.doesNotThrow(() => verifyDistributionMembers(members));
  for (const { path } of members) {
    assert.throws(() => verifyDistributionMembers(members.filter(file => file.path !== path)),
      error => error instanceof Error && error.message === `Missing mandatory plugin member: ${path}`);
  }
});

test("package rejects desktop overlays and compiled references to custom host modules", () => {
  for (const path of ["client/app.asar", "lib/bridge.DLL", "lib/a.node", "lib/main.patch"]) {
    assert.throws(() => verifyPluginFiles([{ path }], () => ""), /host artifact/);
  }
  const files = [{ path: "client/index.js" }, { path: "cordis.patch.yml" }];
  assert.throws(() => verifyPluginFiles(files, () => 'import "starry-native-public-role"'), /desktop dependency/);
  assert.doesNotThrow(() => verifyPluginFiles(files, () => "ctx.authorization.begin()"));
});

test("verifiedWorkspaceDiscoveryCli maps darwin to macos manifest while matching Go runtime.GOOS darwin", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "starry-dsh-macos-manifest-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, "components", "starry-agent-1.0.2", "bin");
  mkdirSync(binDir, { recursive: true });
  const cliPath = join(binDir, "starry-cli");
  writeFileSync(
    cliPath,
    '#!/bin/sh\nprintf \'{"data":{"deviceHostDiscovery":1,"os":"darwin","arch":"arm64"}}\\n\'\n',
    "utf8",
  );
  chmodSync(cliPath, 0o755);
  const cliBytes = readFileSync(cliPath);
  const cliSha = createHash("sha256").update(cliBytes).digest("hex");
  const manifest = {
    schema_version: 1,
    release: "starry-agent-1.0.2",
    platform: "macos",
    architecture: "arm64",
    files: [
      {
        path: "components/starry-agent-1.0.2/bin/starry-cli",
        executable: true,
        sha256: cliSha,
        size: statSync(cliPath).size,
      },
    ],
  };
  const manifestPath = join(root, "workspace-programs.json");
  const manifestRaw = JSON.stringify(manifest);
  writeFileSync(manifestPath, manifestRaw, "utf8");
  const manifestSha = createHash("sha256").update(manifestRaw, "utf8").digest("hex");
  const found = await verifiedWorkspaceDiscoveryCli({
    platform: "darwin",
    arch: "arm64",
    env: {
      STARRY_DISCOVERY_WORKSPACE_PROGRAMS: manifestPath,
      STARRY_DISCOVERY_WORKSPACE_PROGRAMS_SHA256: manifestSha,
    },
  });
  assert.equal(found, cliPath);
});

for (const platform of ["darwin", "linux"]) {
  test(`Host discovery uses the private ${platform} host-install receipt without a standalone CLI`, {
    skip: process.platform === "win32",
  }, async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "starry-host-install-")));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const env = { HOME: home, PATH: "", XDG_CONFIG_HOME: join(home, "config") };
    const options = { home, env, platform, arch: "arm64", fetch: assert.fail };
    const config = platform === "darwin" ? join(home, "Library", "Application Support") : env.XDG_CONFIG_HOME;
    const programs = join(config, "starry-workspace", "programs");
    const active = join(programs, "active.json");
    const sha = bytes => createHash("sha256").update(bytes).digest("hex");
    const image = `#!/bin/sh
[ "$1" = "--version" ] || exit 1
echo '{"data":{"deviceHostDiscovery":1,"os":"${platform}","arch":"arm64"}}'
`;
    const release = "starry-agent-1.0.2";
    const path = `components/${release}/bin/starry-cli`;
    const engine = { protocol: "starry-engine-v1", protocol_version: 1,
      contract_digest: "fa54263d29adc322bcc76679dd4a91aeebae789af1dcf63438c6f919f0d36629" };
    const manifest = JSON.stringify({
      schema_version: 1, platform: platform === "darwin" ? "macos" : platform, architecture: "arm64",
      release, components: { release, engine, rust: { package: "starry-host-desktop" } },
      files: [{ path, sha256: sha(image), size: Buffer.byteLength(image), executable: true }],
    });
    const directory = join(programs, sha(manifest));
    const inventory = join(directory, "workspace-programs.json");
    const binary = join(directory, path);
    const receipt = { directory, programs_sha256: sha(manifest) };
    const publish = data => writeFileSync(active, JSON.stringify(data), { mode: 0o600 });
    mkdirSync(join(directory, "components", release, "bin"), { recursive: true, mode: 0o700 });
    writeFileSync(inventory, manifest, { mode: 0o600 });
    writeFileSync(binary, image, { mode: 0o700 });
    assert.equal(await verifiedWorkspaceDiscoveryCli(options), undefined);
    publish(receipt);
    assert.equal(await verifiedWorkspaceDiscoveryCli(options), binary);

    // A broken override or receipt must not select another executable.
    await assert.rejects(verifiedWorkspaceDiscoveryCli({ ...options, env: { ...env, STARRY_CLI_BIN: binary } }), /STARRY_CLI_SHA256/);
    await assert.rejects(verifiedWorkspaceDiscoveryCli({ ...options,
      env: { ...env, STARRY_DISCOVERY_WORKSPACE_PROGRAMS: inventory } }), /校验值/);
    publish({ ...receipt, directory: home });
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options));
    const drift = manifest.replace(engine.contract_digest, "0".repeat(64));
    const other = join(programs, sha(drift));
    mkdirSync(other, { mode: 0o700 });
    writeFileSync(join(other, "workspace-programs.json"), drift, { mode: 0o600 });
    publish({ directory: other, programs_sha256: sha(drift) });
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options), /V1 契约/);
    publish(receipt);
    chmodSync(active, 0o644);
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options));
    chmodSync(active, 0o600);
    writeFileSync(inventory, manifest + " ");
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options));
    writeFileSync(inventory, manifest);
    writeFileSync(binary, image + "\n");
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options));
    writeFileSync(binary, image);
    chmodSync(programs, 0o750);
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options));
    chmodSync(programs, 0o700);
    unlinkSync(active);
    writeFileSync(join(home, "redirect"), JSON.stringify(receipt), { mode: 0o600 });
    symlinkSync(join(home, "redirect"), active);
    await assert.rejects(verifiedWorkspaceDiscoveryCli(options));
  });
}
