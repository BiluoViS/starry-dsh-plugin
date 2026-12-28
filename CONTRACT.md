# Starry × DeepSeek Harness 注入契约 v1

> 基线文档。定稿于 2026-08-17 讨论：本机注入服务、单一 key、发现文件自动配置、fail-open。
> 改动需走讨论，[one-way] 项改动代价高，改前先对齐。
>
> **变更记录**
> - 2026-08-27 绿地硬切：注入业务端点为 `POST /v1/injections:resolve`。`/v1/plan` 与 `/v1/rewrite` 连同「整包改写」语义一并删除，不保留兼容别名。契约版本仍为 `1`（项目未发布，视为基线重置）。服务实现见 `starry_injection_service`。2026-12-13 角色快照桥新增 `POST /v1/core`，DSH 不再携带 Dart core。

## 0. 定位

Starry = 任意 LLM 对话的中间件。DeepSeek Harness（DSH）是首个落地宿主：
DSH 插件挂在官方 `system-prompt/assemble` 与 `agent/pre-step` 两个 waterfall 上。普通工作区把「本步新用户文本 + 已注入排除集」交给本机 Starry 服务换回**注入计划**（见 §2 / §6）；已准备的角色会话由已配对的 Workspace Host 读取固定版，在 Rust 核心生成计划，
再由插件把角色卡文本放进系统提示词、把世界书条目落成会话事件 —— 内容从会话日志进入模型，满足 DSH 的 model-visible ⟺ logged 约束。
Starry 不碰真实 LLM 调用、不存对话内容。

**服务只回答「该注入什么」，从不改写宿主的请求。** 这条不对称是整个架构的支点：宿主看不到自己的消息数组被动过，因为它压根没被传过去。

> 历史：初版方案挂 `llm/stream` 做整包改写（旧端点 `/v1/rewrite`），实测在 DSH 上不可能生效：waterfall 不接收替换参数、终态回调捕获原始 options，且 agent-loop 要求 model-visible ⟺ logged。该路径与端点均已删除，**不要重新引入**。

## 1. 端点

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/v1/injections:resolve` | 返回**注入计划**（角色卡文本 + 世界书条目），宿主自己把内容落进会话日志与系统提示词 |
| POST | `/api/workspace/v1/library/editions/{edition}/resolve` | 配对 Host 按固定版读取快照，接收 request 和可选 worldInfo |
| POST | `/api/workspace/v1/library/editions/{edition}/compile` | 预览和实际回合共享的 Rust 编译入口 |
| GET | `/v1/health` | 返回服务与登录状态，供宿主渲染状态条（见 §1.1） |
| GET | `/v1/bindings` | 返回**只读**绑定视图（档案、工作区绑定、已打开的库），供宿主说明「为什么没有注入」（见 §1.2）

请求头（三个端点相同）：

```
POST http://127.0.0.1:<port>/v1/injections:resolve
Host: 127.0.0.1                     # 回环校验，防 DNS rebinding
Authorization: Bearer <starry-platform-key>
X-Starry-Api-Version: 1             # 契约版本；不匹配 → 400
Content-Type: application/json      # 仅 resolve 需要；health / bindings 无请求体
```

`<port>` 来自发现文件（见 §4），默认 44777。

**校验顺序（服务侧硬约束）**：版本头**先于**鉴权检查。版本不匹配说明对方讲的是另一套协议，此时回 401 会把调用方引向一个它并不存在的 key 问题。

服务只绑 `127.0.0.1`，不监听任何对外地址。

### 1.1 `GET /v1/health`：四态可区分

**恒返回 200**，登录状态放在 body 里。

```json
{ "status": "ready",
  "account": { "displayName": "…", "accountRef": "<短哈希>" },
  "assets":  { "characterCards": 12, "worldbooks": 4 } }
```

未登录时只有 `{ "status": "not-signed-in" }`，无 `account` / `assets`。

**为什么未登录不回 401**：401 在本契约里只表示「key 不被接受」，插件据此提示用户去重新授权。未登录用同一个码，就会把用户引向一个并不存在的密钥问题。传输层成功与业务状态是两回事，所以后者进 body。

**为什么要返回账号信息**：多账号下切到账号 B 后请求 A 的卡，resolve 返回 404 —— 这与「卡被删了」完全无法区分。`displayName` 是用户确认「连的是我以为的那个账号」的唯一依据。`accountRef` 是脱敏短哈希而非真实 id。插件每轮重新解析角色，不持久缓存角色文本；同时发生且端点、授权、工作区和当前模型相同的请求才合并。Bearer key 本就能读取全部卡与世界书正文，返回昵称不构成额外暴露面。

世界书条目的 uid 必须非空且在同一本书内唯一。来源不满足此约束时服务返回现有 422 `asset_undecodable`，客户端按原失败路径不注入；不接受 200 中的空 uid 或重复身份。

插件把四种结果映射成四条不同建议：

| 情形 | 状态 | 用户该做什么 |
|---|---|---|
| 连接被拒 / 无发现文件 | `offline` | 启动 Starry 主程序 |
| 200 `not-signed-in` | `not-signed-in` | 先登录 |
| 401 | `unauthorized` | 在 Starry 中重新授权 |
| 200 `ready` | `ready` | —（显示账号与资产数） |

**为什么需要这个端点**：resolve 全链路 fail-open（§7），失败时静默放行、只留一行没人看的日志。用户看到的是角色突然忘了自己是谁，而无从判断是没开 app、没登录，还是 key 过期。这四种情形的处置完全不同，所以单独开一个端点把它们区分开。

**探测由插件服务端执行**：浏览器侧是 web 平台模块，够不到回环端口；服务端能测但没有 UI。两边唯一已共享的通道是 `starry` settings namespace，所以能测的一侧把读数发布给能画的一侧。频率为启动一次 + 60s 定时 + **resolve 失败后立即重探**（那正是用户即将察觉异常的时刻，状态条不该还停在 50 秒前的「已连接」）。

### 1.2 `GET /v1/bindings`：只读绑定视图

回答 health 之后的下一个问题。health 说「能不能连上 Starry」，本端点说「这个工作区到底绑了什么、现在能不能服务」。缺了它，设置卡只能报告一个「服务健康但什么都没注入」的状态 —— 那看起来像 Starry 的 bug，实际上多半只是没绑卡。

```json
200
{
  "profiles": [
    { "id": "p1", "name": "Default", "isDefault": true,
      "assets": [ { "locator": "local#character/card-1", "role": "card",
                    "resourceType": "character", "resourceId": "card-1" } ] }
  ],
  "workspaces": [
    { "normalizedPath": "d:\\proj", "profileId": "p1", "displayPath": "D:\\Proj\\" }
  ],
  "openLibraries": ["local"]
}
```

- **只读是结构性的，不是策略说明**。绑定只有一个写入方 —— 拥有安装级数据库的 Flutter 控制面。本端点刻意不提供任何写入面：所有写动词回 **405**（`allow: GET`），且不存在 `/v1/bindings:save` 之类的兄弟路径（回 404）。理由具体而非理论：插件自带的 `settings.bindings` 侧文件已经与自己的会话日志竞争过一次，其文档记下了后果（fork 不跟随、删除留孤儿、两个写入方对「哪个是当前」各执一词）。在这一层再开一个写入面会复现同样的形状，而这里的分歧表现为**加载了错误的角色卡**，不是一条报错。
- `locator` **整条保留**，不拆成裸 id。同一个 character id 可以同时存在于设备库和账号库，「用当前打开的那个库」正是会静默服务错卡的路径；把库留在值里，才能把「绑定指向一个已关闭的库」**报告**出来而不是悄悄重定向。
- `resourceType` / `resourceId` 是**可选**的解码结果，locator 无法解析时服务端省略它们。消费方不得据此过滤条目 —— 一条指向无法解析 locator 的绑定，恰恰是最值得显示给用户的那条。
- `normalizedPath` 是匹配键，**不用于展示**；展示用 `displayPath`。键在 Windows 上做了大小写折叠并去掉了尾部分隔符，把它回显给用户会显得像 app 弄坏了他的路径。
- **消费方不要自己实现路径匹配**。归一化规则归拥有绑定数据库的那一侧所有；在客户端复制一份就等于有了第二个归一化器，而两者恰好会在最要紧的输入上分歧（盘符大小写、尾部分隔符）。
- `openLibraries` 用**库的 wire 值**，账号库形如 `account#<hash>`，**不是**裸 `account`。因此从 locator 取库名必须**从类型分隔符右侧**回退查找 `#`（`<library>#<type>/<id>`，而库本身可含 `#`）；按第一个 `#` 切分会把所有账号库资产误判为「库已关闭」，从而提示用户去打开一个本来就开着的库。
- 一条 locator 命名了不在 `openLibraries` 里的库，即 `library_unavailable`：**配置正确，暂时不可用**，处置建议是「打开该库」而不是「去绑一个」。
- 「什么都没绑」与「问不到」必须区分。两者都渲染成空面板，但建议相反（去绑卡 / 去查连接）。把它们合成一个，就复现了 §6 的 `outcome` 专门要消除的那种含混。

## 2. 请求体 [one-way]

