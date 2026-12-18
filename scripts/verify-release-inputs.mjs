import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
export function checkWorkspaceCli(version) {
  assert.equal(version.deviceHostDiscovery, 1, 'CLI discovery capability missing');
  assert.equal(version.workspaceHostLayout, 2, 'CLI lacks Workspace layout 2 support');
  assert.equal(version.workspaceCompilerReceiptAbi, 1, 'CLI lacks compiler receipt ABI 1 support');
}

export function checkPlugin(pkg, lock) {
  assert.equal(pkg.version, pins.plugin, 'plugin version drift');
  assert.equal(lock.version, pins.plugin);
  assert.equal(lock.packages[''].version, pins.plugin);
  assert.deepEqual(lock.packages[''].peerDependencies, pkg.peerDependencies);
  for (const peer of ['session', 'session-store', 'session-data', 'storage-domain', 'tools']) {
    assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-' + peer], pins.host, `host peer drift: ${peer}`);
  }
}

export function checkHost(cargo, lock, provenance, components) {
  const source = `git+https://github.com/BiluoViS/starry_prompt_compiler.git?rev=${pins.compiler}#${pins.compiler}`;
  assert.equal(provenance.source, source, 'compiler provenance drift');
  assert.equal(cargo.match(/^starry-prompt-compiler\s*=.*rev\s*=\s*"([a-f0-9]+)"/m)?.[1], pins.compiler, 'Cargo revision drift');
  const sources = lock.split(/\r?\n/).filter(line => line.startsWith('source = "git+') && line.includes('/starry_prompt_compiler.git'));
  assert.deepEqual([...new Set(sources)], [`source = "${source}"`], 'Cargo lock drift');
  assert.equal(components.rust.native_compiler, pins.compilerBuild, 'compiler Build ID drift');
}

export function checkDartPackageGraph(files) {
  for (const [path, source] of Object.entries(files)) {
    assert.doesNotMatch(source, /^\s*["']?starry_prompt_compiler["']?\s*:/m,
      `retired Dart compiler dependency: ${path}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  checkPlugin(json('package.json'), json('package-lock.json'));
  if (process.argv.includes('--workspace')) {
    const paths = ['starry', 'starry_domain_entities', 'starry_character_card_codec', 'starry_injection_service', 'starry_ui']
      .flatMap(repo => (repo === 'starry' ? ['pubspec.yaml', 'pubspec.lock'] : ['pubspec.yaml'])
        .map(file => `../${repo}/${file}`));
    checkDartPackageGraph(Object.fromEntries(paths.map(path => [path, read(path)])));
    checkHost(read('../starry/rust/crates/starry-runtime-core/Cargo.toml'), read('../starry/rust/Cargo.lock'),
      json('../starry/rust/prompt-compiler-source.json'), json('../starry/docs/contracts/workspace-components-v1.json'));
  }
  console.log(`Verified plugin ${pins.plugin}, peers ${pins.host}, CLI ${pins.cli}`);
}
