// Unit tests for BottomBar's sliding pill math (`ui/tab-layout.tsx`).
import { expect, test } from "nsh/test";
import { rubberClamp, tabIndexAtOffset, tabOffsetForIndex } from "./tab-layout";

test("BottomBar sliding pill math: slot offsets, nearest tab clamping, and smooth rubber-band overscroll", () => {
  expect(tabOffsetForIndex(0)).toBe(0);
  expect(tabOffsetForIndex(1)).toBe(68);
  expect(tabOffsetForIndex(3)).toBe(204);
  expect(tabOffsetForIndex(-2)).toBe(0);

  expect(tabIndexAtOffset(-50, 4)).toBe(0);
  expect(tabIndexAtOffset(0, 4)).toBe(0);
  expect(tabIndexAtOffset(33, 4)).toBe(0);
  expect(tabIndexAtOffset(35, 4)).toBe(1);
  expect(tabIndexAtOffset(136, 4)).toBe(2);
  expect(tabIndexAtOffset(204, 4)).toBe(3);
  expect(tabIndexAtOffset(400, 4)).toBe(3);
  expect(tabIndexAtOffset(50, 1)).toBe(0);

  // Inside [0, 204], rubberClamp passes offset through untouched.
  expect(rubberClamp(0, 0, 204)).toBe(0);
  expect(rubberClamp(102, 0, 204)).toBe(102);
  expect(rubberClamp(204, 0, 204)).toBe(204);
  // Past either edge, rubberClamp yields asymptotically toward +/- overscroll (default 8pt) without ever exceeding it.
  const leftPull = rubberClamp(-24, 0, 204);
  expect(leftPull).toBeLessThan(0);
  expect(leftPull).toBeGreaterThan(-8);
  const farRightPull = rubberClamp(500, 0, 204);
  expect(farRightPull).toBeGreaterThan(204);
  expect(farRightPull).toBeLessThanOrEqual(212);
});
