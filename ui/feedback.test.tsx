import { expect, open, test } from "nsh/test";

const harness = "./feedback.harness.tsx";

test("Busy commands keep their size and suppress progress on fast completion", async () => {
  const app = await open(harness, { clock: {}, width: 320 });
  const command = "role:button[Test]";
  const beside = "role:button[Finish]";
  const idle = app.layout(command)!;
  const x = app.layout(beside)!.x;
  await app.press(command);
  expect(app.accessibility(command)?.busy).toBe(true);
  expect(app.count("Testing")).toBe(0);
  await app.press(beside);
  await app.wait(300);
  expect(app.count("Testing")).toBe(0);
  await app.press(command);
  await app.wait(300);
  await app.waitFor("Testing");
  expect(app.layout(command)!.width).toBe(idle.width);
  expect(app.layout(beside)!.x).toBe(x);
  await app.press(beside);
  expect(app.count("Testing")).toBe(0);
  expect(app.accessibility(command)?.busy).toBe(false);
});

test("A page notice replaces its predecessor without inheriting its deadline or moving the form", async () => {
  const app = await open(harness, { clock: {}, reducedMotion: true });
  const y = app.layout("role:button[Next]")!.y;
  await app.press("First");
  await app.waitFor("Saved");
  await app.wait(2200);
  await app.press("Next");
  expect(app.count("Saved")).toBe(0);
  await app.wait(1200);
  expect(app.count("Updated")).toBe(1);
  expect(app.layout("role:button[Next]")!.y).toBe(y);
  await app.wait(2100);
  expect(app.count("Updated")).toBe(0);
  expect(app.layout("role:button[Next]")!.y).toBe(y);
});
