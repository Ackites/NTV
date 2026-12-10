// Unit and headless component tests for ui/markdown: parsing helpers, URL safety, CRLF & CJK handling,
// theme token resolution across light/dark appearances, interactive links, and scrolling layout.
import { expect, open, test } from "nsh/test";
import { hasMarkdownContent, isSafeWebUrl } from "./markdown";

const HARNESS = "./markdown.harness.tsx";

test("isSafeWebUrl allows only valid http(s) URLs", () => {
  expect(isSafeWebUrl("https://github.com/Ackites/NTV/releases")).toBe(true);
  expect(isSafeWebUrl("  HTTP://example.com/changelog  ")).toBe(true);
  expect(isSafeWebUrl("")).toBe(false);
  expect(isSafeWebUrl("   ")).toBe(false);
  expect(isSafeWebUrl("#added")).toBe(false);
  expect(isSafeWebUrl("/relative/path")).toBe(false);
  expect(isSafeWebUrl("javascript:alert(1)")).toBe(false);
  expect(isSafeWebUrl("file:///etc/passwd")).toBe(false);
  expect(isSafeWebUrl("tel:+15550100")).toBe(false);
  expect(isSafeWebUrl("stremio://addon.example/manifest.json")).toBe(false);
  expect(isSafeWebUrl("data:text/html,<b>hi</b>")).toBe(false);
});

test("hasMarkdownContent rejects empty, whitespace, and HTML-comment-only strings", () => {
  expect(hasMarkdownContent("")).toBe(false);
  expect(hasMarkdownContent("   \r\n\t  ")).toBe(false);
  expect(hasMarkdownContent("<!-- hidden release template comment -->")).toBe(false);
  expect(hasMarkdownContent("Plain note")).toBe(true);
  expect(hasMarkdownContent("### Added\n- Item")).toBe(true);
});

test("Markdown renders CRLF GitHub release syntax with headings, nested lists, inline styles, code, quotes, alerts, and stripped HTML comments", async () => {
  const app = await open(HARNESS, { colorScheme: "dark", locale: "en-US" });
  await app.waitFor("What's Changed");

  const texts = app.texts();
  const joined = texts.join("\n");

  // Raw Markdown delimiters and HTML comments must not leak as literal syntax
  expect(joined).not.toContain("## What's Changed");
  expect(joined).not.toContain("### Added");
  expect(joined).not.toContain("**Unified engine**");
  expect(joined).not.toContain("**Full Changelog**");
  expect(joined).not.toContain("<!-- hidden build comment -->");
  expect(joined).not.toContain("[!NOTE]");

  // Structured content is present, including literal `$` (math disabled)
  expect(joined).toContain("What's Changed");
  expect(joined).toContain("Added");
  expect(joined).toContain("Nested bullet with emphasis and libass");
  expect(joined).toContain("Third-level bullet");
  expect(joined).toContain("First ordered step");
  expect(joined).toContain("Second ordered step");
  expect(joined).toContain("Quoted release note line");
  expect(joined).toContain("GitHub alert callout body");
  expect(joined).toContain("sha256sum -c SHA256SUMS");
  expect(joined).toContain("arm64-v8a");
  expect(joined).toContain("NTV-arm64.apk");
  expect(joined).toContain("literal $10 to $20 plus a$b$c");

  // Accessibility exposes semantic headings
  const tree = JSON.stringify(app.accessibility());
  expect(tree).toContain('"role":"header","name":"What\'s Changed"');
  expect(tree).toContain('"role":"header","name":"Added"');
  expect(tree).toContain('"role":"header","name":"Steps"');

  // Verify dark-theme typography and theme tokens (secondary #26272d on card #1b1c21, highlight #4c8dff on links)
  const h2 = app.spanStyle("text:What's Changed");
  const h3 = app.spanStyle("text:Added");
  const bold = app.spanStyle("text:bold");
  const italic = app.spanStyle("text:italic");
  const strike = app.spanStyle("text:legacy");
  const code = app.spanStyle("text:mediacodec");
  const link = app.spanStyle("text:Keep a Changelog");

  expect(h2.fontSize).toBe(18);
  expect(h2.fontWeight).toBe(700);
  expect(h3.fontSize).toBe(16);
  expect(h3.fontWeight).toBe(600);
  expect(bold.fontWeight).toBe(600);
  expect(italic.italic).toBe(true);
  expect(strike.lineThrough).toBe(true);
  expect(code.fontFamily).toContain("mono");
  expect(code.backgroundColor).toBe("#26272dff");
  expect(app.spanStyle("text:sha256sum").fontFamily).toContain("mono");
  expect(app.spanStyle("text:ABI").fontWeight).toBe(600);
  expect(link.color).toBe("#4c8dffff");
  expect(link.underline).toBe(true);

  // Switch to light theme: tokens resolve dynamically to light palette (#e5e5ea secondary, #007aff highlight)
  await app.press("theme-light");
  await app.waitUntil(() => app.spanStyle("text:Keep a Changelog").color === "#007affff");
  expect(app.spanStyle("text:mediacodec").backgroundColor).toBe("#e5e5eaff");
  expect(app.spanStyle("text:What's Changed").color).toBe("#000000ff");
});

