<p align="center">
  <img src=".github/assets/starry-logo.png" alt="Starry 标志" width="120" height="120">
</p>
<h1 align="center">Starry for DeepSeek Harness</h1>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中打开 [Starry](https://dustarry.com)，从角色详情发起对话。插件会为会话载入角色设定、匹配相关世界书条目，并提供角色绑定的 Skill。

角色 Skill 可单独声明宿主行为增量，避免重复载入角色核心；接通可信宿主解锁源之前，条件参考文件保持关闭。

## 安装

目前可从源码打包。准备 Git、Node.js 22 或更新版本和 Dart 3.9.2 或更新版本，克隆本仓库。构建时会按 [`core-source.json`](core-source.json) 中的固定 Git 提交，将四个 Dart 包获取到 `.dart_tool/`，解析依赖并编译随包携带的核心。

在本仓库打包：

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm pack
```

在已安装 Harness 的机器上，将命令中的路径替换为生成的 `.tgz` 文件的绝对路径：

```sh
dsh plugin --profile web add "/path/to/starry-dsh-plugin-VERSION.tgz"
```

重启 Harness，在侧栏打开 Starry 并登录。安装已打包的插件只需要 Harness，无需 Dart 工具链。

本地联调时，将四个 Dart 仓库克隆到本仓库的同级目录，在注入服务中把 `pubspec_overrides.yaml.example` 复制为 `pubspec_overrides.yaml`。运行 `npm run build -- --source ../starry_injection_service`，再使用 `node --test "test/*.test.mjs"` 测试这份本地构建。`npm test` 和 `npm pack` 均按固定 Git 来源重新构建。

更新核心时，按 compiler → entities → codec → service 的顺序发布，每一步同步更新下游依赖 ref，最后把本仓库的 `core-source.json` 更新到已发布提交。`npm pack` 会核对随包 Worker 的来源，运行同一固定版的角色和世界书，并检查不完整或不匹配的版本请求被拒绝。随后在临时目录验证当前平台的固定 CLI 发行包。

## 许可证

插件使用 [Apache 2.0](LICENSE)。打包产物中的第三方组件遵循随包附带的许可证声明。