```json
{
  "characterCardId": "ailore-1-6-251015",
  "worldbookIds": ["ailore-1-6-251015", "lore-shared-geo-01"],
  "probe": "陆离，跟我说说你爸爸的事",
  "alreadyInjected": ["atlas-weather:3", "card:embedded:1"],
  "budget": {
    "contextWindow": 131072, "currentEstimate": 40000, "injectRatio": 0.7,
    "charsPerToken": 4, "blockOverhead": 4, "messageOverhead": 4
  }
}
```

**普通 Gateway HTTP 不接收结构化历史或快照。** `/v1/injections:resolve` 只解析公开字段；额外的 `messages`、`history`、`snapshot`、`request`、`worldInfo`、`localPrompt`、`localPreset` 不参与解析结果，相应的 `placement` 和 `unplaced` 不在该公开响应中。独立快照的受认证本机入口为 `/v1/core`。安装版必须使用配对 Host 的 `POST /api/workspace/v1/library/editions/{digest}/resolve`：Host 独立重建全部固定资产，调用者不得传入资产选择。私有历史由宿主拥有，只按必要的扫描上下文传给该本机固定版入口，不随正常 Gateway 请求发送。

- 字段全部可选。`characterCardId` 空/缺失 → 不返回角色卡；`worldbookIds` 空/缺失 → 不返回世界书条目；两者都空 = 空计划（`{card: null, entries: []}`），服务**不读任何资产**。
- `characterCardId` / `worldbookIds` 中任一 id 未知 → **404**，服务**不得**回落到默认卡或默认世界书。静默替换会让「绑错了」看起来像「绑对了但没触发」。
- `worldbookIds` **只接受复数数组**，没有单值字段（见 §2.1）。
  - **数组顺序不构成书级优先级**：它不决定整本世界书的取舍，也不参与分预算 —— 没有「按书切预算」这回事。
  - 它**仅**是条目的摊平顺序：准入后的响应在条目 `insertion_order` 相同时按该顺序排列。预算竞争由 `tier`、`budgetPriority` 与稳定运行身份等准入键决定，不使用摊平位置（见 §3.5）。
  - **服务侧硬约束**：必须严格按数组顺序确定性摊平。若用 map/set 迭代加载条目，`sourceOrder` 就会不稳定，同一组输入产出不同的注入顺序，而且不会报错 —— fail-open（§7）会把这种漂移静默掩盖掉。
- `probe`：**本步新到的用户文本**，默认是关键词匹配的唯一扫描对象。缺省视为空串（此时只有常驻条目参与）。
  - **默认只扫 probe，不扫角色卡文本** —— 这一条是有代价的经验：Dart 匹配器把「空扫描源列表」理解为「扫全部来源」，所以若把角色卡描述预填进匹配上下文，卡里出现过的每个关键词都会在每一轮命中。曾在一组真实世界书资产上实测，一句「你好」拉进了 20 条条目。
  - 条目可以显式**opt-in** 更多扫描源（SillyTavern 的 `matchCharacterDescription` 等六个开关，由 codec 入站层翻译为 canonical `targetingPolicy.scanSources`）。只有 opt-in 的条目才看得到角色卡 / 场景 / 创作者注释文本。
- `alreadyInjected`：已注入条目的去重排除集，元素形态 `"<book>:<uid>"`。**用 `uid`（条目身份）而不是 `key`（本次命中的关键词）** —— 同一条目被不同关键词命中会产生不同的 key，用 key 去重会重复注入同一条目。
  - Workspace/locator 形态的 `book` 是完整库限定 locator（例如 `local#worldbook/book-a` 或 `account#<hash>#worldbook/book-a`），两个库中同 ID 的世界书必须各自匹配和去重。显式 ID/文件适配器仍返回其请求的 book ID；`card:embedded` 保持原值。
  - 宿主把响应的 `book` 当不透明字符串保存并原样回传，不拆分、去库名或按 ID 归并。旧会话中已经保存的裸 ID token 不与新的 locator token 合并：它无法证明来自哪个库，升级后的下一次命中可能重新注入一次，之后按完整身份去重。
- `alreadyInjectedContent`：可选的正文版本去重集，固定版解析也使用该字段。每个元素是紧凑 JSON 数组 `[book, uid, contentDigest]` **编码得到的字符串**；旧正文未知时摘要为 `null`，只排除同 book / uid。有此字段时（包括空数组）替代 `alreadyInjected`；每条仍返回的条目带 `contentDigest`。两种去重都发生在匹配和预算准入之后，不改变绑定、资料库访问权限或准入集合；被去重的条目不让出额度。
- `budget` 可选 [two-way]：见 §3.5。缺失（其他宿主）→ 核心宽松处理，不裁注入。

**请求体形态错误（类型不符、非 JSON、非对象、缺 body）→ 400，不是 500。** 空 body 也是 400 而不是「空请求」：200 + 空计划会和「什么都没绑」完全无法区分，把调用方的 bug 伪装成一个看起来合理的成功。

### 2.1 请求体只接受复数 `worldbookIds` [one-way]

请求体**只有**复数 `worldbookIds: string[]`，没有单值字段。协议层只发复数形态，也没有任何 caller 在请求体里发单值，所以核心**不需要**为单值请求字段做兼容。

**DSH 与通用调用方的边界**：通用 client 保留 explicit-ID 和 locator。普通 DSH 会话只提交真实工作区与当前模型，由 Gateway 选择资源。固定角色只从本机 Workspace Host 已安装的版本读取；既不向 Gateway 请求角色，也不访问原发布来源。

- 本机管理员经 Starry 原生设置签发一次性票据。DSH 通过宿主凭证流程分别输入连接身份（含工作区根）与票据；仅在已核对身份的本机 Host 建立 `editionRead` 登记，不具备聊天、编辑、账号或安装权限。登记凭证只保存在当前 DSH profile 的宿主凭证服务中。配对、重新连接和续签时使用已安装的兼容 CLI 核对原根当前运行的 Host；撤销后不能续签。正常读版直接走 Host；不会随聊天安装 CLI 或启动 Host。会话只保存 `starry.installed-role` 引用（版本摘要、配对摘要、选择标题、操作 ID），不能保存连接信息和凭证。
- 仅 owner 可调用 `POST /api/starry.role-operations`：`installed-list` 分页读取并返回可供所有者核对的 `clientId`；`start` 明确选择同一配对中的固定版本及有效工作区。已有角色先预览，再用同一请求 ID 确认，版本保护、配置初始化与当前 storageDomain 原生绑定在精确作用域完成；原生历史只读，不追加旧角色选择事件。重启只续可核实的现行固定版操作，旧云端与网页选版日志不得恢复为本机确认。既有工作区、历史事件及已应用配置保留。
- 仅官方站点当前嵌入文档和 DSH 所有者可使用 `roleOpen: "install-v1"`。详情确认并核对入库回执后，`install-and-open` 接受 `requestId`、`accountId`、`requestKey`、`editionId`，在操作日志中绑定同一配对与本机登记。精确读取已就绪版；仅在缺失或安装待恢复时经 `local-clients/edition-install` 安装，并独立回读同版。安装权由本机所有者按账号会话单独授予，不扩大 `editionRead`。成功后使用角色专用工作区，复用已有空白会话规则及引用登记，不自动发消息。自定义地址不能发起安装。 导航只在原持久操作的 pairingId、workspaceId 和 targetRevision 与当前 owner 摘要、版本、唯一工作区相符时发生。未确认回执重发同原请求及身份；确认已提交后只查询状态，终态失败不盲重试。
- 「对话配置 → 角色版本」的 `installed-check` 只接受原生会话 ID，检查持久记录选定的原库和固定版，返回前复核绑定未变。不写会话、引用或角色操作回执。投影失败时只有同库返回匹配版摘要的状态才可断定缺失、未提交或损坏；超 DSH 容量独立提示。检查通过只证明版本可读取，不代表本轮模型或工具可运行。
- 资料库所有者单独授权引用维护，默认关闭。DSH 在确认选用时登记当前会话和本次操作的引用，只有宿主确认新原生绑定已持久提交并回读才释放上一个操作的引用。授权未开时选版操作提示可用于授权的登记 ID；既有会话的读取仍走只读授权。提交中断继续用同一请求 ID，结果不明时保留保护；换配对登记、退出或卸载也不移除原有保护。插件不接收管理员凭证。
- 角色选择器重新打开、关闭或在打开期间回到窗口时，复查已加载的列表范围。嵌入的 Starry Web 可在安装成功后发送无业务字段的 `starry.device.editions-changed` V1 提示，触发打开中的选择器复查原配对库。仅允许当前网页的 origin 与消息源，重复提示限频。成功发现列表变化才提示；连接失败保留上次浏览结果。列表更新不会改会话。已安装角色可在「对话配置 → 角色版本」预览并确认改用同库版本，沿用已应用的会话配置；有未保存修改时须先处理。Host 端检查已安装会话与新选择属于同一配对。
- 已有会话换版仅使用 DSH 本机侧栏；内嵌网页不广告换版能力，不展示原生会话标题，不处理网页选版消息。服务拒绝旧网页选版字段，且不得将历史网页选版日志解释为本机确认。官方站点安装并打开固定版的 `roleOpen: "install-v1"` 不受影响。未来接入网页换版须先形成真实 owner 执行权限与回执链，再同时发布能力。
- 旧角色记录仅用于经 owner 摘要判定的恢复标题、只读历史及手选恢复；未选固定版之前，宿主拒绝模型回合，不拿 Gateway 默认资源代替。新装载的生产适配器不挂载旧角色 OAuth、云快照/租约运行时、旧 source/selection 路由。旧网页即使发送缓存中的角色启动消息也不能创建会话；网页登录、个人中心和设备登录恢复独立保留，仍见主应用的 `docs/contracts/host-presentation-v1.md`。
- 每步重新核验配对与安装版本。Host 使用同一个 Dart 校验器读取正式交付、本地 formal 或 durable 固定图，经 `GET /api/workspace/v1/library/editions/{digest}/role` 返回 `starry.edition-role.v1`；只包含所选角色、启用的固定世界书、Skill 和背景字节描述。原正文总量或投影超过 32 MiB 即不可供 DSH 运行，资料库可独立保留完整版本。固定版由配对 Host 的 Rust 接口解析和编译；坏图、失效配对、编译失败或必需 Skill 不可用时拒绝，不回退本地编辑器、Gateway 或默认选择。用户条目用书/UID 和正文摘要去重，原生 Skill 覆盖范围仍取当前会话的工具权限。
- `GET /api/starry.role-background?session=…` 是 owner-only，按会话固定版从同一已配对 Host 读取原始背景字节。重新核对会话与引用、长度、摘要和图片类型，授权不可用时不显示旧图。不请求源卡封面，也不读取旧 OAuth 缓存；背景显示偏好仍按会话隔离，隐藏或离开时释放数据。
- 侧栏只对当前宿主列表中的会话，通过 owner-only `summaries` 每批最多读取 50 条。`active` 按 pairingId 和 editionId 分组，`recovery` 按会话独立显示，只允许用旧投影补标题，不据此授权、合并或批量归档。`unavailable` 不等于 `unbound`。提交后复核目标会话、配对、版本和 targetRevision，创建时还要核对唯一工作区成员关系，未核实不得导航。
- 置顶、归档、恢复、重命名和分支通过宿主菜单进行。普通工作区快照与角色侧栏分区展示，不改变本机工作区成员关系。未准备的旧角色在「对话配置 → 角色版本」手选固定版；浏览、预览和确认不触发云端授权。

