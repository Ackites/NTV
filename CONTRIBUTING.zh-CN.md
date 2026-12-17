# 参与贡献

中文 · [English](CONTRIBUTING.md)

欢迎提 issue 和 PR，中文、英文都可以。改动较大时，先开一个 issue 把做法商量好。

## 搭环境

Windows、macOS、Linux 都可以开发。环境（nsh 0.10.0、rustup、Android SDK、JDK 17、Node 22+）和常用命令见 [docs_zh/development.md](docs_zh/development.md)；应用的整体结构见 [docs_zh/architecture.md](docs_zh/architecture.md)。clone 之后先跑一次 `node tools/rust-lock.mjs` 再用 nsh 的命令，这样编译用的是 `Cargo.lock` 里的 Rust 依赖版本。

## 提 PR 之前

CI 会在每个 PR 上跑这些；先把你的改动涉及的跑一遍：

```sh
nsh check                                       # cargo check + tsc
nsh build                                       # tsc 看不到的问题（未知类名、View 里的裸文本）
nsh test                                        # 应用各 crate 的 cargo test + 无头 UI 测试
node tools/rust-lock.mjs --check                # 编译用的 Rust 依赖版本与 Cargo.lock 一致（改了依赖之后：--save）
node tools/check-plugins.mjs                    # 插件类型检查
(cd plugin-sdk && npm ci && npm test)           # 插件 SDK（改动 plugin-sdk/ 或清单规则后）
node plugin-sdk/tools/packed-smoke.mjs          # 打包后的 SDK 装到仓库外（改动它发布的内容或引擎查找方式后）
node tools/locales.mjs                          # 翻译齐全且一致
(cd ext/<crate> && cargo fmt --check && cargo clippy --all-targets -- -D warnings)
node ext/ntv-player/android/build-glue.mjs      # 改了 android/java 之后：提交重编的 AAR（CI 会比对）
node ext/ntv-player/android/test-disc.mjs       # 改了 android/java/…/disc、Texts 或 ByteRange 之后
node ext/ntv-player/android/test-transfer.mjs   # 改了 android/java/…/transfer 之后
node tools/licenses.mjs                         # 改了依赖之后：提交 THIRD_PARTY_NOTICES.md 与 assets/licenses.json
node tools/release-notes.mjs <版本>              # CHANGELOG.md 给这个版本的发布说明（发布工作流会用）
```

CI 查不到的（布局、动画、播放）要在模拟器或手机上看：做法见 [docs_zh/testing.md](docs_zh/testing.md)。

## 约定

- **提交**：用英文，`<类型>: <做了什么>`，类型是 `feat`、`fix`、`refactor`、`perf`、`test`、`style`、`chore` 或 `docs`；正文分条写原因和做法（bug 的成因、实测数字、踩过的坑）。
- **测试**：修 bug 先写一个修之前会失败的测试；新行为要带测试。Rust 测试名是描述所测行为的 `snake_case` 句子，Java 的是 `testCamelCase`。
- **代码**：标识符和注释用英文；模块职责单一，文件不要太大。分层与界面规则（控件只从 `ui/` 取、布局常量只用 `ui/layout.ts`、页面上不写说明文字）见 [docs_zh/development.md](docs_zh/development.md#约定)。
- **文字**：用户读到的每一处文字都写进 `locales/<区域>.json`，带英文与简体中文，用 `t()` 取（[docs_zh/architecture.md](docs_zh/architecture.md#语言)）；`node tools/locales.mjs` 检查翻译，nsh 按它们给 `t()` 的键和参数加上类型。Rust 的 crate 用 `tr!("区域.键", 名字 = 值)` 取（`ext/ntv-i18n`），播放器的 Java 用 `Texts.get("区域.键", "名字", 值)` 取，同一个脚本会检查。
- **文档**：`docs/` 是英文、`docs_zh/` 是中文，一页对一页；改一处就两边一起改。
- **内置插件**：脚本改了就把它的 `@version` 加一。
- **依赖**：优先用项目已有的；新增依赖要有理由，而且它的许可证要允许随 APK 分发。

## 不接受的内容

内容来源：资源站地址、现成的播放源列表，或者围绕某个未经授权的站点写的插件。NTV 是框架，仓库里不放这些；插件请发布在你自己的仓库（见 [docs_zh/plugins/publishing.md](docs_zh/plugins/publishing.md)）。

## 许可证

贡献的内容与项目其余部分一样，以 [Apache License 2.0](LICENSE) 授权。
