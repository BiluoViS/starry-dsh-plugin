// Isolated Electron driver for the synthetic and captured Host cases in installed-role-core.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installDiscoveryFixture } from './device-host-discovery-fixture.mjs';

const electron = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
export const hasDesktopHooks = existsSync(electron);

export function exerciseInstalledHooks(input) {
  return exerciseDesktopRun(input, import.meta.url, /verified installed production hooks/);
}

export function exerciseDesktopCutover(input) {
  return exerciseDesktopRun(input, new URL('./desktop-role-runner.mjs', import.meta.url), /verified desktop history-only/);
}

async function exerciseDesktopRun(input, script, result) {
  const child = spawn(electron, [fileURLToPath(script), '--isolated-hooks'], {
    env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 30000,
  });
  let log = '';
  child.stdout.on('data', data => { log += data; });
  child.stderr.on('data', data => { log += data; });
  const exit = new Promise((ok, fail) => { child.once('error', fail); child.once('close', ok); });
  child.stdin.end(JSON.stringify(input)); // No credential in subprocess argv, env, or diagnostics.
  assert.equal(await exit, 0, log.replaceAll(input.registration.credential, '[redacted]'));
  assert.match(log, result);
}

if (process.versions.electron && process.argv[2] === '--isolated-hooks') {
  const raw = [];
  for await (const data of process.stdin) raw.push(data);
  const { host: address, registration, edition, skillText } = JSON.parse(Buffer.concat(raw));
  const home = await mkdtemp(join(resolve(tmpdir()), 'starry-device-hooks-'));
  const host = await installDiscoveryFixture(home, address);
  const hostModules = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/';
  const load = specifier => import(hostModules + specifier.split('/')[1] + '/lib/index.js');
  const { Context } = await load('@deepseek-ai/cordis');
  const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
  const { Session, appendPluginRecord } = await load('@deepseek-ai/dsh-session');
  const { createUserMessage } = await load('@deepseek-ai/dsh-llm');
  const { DeviceRoleRuntime } = await import('../lib/dsh/device-role-runtime.js');
  const { apply } = await import('../lib/dsh/index.js');
  const { ROLE_RECORD } = await import('../lib/dsh/role.js');
  const root = new Context();
  root.baseUrl = pathToFileURL(home + '/').href;
  const records = new Map(), warnings = [];
  const credentials = { readRecord: async key => records.get(key), modifyRecord: async () => assert.fail('unexpected grant write'),
    deleteRecord: async () => assert.fail('unexpected grant deletion'), resolve: async () => assert.fail('unexpected cloud credential lookup') };
  const privateRuntime = new DeviceRoleRuntime(fileURLToPath(root.baseUrl), credentials);
  records.set(privateRuntime.credentialKey, { kind: 'grant', payload: { schemaVersion: 1, host, ...registration } });
  const originalFetch = globalThis.fetch;
  let cloudRequests = 0;
  globalThis.fetch = async () => { cloudRequests++; throw new Error('Unexpected Gateway/cloud fetch'); };
  try {
    await root.plugin(ctx => {
      ctx.provide('dshHomePath', (...segments) => join(home, ...segments));
      ctx.provide('credentials', credentials);
      ctx.provide('authorization', { registerFlow: () => () => {} });
      ctx.provide('loader', { internal: { import: load } });
    });
    const skillService = await root.plugin(SkillRegistry);
    await root.plugin(ctx => apply(ctx.extend({ logger: { info() {}, warn(text) { warnings.push(text); } } }), {
      endpointFile: join(home, 'no-endpoint.json'), injectRatio: 0.7, recallMaxCandidates: 0,
    }));
    const { role } = await privateRuntime.prepare(edition, 'isolated-hook-turn');
    const session = Session.create('hook-test');
    appendPluginRecord(session, ROLE_RECORD, role);
    const agent = { id: session.id, session, ctx: root };
    const submitted = createUserMessage({ content: [{ type: 'text', text: 'harbor' }], source: { kind: 'user' } });
    const claim = () => root.parallel('agent/inbox/claimed', { agent, message: submitted, turn: 1 });
    const assemble = (model = 'isolated-test-model') => root.waterfall('system-prompt/assemble', {}, { agent, signal: new AbortController().signal }, async () => ({
      variables: { model }, sections: [{ name: 'host-base', text: 'Native' }],
    }));
    const preStep = () => root.waterfall('agent/pre-step', { agent, messages: [submitted] }, async () => ({ kind: 'enter', messages: [submitted] }));
    await claim();
    const result = await assemble();
    assert.deepEqual(result.sections.map(s => s.name), ['host-base', 'starry:conversation-preset'], warnings.join('\n'));
    assert.match(result.sections[1].text, /Fixed luminous captain/);
    assert.equal(result.sections[1].interpolate, false);
    const decision = await preStep();
    assert.equal(decision.kind, 'enter', warnings.join('\n'));
    assert.match(JSON.stringify([result.sections, decision.messages]), /The harbor gate is violet/);
    const instructions = decision.messages.filter(msg => msg.source?.kind === 'skill-invocation');
    assert.equal(instructions.length, 1, warnings.join('\n'));
    assert.match(instructions[0].id, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    assert.equal(instructions[0].source.name, 'harbor-lantern');
    assert.ok(JSON.stringify(instructions[0].content).includes(skillText));
    assert.equal((await root.skills.list({ scope: {} })).length, 0);
    for (const message of decision.messages) session.append('user/message', message, { surfaceOp: 'append' });
    assert.ok(JSON.stringify(session.deriveMessages()).includes(skillText));
    // Model dispatch is downstream of the returned enter decision. Empty
    // continuations neither replay claims nor append constant returned lore.
    const continuation = (kind = 'enter') => root.waterfall('agent/pre-step', { agent, messages: [] },
      async () => ({ kind, messages: [] }));
    await assemble();
    assert.deepEqual(await continuation(), { kind: 'enter', messages: [] });
    await assemble('continuation-unavailable');
    assert.deepEqual(await continuation(), { kind: 'reject' });
    await assemble('continuation-unavailable');
    assert.deepEqual(await continuation('skip'), { kind: 'skip', messages: [] });

    // Withdrawal between assembly and step admission must also reject.
    await claim();
    assert.equal((await assemble()).sections.at(-1).name, 'starry:conversation-preset');
    await skillService.dispose();
    assert.equal((await preStep()).kind, 'reject', warnings.join('\n'));
    // The same fixed edition and held bytes must not silently run without its required Skill.
    await claim();
    assert.deepEqual((await assemble()).sections.map(s => s.name), ['host-base']);
    assert.equal((await preStep()).kind, 'reject', warnings.join('\n'));
    assert.equal(cloudRequests, 0);
    console.log('verified installed production hooks');
  } finally {
    globalThis.fetch = originalFetch;
    privateRuntime.dispose();
    await root.fiber.dispose();
    if (dirname(home) !== resolve(tmpdir()) || !/^starry-device-hooks-[A-Za-z0-9]{6}$/.test(basename(home))) throw new Error('unexpected scratch');
    await rm(home, { recursive: true, force: true });
  }
}
