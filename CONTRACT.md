# Starry × DeepSeek Harness 注入契约 v1

> 基线文档。定稿于 2026-08-17 讨论：本机改写服务、单一 key、发现文件自动配置、fail-open。
> 改动需走讨论，[one-way] 项改动代价高，改前先对齐。

## 0. 定位

Starry = 任意 LLM 对话的中间件。DeepSeek Harness（DSH）是首个落地宿主：
DSH 插件挂在官方 `llm/stream` waterfall 缝上，把请求打给本机 Starry 服务，
Starry 用已写好的 Dart 重排引擎整包重排（多位置注入 + 段落重排），返回后插件放行。
Starry 不碰真实 LLM 调用、不存对话内容。

## 1. 端点

```
POST http://127.0.0.1:<port>/v1/rewrite
Host: 127.0.0.1                     # 回环校验，防 DNS rebinding
Authorization: Bearer <starry-platform-key>
X-Starry-Api-Version: 1             # 契约版本；不匹配 → 400
Content-Type: application/json
```

`<port>` 来自发现文件（见 §4），默认 44777。

## 2. 请求体 [one-way]

```json
{
  "characterCardId": "ailore-1-6-251015",
  "worldbookIds": ["ailore-1-6-251015", "lore-shared-geo-01"],
  "messages": [
    { "id": "starry:sess-42:0", "role": "system", "content": [ { "type": "text", "text": "..." } ] },
    { "id": "msg-7f3a", "role": "user", "content": [ ... ] },
    { "id": "msg-9c1b", "role": "assistant", "content": [ ... ] }
  ],
  "budget": {
    "contextWindow": 131072, "currentEstimate": 40000, "injectRatio": 0.7,
    "charsPerToken": 4, "blockOverhead": 4, "messageOverhead": 4
  }
}
```

- `characterCardId` 可选；空则不注入角色卡。
- `worldbookIds` 可选，**数组**；空数组或缺失 = 不注入世界书。`characterCardId` 空且 `worldbookIds` 空 = 恒等改写。
  - **数组顺序不构成书级优先级**：它不决定整本世界书的取舍，也不参与分预算 —— 没有「按书切预算」这回事。
  - 它**仅**是条目的摊平顺序：该顺序落到每个条目的 `sourceOrder` 上，而 `sourceOrder` 在准入比较器里排在倒数第二（见 §3.5），所以数组顺序只在条目 `insertion_order` 相同时作为 tie-break 生效。
  - **端点壳的硬约束**：必须严格按数组顺序确定性摊平。若用 map/set 迭代加载条目，`sourceOrder` 就会不稳定，同一组输入产出不同的注入顺序，而且不会报错 —— fail-open（§7）会把这种漂移静默掩盖掉。
- `budget` 可选 [two-way]：见 §3.5。缺失（其他宿主）→ 核心宽松处理，不裁注入。
- `messages` 是**中立 / 宿主无关形态**（与 `src/client/types.ts` 头注同一口径：每个宿主适配器都归一化进出这个形态）。它不是任何单一宿主的内部结构；**wire 级展开是宿主适配器的职责，不是契约的职责**。
  - 元素 = `{ id, role, content: blocks[], source? }`，`role ∈ system | user | assistant`
  - `id` **必填**：宿主的消息身份。核心不得解释或修改，但**必须原样透传**（见 §3）。DSH 侧由插件保证始终提供 —— 自身缺失时合成稳定 id。
    - **合成规则**：宿主未提供 id（或 id 为空）时，插件侧 `ensureMessageIds`（`src/dsh/index.ts`）合成 `starry:<sessionId|nosession>:<数组下标>` 填充，以满足 `id` 必填。宿主已提供的 id **一律优先**，插件**永不改写**它。
    - **稳定性边界 —— 合成 id 是位置化（positional）的占位符，不是持久身份**：它只保证**同一请求内唯一**，以及同一会话的重复请求里位置不变时保持稳定。**一旦历史被编辑、删除或重排，同一条逻辑消息的合成 id 就会变化，且不会有任何报错。**
    - 因此合成 id **不得**被任何一侧（Starry 核心侧、端点壳侧）当作跨请求稳定的持久身份使用。点名禁止的用途：**缓存键**、**变量作用域键**、**账本对账 / 落库主键**。这类误用不会立刻失败，只会在用户编辑历史后开始产出错乱数据。需要真正持久身份的场景，**只能依赖宿主自己提供的 id**。
  - 块类型：`text` / `reasoning` / `tool-call` / `tool-result`
  - **工具结果不是独立 `role:"tool"`**，是 user 消息里的 `tool-result` 块（wire 层才展开）
