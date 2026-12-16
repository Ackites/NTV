// The text hierarchy: section titles at 22, body text at 17, card titles at 15 and captions at 13.
// A tab root page carries no large page title (as commercial media apps do) and its content starts at the top.
import { type JSX, Text, type TextStyle, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Icon } from "./icon";
import { FORM, GUTTER_X } from "./layout";
import { pressTransition, touchSlop } from "./interaction";
import { GAP } from "./spacing";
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

/** A navigable heading is one generous target, not a separate tiny “See all” link on every row. */
export function SectionHeader(props: {
  title: string;
  action?: string;
  onAction?: () => void;
  trailing?: JSX.Element;
  class?: string;
}) {
  const title = () => (
    <Text role="header" class="min-w-0 shrink text-[22px] leading-7 font-bold text-foreground line-clamp-1">
      {props.title}
    </Text>
  );
  const desktop = FORM === "desktop";
  const heading = () => (
    <If when={props.onAction} else={title()}>
      {(onAction) => (
        <BaseButton
          onPress={() => onAction()()}
          accessibilityLabel={t("common.label_value", { label: props.action ?? t("common.see_all"), value: props.title })}
          hitSlop={touchSlop(36)}
          class={
            desktop
              ? `min-h-9 max-w-full flex-row items-center ${GAP.compact} rounded-(--radius) pr-1 hover:opacity-80 active:opacity-60 focus-visible:ring-2 focus-visible:ring-ring`
              : `min-h-9 flex-1 flex-row items-center justify-between ${GAP.compact} rounded-(--radius) hover:opacity-80 active:opacity-60 focus-visible:ring-2 focus-visible:ring-ring`
          }
          style={pressTransition()}
        >
          {title()}
          <Icon name="forward" tone="muted" />
        </BaseButton>
      )}
    </If>
  );
  return (
    <View class={`min-h-9 flex-row items-center justify-between gap-2 ${GUTTER_X} ${props.class ?? ""}`}>
      <View class="min-w-0 flex-1 flex-row items-center">{heading()}</View>
      <If when={props.trailing}>{(trailing) => <View class="flex-none flex-row items-center gap-1">{trailing()}</View>}</If>
    </View>
  );
}
