<p align="center">
  <img src=".github/assets/starry-logo.png" alt="Starry logo" width="120" height="120">
</p>
<h1 align="center">Starry for DeepSeek Harness</h1>
<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

In [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), open [Starry](https://dustarry.com) and start a chat from a character’s page. The plugin loads the character’s settings, matches relevant worldbook entries, and makes the character’s linked Skills available in the chat.

Role Skills can supply hosted additions separately from their standalone character core. Conditional references stay closed until a trusted host unlock provider is available.

## Install

To build the package from source, use Git, Node.js 22 or later, and Dart 3.9.2 or later. Clone this repository. The build fetches the four Dart packages at the fixed Git commits in [`core-source.json`](core-source.json) into `.dart_tool/`, resolves dependencies, and compiles the bundled core.

Build the package:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm pack
```

On a machine with Harness installed, substitute the absolute path to the generated `.tgz` file:

```sh
dsh plugin --profile web add "/path/to/starry-dsh-plugin-VERSION.tgz"
```

Restart Harness, open Starry from the sidebar, and sign in. The packaged plugin runs in Harness without the Dart toolchain.

For local development, clone the four Dart repositories alongside this repository and copy `pubspec_overrides.yaml.example` to `pubspec_overrides.yaml` in the injection service. Run `npm run build -- --source ../starry_injection_service`, then `node --test "test/*.test.mjs"` to test that local build. `npm test` and `npm pack` rebuild from the fixed Git sources.

When updating the core, publish compiler → entities → codec → service in order, updating downstream dependency refs at each step. Then update this repository's `core-source.json` to the published commits. `npm pack` verifies that source graph, resolves a fixed character and worldbook through the bundled Worker, and checks that incomplete or mismatched edition requests are rejected. It also checks the pinned CLI release for the current platform in a temporary install directory.

## License

The plugin is licensed under [Apache 2.0](LICENSE). Bundled third-party components follow the notices included in the package.
