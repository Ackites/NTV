import { expect, open, test } from "nsh/test";

test("没有资源站时首页引导添加，表单未填地址不能提交", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("还没有添加资源站");
  await app.press("role:button[添加资源站]");
  await app.waitFor("label:接口地址");
  expect(app.enabled("role:button[测试并保存]")).toBe(false);
  await app.type("label:接口地址", "https://example.com/api.php/provide/vod/");
  expect(app.enabled("role:button[测试并保存]")).toBe(true);
});

test("切到我的 Tab 进入资源站管理并返回", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.waitFor("资源站管理");
  await app.press("资源站管理");
  await app.waitFor("资源站列表为空");
  await app.back();
  await app.waitFor("资源站列表为空", { state: "gone" });
});

test("组件展示页可从我的 Tab 打开", async () => {
  const app = await open("./App.tsx");
  await app.press("role:tab[我的]");
  await app.press("组件展示");
  await app.waitFor("选集芯片");
  await app.type("label:搜索片名", "流浪地球");
  expect(app.value("label:搜索片名")).toBe("流浪地球");
  await app.press("role:button[清除]");
  expect(app.value("label:搜索片名")).toBe("");
});
