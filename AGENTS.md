# AGENTS.md — @starry/dsh-plugin 安装与维护规则

本仓库是 Starry 的 DSH 宿主适配器。修改时以 `CONTRACT.md`、当前生产代码和测试为准。

## 1. 架构边界

- 普通会话提交 `workspacePath`、可选 `workspaceId` 与本步可信 `model`，Gateway 按默认 profile 或工作区路径最长段前缀选择资源。角色会话由 owner-only `POST /api/starry.role-operations` 统一创建。安装版从已验证的本机 Workspace Host 读取固定版；确认后先登记版本保护，再提交当前宿主存储域绑定。配对通过宿主授权流，连接信息与一次性票据分开输入；`editionRead` 禁止读取会话、草稿或写入，引用维护由资料库所有者单独启用，范围只限本登记的引用。生产入口不注册旧 OAuth 快照/租约、网页角色启动或旧角色来源路由。角色编译只用已配对 Host 的 Rust 实现，失败不回退 Gateway。
- 侧栏通过 owner-only `summaries` 读取当前绑定。历史投影只能在 `recovery` 时提供标题，按会话隔离，不能授权、跨会话归组或批量归档。恢复须显式选择已安装版本。分区不得改写工作区归属。
- 角色预设先保留 `messages[]` 的角色与位置；只有聊天历史前的 `system` 消息进入 `starry:conversation-preset`。世界书系统条目可在角色预设前后组装，深度处的 `user` 条目仅能通过 `agent/pre-step` 插入当前批次。普通 Gateway 会话保留成品卡和扁平世界书通道。
- 角色会话可从原生「对话配置」页签（空白会话从行菜单）管理本地配置。只读实际角色记录确定作用域，以宿主回合信号冻结已应用版本。固定版完整预览与实际组装共享已配对 Host 的 Rust 编译器；本地离线编辑仅提供变量目录与语法试跑，新增段落使用官方 `interpolate: false`。不得改写世界书历史、普通会话或输入框内部状态。
- 「对话配置」显示时，在当前会话容器内隐藏原生输入座位及聊天宽度拖拽条；返回对话恢复。官方 0.2.2-rc.3 的 `.kiGsTW_widthHandle` 会跨越配置页按钮，不能只隐藏输入框而保留拖拽层。配置内容从页面顶部开始排列。“角色版本”放在配置分类列表的“变量”下方，在同一配置区域显示状态、预览与恢复；不在顶部另放按钮或跳转主面板。待恢复角色默认打开此分类，配置读取失败不能遮住版本入口；切换分类保留配置草稿。
- 内置变量目录由本地编辑适配层展示，固定版正式解析以 Host Rust 编译器支持的窄契约为准。角色字段用 `{{char.字段名}}`，数组与对象同时提供整体 JSON 和子项路径；字段读取当前选定快照，不读取云端最新卡。目录显示说明、值、别名与状态。自定义变量走 `getvar` 独立命名空间，会话覆盖优先且空值有效。日期、历史与已提交输入按本轮冻结；缺失、未知与循环引用必须可见，写入宏不执行。详见 `CONTRACT.md` 的对话配置契约。
- 配置选择、操作菜单和帮助内容使用不同控件：预设与人设使用单行选择器、新建图标和更多菜单；选择器标明当前选项，选用或删除后关闭。配置菜单复用 DSH 的 `Menu`、`MenuItemButton` 与 `Button`，浮层定位、材质、键盘导航、外部关闭与焦点恢复交给宿主。角色分组菜单使用官方 `contextMenu.button` 和 `contextMenus`，不重复新建入口；版本行只直显主要操作，预览和确认不能省略。变量页同时显示本会话覆盖与本地默认值，二者独立应用、保存和放弃。插入变量替换编辑框当前选区并恢复光标，不固定追加到末尾。
- 世界书 `user` 条目须带 `source.kind = "starry"` 进入宿主日志；`system` 条目由宿主随系统提示记录。官方宿主无法投递的角色与位置须可见，不伪造模型回复、不改写历史。默认角色预设必选核心、可选材料空值不发送；不另加独立角色卡或人设 section。原生内容只读，实际预览通过宿主 Session 回放最近模型响应之前的请求状态。
- 注入失败保持 fail-open，不阻断普通对话。迁移后明确待恢复的角色会话可查看历史，但不接受模型回合，直至用户确认可用版本。
- 对话内容不离开本机；插件不读取 LLM key。
- 旧角色记录只用于回读。新绑定使用 `native-fixed-role-store` 与当前 storageDomain；核对活跃会话对象、会话锚点、唯一成员关系和修订后先持久初始化配置，再提交绑定，不追加历史角色事件。已有配置不覆盖。内置聊天历史变量使用 `deriveMessages()`；只按活跃 surface 节点从日志补取时间。禁止误用旧 CLI 安装包或只提供 `events` 的 mock 证明宿主接线。
- 旧云端快照缓存测试隔离使用 `dshHomePath()`、profile URL、origin 与账号；不构成现行角色生产读路。固定版通过配对 Host 核验实际绑定与当前权限，两个接缝共享本回合冻结状态；坏摘要、失效授权与错误不得冒充有效缓存。
- **服务端在同级 `starry_injection_service`（Dart 服务壳、Rust 解析核心），与本仓是协议两端。**
  改协议必须两侧一起改,并实际跑一次端到端注入 —— 两侧各自单测全绿也可能契约
  对不上。服务端那侧的约束见它自己的 `AGENTS.md`。
