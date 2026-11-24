import { open, test } from "nsh/test";

test("验证页能挂载", async () => {
  const app = await open("./App.tsx");
  await app.waitFor("进度：-");
});
