import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CLI_SKILL_NAMES, cliExecutableDigest } from '../lib/dsh/cli-runtime.js';

// A fixture executable for isolated DSH hooks. Real process identity is
// verified separately with the signed distribution and its companion CLI.
export async function installDiscoveryFixture(directory, host) {
  const workspaceRoot = await realpath(directory);
  const binary = join(workspaceRoot, 'starry-cli');
  const reply = { status: 'identity_verified', origin: host.origin, workspace_id: host.workspaceId,
    instance_id: host.instanceId, components_sha256: host.componentsDigest };
  const packageInfo = { version: '1.0.1', releaseId: 'fixture', sourceDigest: 'fixture' };
  const version = { ...packageInfo, deviceHostDiscovery: 1, workspaceHostLayout: 2, workspaceCompilerReceiptAbi: 1, os: process.platform === 'win32' ? 'windows' : process.platform,
    arch: process.arch === 'x64' ? 'amd64' : process.arch };
  await writeFile(binary, `#!/bin/sh
case "$1" in
  --version) printf '%s\\n' '${JSON.stringify({ data: version })}' ;;
  --help) printf '%s\\n' 'fixture help' ;;
  device)
    [ "$2" = host-discover ] && [ "$3" = --workspace ] && [ "$4" = '${workspaceRoot.replaceAll("'", "'\\''")}' ] || exit 2
    printf '%s\\n' '${JSON.stringify(reply)}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  await writeFile(join(workspaceRoot, 'release-manifest.json'), JSON.stringify({
    ...packageInfo, source: { sourceDigest: packageInfo.sourceDigest }, skills: CLI_SKILL_NAMES,
  }));
  await writeFile(join(workspaceRoot, 'file-capabilities.json'), '{}');
  for (const name of CLI_SKILL_NAMES) {
    await mkdir(join(workspaceRoot, name, 'references'), { recursive: true });
    await writeFile(join(workspaceRoot, name, 'SKILL.md'), '[Commands](references/commands.md)');
    await writeFile(join(workspaceRoot, name, 'references', 'commands.md'), 'Test fixture');
  }
  process.env.STARRY_CLI_BIN = binary;
  process.env.STARRY_CLI_SHA256 = await cliExecutableDigest(binary);
  return { ...host, workspaceRoot };
}
