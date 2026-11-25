import type { ExtensionManifest } from "ntv-native";
import { expect, test } from "nsh/test";
import { addedHosts, normalizeExtensionUrl, updateKind } from "./extension-source";

const manifest = (version: number, hosts: string[], id = "demo"): ExtensionManifest => ({
  id,
  name: "示例",
  version,
  description: null,
  hosts,
  imageReferer: null,
  env: [],
});

test("订阅地址：去空白，GitHub 文件页换成原始文件地址", () => {
  expect(normalizeExtensionUrl("  https://ext.example/a.js ")).toBe("https://ext.example/a.js");
  expect(normalizeExtensionUrl("https://github.com/someone/repo/blob/main/ext/a.js")).toBe(
    "https://raw.githubusercontent.com/someone/repo/main/ext/a.js",
  );
  expect(normalizeExtensionUrl("https://github.com/someone/repo/raw/v2/a.js")).toBe(
    "https://raw.githubusercontent.com/someone/repo/v2/a.js",
  );
  // A raw file URL and other sites are kept as they are
  expect(normalizeExtensionUrl("http://raw.githubusercontent.com/u/r/main/a.js")).toBe("http://raw.githubusercontent.com/u/r/main/a.js");
});

test("订阅地址：空的、不是 http(s) 的报错", () => {
  expect(() => normalizeExtensionUrl("  ")).toThrow("请填写扩展地址");
  expect(() => normalizeExtensionUrl("ftp://x.example/a.js")).toThrow("http://");
  expect(() => normalizeExtensionUrl("ext.example/a.js")).toThrow("http://");
  expect(() => normalizeExtensionUrl("https://a b.example/a.js")).toThrow("http://");
});

test("更新判定：版本、id 与新增域名", () => {
  const v1 = manifest(1, ["a.example"]);
  expect(updateKind(v1, manifest(1, ["a.example"]))).toBe("latest");
  expect(updateKind(v1, manifest(0 + 1, []))).toBe("latest");
  expect(updateKind(manifest(3, []), manifest(2, []))).toBe("latest");
  expect(updateKind(v1, manifest(2, []))).toBe("auto");
  expect(updateKind(v1, manifest(2, ["a.example"]))).toBe("auto");
  expect(updateKind(v1, manifest(2, ["a.example", "b.example"]))).toBe("confirm");
  expect(updateKind(v1, manifest(2, ["a.example"], "other"))).toBe("mismatch");
  expect(addedHosts(v1, manifest(2, ["b.example", "a.example", "c.example"]))).toEqual(["b.example", "c.example"]);
});
