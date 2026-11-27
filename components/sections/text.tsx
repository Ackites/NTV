// The text layouts: a passage of text (text, collapsed when long and expanded on a tap) and a set of "name: value" pairs (facts, one per line in a dark grey rounded card).
import { signal, Text, View } from "nsh";
import type { Fact } from "ntv-native";
import { Card, SectionHeader, Separator } from "../../ui";

/** Only beyond this many characters is the text collapsed with "更多" showing. */
const FOLD_LENGTH = 90;

export function TextBlock(props: { title?: string; text: string }) {
  const expanded = signal(false);
  const toggle = () => expanded.update((e) => !e);
  return (
    <View class="gap-3">
      <If when={props.title}>{(title) => <SectionHeader title={title()} />}</If>
      <View class="gap-1 px-4">
        <Text class="text-[15px] leading-[22px] text-foreground" style={{ numberOfLines: expanded() ? 0 : 4 }} onPress={toggle}>
          {props.text}
        </Text>
        <If when={props.text.length > FOLD_LENGTH}>
          <Text class="text-[15px] font-semibold text-muted-foreground" onPress={toggle}>
            {expanded() ? "收起" : "更多"}
          </Text>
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
      <Card class="mx-4">
        <Each of={props.facts as Fact[]} key={(f, i) => `${f.label}-${i}`}>
          {(fact, i) => (
            <View>
              <If when={i() > 0}>
                <Separator />
              </If>
              <View class="min-h-11 flex-row gap-3 px-4 py-2.5">
                <Text class="w-24 text-[15px] text-muted-foreground">{fact().label}</Text>
                <Text class="flex-1 text-[15px] text-foreground">{fact().value}</Text>
              </View>
            </View>
          )}
        </Each>
      </Card>
    </View>
  );
}