- 宿主适配层负责：`options.system` 渲染为数组首条 system 消息，`options.messages` 原样追加。

### 2.1 请求体只接受复数 `worldbookIds` [one-way]

请求体**只有**复数 `worldbookIds: string[]`，没有单值字段。已装插件的协议层只发复数形态，也没有任何 caller 在请求体里发单值，所以核心**不需要**为单值请求字段做兼容。契约版本 `X-Starry-Api-Version` 保持 `1`（删掉一个从未被发送的可选字段不构成破坏性变更）。

**别和「设置键迁移」搞混**：DSH 插件设置里的老键 `characterCardId` / `worldbookId` 依然存在，依然要在读取时折进 `defaultCharacterCardId` / `defaultWorldbookIds`（见 §10 与 `src/dsh/index.ts` 的 `migrateSettings`）。那是宿主侧的**用户设置迁移**，与本节讲的请求体形态是两件事 —— 不要因为本节删掉了单值请求字段，就去动那段迁移逻辑，删了会破坏老用户的设置。


## 3. 核心操作语义（装配引擎的输入模型）

- **数组级**：按 `role` 找锚点，插/删/移/重排 message 条目。重排对话内容用 `user` / `assistant` 条目。
- **system 段落**：system 条目的 text 块可拆分、排序、合并。
- **规则 [one-way]**：所有 `role:"system"` 条目构成 system 段落组，还原时按序 `\n\n` 拼回 `options.system`（wire 上恒在最前）。想插在对话中间的非 system 内容，**用 `role:"user"`**（角色卡通用惯例：世界书条目 = 用户侧上下文），这是通用语义，不是 DSH 特例。
- **块内部 opaque**：`tool-call` 的 id/arguments、`tool-result`、`reasoning`、`id`、`source` —— 核心**不得解释或修改**，但**必须原样透传**。措辞刻意不写成「不得读取」：透传本身就要求核心读到这些字段并带回去，禁止的是「解释它的含义」和「改写它」，不是「看见它」。消息身份（`id`）正是靠这条义务从宿主穿过核心再回到宿主。
  - **透传 ≠ 可当持久身份用**：透传义务只保证 `id` 原样回到宿主，**不保证 `id` 跨请求稳定**。宿主未提供 id 时插件合成的 `starry:<sessionId|nosession>:<数组下标>` 是位置化占位符：仅在同一请求内唯一，历史一经编辑 / 删除 / 重排就会漂移，且静默无报错（见 §2）。所以核心与端点壳**不得**拿 `id` 做缓存键、变量作用域键、账本对账 / 落库主键 —— 这类误用不会立刻报错，只会在用户编辑历史后产出错乱数据。需要持久身份时只能依赖宿主自己提供的 id。

## 3.5 预算与裁剪

**背景**：DSH 的压缩决策（pre-step 检查，`thresholdRatio=0.8` × contextWindow）只看 session 内容，注入发生在 waterfall、不进 DSH 估算。所以注入是 DSH 的盲区：不会触发压缩，但真实占用 wire 上下文，可能把请求推出窗口导致 provider 溢出。**预算这道防线只能由核心守**。

**budget 语义**：
- `contextWindow`：模型上下文窗口（插件从 DSH 拿）
- `currentEstimate`：DSH 对当前请求的估算（`ctx.tokenMeter.measure`，含 system+tools）
- `injectRatio`：注入预算比例（插件配置，默认 0.7；用户可调）
- `charsPerToken` / `blockOverhead` / `messageOverhead`：可选，token 估算常数；缺失时取 DSH 现规则默认值 `4 / 4 / 4`

