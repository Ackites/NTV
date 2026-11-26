// Unit tests for parsing the plugin repository (index).
import { expect, test } from "nsh/test";
import { parseIndex } from "./plugin-index";

const BASE = "https://repo.example/ntv/index.json";

test("插件仓库：相对地址换成绝对地址，无效与重复的条目跳过", () => {
  const index = parseIndex(
    JSON.stringify({
      ntvPluginIndex: 1,
      name: " 示例仓库 ",
      plugins: [
        { url: "a.js", name: "甲", description: "说明" },
        { url: "https://cdn.example/b.js", name: "乙" },
        { url: "./a.js", name: "重复" },
        { url: "ftp://x.example/c.js", name: "协议不对" },
        { url: "d.js" },
        "不是对象",
      ],
    }),
    BASE,
  );
  expect(index?.name).toBe("示例仓库");
  expect(index?.entries).toEqual([
    { url: "https://repo.example/ntv/a.js", name: "甲", description: "说明" },
    { url: "https://cdn.example/b.js", name: "乙", description: null },
  ]);
});

test("插件仓库：不是仓库时为 null，格式不对或太新时报错", () => {
  expect(parseIndex("// ==NTVPlugin==", BASE)).toBe(null);
  expect(parseIndex('{"name":"普通 JSON"}', BASE)).toBe(null);
  expect(parseIndex("{坏", BASE)).toBe(null);
  expect(() => parseIndex('{"ntvPluginIndex":2,"name":"新","plugins":[]}', BASE)).toThrow("请更新应用");
  expect(() => parseIndex('{"ntvPluginIndex":1,"plugins":[]}', BASE)).toThrow("缺少 name");
  expect(() => parseIndex('{"ntvPluginIndex":1,"name":"x"}', BASE)).toThrow("缺少 plugins");
});
