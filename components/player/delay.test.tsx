// Adjusting and showing the subtitle and audio delay.
import { setLocale } from "nsh/i18n";
import { expect, test } from "nsh/test";
import { formatDelay, stepDelay } from "./delay";

test("延迟：按步长调，一位小数不累积误差，限制在 ±10 秒", () => {
  setLocale("zh-CN");
  let d = 0;
  for (let i = 0; i < 3; i++) d = stepDelay(d, 0.1);
  expect(d).toBe(0.3);
  expect(stepDelay(0.3, -0.5)).toBe(-0.2);
  expect(stepDelay(9.8, 0.5)).toBe(10);
  expect(stepDelay(-9.8, -0.5)).toBe(-10);
  expect([0, 0.3, -1.5].map(formatDelay)).toEqual(["0 秒", "+0.3 秒", "−1.5 秒"]);
});

test("delays in English", () => {
  setLocale("en-US");
  expect([0, 0.3, -1.5].map(formatDelay)).toEqual(["0 s", "+0.3 s", "−1.5 s"]);
});
