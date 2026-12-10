// Headless test harness for ui/markdown: exercises real Markdown presets, dark/light color schemes,
// custom vs default link handling, and scrolling inside NTV's Card surface.
import { mount, Scroll, setColorScheme, signal, Text, View } from "nsh";
import { Button, Card, hasMarkdownContent, Markdown } from "./index";

export const FULL_MARKDOWN = [
  "<!-- hidden build comment -->",
  "## What's Changed",
  "",
  "Intro paragraph with **bold**, *italic*, ~~legacy~~, `mediacodec`, and literal $10 to $20 plus `a$b$c`.",
  "",
  "### Added",
  "",
  "- **Unified engine**: supports `.mkv` and [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)",
  "  - Nested bullet with *emphasis* and `libass`",
  "    - Third-level bullet",
  "- Second bullet item",
  "",
  "### Steps",
  "",
  "1. First ordered step",
  "2. Second ordered step",
  "",
  "> Quoted release note line",
  "",
  "> [!NOTE]",
  "> GitHub alert callout body",
  "",
  "```sh",
  "sha256sum -c SHA256SUMS",
  "```",
  "",
  "| ABI | Package |",
  "| --- | --- |",
  "| arm64-v8a | NTV-arm64.apk |",
  "",
  "---",
  "",
  "**Full Changelog**: https://github.com/Ackites/NTV/compare/v1.0.0...v1.1.0",
].join("\r\n");

export const CJK_CHANGELOG = [
  "升级至统一 LGPL libmpv 播放引擎，扩展容器与字幕支持。",
  "",
  "### 新增",
  "",
  "- **统一 LGPL libmpv 播放引擎**：默认启用**自动**零拷贝硬解（`mediacodec` -> `mediacodec-copy`），支持实时切换**软解**开关。",
  "- **外挂字幕**：兼容 `srt`、`ass`/`ssa` 与 `vtt`。",
  "",
  "### 修复",
  "",
  "- **已下载视频 DLNA 投屏**：完善 `media.key` 匹配与 Range `206` 拖动。",
].join("\n");

export const UNSAFE_LINKS = [
  "[Safe Web](https://example.com/release)",
  "[Plain HTTP](http://example.com/notes)",
  "[JS Link](javascript:alert(1))",
  "[File Link](file:///etc/passwd)",
  "[Phone Link](tel:+15550100)",
  "[Anchor Link](#section)",
].join("\n\n");

export const PLAIN_MULTILINE = "First plain line\nSecond plain line\nThird plain line";

export const LONG_NOTES = [
  "## Release 2.0.0",
  "",
  ...Array.from({ length: 24 }, (_, i) => `- **Change ${i + 1}**: Detailed description of item ${i + 1} with \`code_${i + 1}\` token.`),
  "",
  "### Final Footer Section",
  "",
  "Bottom sentinel line.",
].join("\n");

function MarkdownHarness() {
  const source = signal(FULL_MARKDOWN);
  const customMode = signal(false);
  const lastCustomUrl = signal("");

  return (
    <View class="flex-1 bg-background p-4 gap-3">
      <View class="flex-row flex-wrap gap-2">
        <Button label="preset-full" size="sm" onPress={() => source.set(FULL_MARKDOWN)} />
        <Button label="preset-cjk" size="sm" onPress={() => source.set(CJK_CHANGELOG)} />
        <Button label="preset-unsafe" size="sm" onPress={() => source.set(UNSAFE_LINKS)} />
        <Button label="preset-plain" size="sm" onPress={() => source.set(PLAIN_MULTILINE)} />
        <Button label="preset-long" size="sm" onPress={() => source.set(LONG_NOTES)} />
        <Button label="preset-comment-only" size="sm" onPress={() => source.set("<!-- only a comment -->")} />
        <Button label="theme-light" size="sm" onPress={() => setColorScheme("light")} />
        <Button label="theme-dark" size="sm" onPress={() => setColorScheme("dark")} />
        <Button label="toggle-custom-link" size="sm" onPress={() => customMode.update((v) => !v)} />
      </View>
      <Text testID="custom-url">{`custom=${lastCustomUrl()}`}</Text>
      <Scroll testID="markdown-scroll" class="flex-1">
        <If when={hasMarkdownContent(source())} else={<Text testID="empty-marker">EMPTY_MARKDOWN</Text>}>
          <Card padded>
            <If
              when={customMode()}
              else={<Markdown text={source()} />}
            >
              <Markdown text={source()} onLinkPress={(url) => lastCustomUrl.set(url)} />
            </If>
          </Card>
        </If>
      </Scroll>
    </View>
  );
}

mount(MarkdownHarness);
