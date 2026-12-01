export interface SkillFile {
  path: string;
  media_type: string;
  content: string;
}

export interface BoundSkill {
  id: string;
  character_id: string;
  skill_id: string;
  enabled: boolean;
  activation: "always" | "on_demand" | "manual";
  required: boolean;
  sort_order: number;
  purpose: string;
  load_mode: "eager" | "conditional_only";
  skill_snapshot: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Skill 固定快照不完整");
  return value as Record<string, unknown>;
}

export function skillFiles(snapshot: Record<string, unknown>): SkillFile[] {
  if (!Array.isArray(snapshot.files) || snapshot.files.length > 256) throw new Error("Skill 文件清单无效");
  const paths = new Set<string>();
  let size = 0;
  const files = snapshot.files.map(raw => {
    const file = record(raw);
    if (typeof file.path !== "string" || !file.path || file.path.trim() !== file.path || file.path.length > 1024 ||
        /[\\:<>\"|?*\x00-\x1f\x7f]/.test(file.path) ||
        file.path.split("/").some(part => !part || part === "." || part === ".." ||
          /[. ]$/.test(part) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)) ||
        paths.has(file.path.toLowerCase()) || typeof file.media_type !== "string" ||
        typeof file.content !== "string" || Buffer.from(file.content, "base64").toString("base64") !== file.content) {
      throw new Error("Skill 文件路径、重复项或字节编码无效");
    }
    paths.add(file.path.toLowerCase());
    size += Buffer.byteLength(file.content, "base64");
    if (size > 4 << 20) throw new Error("Skill 文件包超过限制");
    return file as unknown as SkillFile;
  });
  const main = files.find(file => file.path === "SKILL.md");
  if (!main) throw new Error("Skill 缺少 SKILL.md，请补齐后重新准备");
  new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(main.content, "base64"));
  const eager = textList(snapshot.eager_paths);
  const hosted = snapshot.hosted_eager_paths === undefined
    ? [] : explicitPaths(snapshot.hosted_eager_paths);
  const conditional = conditionalFiles(snapshot);
  if (new Set(eager).size !== eager.length ||
      new Set(hosted).size !== hosted.length ||
      conditional.some(path => eager.includes(path) || hosted.includes(path) || path === "SKILL.md")) {
    throw new Error("Skill 装载路径重复或重叠");
  }
  for (const path of [...eager, ...hosted, ...conditional]) {
    const file = files.find(file => file.path === path);
    if (!file) throw new Error(`Skill 缺少预加载文件：${path}`);
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64"));
  }
  textList(snapshot.required_tools);
  validateLoadingDeclarations(snapshot, main);
  return files;
}

function orderedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(record(value)).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, entry]) => [key, orderedJson(entry)]));
  }
  return value;
}

function loadingValue(key: string, value: unknown): unknown {
  if (key !== "conditional_paths") return key === "hosted_eager_paths" ? explicitPaths(value) : textList(value);
  return Object.fromEntries(Object.entries(record(value ?? {})).map(([id, raw]) => {
    const branch = record(raw);
    return [id, { requires_condition: branch.requires_condition, files: explicitPaths(branch.files),
      requires_conditions: textList(branch.requires_conditions) }];
  }));
}

function validateLoadingDeclarations(snapshot: Record<string, unknown>, main: SkillFile): void {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(main.content, "base64"));
  const lines = source.trimStart().split("\n");
  if (lines[0]?.trim() !== "---") return;
  const seen = new Set<string>();
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    if (/^[ \t]/.test(line)) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    if (!["eager_paths", "hosted_eager_paths", "conditional_paths"].includes(key)) continue;
    if (seen.has(key)) throw new Error("Skill 装载声明重复");
    seen.add(key);
    const value: unknown = JSON.parse(line.slice(colon + 1).trim());
    if (value === null ||
        JSON.stringify(orderedJson(loadingValue(key, value))) !==
        JSON.stringify(orderedJson(loadingValue(key, snapshot[key])))) {
      throw new Error("Skill 装载声明与固定快照不一致");
    }
  }
}

