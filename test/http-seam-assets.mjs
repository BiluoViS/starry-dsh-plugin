import { writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeHttpSeamAssets(directory) {
  const card = {
    spec: "chara_card_v2", spec_version: "2.0",
    data: {
      name: "陆离",
      description: "陆离是岚港观测站的值守员，负责抄录潮表和巡查灯具。",
      personality: "细心，回答直接。",
      scenario: "陆离在观测站整理交接单。",
      first_mes: "你想先看潮位读数，还是去堤上看看？",
      mes_example: "", creator_notes: "Starry 原创 HTTP 联调素材。",
      system_prompt: "根据角色资料回答。", post_history_instructions: "",
    },
  };
  writeFileSync(join(directory, "atlas-watcher.card.json"), JSON.stringify(card));
  const books = [
    ["atlas-observatory", 8, "观测站"],
    ["atlas-crews", 8, "记录组"],
    ["atlas-weather", 6, "蓝雾"],
  ];
  for (const [id, count, topic] of books) {
    const book = {
      name: topic, scan_depth: 4, recursive_scanning: false,
      entries: Array.from({ length: count }, (_, index) => ({
        id: index + 1, keys: [index === 1 ? topic : `${topic}记录${index + 1}`],
        content: index === 0 ? `${topic}的交接记录必须由值守员核对。` :
          `${topic}记录${index + 1}用于比较本班潮位和灯具状态。`,
        enabled: true, constant: index === 0, selective: false,
        insertion_order: index + 1, case_sensitive: false,
        position: "before_char", extensions: {},
      })),
    };
    writeFileSync(join(directory, `${id}.worldbook.json`), JSON.stringify(book));
  }
  const binding = join(directory, "asset-binding.json");
  writeFileSync(binding, JSON.stringify({
    cards: [{ id: "atlas-watcher", file: "atlas-watcher.card.json" }],
    worldbooks: books.map(([id]) => ({ id, file: `${id}.worldbook.json` })),
  }));
  return binding;
}
