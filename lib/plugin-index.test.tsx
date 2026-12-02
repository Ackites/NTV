// Unit tests for parsing the plugin repository (index).
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { parseIndex } from "./plugin-index";

const BASE = "https://repo.example/ntv/index.json";

test("plugin repositories give each language's names and descriptions, the plain ones otherwise", () => {
  const source = JSON.stringify({
    ntvPluginIndex: 2,
    name: "示例仓库",
    "name:en": "Example repository",
    plugins: [
      { url: "a.js", name: "甲", "name:en": "A", provides: ["catalog"], description: "说明", "description:en": "Notes" },
      { url: "b.js", name: "乙", provides: ["source"] },
      // Only a language's name: the plain one is required, so it is skipped
      { url: "c.js", "name:en": "C", provides: ["source"] },
    ],
  });
  const english = parseIndex(source, BASE, "en");
  expect(english?.name).toBe("Example repository");
  expect(english?.entries.map((e) => [e.name, e.description])).toEqual([
    ["A", "Notes"],
    ["乙", null],
  ]);
  const chinese = parseIndex(source, BASE, "zh");
  expect(chinese?.name).toBe("示例仓库");
  expect(chinese?.entries.map((e) => [e.name, e.description])).toEqual([
    ["甲", "说明"],
    ["乙", null],
  ]);
});

test("插件仓库：相对地址换成绝对地址，功能只认识的，无效与重复的条目跳过", () => {
  setLocale("zh-CN");
  const index = parseIndex(
    JSON.stringify({
      ntvPluginIndex: 2,
      name: " 示例仓库 ",
      plugins: [
        { url: "a.js", name: "甲", provides: ["catalog", "video", "theme", "catalog"], description: "说明" },
        { url: "https://cdn.example/b.js", name: "乙", provides: ["source"] },
        { url: "./a.js", name: "重复", provides: ["catalog"] },
        { url: "ftp://x.example/c.js", name: "协议不对", provides: ["catalog"] },
        { url: "d.js", provides: ["catalog"] },
        { url: "e.js", name: "没写功能" },
        { url: "f.js", name: "功能都不认识", provides: ["video"] },
        "不是对象",
      ],
    }),
    BASE,
  );
  expect(index?.name).toBe("示例仓库");
  expect(index?.entries).toEqual([
    { url: "https://repo.example/ntv/a.js", name: "甲", provides: ["catalog", "theme"], description: "说明" },
    { url: "https://cdn.example/b.js", name: "乙", provides: ["source"], description: null },
  ]);
});

test("插件仓库：不是仓库时为 null，格式不对、太新或太旧时报错", () => {
  setLocale("zh-CN");
  expect(parseIndex("// ==NTVPlugin==", BASE)).toBe(null);
  expect(parseIndex('{"name":"普通 JSON"}', BASE)).toBe(null);
  expect(parseIndex("{坏", BASE)).toBe(null);
  expect(() => parseIndex('{"ntvPluginIndex":3,"name":"新","plugins":[]}', BASE)).toThrow("请更新应用");
  expect(() => parseIndex('{"ntvPluginIndex":1,"name":"旧","plugins":[]}', BASE)).toThrow("格式太旧");
  expect(() => parseIndex('{"ntvPluginIndex":2,"plugins":[]}', BASE)).toThrow("缺少 name");
  expect(() => parseIndex('{"ntvPluginIndex":2,"name":"x"}', BASE)).toThrow("缺少 plugins");
});