test("Markdown renders CJK bold adjacent to full-width punctuation cleanly", async () => {
  const app = await open(HARNESS, { colorScheme: "dark", locale: "zh-CN" });
  await app.press("preset-cjk");
  await app.waitFor("新增");

  const joined = app.texts().join("\n");
  expect(joined).not.toContain("**统一 LGPL libmpv 播放引擎**");
  expect(joined).not.toContain("**自动**");
  expect(joined).not.toContain("**软解**");
  expect(joined).toContain("统一 LGPL libmpv 播放引擎");
  expect(joined).toContain("已下载视频 DLNA 投屏");

  // Intro occurrence is regular weight (400); bold bullet title beside full-width `：` is semibold (600)
  expect(app.spanStyle("text:统一 LGPL libmpv 播放引擎 >> nth=0").fontWeight).toBe(400);
  expect(app.spanStyle("text:统一 LGPL libmpv 播放引擎 >> nth=1").fontWeight).toBe(600);
  expect(app.spanStyle("text:自动").fontWeight).toBe(600);
  expect(app.spanStyle("text:软解").fontWeight).toBe(600);
  expect(app.spanStyle("text:media.key").fontFamily).toContain("mono");
});

test("Markdown opens only safe http(s) links by default and supports custom onLinkPress", async () => {
  const app = await open(HARNESS, { colorScheme: "dark" });
  await app.press("preset-unsafe");
  await app.waitFor("Safe Web");

  // Safe https and http links open through openUrl
  await app.press("text:Safe Web");
  await app.press("text:Plain HTTP");
  await app.waitUntil(() => app.openedUrls().length === 2);
  expect(app.openedUrls()).toEqual(["https://example.com/release", "http://example.com/notes"]);

  // Non-http(s) links and in-document anchors are ignored by the default opener
  await app.press("text:File Link");
  await app.press("text:Phone Link");
  await app.press("text:Anchor Link");
  expect(app.openedUrls()).toEqual(["https://example.com/release", "http://example.com/notes"]);

  // Custom onLinkPress intercepts links without invoking openUrl
  await app.press("toggle-custom-link");
  await app.press("text:Anchor Link");
  await app.waitFor("custom=#section");
  expect(app.openedUrls()).toEqual(["https://example.com/release", "http://example.com/notes"]);
});

test("Markdown handles plain multi-line fallback, comment-only emptiness, and long scrollable notes without overflow", async () => {
  const app = await open(HARNESS, { width: 360, height: 640, colorScheme: "dark" });

  // Comment-only input triggers empty fallback
  await app.press("preset-comment-only");
  await app.waitFor("EMPTY_MARKDOWN");

  // Plain multi-line notes preserve line breaks
  await app.press("preset-plain");
  await app.waitFor("First plain line\nSecond plain line\nThird plain line");

  // Long notes stay inside viewport width and scroll smoothly to the bottom sentinel
  await app.press("preset-long");
  await app.waitFor("Release 2.0.0");
  const titleBox = app.layout("text:Release 2.0.0");
  expect(titleBox).not.toBeNull();
  expect((titleBox?.x ?? 0) + (titleBox?.width ?? 0)).toBeLessThanOrEqual(360);

  for (let i = 0; i < 6 && !app.shows("Bottom sentinel line."); i++) {
    await app.scroll("id:markdown-scroll", 400);
  }
  await app.waitFor("Bottom sentinel line.");
});