- `src/client/types.ts` 是宿主无关协议。显式裸 `characterCardId/worldbookIds` 只服务非 DSH 调用方；DSH 角色会话使用完整库地址，不按当前打开的库猜 ID。

禁止恢复：

- `llm/stream` 请求改写；
- `characterCardId` / `worldbookId` / `defaultCharacterCardId` / `defaultWorldbookIds` DSH 配置键；
- `bindings`、session-binding fold、读时迁移；
- DSH workspace bundle 的“绑定角色”UI patch；
- 旧 `/v1/rewrite`、`/v1/plan` 兼容端点。

## 2. 安装

Starry CLI 是独立用户级程序，不能放入 `dshHomePath()` 或 profile 目录。
官方 DSH 的 pnpm 默认拦截依赖安装脚本；npm 包不得声明安装期脚本。
手动 `npm run install-cli` 与 prepack 共用 `ensureVerifiedCli()`；下载固定 GitHub Release，
核验摘要/平台/版本后安装完整目录。CLI 配置和登录不继承插件 OAuth。
复用时核验 V1 可信 Host 发现能力、发行清单与程序一致、四个 SKILL.md 及其直接引用的 references、
能力文件声明的可执行格式宿主。手动安装可替换旧版本或缺校验字段的旧指针；当前固定发行的摘要、目录或包不匹配时明确报错。运行时不自动下载；
运行时工具只复用已验证 CLI。显式 `STARRY_CLI_BIN` 必须为绝对路径并提供匹配的 `STARRY_CLI_SHA256`，不静默替换、不修改用户配置。
`starry_cli` 经当前 profile 的 loader 加载宿主 `dsh-tools` peer，
在可卸载的 tools 子作用域注册；不修改全局 PATH 或 `process.env`。
CLI 的四个管理 Skill 在当前 profile 的 skills 子作用域共享注册，完整目录与
references 保留；实际命令经 `starry_cli` 执行，不从角色推断 CLI 登录身份。
角色 Skill 只挂载到该会话的 agent scope。统一 Skill 面板和
`GET /api/starry.skills` 补齐只读冷会话配置；只有原生当前目录的实际胜出项才
标记生效。同名来源、停用、未挂载与缺少工具须可见，不能将配置目录当成权限。
固定版角色按 pairingId 和 editionId 分组。执行工作区属于会话；创建时重新核对真实成员关系和目录。
原生斜杠 source 和缓存维持宿主行为；插件另注册 `starry-skills` 查看入口。
全局 Skill 入口的整个原生按钮与溢出菜单项激活均重置显式查看目标，
覆盖文字点击和键盘激活；图标卸载时释放父入口监听。

