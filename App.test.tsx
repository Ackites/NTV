import { expect, open, test } from "nsh/test";

test("展示页能挂载", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("组件展示");
  await app.waitFor("role:button[播放]");
});

test("输入框可输入并清除", async () => {
  const app = await open("./App.tsx");
  await app.type("label:搜索片名", "流浪地球");
  expect(app.value("label:搜索片名")).toBe("流浪地球");
  await app.press("role:button[清除]");
  expect(app.value("label:搜索片名")).toBe("");
});

test("无效地址显示错误", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("地址需以 http:// 或 https:// 开头");
});
