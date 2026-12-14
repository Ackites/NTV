// The text layouts: a passage of text (text, collapsed when long and expanded on a tap) and a set of "name: value" pairs (facts, one per line in a dark grey rounded card).
// Like the horizontal rows they fill the page width and leave the page margins themselves; on a tablet the line width is capped (720 points at most) so a long passage does not stretch across the whole screen.
import { signal, Text, View } from "nsh";
import type { Fact } from "ntv-native";
import { Card, DividedList, FORM, GUTTER_MX, GUTTER_X, Pressable, SectionHeader } from "../../ui";
import { t } from "../../lib/i18n";

/** Only beyond this many characters is the text collapsed with "更多" showing. */
const FOLD_LENGTH = 90;

/** The maximum width of the body text and the facts card on tablet and desktop. */
const MEASURE = FORM === "phone" ? "" : "max-w-[720px]";

/**
 * A passage of text; an empty `title` leaves the heading out (such as the tablet side hero's compact summary).
 * `flush` leaves out the page margins and the line width cap (for a column that already has margins, such as the side column of a tablet detail page) and `lines` is the line count when collapsed (4 by default).
 */
export function TextBlock(props: { title?: string; text: string; flush?: boolean; lines?: number }) {
  const expanded = signal(false);
  const toggle = () => expanded.update((e) => !e);
  return (
    <View class="gap-3">
      <If when={props.title}>{(title) => <SectionHeader title={title()} />}</If>
      <View class={`gap-1 ${props.flush ? "" : `${GUTTER_X} ${MEASURE}`}`}>
        <Text
          class="text-[15px] leading-[22px] text-foreground"
          style={{ numberOfLines: expanded() ? 0 : (props.lines ?? 4) }}
          onPress={toggle}
        >
          {props.text}
        </Text>
        <If when={props.text.length > FOLD_LENGTH}>
          <Pressable
            onPress={toggle}
            hitSlop={10}
            accessibilityLabel={expanded() ? t("common.less") : t("common.more")}
            class="self-start rounded-(--radius) py-1 hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Text class="text-[15px] font-semibold text-muted-foreground">
              {expanded() ? t("common.less") : t("common.more")}
            </Text>
          </Pressable>
        </If>
      </View>
    </View>
  );
}

/** A set of "name: value" pairs: the name on the left in the secondary color and the value on the right. */
export function FactList(props: { title: string; facts: readonly Fact[] }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Card class={`${GUTTER_MX} ${MEASURE}`}>
        <DividedList each={props.facts} key={(f, i) => `${f.label}-${i}`}>
          {(fact) => (
            <View class="min-h-11 flex-row gap-3 px-4 py-2.5">
              <Text class="w-24 text-[15px] text-muted-foreground">{fact().label}</Text>
              <Text class="flex-1 text-[15px] text-foreground">{fact().value}</Text>
            </View>
          )}
        </DividedList>
      </Card>
    </View>
  );
}