以未修改的官方 DSH 安装包为插件交付的兼容基线。优先使用公开的插件扩展点；
宿主缺少必要能力时记录缺口、影响和 CLI 或插件替代方案。禁止修改宿主、预加载脚本和安装包，禁止引入专用原生桥或实验客户端依赖。
宿主扩展的验证不能作为插件在未修改官方宿主上已兼容的证据。

仅 DSH 所有者的当前官方 Starry 嵌入页通过 `roleOpen: "install-v1"` 与 owner-only `install-and-open` 请求打开固定版。详情页确认后取得账号入库回执；缺失时仅按库所有者对当前 Host 和账号会话授权安装并独立回读同版。不扩大 `editionRead` 或转发网页凭证。成功导航须复核原操作回执、当前 owner 摘要的配对、版摘要、targetRevision 和唯一工作区成员关系；同原请求 ID 可重试未知回执，已确认提交只查询状态。网页不发布选版能力、不展示会话标题、不接收网页选版命令；已有会话换版仅使用本机 DSH 侧栏并显式确认。旧网页字段及日志不得转换为本机确认。持久操作、空草稿复用、版本升级和恢复由宿主服务统一负责。

DSH 0.2.2 的浏览器宿主支持 `sidebar.panellist` 与 `main` keyed slot。
Starry 用同一个 `starry` 标识注册侧栏入口和主面板，追加星团、广场、我的，
底部 `sidebar.footer.action` 头像入口打开个人中心，不修改 DSH 本体。
五个主栏目只注册显示锚点；常驻网页由 `shell.overlay` 管理，首次进入才创建，
切换栏目通过宿主展示 V1 的 `starry.host.navigate` 消息走网页内部路由，
切换到会话或其他面板隐藏且不可交互，不重新装配 guest。初始 URL、显式刷新和改址
才决定 guest 的加载地址。网页拒绝或未确认导航时明确反馈，不假报切换成功；旧网页
可用工具栏刷新打开目标路径。当前源码支持在本机夹具核对的 DSH 0.2.2-rc.3 与 0.3.0-rc.3
的 frame 类；未知布局不挂载 guest，显示诊断。真实原版安装包及 Electron 验收需实机证据。原生 OAuth 授权 guest 独立保留原契约。
账号入口对齐原生账号菜单：展开时 44px 行高、24px 圆形头像、14px 文字与 8px 间距，
收起时使用 36px 图标按钮；颜色、圆角与悬停使用宿主变量。
个人中心选中态订阅 `layout.panelInfo`，离开面板立即撤销，不以鼠标焦点判断选中。
网页地址默认 `https://dustarry.com/`，可在面板的“网页地址”中修改；
该偏好保存在当前浏览器，不是 Gateway 服务地址，不包含 key 或查询参数。
开发预览使用显式配置的网页地址。线上网页通过 `https://api.dustarry.com`
使用独立 OAuth 与账号 API；实际 API origin 仍由网页准备意图提供。
插件通过公开 `sidebar.workspaces` 单座位的优先级注册组合侧栏，
复用官方注册项的组件、注入、状态仓和语言配置，在普通工作区列表上方直接渲染角色区。
原生子座位声明通过插件私有别名组合，保留原组件、权限注入与状态；
跟随注册、卸载和热更新释放，不能删除或改写官方注册项。
角色选择入口位于“角色”标题右侧，以小人加号图标打开“我的”，不另放文字按钮。
鼠标点击留下的焦点不保持悬停样式；仅 `html[data-input-modality=keyboard]`
下使用 `:focus-within` 显示键盘操作，选择高亮随原生 `usePanelInfo` 面板状态撤销。
角色区按宿主真实工作区成员关系与角色身份显示可折叠分组，分组使用小人图标，
名称取 owner 摘要的当前选择标题；恢复态才可用旧投影补标题，内部显示独立会话标题；无标题显示「新对话」，工作区仅在提示中显示。同名角色不能跨身份合并；
折叠偏好持久保存，恢复当前会话时展开所属分组。
分组行与原生工作区统一为 32px，蓝色描边浅色填充的小人图标在悬停时
切换为左侧展开三角，右侧显示角色菜单和新建会话入口。角色版本预览、恢复只在“对话配置 → 角色版本”显示，角色菜单、角色详情与输入位的恢复入口均进入此分类，不保留独立版本页面。通过原生会话标题栏共享 store 与 `selectView` 切换页签；空白会话复用同一配置组件的主面板座位。新建会话表单保留在右侧内容区域。
新建从当前 owner 绑定读取真实选择，经工作区注册、授权核验和角色准备链路；
不得调用裸会话创建后遗漏原生绑定。
从已有分组新建会话时，按原会话的真实成员关系复用当前工作区，不重新注册角色默认工作区；
原工作区不可用时明确报错，不把新会话放进另一个工作区。
角色读取不执行聊天命令，不写聊天事件，也不读取凭证。
长列表按原生规则每次展开 5 个非空会话，空白会话不占额度；当前会话、
运行中、等待交互、子代理运行或未读完成状态自动提高显示额度（最多 50）。
折叠分组重置额度，归档会话恢复前不可打开。
角色会话在渲染前从普通列表的 sessions 快照与工作区成员快照中分区排除；
角色区读取完整源。禁止使用 DOM 遮蔽、MutationObserver 或侧栏 portal 去重。
插件创建的 `Starry/角色工作区/<稳定角色标识>/` 工作区，在成员全部为角色会话或为空时，
从普通列表快照中省略；有普通或未加载会话时保留。普通项目工作区不按角色名称排除。
底层 sessions 服务与工作区成员列表不变；卸载插件后由官方列表恢复完整展示。
原生搜索框同时筛选两个分区，远端正文命中按角色投影分流。
归档筛选沿用原生状态仓；普通列表拖拽和排序保存必须保留不可见会话位置与角色工作区偏好，
不能用过滤后的账户或成员集合裁掉原生持久状态。
角色行通过官方 `contextMenu.button` 工厂提供更多菜单，使用宿主已有的
归档/恢复、置顶/取消置顶、重命名与分支操作。
操作权限、状态、运行中归档确认和提示由 DSH 管理；插件不复制操作逻辑。
角色分组的「删除角色」使用原生 `Modal` 确认，通过宿主 `uiWorkspace.archiveSession`
归档确认范围内的该角色会话并移出默认侧栏；保留聊天记录、工作区文件和云端角色卡。
确认明确会停止运行中的会话，执行前按每条会话重新核对角色身份和原生归档权限。
不得因搜索、折叠或可见行数漏归档，也不得将确认后新增的会话静默纳入。
部分失败保留具体原因并允许只重试未归档项；归档列表仍可恢复。
不得依赖本机新增的宿主工厂。官方 0.2.2-rc.3 没有独立资源过滤扩展点；
当前方案通过公开座位组合实现插件内源分区，不修改宿主安装包或全局数据源。
侧栏管理必须与 `remote.commands` 的可用性解耦，历史加载失败不能隐藏角色分组。
向 React 传递宿主可观察源时，用闭包调用该源的 `getSnapshot()` 和 `subscribe()`，
保留方法的对象上下文；拆出方法会使真实宿主的 `refreshSnapshot` 读取失败。
角色详情通过 `conversation.view` 注册 `starry-character` 原生“角色”页签，
与“对话 / 轨迹”同排，沿用宿主的选择、排序与更多菜单。不再注册标题栏 Starry 按钮。
角色会话行统一使用官方「…」菜单按钮；空白角色会话尚无原生页签栏，
通过 `contextMenus` 在菜单内提供“打开角色详情”，使用专用 `main` 显示入口；
首条消息后使用原生页签。普通会话的“角色”页签显示未关联提示。
窗口背景从 `shell.overlay` 挂载，依照会话选择和当前面板限定显示范围。
透明处理依赖已核验的官方 DSH 窗口容器和样式，未知容器时不挂背景。
当前固定版背景通过 owner-only `/api/starry.role-background` 按实际绑定从已配对 Host 读取，验证角色引用、版摘要、长度、图像类型与当前权限。授权或绑定不可用时不显示旧图；不请求云端源卡封面、不读旧 OAuth 缓存。隐藏或离开释放显示数据，迟到结果不得回填已变更会话。旧版云端快照与背景缓存仅留隔离测试，不能成为当前生产读路径。
当前宿主通过 `conversation.view` 的 list slot 提供“对话 / 轨迹”同排的原生页签，
轨迹与统计插件均以 `id`、`label`、`order` 注册；Starry 可直接使用该扩展点，无需修改安装包。
原生页签列表读取全局注册项，不自动按角色会话筛选；角色专用入口需在插件内处理会话选择。
部署范围由网页构建配置决定，不从 DSH 握手或连接状态推导。
原生页签只挂载显示区域，窗口扩展点按该区域的实际尺寸定位并保留一个网页实例，
不移动或重新装配已有 guest；切回其他页签后隐藏且不可交互。
角色页显示时隐藏同一原生滚动区域的输入座位，切回页签恢复；标题栏始终可操作。
空白会话专用面板通过“返回对话”恢复宿主导航。
另开角色页或卸载窗口会释放原实例；切换角色前应保存未完成的网页编辑。
桌面端通过公开的 `dshDesktop.browser.acquire/release/onOpenRequested` 租约
创建原生 `webview`；必须先以 `about:blank#<lease>` 和批准的 partition 装配，
初始 `dom-ready` 后再导航，卸载时释放租约。插件授权使用第二个同身份、同
partition 的批准租约保留角色原页；每个 guest 内的 OAuth 跳转保持顶层，
不可退回 iframe 内导航或在 Electron 主窗口预开 `about:blank` 弹窗。
普通浏览器端保留 iframe，OAuth 独立弹窗完成后激活原页会话。
头像仅通过展示协议读取，按 origin、账号和头像身份缓存单张缩略图；
不得读取或转发网页凭证。原生 guest 读取前必须核对当前 origin，
禁止在 OAuth 提供商页面执行头像读取。官方宿主只在本次 DSH 进程内保留
partition；跨进程保留依赖宿主提供持久分区能力。
宿主环境通过 `starry.host.connect` 握手声明 `id=dsh`、runtime 与实例标识，
协议见主应用 `docs/contracts/host-presentation-v1.md`。该标识不是登录或权限凭据。
迟到的头像回复保留一条供后续读取；发布前重新核对账号与头像身份。

