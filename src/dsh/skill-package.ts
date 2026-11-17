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
  for (const path of textList(snapshot.eager_paths)) {
    const file = files.find(file => file.path === path);
    if (!file) throw new Error(`Skill 缺少预加载文件：${path}`);
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(file.content, "base64"));
  }
  textList(snapshot.required_tools);
  return files;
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
  if (typeof enabled !== "boolean" || typeof required !== "boolean" ||
      !["always", "on_demand", "manual"].includes(String(activation)) ||
      typeof order !== "number" || !Number.isSafeInteger(order) || typeof purpose !== "string") {
    throw new Error("Skill 触发配置无效");
  }
  if (enabled) skillFiles(snapshot);
  return { id, character_id: characterId, skill_id: data.skill_id, enabled,
    activation: activation as BoundSkill["activation"], required, sort_order: order,
    purpose, skill_snapshot: snapshot };
}