**核心规则**：
```
可注入额度 = min(0.8 × contextWindow, injectRatio × contextWindow) − currentEstimate − 安全余量(5%)
注入后估算 ≤ 额度上限；超了先按粗粒度顺序裁：世界书条目 → 角色卡段落 → 不注入
（世界书条目内部按下面的完整排序键决定先后）
```

**世界书条目的准入 / 裁剪排序键（完整链）** —— Dart 核心 `world_info_budget_admission.dart` 的 `_compareWorldInfoBudgetPriority`：

```
mandatory → ignoreBudget → tier → injectionOrder → sourceOrder → id
```

- 前四级决定「谁更该留下」；**末两级（`sourceOrder` → `id`）才是多本世界书实际先后的决定者** —— 前面各级全部打平时，先后完全由 `sourceOrder` 定，再由 `id` 兜底保证全序（不留不确定性）。
- `sourceOrder` 由 `prompt_execution_planner.dart` 赋值为 `1200 + 条目在摊平列表中的下标`；摊平顺序 = 端点壳按 `worldbookIds` 数组顺序加载条目的顺序（见 §2 对端点壳的硬约束）。
- `injectionOrder` 即条目的 `insertion_order`，**升序**生效（`world_info_matcher.dart` 有测试 `results sorted ascending by insertionOrder`）。
- **不要声称与 SillyTavern 一致**：Dart 核心里 `entryOrder`（承接 ST 的 `order`）与 `groupWeight`（承接 ST 的 `weight`）**不被任何比较器读取**，真正生效的是升序的 `insertionOrder`；而 ST 的 `order` 是降序。照搬 ST 的直觉会得出相反的先后。
- token 估算口径**由请求体给定，不写死在核心里**：`budget.charsPerToken` / `budget.blockOverhead` / `budget.messageOverhead`，缺失时取 DSH 现规则默认值 `chars/4 + 每块 4 + 每消息 4`。核心必须与宿主的 token 口径一致 —— 换宿主就要换口径，所以这三个常数是**数据**而不是实现里的字面量。核心按此口径复刻，裁剪即权威，无需事后检查、无需重发
- 裁剪是**正常输出**（`injected: true/false, trimmed: true/false` 只作日志），不是错误
- 偏差穿透尾部风险：provider 报溢出 → DSH 自带恢复路径（pruner → compact → retry）兜底，插件不掺和

## 4. 发现文件（端口 + key 一体化）

Starry app 启动时（用户已登录）：

- 确保 key 存在；不存在则生成（平台 key，`sk-starry-` 前缀 + ≥32 位）
- 连同实际端口写入约定路径，权限 0600：

```
macOS:   ~/Library/Application Support/Starry/endpoint.json
Windows: %APPDATA%\Starry\endpoint.json

{ "port": 44777, "apiKey": "sk-starry-xxxx" }
```

- key 撤销：app 内一键撤销 → 换新 key 重写发现文件；插件请求 401 → fail-open + 日志提示，下次探测自动换新。

## 5. 首次授权流程（pending-auth，无 HTTP 接口）

1. 插件启动 → 读发现文件：
   - 有 key → 正常注入
   - 无 key → 写 `pending-auth.json`（pluginId、插件名、时间戳）到 Starry 数据目录 → fail-open 照常放行
2. Starry app 检测到 pending（启动扫 + 文件监听）→ 弹窗三选一：
   - ① 创建新 key 并填入（app 生成 → 写发现文件 → 删 pending）
   - ② 填入已有 key（脱敏尾号列表，用户选一把）→ 同上
   - ③ 暂不 → 删 pending，插件保持 fail-open
3. 插件每次请求前轻量重读发现文件（mtime 检查），拿到 key 即恢复注入。

**安全边界**：创建/选 key 的动作只在 app 进程内；HTTP 上没有任何 key 创建接口。
恶意网页能发 HTTP 但读不了文件系统，写不了 pending、读不到 key，被挡。
app 侧记录授权清单（pluginId ↔ 时间），UI 可查、可一键撤销。