### 2.2 官方 Web 发布包的本地预览

官方入口首次打开时，宿主后台读取正式发布元数据和完整性清单。只装入相同 `releaseId` 的静态文件，逐文件核对长度及 SHA-256；缺失部分可使用该版本公开的 R2/Gitee 字节。首次准备和发现新版本仍依赖 Pages 元数据；已有包可在断服后使用。暂存校验成功后原子切换，新打开的预览才使用新版本；同进程保留已打开预览的旧版本，启用总量上限，重启回收非现用版本。

插件以仅本机监听的只读 HTTP 入口提供独立预览，不转发 API 或宿主凭证，禁止向外连接。当前官方网页登录、设备恢复、用户存储归属于 HTTPS 网页来源；回环预览没有登录及迁移契约，保持用户手动打开。官方默认网页和自定义地址不变。

## 3. 核心操作语义（装配引擎的输入模型）

引擎的职责范围是**选择 + 排序 + 预算裁剪**，不含「整包重排」：

- **选择**：常驻条目无条件参与；其余按 `keys` / `secondaryKeys` / `selectiveLogic` 对扫描源做匹配（`caseSensitive`、`matchWholeWords` 均生效），另有一条恒开的词法召回通道兜底中文（见 §3.7）。
- **级联（递归扫描）**：匹配器每轮会把命中条目的**正文**追加进扫描文本再匹配一遍，由**书级** `recursive_scanning` 开关控制，默认关闭（canonical 与 SillyTavern 一致）。世界书正文的相互引用可能扩大召回集合；是否启用应按明确预期验证。多本书绑定时取最宽松的深度；四个条目级递归开关见 §3.8。
- **准入排序与响应顺序**：两者独立，见 §3.5。
- **裁剪**：见 §3.5 的整条预算准入。

**服务层不得自己实现匹配、预算优先级或裁剪。** 这些规则来自 `starry_prompt_compiler`；服务层按请求顺序摊平、调用核心，再对已准入条目恢复响应顺序、应用去重并组装响应。响应排序不改变准入集合。

**服务层也不得读取 SillyTavern 方言字段做判断**（`key` / `order` / `weight` / `match*`）。所有外部格式一律先经 `starry_character_card_codec` 翻译成 Starry canonical，方向是「让 SillyTavern 转成 Starry」，不是「让 Starry 兼容 SillyTavern」。

### 3.4 资产接缝的类型：运行时模型，不是编辑草稿

`InjectionAssetSource` 交出的是 **compiler 的运行时模型**（`Worldbook` / `WorldbookEntry` / `Character`），而不是 codec 的编辑工作副本（`WorldBookDraft` / `CharacterDraft`）。这不是命名偏好，两者回答的是不同问题：

| | `WorldbookEntry`（运行时） | `WorldInfoEntryModel`（编辑草稿） |
|---|---|---|
| 回答 | 一条条目在**运行/存储**里长什么样 | 一条条目在**文件/网络**里长什么样 |
| 有 | 行主键、外键、`syncState`、时间戳、`ownerUserId` | `fromJson` / `toJson` / `st_extra` / 方言容错 |
| 没有 | 序列化与方言处理 | 身份、同步状态、权限字段 |

两端本来就是接上的：`WorldInfoEntry.fromCanonicalEntry` 的入参就是 `WorldbookEntry`，而 Flutter 的 `_mapWorldbookEntry` / `_mapCharacter` 已经逐列直搬产出这两个类型。**曾经把接缝签在草稿类型上是一处架构错误** —— 运行时注入这条读路径被迫穿过编辑器模型，resolver 里因此有一段 48 行的手抄回转，其中还包含一次 `model.toJson()`，唯一目的是取 `position` 的字符串形式（该转换只存在于序列化层）。需要一个本层不该关心的表示形式，就是「接缝签错了类型」的症状。

- **codec 出口（draft）服务的是编辑场景**（导入卡 → 编辑器改 → 保存），对那个场景完全正确；运行时注入不经过它。
- 各实现只在**存储**上不同，绝不在**翻译**上不同：文件适配器解析方言后投影一次，Flutter 从仓库读出后直接交出。
- 数据库版实现因此**无需新写映射** —— 复用 Flutter 既有的 `_mapWorldbookEntry` / `_mapCharacter` 即可。
- 副产品：运行时模型带 `ownerUserId` / `visibilityScope`，草稿类型没有。这两个字段是将来 MCP 检索路径做会话授权判断的依据；签在草稿上则无从校验。

> **书级字段的读取要与写入对称**（2026-08-28 补齐）：`card_parse_service.dart` 的 JSON 路径一度只读 `name` / `description` / `scan_depth` / `token_budget` / `recursive_scanning` / `extensions`，漏了 `max_recursion_depth` / `allow_entry_cascade` / 书级 `tags` / `creator_notes`；而 `WorldBookDraft.toCanonicalJson()` **一直写全四个**。缺口因此是**单向**的 —— 导出完整、导入丢失，一本书每走一次「导出 → 导入」就静默掉一次这四个字段，且不报任何错。这类缺口最难发现：往返测试若只比对自己写出的键，两边都「同意」丢失。今天只有 `max_recursion_depth` 有运行时效果（`recursive_scanning` 打开后的级联深度上限，见 §3 的级联说明），所以一本声明 depth 5 的书实际按 3 跑。现已在两处 canonical 读取点补齐（归一化中间形态与 draft 构造各一处 —— 前者是后者的输入，只补后者会读到已被丢弃的键），默认值与 `.starry` 包路径对齐，独立世界书与卡内嵌 `character_book` 共用同一构造点故一并生效。

## 3.5 预算与裁剪

核心负责「本次准入哪些世界书条目」，DSH 负责最终请求计费与会话压缩。注入经宿主的系统提示与持久消息通道进入上下文；单次注入额度与会话整体压缩策略分开计算。

**budget 语义**：
- `contextWindow`：宿主提供的模型上下文窗口。
- `currentEstimate`：宿主提供的注入前请求估算；DSH 适配器读取 `ctx.tokenMeter.measure` 的 `totalTokens`。
- `injectRatio`：注入预算比例，默认 `0.7`。HTTP 请求接受 `(0, 1]`。
- `charsPerToken` / `blockOverhead` / `messageOverhead`：请求可携带的数值字段，默认 `4 / 4 / 4`；当前外部端点仍使用下面的固定计费口径，这些字段不改变条目成本。
- DSH 适配器缺少可信窗口或估算时省略 `budget`；服务未收到预算时不施加这份注入子额度。

**外部注入份额**：
```
可注入额度 = max(0, floor(contextWindow × injectRatio) − currentEstimate)
条目成本 = ceil(content.trim().length / 4) + 4
```

`length` 按 Dart 字符串的 UTF-16 code units 计数。正文保持原文与空白，不执行宏或正则，不把标题计入条目成本。服务把可注入额度作为 `percent: 1`、`capTokens: availableTokens` 的世界书子额度，不再叠加窗口上限比例或安全折扣。公开客户端函数 `availableInjectionTokens` 计算同一额度；DSH 生产接缝透传预算输入，不调用该函数二次扣减。

