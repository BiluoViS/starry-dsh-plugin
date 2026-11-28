<p align="center">
  <img src=".github/assets/starry-logo.png" alt="Starry 标志" width="120" height="120">
</p>
<h1 align="center">Starry for DeepSeek Harness</h1>
<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 中打开 [Starry](https://dustarry.com)，从角色详情发起对话。插件会为会话载入角色设定、匹配相关世界书条目，并提供角色绑定的 Skill。

## 安装

目前可从源码打包。准备 Node.js 22 或更新版本、Dart 3.9.2 或更新版本，将本仓库和以下依赖克隆到同一父目录，保留仓库名：

- [Starry Injection Service](https://github.com/allenvissong-source/starry_injection_service)
- [Starry Character Card Codec](https://github.com/allenvissong-source/starry_character_card_codec)
- [Starry Domain Entities](https://github.com/allenvissong-source/starry_domain_entities)
- [Starry Prompt Compiler](https://github.com/allenvissong-source/starry_prompt_compiler)

先在 `starry_injection_service` 中运行 `dart pub get`，再回到本仓库打包：

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm pack
```

在已安装 Harness 的机器上，将命令中的路径替换为生成的 `.tgz` 文件的绝对路径：

```sh
dsh plugin --profile web add "/path/to/starry-dsh-plugin-VERSION.tgz"
```

重启 Harness，在侧栏打开 Starry 并登录。安装已打包的插件只需要 Harness，无需 Dart 工具链。

## 许可证

插件使用 [Apache 2.0](LICENSE)。打包产物中的第三方组件遵循随包附带的许可证声明。