官方宿主现有网页租约不支持跨进程保留登录，插件不能覆盖租约的
`partition`。官方站点的「记住此设备」在桌面端默认开启，登录后由 `dsh-app://app`
单独注册不可导出的设备密钥，授权有效期最多 14 天。关闭会清除本地密钥并记住选择；
重启后由匿名 guest 和账号 API 完成会话兑换；
角色 OAuth、浏览器模式与自定义网页地址不参与。`scripts/desktop-storage-policy.mjs`
只供 macOS 原版租约隔离与沙箱检查，不生成补丁。策略验证不等于 Electron 登录重启验收。
设备恢复的暂时失败不锁死本次插件实例；新 guest 文档可在 5 秒限频后重试。
已提交恢复的文档不重用 verifier，成功、撤销和显式退出保持终态。

```bash
corepack enable pnpm
dsh plugin --profile <name> add @starry/dsh-plugin
```

验证配置树包含插件：

```bash
dsh web --dump-config | grep -A2 "id: starry"
```

运行中的 DSH 不会自动加载新插件，需要重启。安装目录通常为：

```bash
STARRY="$HOME/.dsh/profiles/web/node_modules/@starry/dsh-plugin"
```

DSH 0.2.2-rc.5 中，从「插件 → Starry → Starry 组件的配置」打开预算和连接设置。
此页由原生 `plugins.row.config` 接入，无需宿主补丁；API Key 只显示配置状态。
绑定管理在 Starry 网关。