额度只决定本次世界书条目的整条保留或整条拒绝，不裁短正文，不按预算裁剪角色卡段落。`ignoreBudget` 绕过这份注入子额度；`mandatory` 是分配等级，不是保证保留，放不下时仍可整条拒绝。拒绝条目是正常结果，响应没有 `trimmed` 字段。

**准入排序**由 Rust 核心 `starry_prompt_compiler` 的 admission 模块（`WorldInfoBudgetAdmissionService.admitCandidates` 的移植）决定。外部端点明确选择 `injectionAllowance`：

```
ignoreBudget 优先 → tier（mandatory / high / normal / low）
→ budgetPriority 降序 → unitId 升序
```

- `budgetPriority` 与位置独立；同等级同优先级的预算平手按稳定 `unitId` 决定，不按请求书顺序、源位置、关键词发现顺序或 `insertionOrder` 决定。
- 运行身份由宿主书 ID 和条目 UID 确定；响应仍使用原 `book` / `uid`。不能把摘要字典序解释成作者展示优先级。
- 准入后，服务的 `_inInjectionOrder` 按 `injectionOrder` 升序、源摊平位置升序恢复响应顺序。源位置是请求书顺序及书内条目顺序；此排序只改变展示，不重新分配额度。
- `tier` 来自 canonical `extensions.budgetPolicy.tier`；未提供有效等级时按 `ignoreBudget ? high : normal` 取值。SillyTavern 的字段映射由 codec 完成，canonical 位置与预算优先级不能互相替代。
- Starry 完整模型链使用 `requiredContext`：required retention 额外优先，必选超限报错，`ignoreBudget` 只绕过世界书子额度、仍计入全局预算。外部份额模式不比较 required retention，不能用于替代完整模型链。

**最终模型预算由执行宿主检查。** 单次注入份额不是会话总预算、输出预留或压缩阈值；宿主仍须计入角色卡、系统提示、工具、历史与其他上下文。Starry 完整模型链和外部端点的责任边界见主仓 `docs/contracts/domain-prompt-runtime-v1.md`。

## 3.6 注入位置与深度位

**语义收窄，必须明说**：历史内部的相对位置由宿主的会话日志拥有，本端点不把条目插到历史中间任意深度。已准入条目之间的先后按 §3.5 的响应排序决定，宿主按此顺序追加；预算优先级不决定追加顺序。

> **不要误读为「Starry 不支持深度注入」**。深度位是 Starry canonical 的一等概念：`docs/prompt_session_field_mapping_matrix.md` §5 把 `depth` / `position` / `role` 全部列为 **P1 runtime**，§9 要求 P1 runtime 字段强类型、可持久化、可同步；导入层会完整保留 `depth`，`WorldbookEntry` / `WorldInfoEntry` 也都带该字段。
>
> **收窄的根因是 DSH 的 `model-visible ⟺ logged` invariant**（`packages/core/agent-loop/src/invariant.ts`，global+prepend）：它强制 `options.messages` 与 `session.deriveMessages()` **逐字节一致**，即到达模型的内容必须能从会话日志原样重建。因果链是三段，缺一段都会讲错：
>
> 1. invariant 要求 model-visible ⟺ logged ⇒ **注入内容必须作为会话事件落日志**（这不是设计偏好，是硬约束；旧路径试图在 `llm/stream` 上改写请求而不落日志，被此 invariant 连同另两道墙一起否决）；
> 2. 内容一旦是日志事件 ⇒ 它的位置就是日志顺序，而写入只能 `surfaceOp: 'append'` 追加到末尾；
> 3. `@D` 深度位要求「每轮相对当前历史末尾重算位置」⇒ 需要移动已写入的日志事件 ⇒ 与第 2 步直接对撞。
>
> 注意第 1 步：**「留存历史」与「每次请求重新拼装」在一般架构下并不互斥**，DSH 的特殊性在于 invariant 不接受任何未落日志的模型可见内容，于是持久化从「一种选择」变成「唯一合法途径」。在没有该 invariant 的宿主上，引擎侧无需任何改动，深度位照常生效。

**换来的四项收益**（这条路径是 DSH 官方认可的注入方式，`agent-instructions` / `time-context` / `tmux-context` 走的是同一机制）：预算可见（`tokenMeter` 数得到）、注入可观测（会话事件带 source 标记）、失败不再静默、内容不随请求消失。

## 3.7 中文召回：bigram BM25 补充通道

**要解决的是召回，不是排序**。子串匹配只在「probe 包含整个 key」时才触发，而中文的实际用法正好相反：作者写长形式，用户说短形式。当前原创 Atlas 夹具的召回标定覆盖以下关键词未命中的查询（关键词与召回分别断言）：

| probe | 作者写的 key | 修复前 | 开启后 |
|---|---|---|---|
| 你父亲怎么了 | `陆离的父亲` | 无命中 | `atlas-weather:3` |
| 夜巡要去哪 | `夜巡队` | 无命中 | `atlas-crews:1` |
| 谁负责记录 | `记录组` | 无命中 | `atlas-crews:2` |

这类条目**根本不进候选**，所以再怎么调排序键都看不到它 —— 必须改召回。

**机制**：CJK 按相邻二字 bigram 切、ASCII 按词切并小写化，标准 Okapi BM25（`k1=1.2`、`b=0.75`）打分。选 bigram 而非词典分词是为守住 compiler 的 no-I/O / 无依赖约束，且 bigram 对「陆离的父亲 ⊃ 父亲」这类子串关系天然友好。召回分数用于候选资格；候选进入预算竞争后，取舍按 §3.5 的 `tier`、`budgetPriority` 等准入键决定，`insertionOrder` 只决定呈现位置。IDF 语料 = **本次请求摊平后的条目集合**，不跨请求缓存，故 §6 的逐字节确定性不受影响。

**与硬触发并行，不替代**：作者显式写下的 key 精确命中的语义不变（命中即 `keyword`，不会被改判成召回）；召回只在硬触发轮次结束、常驻补齐之前**追加**候选，之后照走 `selectiveLogic`、§3.5 排序键链与预算准入。

**精度靠 key 重叠门，不靠分数阈值**。当前 Atlas 夹具的标定表明，仅提高绝对分数下限会先丢失有效召回，正文噪声仍然通过：

```
「你父亲怎么了」   → 陆亭条目        1.996   ← 有效召回
「两次就能确认吗」 → 雾灯条目        4.228   ← 仅正文命中
```

BM25 分数**跨 query 不可比**，任何能挡住 4.228 的阈值同时会挡掉 1.996。真正区分两者的是「query 是否碰到了作者声明过的 key」：故要求 query token 与条目 `keys` 有重叠（`requireKeyOverlap`，默认开）。这让通道只是**拓宽 key 的到达方式**，而不发明作者没表达过的相关性。当前 `text_recall_calibration_test.dart` 分别验证七个有效查询、无关查询、关键词未命中、提高分数下限仍保留正文噪声，以及结果确定性。`minScore` 因此只用于滤掉近零噪声，默认 `0.3`；`maxCandidates` 默认 `3`，因为召回是补充、不该灌满一轮。

**其他硬约束**：
- 召回候选**同样**受 `enabled` / `characterFilter` / 概率 / `selectiveLogic` 约束，不得成为绕过 gating 的后门。
- 召回候选**不参与级联**：级联本已在互相引用的书上过度扩散（见 §3 的 21 条实测），概率召回再喂给它会放大该效应。
- 常驻条目与 `keys` 为空的条目跳过打分（前者本就无条件进，打分只会把它误报成召回）。
- **没有开关，任何一层都没有**：这是在修「子串匹配对中文不成立」这个缺陷，不是加功能。放在开关后面等于把坏行为留作可达状态，而症状是**注入缺失**——没有报错、没有告警，只有一个看起来不记得自己设定的角色，所以开关放错位置永远不会被发现。三层露出面因此全部删除：请求体没有 `enabled`（宿主要求关掉它，等于要求错误匹配）、书级没有 `semanticRecall`（作者按 SillyTavern 习惯写卡不知道该字段存在，误置一次就静默毁掉整本书的中文匹配）、compiler 也没有布尔字段。仍可调的是**够多宽**：`minScore` / `maxCandidates`，与 §3 的 `recursive_scanning` 深度同类，属作者能合理判断的创作选择。
- `findMatchingEntries`（旧签名、特征化 golden 所钉的那个）用 `WorldInfoRecallOptions.keywordOnlyBaseline`（`maxCandidates: 0`）描述纯关键词引擎。这**不是**"召回可选"的后门，而是两条独立理由：golden 的职责是发现关键词匹配的意外漂移，把召回折进去等于改写它们比对的那条基线；且该签名无法报告命中原因，而一个无法解释的召回命中不该到达调用方。把它表达成「上限为 0」而非布尔量，是因为 0 和 3 是同一标尺上的点，布尔量会把刚删掉的开关重新引回来。生产路径一律走 `findMatchingEntriesWithMetadata`。

