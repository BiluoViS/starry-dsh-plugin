# 方案定稿：我们写完整实现，AI 只负责接线

> 已实测验证，可以按此执行。
> 三个关键结论都有真实运行环境的数据支撑，不是推测。

---

## 1. 实测结论：能直接用官方 UI 组件 ✅

这是最重要的一条，它同时解决了「组件谁写」和「视觉一致性」两个问题。

在真实运行的 dsh 里做了跨插件 require 探针（从我们插件的 factory 里 require 官方组件库）：

```
require("@deepseek-ai/dsh-client-ui-primitives") → 102 个导出
```

需要的组件全都在：

| 用途 | 组件 |
|---|---|
| 弹窗外壳 | `Modal` |
| 取消 / 绑定按钮 | `Button` |
| 输入框 | `Input` |
| ＋添加世界书 | `IconPlusOutline16` |
| 删除某一行 | `IconCloseOutline16` / `IconCloseFill14` |
| 菜单项图标 | `IconUserOutline16` / `IconPersonalizationOutline16` |

技术依据来自 loader 源码：`makeRequire` 解析顺序为 seed → static → 已 materialize 记录 → 已注册 factory，注释明确写着「a factory that requires another registered-but-unmaterialized module **materializes it recursively**, so load order needs no external sequencing」——跨插件 require 走得通，且无需关心加载顺序。

### 为什么必须用官方组件（这条要求比"看起来一致"更本质）

- **主题联动**：自动跟随 `ui-theme` 的 light / dark / system，无需自己适配。
- **别的插件换皮也一致**：吃的是同一套 `--dsw-alias-*` design token 和同一批组件实例，不是我们模仿的样式。
- **无障碍与交互行为免费继承**：焦点管理、Esc 关闭、遮罩点击、中文输入法 composition 处理——官方 `Modal` 已做对，自己糊必然漏。
- **升级不漂移**：官方改组件我们跟着变，而不是硬编码 CSS 停在旧版。

**顺带要修的历史问题**：现在设置卡片的样式是我自注入的 CSS（当时为避免依赖 `YyYd_a_*` 这类构建期哈希类名）。既然 require 已验证可行，**卡片也应换成官方 `Input` / `Button`**，删掉那段自注入样式。这次一并做。

---

## 2. 重新切分：AI 的活变得极小

```
我们写（完整实现，含 UI 组件）
  ├─ 数据层：会话绑定读写 + 默认值
  ├─ 客户端服务：ctx.starryBinding.{getBinding,setBinding,getDefaults}
  ├─ 绑定弹窗组件：官方 Modal/Input/Button/Icon，含多世界书增删
  └─ 导出 BindRoleDialog，供 workspace 直接 require

AI 做（四处接线，不写任何组件）
  ├─ 菜单项：往 sessionMenuItems 加一项（照抄 rename 那项）
  ├─ 点击分发：加一行 if (id === "bindRole")
  ├─ 回调穿透：跟着 onRename 的路径加一条 onBindRole（3 层）
  └─ 挂载弹窗：require 我们的组件，放进根组件
```

AI 不再需要理解 Modal 用法、多值增删、数据持久化、错误处理，只做「把已有的东西连起来」。这类任务成功率远高于「照范例写一个新组件」。

额外收益：**组件在我们仓库里，可单测、可版本化、随插件升级**。若让 AI 每次安装都重写，等于每台机器实现都不同，出问题无法复现。

---

## 3. 为什么接线仍要 AI 做（而不是正则脚本）

即便组件我们写好，那四处接线仍要改 workspace 产物。改动面量化（rc.6 实际产物）：

| 指标 | 数值 |
|---|---|
| `dsh-client-ui-workspace/lib/client.js` 总长 | 111,613 字符 |
| 菜单项数组 | 500 字符（0.45%） |
| 点击分发 | 5 行 |
| `onRename` 出现次数 | **40 处** |
| 回调穿透层数 | **3 层**（`SessionNodeItem` → `SessionTree` / `FlatList` → 根组件） |

关键在最后两行。

**正则脚本在这里必碎**：只能可靠改「菜单数组」和「点击分发」两个小锚点，但**穿不过 3 层 prop drilling**——新增 `onBindRole` 要同时改 3 个组件的参数列表、2 处传参、1 处挂载弹窗。正则要么极度脆弱，要么根本表达不了。

**AI 能穿过去**：它读得懂组件结构，能跟着 `onRename` 的既有路径照抄一条平行的。典型「模式复制」，LLM 强于正则。

**且升级后重跑即可**：正则遇新版本失配直接失败；AI 对着当前真实代码改，dsh 内部重构了也能重新定位。

分工结论：**组件我们写（质量可控），接线 AI 做（适应性强）。**

---

## 4. 必须补验收脚本（否则整个方案不可靠）

最大风险不是 AI 改不对，而是**改错了没人发现**。AI 会自信地说「已完成」，然后：

- 菜单项加了，点击没反应（漏分发）
- 分发加了，回调没穿到根组件（`undefined is not a function`）
- 弹窗挂了，但没接数据层（存不进去）
- 语法错误 → dsh 白屏

这些失败**全在浏览器里，不在终端**。这次排查卡片问题已完整体会过：GUI 层失败极难定位，我最后是靠无头浏览器打探针才找到根因。

手段现成——就用这次的 puppeteer 脚本，做成 `npm run verify-ui-patch`：

- [ ] 会话菜单包含「绑定角色」，位置在「重命名」之后
- [ ] 点击后弹窗出现，标题正确
- [ ] 弹窗含 1 个角色卡输入框 + N 个世界书输入框 + 一个「＋」
- [ ] 点「＋」能加一行，点「✕」能删一行
- [ ] 填值点「绑定」→ 关闭 → 重开 → 值还在（证明真的写进数据层）
- [ ] 控制台零报错

任何一条不过即 FAIL，AI 继续修。这是让「AI 自己改」从赌博变成工程的关键。

---

## 5. 风险与边界（如实写进 README）

| 风险 | 说明 |
|---|---|
| 改的是别人的 node_modules | 与现有白名单补丁同性质，dsh 升级后失效需重跑 |
| AI 可能改坏 | 验收脚本兜底；改前自动备份 `client.js`，可一键回滚 |
| 不同版本代码结构会变 | README 写「找这个字符串」而非「改第几行」；找不到就报告失败，不许瞎改 |
| AI 可能过度发挥 | README 明确：只改这四处，不重构、不动数据层、不碰其他菜单项 |

还要写清一句：**这是 opt-in 增强，不装也能用**。数据层与设置卡片（默认值）不依赖此补丁，会话绑定可通过配置文件设置——UI 只是更好用。立场与现有白名单方案一致。

---

## 6. 执行顺序

```
第一步（我做，与 UI 方案完全解耦）
  1. schema 改造：defaultCharacterCardId / defaultWorldbookIds
  2. 会话绑定数据层 + 客户端服务
  3. 注入逻辑改造：读会话绑定，回落到默认值
  4. 设置卡片：改「默认」语义 + 世界书多值编辑 + 换用官方组件

第二步（我做）
  5. 绑定弹窗组件（官方 Modal/Input/Button/Icon）+ 导出
  6. 验收脚本 verify-ui-patch

第三步（AI 安装时做）
  7. README 接线指南 → AI 改 workspace 四处 → 跑验收脚本
```

第一步产物本身即可用（默认值、会话绑定都能生效），第三步失败也不影响前面。风险分层，不会一损俱损。

---

## 7. 待确认

1. 老配置 `characterCardId` / `worldbookId` 要自动迁移成新的默认值字段吗？
2. 是否现在开始第一步？
