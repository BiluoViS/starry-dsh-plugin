import assert from 'node:assert/strict';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';
export { checkWorkspaceCli } from '../lib/dsh/cli-runtime.js';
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
  assert.ok(existsSync(resolve(repo, '.git')), 'Missing repository: '+repo);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', repo, ...args], { encoding: 'utf8' }).trim();
  assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), realpathSync(repo), 'Not the expected Git worktree: '+repo);
  return { head: git('rev-parse', '--verify', 'HEAD'), status: git('status', '--porcelain=v1', '--untracked-files=all') };
}

// Integration fixtures must name their own exact clean producer; an opt-in
// missing either the checkout or its revision fails before touching a repo.
export function checkFixedTestSource(label, root, expectedRevision, files) {
  assert.ok(typeof root === 'string' && isAbsolute(root), `${label} requires an explicit absolute producer source directory`);
  assert.ok(typeof expectedRevision === 'string' && revision.test(expectedRevision), `${label} requires an explicit 40-hex producer revision`);
  const canonical = realpathSync(root), actual = readWorkspaceGit(canonical);
  assert.equal(actual.head, expectedRevision, `${label} producer revision differs`);
  assert.equal(actual.status, '', `${label} has dirty producer input`);
  for (const file of files) {
    assert.ok(typeof file === 'string' && !isAbsolute(file) && !file.split(/[\\/]/).some(part => !part || part === '.' || part === '..'), 'Invalid required producer path');
    assert.ok(existsSync(resolve(canonical, file)), `${label} missing required producer path: ${file}`);
    const tracked = execFileSync('git', ['--no-optional-locks', '-C', canonical, 'ls-tree', 'HEAD', '--', file], { encoding: 'utf8' }).trim();
    assert.ok(tracked, `${label} required producer path is not in the fixed revision: ${file}`);
  }
  return canonical;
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

// The ordinary formal checkout has the canonical sibling "starry". Isolated
// rebuilding may deliberately use a different name (starry-terminal). Never
// substitute a different App tree when an explicit root is missing or invalid.
export function parseReleaseArgs(args, defaultAppRoot = fileURLToPath(new URL('../../starry/', import.meta.url))) {
  let workspace = false, release = false, appRoot;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--workspace' && !workspace) workspace = true;
    else if (arg === '--release' && !release) release = true;
    else if (arg === '--app-root' && appRoot === undefined) {
      appRoot = args[++i];
      assert.ok(typeof appRoot === 'string' && isAbsolute(appRoot), '--app-root must be an absolute Git worktree path');
    } else throw new Error('Unknown or duplicate release argument: '+arg);
  }
  assert.ok(workspace || appRoot === undefined, '--app-root requires --workspace');
  return { workspace, release, appRoot: resolve(appRoot ?? defaultAppRoot) };
}

export function checkWorkspace(appRoot) {
  const root = realpathSync(appRoot);
  const app = readWorkspaceGit(root);
  const appPath = file => resolve(root, file);
  const readApp = file => readFileSync(appPath(file), 'utf8');
  const sibling = name => resolve(dirname(root), name);
  const workspaceLock = parseWorkspaceReleaseLock(readApp('tools/release-sources-v1.json'));
  checkWorkspaceSources(workspaceLock, name => readWorkspaceGit(sibling(name)));
  assert.equal(app.status, '', 'Dirty App workspace input: '+root);
  const files = Object.fromEntries([
    ...['pubspec.yaml', 'pubspec.lock'].map(file => [appPath(file), readApp(file)]),
    ...['starry_domain_entities', 'starry_character_card_codec', 'starry_injection_service', 'starry_ui']
      .map(name => resolve(sibling(name), 'pubspec.yaml')).map(path => [path, readFileSync(path, 'utf8')]),
  ]);
  checkDartPackageGraph(files);
  checkHost(readApp('rust/crates/starry-runtime-core/Cargo.toml'), readApp('rust/Cargo.lock'),
    JSON.parse(readApp('rust/prompt-compiler-source.json')), JSON.parse(readApp('docs/contracts/workspace-components-v1.json')));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseReleaseArgs(process.argv.slice(2));
  // A candidate source cannot be signed as an already-published executable.
  // This is deliberately before package checks and every network/archive step.
  if (args.release) checkPublishedCliSource();
  if (args.workspace) {
    console.log('Verifying App workspace: '+args.appRoot);
    checkWorkspace(args.appRoot);
  }
  checkPlugin(json('package.json'), json('package-lock.json'));
  console.log(`Verified plugin ${pins.plugin}, peers ${pins.host}, CLI ${pins.cli}`);
}