**性能：靠 key 预筛把成本压到可无条件常开**（实测，非估算）。最初实现对**每一条**条目的全文重新分词，1100 条时匹配耗时 35ms。既然 `requireKeyOverlap` 要求 query 必须碰到条目的 key，key 不重叠的条目**根本不需要给正文打分**：keys 很短，先按 key 筛一遍再只对存活者算 BM25，同一组数据降到约 10ms，典型绑定（22 条）约 0.3ms。结果不变 —— 被筛掉的那些，调用方本来也会因 `bestKey == null` 丢弃。

> **踩过的坑**：顺手把 IDF 语料也缩到「存活者」是错的。同一条目单独打分 0.42、在完整绑定里 0.288，跨过了默认地板 —— 也就是说**绑了几本无关的书会决定某条目能不能被召回**。语料统计（`documentFrequency` / `averageLength` / `documentCount`）必须始终覆盖全部条目；只有词频统计才限于候选。已按此钉了回归测试（加入无关文档不得让命中变弱、且不得跌破地板）。

**已知边界：单字 CJK key 的误召回无零依赖解**（2026-08-29 实测）。上面修的是漏召回；反方向的误召回**仍然存在**，且三条零依赖出路各有净损失。真实资产上 19 条条目带 ≤2 字宽泛 key，实测三例：

| probe | 现状 | 开 `matchWholeWords` | 删该 key |
|---|---|---|---|
| 台灯好看吗 → 键 `台` | 误召回 | 不命中 ✅ | 不命中 ✅ |
| 台被拆了吗 → 键 `台` | 命中 ✅ | **不命中** | **不命中** |
| 风切台是什么 → 同条目长键 | 命中 ✅ | **硬触发失效**，仅召回兜回 | 命中 ✅ |

三者都是取舍而非修复：`matchWholeWords` 的 CJK 分支实为「key 须被标点或字符串边界包围」，中文句中几乎不成立，且该标志是**条目级**，会连带打断同条目的长键；删 key 则直接丢正常用法（bigram 下 `台被/被拆` 与 `风切/切台` 无共享 token，召回也兜不住）。**现状选择保留误召回**：其代价是多注入一条设定（预算紧时由其 `tier` 和 `budgetPriority` 等准入键决定取舍），而另两条造成漏召回——用户问了却没有上下文，更糟。⚠️ 该结论随资产库增长需复评：误召回会占用预算配额，挤出本应注入的条目。

因为只有作者知道 `台` 该不该命中 `台灯`，入站层**只告警不修改**（`starry_character_card_codec` 对纯 CJK 单字 key 产生 `Note:` 级告警，指明条目并说明 `matchWholeWords` 的连带代价）。阈值取 1 字：2 字键（`队长`）实测无误召回，扩到 2 只会产生噪声。

**若要提精度，方向是换分词器而非改匹配规则**。根因是 bigram 认不出 `台` 是 `风切台` 的词尾，词典分词能同时满足「`台灯` 不命中」与「`台被拆了吗` 命中」。故 `RecallTokenizer` 接缝已就位（`text_recall.dart`，默认 `BigramRecallTokenizer`，`Bm25Ranker` 与 `WorldInfoMatcher` 均可注入），compiler 保持零依赖 / no-I/O 不变。**但现有第三方包均不可用**（2026-08-29 核实 pub.dev）：

- `jieba_flutter`：**GPL-3.0** —— 分发型闭源 App 嵌入会触发整体开源义务。硬否决，与代码质量无关；且 `dependencies: flutter`，本包引不进来。
- `dart_jieba`：MIT、纯 Dart 无 FFI、词典 1.9MB / 冷加载约 19ms，能力够；但 1 like / 157 总下载 / unverified uploader / 首发 2 个月，不宜置于「世界书能否注入」的决策路径——上游停更或改动分词结果会造成静默漂移。
- `snownlp`：未发布至 pub（只能 git 依赖）；模型需 Python 三段预转换；全部 API 为 `async`，与同步匹配热路径冲突。

故后续提精度时**优先自带精简词表作为 Dart 源码常量**：不违反 no-I/O、不引入依赖、不受上游漂移影响，且无需完整 35 万词——只需回答「此位置是否落在更长词内部」，常用多字词即可；虚构专名（`风切台`、`叶漫`）不在任何通用词典里，但**世界书自己的 key 就是词典**，两半各管一个方向。实施前须先核实 jieba 词典的许可证条款。

**配置**（书级，走 `Worldbook.extensions`，与 §3 的 `recursive_scanning` 同一口径）：

```json
{ "extensions": { "recallPolicy": {
    "minScore": 0.3, "maxCandidates": 3 } } }
```

这份 JSON 只调**够多宽**，不能关闭召回（`semanticRecall` 已删除；残留的该字段会被忽略）。多本书绑定时取**最宽松**者（最低阈值、最高上限）：一本 key 刻意收得很窄的书不该把同时绑着的其他书一起收紧。没表态的书不参与合并，既不放宽也不收紧。请求体可选 `recall: { minScore, maxCandidates }` 覆盖书级值，供宿主集中调参；省略的字段回落书级值，故只发 `maxCandidates` 不会把作者调好的阈值重置掉。请求体里出现 `enabled` 会被**明确拒绝（400）而非忽略**——静默接受会让宿主以为已关掉、实际仍在注入，那种失败看起来像服务不遵守契约。

**可观测**：`WorldInfoMatch` 带可空 `score`，服务层按条记录 `id` / `reason` / `key` / `score`。这在概率召回上线后是必需而非锦上添花 —— 硬触发「为什么命中」肉眼读 keys 就能答，BM25 命中不能。**响应不新增字段**：`score` 是诊断信息，留在日志里，宿主不该据此分支。日志同样不记正文与 probe 原文。

### 3.7.1 顺带修掉的独立缺陷：`matchWholeWords` 对中文完全失效

`\b` 是基于 `\w` 定义的，而 `\w` **不含任何 CJK 字符**，于是中文 needle 的两侧断言恒不成立。实测 `RegExp(r'\b台\b')` 对「台灯」**和**独立的「台」都返回 `false`。

> 这一条在方案阶段被我描述反了：当时写成「过度匹配」（`台` 会命中「台灯」）。实测表明真相更糟 —— 开了 `matchWholeWords` 的中文 key **什么都匹配不到**，等于把条目静默禁用。修复方向不变，但根因与危害要按事实记。

现在中文 needle 改用自有边界断言（命中位置左右邻字符不是 CJK），该开关才有了它本该有的语义：`台` 不再命中「台灯」，而独立出现的 `台` 能命中。ASCII 与混排 needle 继续走 `\b`，`P.U.S.` 这类 key 行为不变。该开关是 opt-in 且默认关，故未设置它的资产不受影响。

## 3.8 条目级递归开关（四个，均按 SillyTavern 语义实现）

四个开关此前**全部**不能正确工作，其中一个会让整本世界书导入失败。现已按 ST 官方语义（文档 + `world-info.js` 源码）逐条对齐：

| ST 开关（UI 名） | canonical 字段 | 语义 | 修复前的实际状况 |
|---|---|---|---|
| Non-recursable | `exclude_recursion` | **不被别人激活**：只挡级联轮，用户直接命中照常生效 | compiler 无此字段，在 `fromCanonicalEntry` 处静默蒸发 |
| Prevent further recursion | `prevent_recursion` | **不激活别人**：条目照常注入，但正文不进下一轮扫描文本 | **语义贴错** —— 该字段位上实现的其实是 Non-recursable；真语义从未实现 |
| Delay until recursion | `delay_until_recursion` | **只在级联轮激活** | 全链路只存不读 |
| Recursion Level | `extensions.activationPolicy.delayLevel` | 分层逐级解锁 | **导入即抛 `_TypeError`**，整本书失败 |

三点容易被后来者改错，故写明因果：

1. **level 由同一个 ST 字段的数字形态承载**。ST 把 `delayUntilRecursion` 定义为 `bool | number`，数字即 level，`true` 等价 level 1；UI 上那个 "Recursion Level" 输入框的 name 虽是 `delayUntilRecursionLevel`，值却写回同一字段——**ST 并不存在独立的 `recursionLevel` 字段**。入站层把双形态收敛成「bool + `activationPolicy.delayLevel`」：canonical 形状保持 `bool` 不变（它是一列真实的 drift bool 列，全仓 138 处引用，改类型需 schema 迁移 + 跨端协议变更），level 走 `extensions` 这一已有的自由 JSON 列，零迁移。**不要把它拆成两个 canonical 字段，也不要放进 `st_extra`** —— 后者是 domain 层往返容器，`WorldInfoRuntimePolicy.fromEntryExtensions` 只读四个 policy 子 map，放那里对 compiler 就是死数据（这与当初 `weight` 必须走 `budgetPolicy` 是同一个理由）。
2. **bool 是唯一裁决者**。不变式「有 level ⟹ 已延迟」由入站层（唯一写入方）保证，但 compiler 侧**不信任**它：`effectiveDelayLevel` 在 bool 为假时直接返回 `null`。一个没被作者延迟的条目不能因为挂了个 level 就被延迟。
3. **最低 level 在扫描开始前即被消费**（对齐 ST 的 `available.shift()`）。两个行为依赖于此：level 1 必须在**第一个**级联轮就已开放（而不是花掉一个深度步去开它，否则更深的层会被深度上限饿死）；且只有**剩余**未开放的层才有资格在级联停滞后延长扫描——所以一个孤立的延迟条目（没有任何条目能引出它）**永不激活**，这与 ST 一致，它不是「晚一轮再触发」的开关。