## 6. 响应

```json
200
{
  "messages": [ ... ]
}
```

同构数组，**全量返回**（不搞增量/diff）；插件整体替换，无合并逻辑。

## 7. 错误语义（全部 fail-open）

| 情况 | 返回 | 插件动作 |
|---|---|---|
| 成功 | 200 | 还原后用重排结果放行 |
| schema 错 / 版本不匹配 | 400 | 放行 + 日志警告 |
| key 无效 | 401 | 放行 + 日志警告（提示重新授权） |
| cardId / worldbookIds 中任一不存在 | 404 | 放行 + 日志警告 |
| 超时（300ms）/ 网络错 / 5xx | — | 静默放行 |

fail-open 原则：**Starry 挂了绝不能影响用户正常对话**。

## 8. 插件还原规则

- 返回数组里所有 `role:"system"` 条目 → 按序 `\n\n` 拼回 `options.system`
- 其余条目 → 按序放回 `options.messages`
- `options` 可能是冻结对象：插件构造新对象 `{ ...options, system, messages }`，条目引用复用。

## 9. 配置与旋钮（三层，能力递进）

| 层 | 用户 | 旋钮 | 位置 | 默认 |
|---|---|---|---|---|
| 1 | 普通用户 | `injectRatio`（滑块） | DSH 设置界面 → Starry 插件（schema 自动渲染表单） | 0.7 |
| 2 | 极客用户 | `thresholdRatio` / `retainRatio`（及 `modelPolicies` 按模型覆盖） | `~/.dsh/profiles/<name>/cordis.patch.yml`（或 `--patch` 叠加层） | 0.8 / 0.16 |
| 3 | 开发者 | 注入优先级、世界书激活、裁剪策略 | Starry Dart 核心代码 | — |

- 分层是架构的自然产物，不是额外设计：插件只做薄壳（发现文件 + 调 `/v1/rewrite` + 还原），设置 UI 由配置 schema 自动生成；DSH 压缩参数是现有插件配置；深度定制在核心
- 不设计"自适应联动"（Starry 自动触发 DSH 压缩）——两个系统的耦合点不做自动化，旋钮留在人手里，机制保持无状态
- 三个旋钮方向提示：调低 `thresholdRatio`（更早压缩）或调高 `injectRatio` = 注入优先；调大 `retainRatio`（保留更多尾巴）= 对话优先。后两者方向相反，不可同时最大化

## 10. 已锁定的决策（背景）

- 装配核心 = Dart 纯函数，不碰网络/key/会话绑定；只依赖本契约的归一化形态
- 一个核，两种外壳：本插件是 DSH 外壳；非插件宿主（如 Codex）将来走 Rust 真代理外壳，核心不改
- 本机红线：对话内容不出本机；云端只存资产（本地缺才拉一次资产定义）
- ~~首版不做会话级切卡（卡跟着配置定）~~ → **已推翻（2026-08-17）**：改为会话级绑定，设置里的卡/世界书降级为「新会话默认值」，各会话绑定独立。不做 `observe(response)`（schema 留位）
- 插件配置：`defaultCharacterCardId` / `defaultWorldbookIds[]` / `injectRatio` / 手动兜底 `baseUrl`+`apiKey`（发现文件缺失时用）。老键 `characterCardId` / `worldbookId` 读时自动迁移，不回写
- 预算分工：核心守注入预算（budget 字段），DSH 管会话压缩（自带），插件不掺和

## 11. 待办 / 未决

- [ ] Starry 侧 `/v1/rewrite` 端点壳（鉴权 → Dart 核心 → 返回）
- [ ] app 侧发现文件写入 + pending 授权弹窗（①②并行）
- [ ] 插件 npm 包发布方式（`dsh plugin add @starry/dsh-plugin`）
- [ ] 插件配置 schema（injectRatio 滑块声明）
- [ ] 验证路径：装插件 → 聊一句 → 看注入生效