## 3. 重启

插件安装或服务端 bundle 变化后必须重启 DSH。若当前智能体运行在 DSH 内，只能使用脱离当前进程组的 helper：

```bash
node "$STARRY/scripts/restart-dsh.mjs" --status
node "$STARRY/scripts/restart-dsh.mjs" --dry-run
node "$STARRY/scripts/restart-dsh.mjs" --delay 10
```

实现是纯 Node 跨平台脚本（无新依赖）：Windows 用 PowerShell `Get-CimInstance` 枚举进程、`taskkill /T [/F]` 终止，POSIX 用 `ps`/SIGTERM→SIGKILL；`spawn(...,{detached:true}).unref()` 脱离调用进程组。

重启会中断当前会话，执行前必须取得用户同意。脚本返回后不要继续轮询；当前会话随重启结束属于预期行为。

上述脚本匹配 `dsh <mode>` 命令行服务，不能识别 macOS 桌面 App 主进程。
桌面 App 重启须按已核实的 App 绝对路径和进程身份执行；若智能体就在该
DSH 内，同样必须由脱离当前进程组的 helper 完成退出与重新启动。

不要按端口杀进程：浏览器连接也可能占用同一端口。helper 按命令行识别 DSH 服务（`<bin>/dsh <web|tui|serve|desktop>`）。