**层级推进受同一个 `maxRecursionDepth` 约束**，延迟层不是绕过深度上限的后门。书级 `recursive_scanning` 关闭（深度为 0）时延迟条目**永不激活**——ST 亦如此（它的 level 门只在级联状态下生效，而关掉递归就永远进不了该状态）。

**召回通道**（§3.7）只对延迟条目设门：作者说了「只应被别的条目引出来」，而召回是从用户输入直接命中，绕过延迟等于违背作者意图。另两个开关对召回**无影响**——`exclude_recursion` 只挡其他**条目**（召回不是条目），`prevent_recursion` 管的是条目往外**输出**什么，召回从不读那个。

**已知未实现**：`sticky` / `cooldown` / `delay` 三个时序字段目前只有存储，`worldinfo/` 下零引用。ST 源码里每个递归门都带 `&& !isSticky` 豁免，本轮**故意不加**——现在加会写出永假分支，看着像实现了其实是死代码，还会掩盖「时序效果整体缺失」这一事实。时序效果需要会话消息计数状态，与当前无状态的 resolve 契约有本质冲突，应作为独立一轮实现。这是有意取舍，不是遗漏。

## 4. 发现文件（端口 + key 一体化）

Starry 主程序启动时（**不要求已登录**，理由见 §4.1）：

- 确保 key 存在；不存在则生成（平台 key，`sk-starry-` 前缀 + ≥32 位 hex）
- 连同实际端口写入约定路径，权限 0600：

```
macOS:   ~/Library/Application Support/Starry/endpoint.json
Windows: %APPDATA%\Starry\endpoint.json
Linux:   $XDG_CONFIG_HOME/Starry/endpoint.json（未设置或为空白则 ~/.config/Starry/endpoint.json）

{ "port": 44777, "apiKey": "sk-starry-xxxx" }
```

**写入约束**：
- 先 bind 成功**再**写发现文件 —— 启动失败绝不留下一个指向死端口的记录。
- 原子写（先写 `<path>.tmp` 再 rename），避免调用方读到半个文件。
- 退出时只在文件仍指向自己这个实例（port + key 都匹配）才清理。**别人接管了就别删** —— 一个正在退出的进程不该让所有宿主都看不见那个健康的实例。
- 端口被占用直接失败，不抢占、不杀进程。
- Linux 路径此前**只在服务端定义、契约未记录**，插件侧误把 Linux 归入 darwin 分支，两边候选集合不相交，导致 Linux 上发现恒为 null；而两处接缝都 fail-open，用户看不到报错，只看到角色「忘了自己是谁」。契约补齐此项后两侧以本表为准。

- key 撤销：app 内一键撤销 → 换新 key 重写发现文件；插件请求 401 → fail-open + 日志提示，下次探测自动换新。

### 4.1 服务生命周期与账号解耦

**服务随主程序进程起停，不随账号登录/登出起停。** 由 Flutter 主程序托管，读账号私有库。

**理由一：让「未登录」可被报告。** 若服务随账号停止，登出后端口直接消失，插件侧的表现与「主程序压根没启动」完全一致 —— 而这正是 §1.1 那个端点要消除的歧义。服务活着才能说出自己活着但没登录。

**理由二：消除登出竞态。** `AccountRuntimeController.stop()` 的顺序是先清 snapshot（只阻止**新**工作附着）、后关库；而服务的 `stop()` 走的是 `close(force: true)`，**不排空在途请求**。两者若绑在一起，登出瞬间的 in-flight resolve 会撞上已关闭的数据库。服务不参与账号生命周期，就没有顺序可搞错 —— 资产源每次调用现取当前 snapshot 即可。

代价是未登录时端口仍被占用。这是有意接受的。

**资产来源**：数据库适配器返回用户真实编辑过的卡与世界书。角色卡内嵌世界书**在导入时**已被提升为独立世界书并自动建立绑定，因此它以普通绑定书的身份出现在 `worldbookIds` 中，数据库路径下 `embeddedWorldbook` 恒为 `null`（若两处都填就会注入两次）。文件适配器没有导入环节做这次提升，所以仍需要那个独立字段 —— 两个适配器行为不同是对的。

