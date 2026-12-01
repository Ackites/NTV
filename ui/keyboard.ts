// The soft keyboard and taps: with the keyboard up a tap on a button has to work at once rather than only dismissing the keyboard first.
//
// nsh's scroll views (Scroll, List) default to `keyboardShouldPersistTaps="never"`: with the keyboard up a tap inside one only dismisses the keyboard
// and the buttons inside never see it (Android's ScrollBox.tapMode, taken from the outermost scroll view), which makes "保存" need two taps after typing in a form.
// Every scroll view holding an input or sharing a screen with one (a form page's PageBody, the panels, the poster grid, the left column of a tablet's "我的") uses TAP_THROUGH:
// a tap on a button or another tappable thing works as usual and only a tap on empty space dismisses the keyboard.
//
// The keyboard does not dismiss itself for that: a text button (Button) and a tappable content block (Pressable, such as a poster) dismiss it before acting,
// so saving, testing a connection or opening a detail leaves no keyboard on screen, while an icon button (the "clear" in an input, say) does not dismiss it.
import { Keyboard } from "nsh";

/** With the keyboard up a tap goes to the tappable control inside the scroll view as usual and only one nothing takes (on empty space) dismisses the keyboard. */
export const TAP_THROUGH = "handled" as const;

/** Dismisses the keyboard (doing nothing while no input is being typed in). */
export function dismissKeyboard() {
  Keyboard.dismiss();
}