function explicitPaths(raw: unknown): string[] {
  if (raw === undefined || raw === null) throw new Error("Skill 需要显式路径数组");
  return textList(raw);
}

function conditionalFiles(snapshot: Record<string, unknown>): string[] {
  if (snapshot.conditional_paths === undefined) return [];
  const result: string[] = [];
  for (const [id, raw] of Object.entries(record(snapshot.conditional_paths))) {
    const branch = record(raw);
    const files = explicitPaths(branch.files);
    if (branch.requires_condition !== id || !id || !files.length) {
      throw new Error("Skill 条件声明无效");
    }
    textList(branch.requires_conditions);
    result.push(...files);
  }
  if (new Set(result).size !== result.length) throw new Error("Skill 条件文件重复");
  return result;
}

export function hostedSkillPaths(skill: BoundSkill): string[] {
  if (skill.load_mode === "conditional_only") return [];
  return skill.skill_snapshot.hosted_eager_paths === undefined
    ? textList(skill.skill_snapshot.eager_paths)
    : explicitPaths(skill.skill_snapshot.hosted_eager_paths);
}

/** No trusted save-state provider is registered in DSH: conditional files
 * remain closed. Chat text and native manual invocation cannot unlock them. */
export function hostedSkillFiles(skill: BoundSkill): SkillFile[] {
  const files = skillFiles(skill.skill_snapshot);
  const admitted = hostedSkillPaths(skill);
  const conditional = new Set(conditionalFiles(skill.skill_snapshot));
  if (skill.skill_snapshot.hosted_eager_paths === undefined && skill.load_mode === "eager") {
    return files.filter(file => !conditional.has(file.path));
  }
  const main = files.find(file => file.path === "SKILL.md")!;
  const source = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(main.content, "base64"));
  const lines = source.split("\n");
  const first = lines.findIndex(line => line.trim().length > 0);
  const last = lines.findIndex((line, index) => index > first && line.trim() === "---");
  if (first < 0 || lines[first]!.trim() !== "---" || last < 0) throw new Error("Skill 缺少有效 frontmatter");
  const frontmatter = lines.slice(0, last + 1).join("\n") + (last < lines.length - 1 ? "\n" : "");
  return [
    { ...main, content: Buffer.from(frontmatter).toString("base64") },
    ...files.filter(file => file.path !== "SKILL.md" && admitted.includes(file.path)),
  ];
}

export function textList(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some(value => typeof value !== "string" || !value)) {
    throw new Error("Skill 依赖或文件声明无效");
  }
  return raw as string[];
}

export function boundSkill(id: string, raw: unknown, characterId: string): BoundSkill {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error("Skill 绑定标识无效");
  const data = record(raw);
  const recommended = data.recommended_config == null ? {} : record(data.recommended_config);
  const config = Object.fromEntries(Object.entries({ ...recommended, ...Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== null && value !== undefined),
  ) }));
  if (data.character_id !== characterId || typeof data.skill_id !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.skill_id)) {
    throw new Error("Skill 绑定身份不一致");
  }
  const snapshot = record(data.skill_snapshot);
  const enabled = config.enabled ?? true;
  const activation = config.activation ?? "always";
  const required = config.required ?? false;
  const order = config.sort_order ?? 0;
  const purpose = config.purpose ?? "";
  const loadMode = config.load_mode ?? "eager";
  if (typeof enabled !== "boolean" || typeof required !== "boolean" ||
      !["always", "on_demand", "manual"].includes(String(activation)) ||
      typeof order !== "number" || !Number.isSafeInteger(order) || typeof purpose !== "string" ||
      !["eager", "conditional_only"].includes(String(loadMode))) {
    throw new Error("Skill 触发配置无效");
  }
  if (enabled) skillFiles(snapshot);
  return { id, character_id: characterId, skill_id: data.skill_id, enabled,
    activation: activation as BoundSkill["activation"], required, sort_order: order,
    purpose, load_mode: loadMode as BoundSkill["load_mode"], skill_snapshot: snapshot };
}
