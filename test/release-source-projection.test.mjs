import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';
import { checkSourceProjection, checkWorkspaceSources, checkPublishedCliSource, parseWorkspaceReleaseLock, parseReleaseArgs, checkWorkspace, checkPlugin, checkHost, checkDartPackageGraph } from '../scripts/verify-release-inputs.mjs';

const lock = () => ({ schema_version: 1, repositories: { ...pins.sourceRevisions, starry_prompt_compiler: pins.compiler } });
const clean = source => name => ({ head: source.repositories[name], status: '' });

test('the DSH projection has exactly the four pinned source revisions', () => {
  checkSourceProjection();
  for (const name of Object.keys(pins.sourceRevisions)) {
    const missing = { ...pins.sourceRevisions };
    delete missing[name];
    assert.throws(() => checkSourceProjection(missing), /keys differ/);
    assert.throws(() => checkSourceProjection({ ...pins.sourceRevisions, [name]: 'unknown' }), /invalid/);
  }
  assert.throws(() => checkSourceProjection({ ...pins.sourceRevisions, other: 'a'.repeat(40) }), /keys differ/);
});

test('workspace gate requires the App lock and every actual Git revision with clean status', () => {
  const source = lock();
  const visited = [];
  checkWorkspaceSources(source, name => { visited.push(name); return clean(source)(name); });
  assert.deepEqual(visited.sort(), Object.keys(source.repositories).sort());
  for (const name of Object.keys(source.repositories)) {
    const drift = lock();
    drift.repositories[name] = '0'.repeat(40);
    assert.throws(() => checkWorkspaceSources(drift, clean(drift)), /pin differs from App release lock/);
    assert.throws(() => checkWorkspaceSources(source, key => ({ head: key === name ? '0'.repeat(40) : source.repositories[key], status: '' })), /actual Git HEAD differs/);
    assert.throws(() => checkWorkspaceSources(source, key => ({ head: source.repositories[key], status: key === name ? '?? local' : '' })), /dirty workspace input/);
  }
  assert.throws(() => checkWorkspaceSources({ ...source, schema_version: 2 }, clean(source)), /invalid App release lock schema/i);
  assert.throws(() => checkWorkspaceSources(source, () => { throw new Error('missing'); }), /unable to verify actual sibling repository/);
});

test('candidate source and real published artifact identities are separate, release requires equality', () => {
  const source = lock();
  checkWorkspaceSources(source, clean(source));
  checkPublishedCliSource(pins.sourceRevisions, pins.sourceRevisions['starry-cli']);
  const otherCommit = pins.sourceRevisions['starry-cli'] === 'f'.repeat(40) ? 'e'.repeat(40) : 'f'.repeat(40);
  assert.throws(() => checkPublishedCliSource(pins.sourceRevisions, otherCommit), /matching real release artifact/);
});

test('workspace lock refuses duplicate fields before source checks', () => {
  assert.deepEqual(parseWorkspaceReleaseLock(JSON.stringify(lock())), lock());
  assert.throws(() => parseWorkspaceReleaseLock('{"schema_version":1,"schema_version":1,"repositories":{}}'), /Duplicate App release lock key/);
  assert.throws(() => parseWorkspaceReleaseLock('{"schema_version":1,"repositories":{"starry-cli":"a","starry-cli":"b"}}'), /Duplicate App release lock key/);
});

test('explicit workspace root never silently uses the formal sibling checkout', () => {
  const defaultRoot = resolve('ordinary-sibling');
  const picked = resolve('selected-terminal');
  assert.deepEqual(parseReleaseArgs(['--workspace'], defaultRoot), { workspace: true, release: false, appRoot: defaultRoot });
  assert.deepEqual(parseReleaseArgs(['--workspace', '--app-root', picked], defaultRoot),
    { workspace: true, release: false, appRoot: picked });
  for (const args of [['--app-root', picked], ['--workspace', '--app-root', 'relative'],
    ['--workspace', '--app-root'], ['--workspace', '--workspace'], ['--bogus']]) {
    assert.throws(() => parseReleaseArgs(args, defaultRoot), /--app-root|duplicate release argument/);
  }
  assert.throws(() => checkWorkspace(picked), /ENOENT|Missing repository/);
});

test('plugin, host and Dart graph gates enforce the final contract on their own typed fixtures', () => {
  // Actual DSH owner adapter is migrated separately. This fixture checks the
  // gate itself, not stock host or the still-in-flight package peers.
  const peerDependencies = Object.fromEntries(['session', 'session-store', 'session-data', 'storage-domain', 'tools']
    .map(peer => ['@deepseek-ai/dsh-' + peer, pins.host]));
  const pkg = { version: pins.plugin, peerDependencies };
  const lock = { version: pkg.version, packages: { '': { ...pkg } } };
  checkPlugin(pkg, lock);
  assert.throws(() => checkPlugin({ ...pkg, version: '0.0.0' }, lock), /version drift/);
  const wrongPeers = { ...peerDependencies, '@deepseek-ai/dsh-session': '*' };
  assert.throws(() => checkPlugin({ ...pkg, peerDependencies: wrongPeers }, { ...lock, packages: { '': { ...pkg, peerDependencies: wrongPeers } } }), /peer drift/);
  const source = 'git+https://github.com/BiluoViS/starry_prompt_compiler.git?rev='+pins.compiler+'#'+pins.compiler;
  const args = ['starry-prompt-compiler = { rev = "'+pins.compiler+'" }', 'source = "'+source+'"',
    { source }, { rust: { native_compiler: pins.compilerBuild } }];
  checkHost(...args);
  for (const [i, bad] of ['', '', { source: 'wrong' }, { rust: {} }].entries()) assert.throws(() => checkHost(...args.with(i, bad)), /drift/);
  checkDartPackageGraph({ 'pubspec.yaml': 'dependencies:\n  ffi: ^2.1.0' });
  for (const source of ['dependencies:\n  starry_prompt_compiler:\n    path: ../starry_prompt_compiler',
    'packages:\n  "starry_prompt_compiler":\n    source: path']) {
    assert.throws(() => checkDartPackageGraph({ pubspec: source }), /retired Dart compiler dependency/);
  }
});
