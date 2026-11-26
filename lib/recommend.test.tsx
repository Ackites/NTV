// Unit tests for composing the recommendations.
import type { Media } from "ntv-native";
import { expect, test } from "nsh/test";
import { mergeRelated } from "./recommend";

const m = (id: string): Media => ({ id, kind: "movie", title: id }) as Media;

test("猜你喜欢：轮流取、去重、去掉看过的、限条数", () => {
  const a = [m("a1"), m("x"), m("a2"), m("a3")];
  const b = [m("x"), m("b1"), m("seen")];
  const ids = (list: Media[]) => list.map((v) => v.id);
  expect(ids(mergeRelated([a, b], new Set(["seen"]), 10))).toEqual(["a1", "x", "b1", "a2", "a3"]);
  expect(ids(mergeRelated([a, b], new Set(), 3))).toEqual(["a1", "x", "b1"]);
  expect(mergeRelated([], new Set(), 10)).toEqual([]);
  expect(mergeRelated([[], []], new Set(), 10)).toEqual([]);
});