**`bin/serve.dart` 是测试与开发入口**，不是第二套业务实现：它走文件资产源、承载 CLI 故障注入（`--fault` / `--delay-ms`），默认不发布正式发现文件，以免与主程序抢 44777。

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
  "card": { "name": "陆离", "systemText": "【角色描述】…" },
  "entries": [
    { "book": "atlas-weather", "uid": "3", "content": "…",
      "insertionOrder": -1, "key": "蓝雾" }
  ],
  "outcome": "resolved"
}
```

- `card` 为 `{ name, systemText } | null`：`characterCardId` 缺省或卡片无可注入内容时为 `null`。`systemText` 是**渲染好的成品文本**，宿主原样放进它自己的系统提示词通道，不做二次拼装。
  - 段落顺序：`systemPrompt`（裸文本，无标题）→ `你将扮演「name」。` → 角色描述 / 性格 / 场景 / 对话示例 / 角色提示 → **重要指令**（`post_history_instructions`，恒在最后）。
  - **空字段不产生裸标题**：一个只有 `【场景】` 却没有正文的段落，在模型读来是「请自行编一个场景」。
  - `{{char}}` / `{{user}}` 等占位符**原样保留**，由宿主适配层消毒（见 §8）。服务侧再处理一遍会造成重复替换并可能破坏卡文本。
- `entries` 恒为数组（可以为空）；已准入条目的响应顺序即注入顺序，按 §3.5 的 `injectionOrder` 和源摊平位置排列，不是预算优先级顺序。
- `uid` 是条目在本书内的身份，与 `book` 一起构成去重 token。**恒为字符串**，即使看起来像数字（`"3"`）——手写世界书用的是 `"intro-a"` 这类 slug，所以身份是自由文本，宿主必须按文本比较，不得解析成数字（否则不同条目会被并成一个）。
  - **必须稳定**：同一条目在同一份资产的多次解析里必须得到同一个 `uid`。这不是洁癖——`uid` 是去重身份，一个每次解析都变的 `uid` 会让同一条目每轮都"看起来是新的"，于是**永久重复注入**。ST V2 的 `character_book` 条目**根本没有 `uid` 字段**（对象形式的世界书则以 map key 作 uid），所以缺省是常态而非边缘情况；入站层按「map key → 位置下标」补齐，且不覆盖已有 `uid`、不与已占用的 `uid` 撞号。
  - 补号用**位置**而不是内容哈希：改一条正文不应改变它的身份，否则等于让它重新注入一次。同理，导入侧补号**不能用随机 UUID**：外部资产会被反复解析，每次换一个新身份等于绕过去重。随机 UUID 只用于「app 内新建 / 复制条目」这一种没有源身份可保留的场景。
- 卡内嵌世界书（ST 的 `character_book`）的 `book` 值恒为 `card:embedded`。它随卡隐式绑定，宿主永远不会在 `worldbookIds` 里点名它；漏加载会静默丢掉作者认为与角色不可分割的那部分设定。它在摊平列表中排在 `worldbookIds` 之前，因此已准入条目的 `insertionOrder` 相同时在响应中领先共享书；这不赋予额外预算优先级。
- `key` 是**本次命中的关键词，可以缺省** —— 常驻条目没有命中任何关键词，故不带该字段。它是展示用信息，**永远不是身份**；去重一律用 `uid`（同一条目下一轮可能由另一个关键词命中）。
- `insertionOrder` 是条目的 canonical `insertion_order`，**升序**生效，**可以为负**（ST 的 `order` 在入站层取反）。
- `outcome` 为 `"noBinding" | "resolved"`，回答「为什么是空的」。`entries` 为空有两种完全不同的成因：**该工作区什么都没绑**（配置状态，值得在诊断行里说出来），或**绑了但本轮没有条目命中**（正常运作）。缺少该字段时宿主报「无注入」说不清是哪一种 —— 一个从未配置过的绑定看起来和一个正常工作的一模一样，而宿主正是唯一能把这句话说给用户听的一侧。`card` 为 `null` 且 `entries` 为空时尤其需要它。宿主**不得**据此分支注入逻辑：它只用于状态展示与诊断，注入与否仍只看 `card` / `entries`。
- **预算准入是整条保留或整条丢弃**，正文永不被截断，因此响应里**没有** `trimmed` 字段。一个结构上恒为 `false` 的标志比没有标志更糟：宿主会据此分支，并信任一个核心并不提供的保证。将来若真做部分准入，需要单独的显式形态（原长 / 保留长），而不是一个布尔。
- **去重语义（硬约束）**：`alreadyInjected` 里出现过的条目**不得**再出现在 `entries` 中；**常驻条目（constant）同样受此约束**。宿主保证首步注入之后的每一步都带上完整排除集，因此常驻条目只在首次进入历史，之后不再重复 —— 这是 durable 注入架构（内容进会话日志、不随请求消失）的必然要求。
- **去重时机（硬约束）**：排除必须发生在匹配与预算准入**之后**。若先剔掉排除集再跑预算，被排除条目原本占的额度会让出位置给一条本该被裁掉的条目，同一句话的注入结果会随历史长度漂移。

**确定性要求**：同一请求重复执行必须逐字节一致。这意味着摊平不得依赖 map/set 迭代顺序（§2），概率触发（`useProbability`）在需要可复现的场景须关闭。

## 7. 错误语义（全部 fail-open）

| 情况 | 返回 | 插件动作 |
|---|---|---|
| 成功 | 200 | 按计划注入 |
| schema 错 / 版本不匹配 / body 非法 | 400 | 放行 + 日志警告 |
| key 无效 | 401 | 放行 + 日志警告（提示重新授权） |
| 路径未知 | 404 | 放行 + 日志警告 |
| cardId / worldbookIds 中任一不存在 | 404 | 放行 + 日志警告 |
| 方法不是 POST | 405 | 放行 + 日志警告 |
| 指定资料库不可用 / 工作区绑定损坏（`library_unavailable` / `binding_broken`） | 409 | 按 `bad-request` 放行 + 日志警告，不回退其他资料库或默认资源 |
| 资产存在但不可解码（`asset_undecodable`） | 422 | 按 `bad-request` 放行 + 日志警告，不作为资产不存在 |
| body 超限（1 MiB） | 413 | 放行 + 日志警告 |
| 超时（默认 2000ms）/ 网络错 / 5xx | — | 静默放行 |
| 200 但响应形态不符 | — | 按 `bad-request` 处理并放行 |

最后一行不是多余的：一个 200 却不带 `entries` 数组的响应，如果直接当计划用，插件会读到 `undefined`、什么都不注入，却认为调用成功了。**形态校验失败必须归类为失败**，否则故障静默。校验是**逐条逐字段**的（`book` / `uid` 非空字符串、`content` 字符串、`insertionOrder` 有限数值、`card` 为 `null` 或 `{name, systemText}`）而不是只看「`entries` 是数组」：单个畸形元素会让 `undefined` 正文进模型，或往去重集里写入 `"undefined:undefined"` 永久污染日志。

fail-open 原则：**Starry 挂了绝不能影响用户正常对话。**

fail-open 的代价是**用户看不到任何反馈** —— 这正是 `GET /v1/health`（§1.1）存在的原因：resolve 负责不打断对话，health 负责让用户知道为什么没注入。两者分工明确，不要试图把诊断信息塞进 resolve 的失败路径。

## 8. 宿主落地规则（DSH）

**没有「还原」这一步** —— 宿主不把内容塞回请求对象，而是：

- 普通 Gateway 会话仍使用 `starry:character-card`，`sanitizeCardText` 处理卡占位符；扁平 `entries` 作为 `source.kind = "starry"` 的 `user/message` 插在本批最后一条消息之前。
- 角色会话以本地不可变快照读取宿主当前回放面的真实用户、模型正文和本轮已领取的用户输入；合成注入、运行上下文、工具和仅包含工具调用的模型消息不参与历史扫描。条目深度优先于书深度，零表示不扫历史；其他来源只在条目显式选用时读取。快照与匹配结果只在本机与本地服务之间传输。
- 世界书结果保留 `role`、`position` 和适用的 `depth` / `outlet`。`system` 的角色前后条目夹在预设两侧，共用单个 `starry:conversation-preset`，使用 `interpolate: false` 并随宿主系统提示记录。如果匹配到 `atDepth` 的 `user` 条目，深度 0 在最后一条真实用户输入后，深度 1 在该输入前；更深处只有落在本批中才可投递。该深度定义的是写入时的位置，后续由宿主按原事件回放。工具续步复用本回合已选系统内容，不重复写入用户条目。
- `user` 条目使用 UUID，来源记 `book` / `uid` / `entryKey` 与正文摘要；去重读原始日志，避免重复发送已写入的条目。以前按 `user` 写入且正文相同的条目保留历史位置。其他角色与位置匹配后列为未投递，且不占用注入额度。宿主只接收真实模型产生的 `assistant/message`；插件不伪造回复，不修改历史或 `llm/stream`。

「对话配置」经宿主 owner-only 的 `GET/POST /api/starry.conversation-config?session=…`
操作本地数据，不使用云 API 保存配置。安装版以实际角色记录确定 profile 和设备配对，
普通会话与未恢复的旧角色拒绝配置读取和写入。变更绑定会话选择并校验修订标识；本地库和已应用会话副本
分开保存在 `dshHomePath()/starry/conversation-config` 下。插件包内置「自然聊天」「场景演绎」
「长篇叙事互动」「小说协作」「影视剧本创作」五套预设。首次角色准备复制新会话默认值；
未设置或清除单独设置的默认值时使用七段版「自然聊天」。选择内置预设只更新编辑草稿，
应用后写入会话独立副本；升级插件不会覆盖已应用的副本。与内置预设完全相同的本地条目、
旧「默认角色预设」和两份已被替换的旧「自然聊天」不在选择器中重复显示，原本地文件保留；
之前选用这三份旧预设作为新会话默认值时，改用七段版「自然聊天」。其他自定义默认值继续生效。
保存接口返回已写入的配置和修订号。变量与分段状态独立刷新，预览失败不改变保存结果。
现有角色授权成功后才加入配置系统段。同一宿主回合信号内冻结已应用版本和默认变量，
固定版完整预览与正式组装复用同一个配对 Host `POST /api/workspace/v1/library/editions/{digest}/compile` Rust 接口。该入口仅接受 `editionRead` 授权，Host 独立读取固定角色正文；DSH 只提交当前预设、直接引用的最小会话字段/变量、用户人设、正则及冻结时钟。正则不处理角色核心；正式编译失败拒绝本轮，不发送降级或部分结果。离线编辑和正则试跑可用本地适配层，但不替代完整预览。DSH 保存的是固定版预设规则，而非 App 资产正则配置。匹配表达式不得为空，flags 仅允许不重复的 `gimsu`：`g` 存在时替换全部匹配，无 `g` 时仅替换首个；`{{match}}`（大小写不敏感）及 `$&` 为整个匹配，`$$` 为字面 `$`，合法 `$1`–`$99` 读取数字捕获（无匹配值为空，超出组数保留字面或按合法前缀读取），`$0` 保留字面。命名组可以作为匹配表达式的一部分并以数字读取，但含 `$<` 的命名替换（如 `$<name>`）、`$'`、美元符加反引号的替换模板不受固定版编译支持，保存启用规则或试跑时明确拒绝。捕获值不被再次解释。DSH 每个输出预设正文最多 24,000 UTF-16 单元，输出分段累计最多 96,000，编译后的用户人设描述另按单段上限检查；无论离线或正式固定版结果超限均拒绝，不截断、不返回假成功。
固定版编译请求在序列化前再次筛选直接引用字段，拒绝完整会话 ID、条件或嵌套宏中的会话字段与变量，不追踪角色正文、变量值及替换内容中的间接引用；单个引用的会话消息文本最多 128 KiB，请求 UTF-8 正文最多 1 MiB。
变量读取由会话值优先（含空值），不执行写入宏。世界书正文按原文处理。
预览与变量目录只从所选本机版本读取角色字段，不跨版本读取云端角色卡。

预设 `schemaVersion: 1` 的分段具有明确材料类型：角色核心、人设、场景、示例、
角色卡系统提示、深度提示、重要指令及自定义文本。角色核心必须启用且保留
`{{char.name}}`、`{{char.description}}`、`{{char.personality}}`，界面不可删除或停用。
其他分段可以独立停用、编辑模板及排序；未选人设或对应角色材料为空时不发送。
Rust 返回已编译的分段正文，本地结构适配层再生成带角色与位置的 `messages[]`。示例按可辨认的说话者拆成独立轮次，深度角色提示保留角色和深度，重要指令保留在历史后。官方宿主只将可投递的历史前 `system` 内容合并到同一 Starry 系统段；其他分段在当前配置预览标记未投递，不转换为系统文字。
本地自有预设、内置预设均须明确 `schemaVersion: 1`，缺失或不支持版本直接拒绝；不从旧无版本自有预设猜补。
「自然聊天」的角色材料按作者模板在分段内展开；其余四套内置预设保留原作者分段，并按上述规则补齐独立材料分段。
预设不保存原生 Agent 内容。「系统提示组装」按本次启动最近一次接缝观测的顺序，
展示 DSH 只读系统段及随后加入的 Starry 预设分段。两组各有独立的折叠箭头，原生段默认收起，
Starry 预设默认展开；折叠只影响显示。原生行可查看、复制正文模板，
不能编辑、停用、排序或删除；预设排序仅改变预设组。没有观测时显示空态，
并可独立回放上一次发送的合并系统提示，不将其拆段或用于当前配置。
当前配置预览只展开当前已应用配置，草稿预览只展开草稿。提示词预设页在系统提示组装列表
下方就地展示「上次发送」，包含合并后的系统提示、运行上下文、世界书与 Skill、工具定义，
各块默认折叠、独立展开、只读，不参与预设排序。首次展开任一块会读取一次共享快照，
可手动刷新。宿主通过当前 profile 的原生 `Session.create` 回放最后一个助手响应或尝试
结算之前的日志，排除响应和后续编辑；回放不依赖当前预设编译。
尚无模型请求或回放失败分别显示空态或具体错误；原生 complete prompt 对
插件内容的覆盖以实际请求为准，不把接缝观测当作最终发送证明。