## 4. 配置

正常情况下依赖 Starry endpoint discovery，不需要手工配置：

```yaml
- id: starry
  name: '@starry/dsh-plugin'
  config:
    injectRatio: 0.7
```

可选键：

| 键 | 默认 | 含义 |
|---|---:|---|
| `injectRatio` | `0.7` | 注入预算比例 |
| `endpointFile` | 平台默认 | 覆盖发现文件路径 |
| `baseUrl` | `''` | 手工服务地址；需和 `apiKey` 同时设置 |
| `apiKey` | `''` | 手工 key；需和 `baseUrl` 同时设置 |
| `timeoutMs` | `2000` | resolve 超时，之后 fail-open |

`baseUrl/apiKey` 只填一项时整对忽略并回到 discovery，同时记录警告。设置页优先于 profile config；profile config 优先于 discovery。

绑定不属于这些设置。请在 Starry“网关”页配置默认 profile 与工作区绑定。

## 5. 修改与验证

构建编译 TypeScript 宿主与协议 SDK，并从 `src/browser/index.cjs` 唯一浏览器源码生成 `client/index.js`。生成物只由 `scripts/build-browser.mjs` 更新；`npm run verify:browser` 校验。浏览器模块仅用宿主同步 require，不复制宿主依赖。构建不获取 Dart 包或编译随包核心，固定版解析与编译由配对 Workspace Host 完成。

默认优先执行受影响定向测试；确需全量时使用 `npm test`，其 pretest 包含构建、lint 和 lint selftest。正式打包须运行实际 stock 成员和程序检查及当前平台已发行 CLI 校验。`npm pack --dry-run --ignore-scripts` 只能核对候选成员，不等于正式分发通过。

可选真实注入服务须明确 `STARRY_TEST_DART`、绝对 `STARRY_SERVICE_DIR` 及精确 `STARRY_SERVICE_REVISION`。AOT Host 测试须明确 `STARRY_WORKSPACE_HOST_TEST_EXECUTABLE`、绝对 `STARRY_WORKSPACE_HOST_TEST_SOURCE` 及 `STARRY_WORKSPACE_HOST_TEST_REVISION`；Web smoke 另须 `STARRY_WEB_PERF_SOURCE` 和 `STARRY_WEB_PERF_REVISION`。指定后须核对干净 Git 根与精确修订，缺输入不走正式仓兜底；未启用的实测明确跳过，局部合成夹具不代表真实 Host。

静态门禁（`scripts/lint.mjs`，仅用仓内已有的 TypeScript 编译器 API，不引入 ESLint）覆盖：

- `no-empty-block`：空 `{}` 必须显式拒绝；
- `no-unused-caught-error`：`catch (e)` 不读 `e` 即视为静默吞错，必须记录或改写裸 `catch {}`；
- `no-floating-promises`：返回 Promise 的调用必须 `await` / `void` / `return` / `.catch()`。

### React peer 依赖保留依据

`peerDependencies.react: ^18.2.0` 是真实宿主契约，不是历史残留：

- 浏览器源码 `src/browser/index.cjs` 运行时同步 `require("react/jsx-runtime")` 与 `require("react")`；
- 设置页和侧栏组件使用 React hooks 与 `jsx/jsxs` 运行时；
- DSH web 宿主通过 `dsh.client.inject` 注入 `@deepseek-ai/dsh-client-ui-*`，其自身即 React 18 应用。

删除该 peer 会让 npm 不声明宿主必须提供 React，安装期失去版本对齐。

