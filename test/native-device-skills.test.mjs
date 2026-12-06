import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NativeSkills } from '../lib/dsh/native-skills.js';

const electron = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
if (!process.versions.electron) {
  test('installed device Skill: scoped host parser, allowed subset, revocation, scratch cleanup', { skip: !existsSync(electron) }, async () => {
    const { stdout } = await promisify(execFile)(electron, [fileURLToPath(import.meta.url)], { timeout: 30000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    assert.match(stdout, /verified device skills/);
  });
} else {
  const host = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/';
  const load = specifier => import(host + specifier.split('/')[1] + '/lib/index.js');
  const { Context } = await load('@deepseek-ai/cordis');
  const { SkillRegistry } = await load('@deepseek-ai/dsh-skill');
  const ctx = new Context();
  const agent = {}, unrelated = {};
  const file = (path, s) => ({ path, media_type: 'text/markdown', content: Buffer.from(s).toString('base64') });
  const skill = { id: 'one', skill_id: 'one', enabled: true, required: true, activation: 'always', load_mode: 'eager',
    skill_snapshot: { hosted_eager_paths: ['references/allowed.md'], required_tools: ['example_tool'],
      conditional_paths: { locked: { requires_condition: 'locked', files: ['references/secret.md'] } },
      files: [file('SKILL.md', '---\nname: device-fixed\ndescription: Device role\n---\nHIDDEN_MAIN_BODY'),
        file('references/allowed.md', 'FIXED_FILE'), file('references/secret.md', 'HIDDEN_CONDITIONAL')] } };
  let permitted = false, selected = true, bridge, interrupt;
  const controller = new AbortController();
  const step = { role: { pairingId: 'pair', editionId: 'edition' }, graph: { skills: [skill] }, signal: controller.signal };
  const runtime = { assertStep: async s => s.signal.throwIfAborted(), beginStep: async () => { interrupt?.(); } };
  const check = () => { if (!selected) throw new Error('changed selection'); };
  await ctx.plugin(SkillRegistry);
  const plugin = await ctx.plugin({ inject: ['skills'], apply(c) {
    bridge = new NativeSkills(c, load, (tool, a) => permitted && a === agent && tool === 'example_tool',
      () => { throw new Error('device skills must not use cloud role'); });
  } });
  try {
    await assert.rejects(bridge.mountDevice(agent, step, runtime, check), /必要 Skill/);
    permitted = true;
    await bridge.mountDevice(agent, step, runtime, check);
    assert.equal((await ctx.skills.list({ scope: unrelated })).length, 0);
    assert.equal((await ctx.skills.list()).length, 0);
    const item = await ctx.skills.get('device-fixed', { scope: agent });
    assert.match(item.content, /FIXED_FILE/);
    assert.doesNotMatch(item.content, /HIDDEN/);
    const dir = item.resourceBase.path;
    assert.equal((await stat(dir)).mode & 0o077, 0);
    assert.equal((await stat(join(dir, 'references/allowed.md'))).mode & 0o077, 0);
    await assert.rejects(readFile(join(dir, 'references/secret.md')), { code: 'ENOENT' });
    assert.match((await bridge.renderAlways(agent))[0].text, /FIXED_FILE/);
    permitted = false;
    assert.equal(await ctx.skills.get('device-fixed', { scope: agent }), undefined);
    await assert.rejects(bridge.renderAlways(agent), /工具权限/);
    permitted = true;
    interrupt = () => { selected = false; };
    assert.equal(await ctx.skills.get('device-fixed', { scope: agent }), undefined);
    selected = true;
    await assert.rejects(bridge.renderAlways(agent), /changed selection/);
    await bridge.remove(agent);
    await assert.rejects(stat(dir), { code: 'ENOENT' });
    selected = true; interrupt = undefined;
    let entered, resume;
    const entering = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { resume = resolve; });
    const late = bridge.mountDevice(agent, step, { ...runtime, assertStep: async () => { entered(); await gate; } }, check);
    await entering;
    await bridge.remove(agent);
    resume();
    await assert.rejects(late, /已经取消/);
    assert.equal(await ctx.skills.get('device-fixed', { scope: agent }), undefined);
    await bridge.mountDevice(agent, step, runtime, check);
    controller.abort();
    assert.equal(await ctx.skills.get('device-fixed', { scope: agent }), undefined);
    console.log('verified device skills');
  } finally {
    await bridge.dispose();
    await plugin.dispose();
  }
}
