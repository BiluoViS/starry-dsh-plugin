import assert from "node:assert/strict";
import test from "node:test";
import { verifyDistributionMembers, verifyPluginFiles } from "../scripts/verify-stock-host.mjs";
import { ensureVerifiedCli, verifiedWorkspaceDiscoveryCli } from '../lib/dsh/cli-runtime.js';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';
import { checkPlugin, checkHost, checkDartPackageGraph, checkWorkspaceCli } from '../scripts/verify-release-inputs.mjs';
import { readFileSync } from 'node:fs';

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
  const source = `git+https://github.com/BiluoViS/starry_prompt_compiler.git?rev=${pins.compiler}#${pins.compiler}`;
  const args = [`starry-prompt-compiler = { rev = "${pins.compiler}" }`, `source = "${source}"`,
    { source }, { rust: { native_compiler: pins.compilerBuild } }];
  checkHost(...args);
  for (const [i, bad] of ['', '', { source: 'wrong' }, { rust: {} }].entries()) {
    assert.throws(() => checkHost(...args.with(i, bad)), /drift/);
  }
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

test("release package requires actual runtime and type entries, host patch, all built-in presets and licenses", () => {
  const members = ["client/index.js", "LICENSE", "NOTICE", "package.json", "lib/dsh/index.js", "lib/dsh/index.d.ts",
    "lib/client/index.js", "lib/client/index.d.ts", "cordis.patch.yml",
    "presets/natural-chat.json", "presets/scene-roleplay.json", "presets/longform-interactive.json",
    "presets/novel-writing.json", "presets/screenplay-writing.json"].map(path => ({ path }));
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
