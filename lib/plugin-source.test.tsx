// Unit tests for tidying a subscription URL, deciding on updates and the permission notes.
import type { PluginManifest } from "ntv-native";
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { addedHosts, describeAccess, describeHosts, normalizePluginUrl, updateKind } from "./plugin-source";

const manifest = (version: number, hosts: string[], id = "demo"): PluginManifest => ({
  id,
  name: "示例",
  version,
  api: 1,
  provides: ["catalog"],
  description: null,
  hosts,
  imageReferer: null,
  settings: [],
  fields: [],
  matches: [],
});

test("订阅地址：去空白，GitHub 文件页换成原始文件地址", () => {
  setLocale("zh-CN");
  expect(normalizePluginUrl("  https://ext.example/a.js ")).toBe("https://ext.example/a.js");
  expect(normalizePluginUrl("https://github.com/someone/repo/blob/main/ext/a.js")).toBe(
    "https://raw.githubusercontent.com/someone/repo/main/ext/a.js",
  );
  expect(normalizePluginUrl("https://github.com/someone/repo/raw/v2/a.js")).toBe(
    "https://raw.githubusercontent.com/someone/repo/v2/a.js",
  );
  // A raw file URL and other sites are kept as they are
  expect(normalizePluginUrl("http://raw.githubusercontent.com/u/r/main/a.js")).toBe("http://raw.githubusercontent.com/u/r/main/a.js");
});

test("订阅地址：空的、不是 http(s) 的报错", () => {
  setLocale("zh-CN");
  expect(() => normalizePluginUrl("  ")).toThrow("请填写插件地址");
  expect(() => normalizePluginUrl("ftp://x.example/a.js")).toThrow("http://");
  expect(() => normalizePluginUrl("ext.example/a.js")).toThrow("http://");
  expect(() => normalizePluginUrl("https://a b.example/a.js")).toThrow("http://");
});

test("更新判定：版本、id 与新增域名", () => {
  setLocale("zh-CN");
  const v1 = manifest(1, ["a.example"]);
  expect(updateKind(v1, manifest(1, ["a.example"]))).toBe("latest");
  expect(updateKind(v1, manifest(1, []))).toBe("latest");
  expect(updateKind(manifest(3, []), manifest(2, []))).toBe("latest");
  expect(updateKind(v1, manifest(2, []))).toBe("auto");
  expect(updateKind(v1, manifest(2, ["a.example"]))).toBe("auto");
  expect(updateKind(v1, manifest(2, ["a.example", "b.example"]))).toBe("confirm");
  // A change to any host needs confirming too
  expect(updateKind(v1, manifest(2, ["*"]))).toBe("confirm");
  expect(updateKind(v1, manifest(2, ["a.example"], "other"))).toBe("mismatch");
  expect(addedHosts(v1, manifest(2, ["b.example", "a.example", "c.example"]))).toEqual(["b.example", "c.example"]);
});

test("权限说明：提供的功能与可访问的域名", () => {
  setLocale("zh-CN");
  expect(describeHosts([])).toBe("不联网");
  expect(describeHosts(["*", "a.example"])).toBe("任意域名、a.example");
  const text = describeAccess({ ...manifest(2, ["a.example"]), provides: ["catalog", "source"] });
  expect(text).toContain("版本 2 · 提供：媒体库、播放源");
  expect(text).toContain("可访问：a.example");
});
