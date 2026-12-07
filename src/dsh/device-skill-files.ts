import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { hostedSkillFiles, type BoundSkill } from "./skill-package.js";

/** One private scratch directory per mount, never a runtime cache or an authorization source. */
export class DeviceSkillFiles {
  private root?: string;
  private readonly parent = resolve(tmpdir());
  private count = 0;

  async directory(skill: BoundSkill): Promise<string> {
    const files = hostedSkillFiles(skill); // Validates paths, bounds and closed conditional branches.
    this.root ??= await mkdtemp(join(this.parent, 'starry-device-skills-'));
    // Neither the directory nor its name is supplied by the Skill.
    const directory = join(this.root, String(++this.count));
    await mkdir(directory, { mode: 0o700 });
    for (const file of files) {
      const target = join(directory, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, Buffer.from(file.content, 'base64'), { flag: 'wx', mode: 0o600 });
    }
    return directory;
  }

  async dispose(): Promise<void> {
    const root = this.root;
    if (!root) return;
    if (resolve(root) !== root || dirname(root) !== this.parent || !/^starry-device-skills-[A-Za-z0-9]{6}$/.test(basename(root))) {
      throw new Error('Unexpected native Skill scratch directory');
    }
    await rm(root, { recursive: true, force: true });
  }
}