`peerDependencies["@deepseek-ai/dsh-session"]` 同样是当前宿主契约：
回放读取器从当前挂载的服务树加载 `dsh-session` 和 `dsh-session-data`；插件
源码目录不一定属于宿主拦截范围，原生动态 import 也不经过 DSH
模块路由。DSH 的 linked package 加载器只将已声明 peer 的模块路由到当前安装；不能让这个导入落到
机器上旧 CLI 的会话包，也不能复制另一份 Session 类参与宿主日志写入。
该 peer 标记 optional，包管理器不另行安装会话模块；角色服务由当前 DSH
宿主提供它，插件本地构建及协议测试不需要第二份宿主。

改动生产 seam 时至少核对：

1. `workspaceFields()` 提交原始绝对工作区路径和可选 workspace id，不在宿主侧折叠大小写或做前缀匹配。
2. 普通 DSH 请求由 Gateway 选择工作区资源；固定版使用当前授权会话和已配对 Host。坏记录、版本变化、撤权不能回退默认角色。历史记录要求显式重新准备。
3. `agent/pre-step` 只对本步新用户文本触发；工具续跑的空 claimed 批次不重复注入。
4. 去重身份使用 `book + uid`，不用本次命中的 `key`。
5. 角色卡文本经过 `sanitizeCardText` 后再进入严格插值的 prompt renderer。
6. 普通 Gateway 的异常、超时、坏响应保持 fail-open 并刷新健康状态；已安装角色的授权/版本校验失败必须拒绝该回合，不得落到 Gateway。
7. 配置 schema、浏览器设置卡、`cordis.patch.yml` 与文档不能重新出现旧绑定键。
8. 所有持久化注入消息（含自动 Skill 指令）必须在发布前生成真实 UUID `id`。
   桌面回归必须把本步完整 `decision.messages` 写入实际宿主 Session 后恢复，
   不能只恢复世界书消息而跳过 Skill 消息。

已知陷阱：

- 当前 Cordis 禁止从未声明依赖的外层 context 读取 service。可选的
  `settings`、`workspaces`、`tokenMeter` 分别用 `ctx.inject` 子作用域捕获，
  不把它们升级为顶层必需依赖阻塞插件。浏览器设置卡同样用独立子作用域。
- `apply` 不得返回清理函数；注册与清理由 Cordis effect 管理。
- `module.exports = {...}` 后再写 `exports.x` 会写到另一个对象。
- 浏览器设置页用插件管理器传入的 `ConfigPageForm` 原子提交变更。`configForms.describe()` 仅供读取脱敏 Key 的配置状态；未编辑的 Key 不提交。
- 浏览器角色启动器必须注入 `remote.commands`；`remote` 不包含命名空间的
  依赖声明。用真实 Cordis 验证命令服务的延迟挂载与卸载，普通对象 mock
  不会触发该服务访问门禁。
- 当前 DSH 对无工作区会话禁用输入。手动新建必须明确选择已有有效工作区；官方安装并打开角色时使用按配对和固定版摘要确定的专用工作区。注册失败不创建会话，已存在会话与同一请求的重试保留原工作区，不能借用其他会话或把历史标题当权限。
- `model` 是可选协议字段；只有宿主能提供可信当前模型标识时才透传，禁止猜值。
- 关键验证要运行真实测试/构建；文件存在、静态搜索或 OpenSpec checkbox 不等于生产链已生效。
- macOS 官方安装包的历史夹具仍需与当前 rc.3 原生存储及回放接口实际复核。旧 `appendPluginRecord` 路径、仅模拟 Session、静态座位及 package 成员检查不能作为真实新 owner 绑定、Electron 登录重启与模型回复的通过证据；不改官方安装包。

## Source combination and published artifact identity

`sourceRevisions` projects the App release-source lock (including the candidate CLI revision); `cliCommit`, `cli` and archive digests describe an actual published artifact only. `npm run verify:candidate -- --app-root ABS_APP_GIT_ROOT` validates the explicitly selected local source combination. Normal prepack requires matching published CLI source and runs real stock package member verification plus existing CLI archive checks; a local source or development binary is never an already-published archive. Physical stock Host and paired App acceptance are separate.
