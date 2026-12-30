import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseInputs as pins } from '../lib/dsh/release-inputs.js';

const read = name => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const json = name => JSON.parse(read(name));

export const COMPILER_GIT = 'https://github.com/BiluoViS/starry_prompt_compiler.git';
export const REQUIRED_HOST_COMPILER_CRATES = [
  'crates/starry-engine',
  'crates/starry-prompt-preview',
];
export const RETIRED_HOST_CRATES = [
  'crates/starry-runtime-core',
];

function stripTomlComment(line) {
  let quote = '';
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = '';
      }
    } else if (quote === "'") {
      if (ch === "'") quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function hasCompilerDependency(cargo) {
  for (const rawLine of cargo.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (/^\[[^\]]*\bstarry-prompt-compiler\b[^\]]*\]$/.test(line)
        || /^starry-prompt-compiler\s*[.=]/.test(line)) {
      return true;
    }
  }
  return false;
}

export function parseRustWorkspaceMembers(workspaceCargo) {
  assert.equal(typeof workspaceCargo, 'string', 'Cargo workspace manifest drift');
  let section = '';
  let collecting = false;
  let foundMembers = false;
  let buffer = '';
  for (const rawLine of workspaceCargo.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      assert.ok(!collecting, 'Cargo workspace members drift: unterminated members list');
      section = header[1].trim();
      continue;
    }
    if (section !== 'workspace') continue;
    if (!collecting) {
      const start = line.match(/^members\s*=\s*\[(.*)$/);
      if (!start) continue;
      foundMembers = true;
      const rest = start[1];
      const close = rest.indexOf(']');
      if (close !== -1) {
        buffer = rest.slice(0, close);
        break;
      }
      buffer = rest;
      collecting = true;
      continue;
    }
    const close = line.indexOf(']');
    if (close !== -1) {
      buffer += ' ' + line.slice(0, close);
      collecting = false;
      break;
    }
    buffer += ' ' + line;
  }
  assert.ok(foundMembers && !collecting, 'Cargo workspace members drift: missing or unterminated members list');
  const members = buffer
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
    .map(item => {
      const match = item.match(/^"([^"]+)"$|^'([^']+)'$/);
      assert.ok(match, `Cargo workspace members drift: invalid member ${item}`);
      const member = match[1] ?? match[2];
      assert.ok(
        !member.startsWith('/') && !member.includes('\\') && !member.split('/').includes('..'),
        `Cargo workspace members drift: unsafe member path ${member}`,
      );
      return member;
    });
  assert.ok(members.length > 0, 'Cargo workspace members drift: empty members list');
  assert.equal(new Set(members).size, members.length, 'Cargo workspace members drift: duplicate member');
  for (const retired of RETIRED_HOST_CRATES) {
    assert.ok(!members.includes(retired), `retired Cargo workspace member: ${retired}`);
  }
  for (const required of REQUIRED_HOST_COMPILER_CRATES) {
    assert.ok(members.includes(required), `missing active compiler workspace member: ${required}`);
  }
  return members;
}

export function collectHostCompilerManifests(workspaceCargo, readMemberManifest) {
  const members = parseRustWorkspaceMembers(workspaceCargo);
  const manifests = {};
  if (hasCompilerDependency(workspaceCargo)) {
    manifests['rust/Cargo.toml'] = workspaceCargo;
  }
  for (const member of members) {
    const relPath = `${member}/Cargo.toml`;
    const source = readMemberManifest(relPath);
    if (REQUIRED_HOST_COMPILER_CRATES.includes(member) || hasCompilerDependency(source)) {
      manifests[`rust/${relPath}`] = source;
    }
  }
  return manifests;
}

function checkCompilerCargoPin(cargo, label) {
  assert.equal(typeof cargo, 'string', `Cargo revision drift (${label}): missing manifest`);
  const allowedSection = label === 'rust/Cargo.toml' ? 'workspace.dependencies' : 'dependencies';
  let section = '';
  const declarations = [];
  for (const rawLine of cargo.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1].trim();
      assert.ok(!/\bstarry-prompt-compiler\b/.test(section),
        `Cargo revision drift (${label}): table form [${section}] is not allowed`);
      continue;
    }
    if (/^starry-prompt-compiler\s*[.=]/.test(line)) {
      assert.equal(section, allowedSection,
        `Cargo revision drift (${label}): starry-prompt-compiler must be declared in [${allowedSection}]`);
      declarations.push(line);
    }
  }
  assert.equal(declarations.length, 1,
    `Cargo revision drift (${label}): expected one starry-prompt-compiler pin`);
  const inline = declarations[0].match(/^starry-prompt-compiler\s*=\s*\{([^}]*)\}$/);
  assert.ok(inline, `Cargo revision drift (${label}): expected inline git/rev pin`);
  const entries = {};
  for (const part of inline[1].split(',').map(item => item.trim()).filter(Boolean)) {
    const pair = part.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"$/);
    assert.ok(pair, `Cargo revision drift (${label}): unsupported pin attribute ${part}`);
    assert.ok(!(pair[1] in entries), `Cargo revision drift (${label}): duplicate pin attribute ${pair[1]}`);
    entries[pair[1]] = pair[2];
  }
  assert.deepEqual(Object.keys(entries).sort(), ['git', 'rev'],
    `Cargo revision drift (${label}): pin must specify only git and rev`);
  assert.equal(entries.git, COMPILER_GIT, `Cargo git source drift (${label})`);
  assert.equal(entries.rev, pins.compiler, `Cargo revision drift (${label})`);
}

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
  const source = `git+${COMPILER_GIT}?rev=${pins.compiler}#${pins.compiler}`;
  assert.equal(provenance.source, source, 'compiler provenance drift');
  const manifests = typeof cargo === 'string'
    ? [['Cargo.toml', cargo]]
    : cargo && typeof cargo === 'object' && !Array.isArray(cargo)
      ? Object.entries(cargo)
      : [];
  assert.ok(manifests.length > 0, 'Cargo revision drift: at least one Cargo.toml manifest is required');
  for (const [label, manifest] of manifests) {
    checkCompilerCargoPin(manifest, label);
  }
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
    const hostManifests = collectHostCompilerManifests(
      read('../starry/rust/Cargo.toml'),
      relPath => read(`../starry/rust/${relPath}`),
    );
    checkHost(
      hostManifests,
      read('../starry/rust/Cargo.lock'),
      json('../starry/rust/prompt-compiler-source.json'),
      json('../starry/docs/contracts/workspace-components-v1.json'),
    );
    console.log(`Verified workspace host manifests: ${Object.keys(hostManifests).join(', ')}`);
  }
  console.log(`Verified plugin ${pins.plugin}, peers ${pins.host}, CLI ${pins.cli}`);
}
