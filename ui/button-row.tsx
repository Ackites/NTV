// Placement of block-level actions (form footers, in-content commands, empty-state actions).
// Touch layouts stretch block buttons across the column (full width, or split evenly in a row) because a thumb needs
// the target; a pointer does not, so desktop buttons hug their label and the group is placed the desktop way instead.
import { type JSX, View } from "nsh";
import { FORM, isTv } from "./layout";
import { LAYOUT_SPACE } from "./spacing";

/**
 * Where a desktop button group sits along its row:
 * - `start`: page-level forms, settings, and in-content actions on the content's leading spine, primary first;
 * - `end`: bounded modal dialogs and bottom sheets, right-aligned with the primary action last;
 * - `center`: empty states and other centered compositions.
 */
export type ButtonRowAlign = "start" | "end" | "center";

const JUSTIFY: Record<ButtonRowAlign, string> = {
  start: "justify-start",
  end: "justify-end",
  center: "justify-center",
};

/**
 * Returns `cls` (a stretch class such as `flex-1`, `flex-[2]`, `w-full` or `self-stretch`) on phone and tablet, and
 * nothing on desktop, where buttons keep their content width inside a `ButtonRow`.
 */
export function touchFill(cls: string): string {
  return FORM === "desktop" || isTv() ? "" : cls;
}

/**
 * Lays out a group of block actions (one button or several).
 * - Desktop & TV: one wrapping row of content-width buttons, aligned by `align`.
 * - Phone/tablet: unchanged from the touch layout: a `View` with `touchClass` when given (the row or column the page
 *   used before), otherwise the buttons sit directly in their parent with no wrapper at all.
 */
export function ButtonRow(props: { align: ButtonRowAlign; touchClass?: string; children: JSX.Element }) {
  if (FORM !== "desktop" && !isTv()) {
    return (
      <If when={props.touchClass !== undefined} else={props.children}>
        <View class={props.touchClass}>{props.children}</View>
      </If>
    );
  }
  return <View class={`flex-row flex-wrap items-center ${LAYOUT_SPACE.actionRow} ${JUSTIFY[props.align]}`}>{props.children}</View>;
}
