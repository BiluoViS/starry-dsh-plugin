<p align="center">
  <img src=".github/assets/starry-logo.png" alt="Starry logo" width="120" height="120">
</p>
<h1 align="center">Starry for DeepSeek Harness</h1>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

In [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), open [Starry](https://dustarry.com) and start a chat from a character’s page. The plugin loads the character’s settings, matches relevant worldbook entries, and makes the character’s linked Skills available in the chat.

## Install

To build the package from source, use Node.js 22 or later and Dart 3.9.2 or later. Clone this repository and the following dependencies into the same parent directory, keeping their repository names:

- [Starry Injection Service](https://github.com/allenvissong-source/starry_injection_service)
- [Starry Character Card Codec](https://github.com/allenvissong-source/starry_character_card_codec)
- [Starry Domain Entities](https://github.com/allenvissong-source/starry_domain_entities)
- [Starry Prompt Compiler](https://github.com/allenvissong-source/starry_prompt_compiler)

Run `dart pub get` in `starry_injection_service`, then return to this repository and build the package:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm pack
```

On a machine with Harness installed, substitute the absolute path to the generated `.tgz` file:

```sh
dsh plugin --profile web add "/path/to/starry-dsh-plugin-VERSION.tgz"
```

Restart Harness, open Starry from the sidebar, and sign in. The packaged plugin runs in Harness without the Dart toolchain.

## License

The plugin is licensed under [Apache 2.0](LICENSE). Bundled third-party components follow the notices included in the package.
