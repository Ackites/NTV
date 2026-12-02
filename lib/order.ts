// List ordering: the user adjusts the priority of the playback sources and the web resolvers (a long press on a row: move to the front, move up, move down). It holds no state.
import { t } from "./i18n";

/** A way of moving. */
export type Move = "top" | "up" | "down";

/** A menu item's name for a move. */
export const moveLabel = (move: Move) => (move === "top" ? t("common.move.top") : move === "up" ? t("common.move.up") : t("common.move.down"));

/** The new array with item `index` moved by `move`, returned as it is when it cannot move (already first or last, or an invalid index). */
export function moved<T>(list: readonly T[], index: number, move: Move): T[] {
  if (index < 0 || index >= list.length) return [...list];
  const target = move === "top" ? 0 : move === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= list.length || target === index) return [...list];
  const next = [...list];
  const [item] = next.splice(index, 1);
  next.splice(target, 0, item);
  return next;
}

/** The moves item `index` of `length` can make: the first cannot move up and the last cannot move down. */
export function movesAt(index: number, length: number): Move[] {
  const moves: Move[] = [];
  if (index > 0) moves.push("top", "up");
  if (index < length - 1) moves.push("down");
  return moves;
}