离线变量目录由 DSH 本地编辑适配层展示。固定版正式编译仅支持 Rust 窄契约允许的直接角色字段及会话引用；无权读取完整会话 ID、历史或变量值，未引用字段不得跨配对边界传送。完整预览不可用时保留本地草稿，不降级编译。
每个角色字段可用 `{{char.字段名}}` 独立读取；列表与对象整体输出 JSON，子项使用点路径
（数组从 0 开始），如 `{{char.alternate_greetings.0}}`、`{{char.depth_prompt.text}}`。
既有 `{{char}}`、`{{description}}`、`{{first_mes}}` 等别名仍指向对应字段。
卡内 `{{char.character_version}}` 是作者版本文本，`{{snapshot_version}}` 才是选定保存版。
字段不因用户同名自定义变量而覆盖；自定义变量只能用大小写敏感的 `{{getvar::名称}}` 读取。
空字段返回空文本；无法读取的角色、未提供的上下文和未知宏保留原宏并提示，循环引用也保留并提示。
目录显示说明、完整值、别名及可用/空值/不可用/动态生成状态，可搜索、复制和在编辑框光标处插入。
`variables` 操作只预览当前草稿与未保存默认值，不写文件；常规生效预览只使用已应用配置。
日期时间冻结在本轮开始，显示本机时区；英文日期名采用编译核心默认格式。
历史从原生 `deriveMessages()` 读取，只统计当前回放中 `user`/`model` 来源的用户和助手正文。
工具、注入内容和被压缩替换的旧原文不计入。空闲时长使用最后一条计入消息的活跃节点时间。
本轮输入从官方 `agent/inbox/claimed`
读取并冻结，不从输入框读取；配置页未提供本轮输入时显示不可用。
随机数、骰子、选项、UUID、条件与换行等纯文本工具可用；写入宏不执行。
`{{if::条件::成立::不成立}}` 可直接按角色字段或人设描述判断，例如
`{{if::char.nickname::（{{char.nickname}}）::}}`；分支支持多行和嵌套宏，只展开命中的一支。
世界书与快捷回复仍按原文处理，不因变量目录新增而改写历史或自动发送。

预设与人设的选择器、创建入口和操作菜单位于同一行。选择器标明当前库选项，选用只修改会话草稿；删除只删除本地库条目，不隐式清除已应用副本。配置操作菜单使用宿主 `Menu` 和 `MenuItemButton`；旧角色手动切换固定版必须先预览，再确认。本会话变量覆盖与跨会话本地默认值同时可见，保存和放弃相互独立。编辑框的变量插入使用当前光标或选区，完成后恢复光标。

成功切版后立即刷新同会话的配置、角色使用状态、Skill 与背景。配置页取消旧请求并清除其忙碌状态，重读期间不允许基于旧选择操作；迟到的旧请求不能覆盖新状态。未应用草稿按会话、作用域和选择分别保留。

## 9. 配置与旋钮（三层，能力递进）

| 层 | 用户 | 旋钮 | 位置 | 默认 |
|---|---|---|---|---|
| 1 | 普通用户 | `injectRatio`（滑块） | DSH 设置界面 → Starry 插件（schema 自动渲染表单） | 0.7 |
| 2 | 极客用户 | `thresholdRatio` / `retainRatio`（及 `modelPolicies` 按模型覆盖） | `~/.dsh/profiles/<name>/cordis.patch.yml`（或 `--patch` 叠加层） | 0.8 / 0.16 |
| 3 | 开发者 | 注入优先级、世界书激活、裁剪策略 | Starry Rust core + 注入服务 | — |

- 分层是架构的自然产物，不是额外设计：插件只做薄壳（发现文件 + 调 `/v1/injections:resolve` 或固定版 resolve、compile + 落进宿主自己的持久通道），设置 UI 由配置 schema 自动生成；DSH 压缩参数是现有插件配置；深度定制在核心
- 不设计"自适应联动"（Starry 自动触发 DSH 压缩）——两个系统的耦合点不做自动化，旋钮留在人手里，机制保持无状态
- 三个旋钮方向提示：调低 `thresholdRatio`（更早压缩）或调高 `injectRatio` = 注入优先；调大 `retainRatio`（保留更多尾巴）= 对话优先。后两者方向相反，不可同时最大化

## 10. 发布基线

- 装配核心是 Rust 纯函数（core 保持 `forbid(unsafe_code)`），不碰网络、key 或宿主会话；服务层 Dart 只提供资产、FFI 与 HTTP 外壳。
- Starry Gateway 管理普通工作区绑定；固定角色由当前原生 owner 存储域记录的 V1 绑定管理，历史事件不作为权限。本地固定版通过配对 Workspace Host 核验、解析和 Rust 编译，不回退 Gateway。DSH 使用宿主在本步 prompt assembly 捕获的可信 `model`，不迁移旧绑定键，也不猜默认模型或复用上一轮模型。
- `system-prompt/assemble` 注入可投递的角色预设及系统世界书；`agent/pre-step` 将可投递的用户世界书写入宿主持久通道。
- 角色绑定 Skill 使用绑定内的固定 `skill_snapshot` 与配置，不能换成独立 Skill 最新版。包内保存完整原文件；原生资源目录仅写入本轮可用文件，并校验清单与字节。路径只允许安全相对路径。
- `hosted_eager_paths` 是已载角色卡时的增量清单，显式 `[]` 表示无默认增量；缺省时沿用普通 Skill 的 `eager_paths`。绑定 `load_mode` 为 `eager` 或 `conditional_only`，与 `activation` 独立。已声明宿主增量的入口正文由受限 frontmatter 和获准增量组成，不重复加载独立角色核心。
- DSH 未接入可信存档解锁源时，`conditional_paths` 中的文件不落入原生资源目录；手动调用、关键词命中和聊天中的解锁陈述均不构成资格。可下载角色包的内容视为公开，平台独占机密不得放入包内。
- Skill 注册到角色 agent 的原生 SkillRegistry 作用域，不写全局目录；复用宿主 YAML 解析、`skill` 工具、手动调用和资源路径。`always`（默认）、`on_demand`、`manual` 沿 Starry 绑定语义，手动模式不允许模型自主调用。
- 当前固定版只读能力由配对 Host 的 `editionRead` 及显式引用维护授权决定；旧云端角色 OAuth scope 仅供隔离历史测试，不是现行角色授权。Starry 资源授权不增加 DSH 工具执行权限，声明工具缺失须明确诊断。
- 新步骤和原生 Skill 读取重核当前权限、版本及缓存；撤权、退出、agent 销毁和插件卸载清理挂载。已发送到 DSH 历史的正文不追溯删除。
- `GET /api/starry.skills?session=<id>` 仅从当前会话记录读取角色快照元数据，合并当前宿主 cwd / preset / live agent 的目录结果；不激活冷 agent，不写聊天记录。异步读取完成后重新检查选择，变化时返回 409。目录区分已配置、挂载和当前生效，不能以本地配置证明在线权限。
- 通用 CLI Skill 从独立用户级 CLI 安装目录注册，限制为 character / worldbook / assets / community 四项，实际执行只通过 `starry_cli`；CLI 账号不随角色切换。同名优先级使用宿主注册表结果；角色 Skill 始终只挂载至选定会话的 agent scope。工具或角色选择改变后不得使用目录缓存绕过校验。
- CLI 复用前核对发行清单、四个 SKILL.md、其直接引用的 references 和声明的格式宿主；运行时只复用同一已验证 CLI，不自动下载或回退 PATH。手动安装可替换旧版本或缺校验字段的旧指针；显式覆盖须提供固定摘要，当前固定发行摘要、程序或目录不匹配明确报错。独立用户配置保留。
- 全局 Skill 入口的整个按钮和溢出菜单项激活均恢复当前会话选择，包含文字点击与键盘激活；显式菜单及斜杠查看目标保持独立。
- Skill 面板按会话 ID、显式刷新及选择变化重读；宿主 retain/release 更新的摘要对象不触发重读，避免读取自身引起刷新循环。
- 通用 client 的 explicit-ID form 继续作为独立协议能力存在，但 DSH 适配器不得调用它。
- 插件配置包含预算、普通工作区 endpoint discovery/override 与 timeout。DSH 0.2.2-rc.5 原生 `plugins.row.config` 展示普通工作区预算、手动连接和健康状态；宿主只输出 API Key 配置状态，保存仅原子提交编辑的字段。固定角色的配对地址与读取凭证不在插件配置内。
- 预算分工：核心守单次注入预算，DSH 管会话压缩，插件不触发跨系统自适应联动。
- 故障注入只存在于独立服务的开发入口；生产业务 handler 不含测试后门。
- DSH 的可信 `model` producer 是本步 prompt assembly 的 `variables.model` 快照；插件只透传该值，缺失时 fail-open，绝不猜默认值或读取上一轮 request context。
- 开发期协议和数据库版本已经压平为发布 V1，不保留 `/v1/plan`、`/v1/rewrite`、V2/V3/V4 migration 或 compatibility alias。
