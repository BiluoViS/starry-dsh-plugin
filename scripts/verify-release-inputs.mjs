import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';
import ts from 'typescript';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));
const sourceNames = ['starry_domain_entities', 'starry_character_card_codec', 'starry_injection_service', 'starry-cli'];
const revision = /^[0-9a-f]{40}$/;

export function checkSourceProjection(sourceRevisions = pins.sourceRevisions) {
  assert.ok(sourceRevisions && typeof sourceRevisions === 'object' && !Array.isArray(sourceRevisions), 'DSH sourceRevisions must be an object');
  assert.deepEqual(Object.keys(sourceRevisions).sort(), [...sourceNames].sort(), 'DSH sourceRevisions keys differ');
  for (const name of sourceNames) assert.ok(typeof sourceRevisions[name] === 'string' && revision.test(sourceRevisions[name]), `DSH source revision is invalid: ${name}`);
}

export function parseWorkspaceReleaseLock(text) {
  const lock = JSON.parse(text);
  // JSON.parse alone silently accepts duplicate keys. The App lock uses strict
  // unique keys; enforce the same property in the standalone Node workspace gate.
  const source = ts.parseJsonText('release-sources-v1.json', text);
  const visit = node => {
    if (ts.isObjectLiteralExpression(node)) {
      const seen = new Set();
      for (const property of node.properties) {
        assert.ok(ts.isPropertyAssignment(property) && ts.isStringLiteral(property.name), 'Invalid App release lock property');
        const key = property.name.text;
        assert.ok(!seen.has(key), `Duplicate App release lock key: ${key}`);
        seen.add(key);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lock;
}

export function readWorkspaceGit(repo) {
  assert.ok(existsSync(resolve(repo, '.git')), 'Missing sibling repository');
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], { encoding: 'utf8' }).trim();
  assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), realpathSync(repo), 'Not the expected sibling Git worktree');
  return { head: git('rev-parse', '--verify', 'HEAD'), status: git('status', '--porcelain=v1', '--untracked-files=all') };
}

export function checkWorkspaceSources(lock, inspect) {
  checkSourceProjection();
  assert.equal(lock?.schema_version, 1, 'Invalid App release lock schema');
  assert.ok(lock.repositories && typeof lock.repositories === 'object' && !Array.isArray(lock.repositories), 'Missing App release repositories');
  const projected = { ...pins.sourceRevisions, starry_prompt_compiler: pins.compiler };
  const problems = [];
  for (const [name, expected] of Object.entries(projected)) {
    const locked = lock.repositories[name];
    assert.ok(typeof locked === 'string' && revision.test(locked), `Invalid App release revision: ${name}`);
    if (locked !== expected) problems.push(`DSH ${name} pin differs from App release lock`);
    try {
      const actual = inspect(name);
      if (actual.head !== locked) problems.push(`${name}: actual Git HEAD differs from App release lock`);
      if (typeof actual.status !== 'string' || actual.status !== '') problems.push(`${name}: dirty workspace input`);
    } catch (error) {
      problems.push(`${name}: unable to verify actual sibling repository (${error.message})`);
    }
  }
  if (problems.length) throw new Error(problems.join('\n'));
}
export function checkPublishedCliSource(sourceRevisions = pins.sourceRevisions, publishedRevision = pins.cliCommit) {
  checkSourceProjection(sourceRevisions);
  assert.equal(publishedRevision, sourceRevisions['starry-cli'],
    'Published CLI commit differs from candidate source; matching real release artifact required');
}

export function checkWorkspaceCli(version) {
  assert.equal(version.deviceHostDiscovery, 1, 'CLI discovery capability missing');
  assert.equal(version.workspaceHostLayout, 2, 'CLI lacks Workspace layout 2 support');
  assert.equal(version.workspaceCompilerReceiptAbi, 1, 'CLI lacks compiler receipt ABI 1 support');
}

export function checkPlugin(pkg, lock) {
  checkSourceProjection();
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
    const workspaceLock = parseWorkspaceReleaseLock(read('../starry/tools/release-sources-v1.json'));
    checkWorkspaceSources(workspaceLock, name => readWorkspaceGit(fileURLToPath(new URL(`../../${name}/`, import.meta.url))));
    const paths = ['starry', 'starry_domain_entities', 'starry_character_card_codec', 'starry_injection_service', 'starry_ui']
      .flatMap(repo => (repo === 'starry' ? ['pubspec.yaml', 'pubspec.lock'] : ['pubspec.yaml'])
        .map(file => `../${repo}/${file}`));
    checkDartPackageGraph(Object.fromEntries(paths.map(path => [path, read(path)])));
    checkHost(read('../starry/rust/crates/starry-runtime-core/Cargo.toml'), read('../starry/rust/Cargo.lock'),
      json('../starry/rust/prompt-compiler-source.json'), json('../starry/docs/contracts/workspace-components-v1.json'));
  }
  if (process.argv.includes('--release')) checkPublishedCliSource();
  console.log(`Verified plugin ${pins.plugin}, peers ${pins.host}, CLI ${pins.cli}`);
}
