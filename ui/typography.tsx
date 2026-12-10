// The text hierarchy: section titles at 22, body text at 17, card titles at 15 and captions at 13.
// A tab root page carries no large page title (as commercial media apps do) and its content starts at the top.
import { Text, type TextStyle, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { GUTTER_X } from "./layout";
import { PRESS_TRANSITION, touchSlop } from "./interaction";
import { t } from "../lib/i18n";

/**
 * Equal-width digits, for every text whose numbers change while it is on screen or that lines up with numbers above and below:
 * a download's percent, a size, a count, a remaining time, a playback position.
 *
 * In a proportional font a "1" is narrower than a "0", so a ticking counter changes the text's width on nearly every update and pushes whatever sits beside it
 * sideways a fraction of a point at a time — the kind of restlessness that is never noticed as such but makes an interface feel cheap.
 * It only affects digits, so it is safe on a caption that mixes words and numbers.
 */
export const TABULAR: TextStyle = { fontVariant: ["tabular-nums"] };

/** A section title: the title on the left and an optional accent colored action on the right ("查看全部" by default), with the page margins either side (16 on a phone, 32 on a tablet) lining it up with the rows below. */
export function SectionHeader(props: { title: string; action?: string; onAction?: () => void; class?: string }) {
  return (
    <View class={`h-9 flex-row items-center justify-between gap-3 ${GUTTER_X} ${props.class ?? ""}`}>
      <Text role="header" class="flex-1 text-[22px] leading-7 font-bold text-foreground line-clamp-1">
        {props.title}
      </Text>
      <If when={props.onAction}>
        {(onAction) => (
          <BaseButton
            onPress={() => onAction()()}
            hitSlop={touchSlop(28)}
            class="h-7 justify-center active:opacity-60"
            style={PRESS_TRANSITION}
          >
            <Text class="text-[17px] text-highlight">{props.action ?? t("common.see_all")}</Text>
          </BaseButton>
        )}
      </If>
    </View>
  );
}
