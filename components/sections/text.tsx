// The text layouts: a passage of text (`TextBlock`, collapsed when long and expanded on a tap) and structured
// "name: value" sections (`FactList`: metadata specs, awards, and reviews).
// On desktop (`FORM === "desktop"`), `FactList` caps reading width to 760pt, widens long ceremony/label columns so
// labels stay single-line, splits slash-joined multi-award lines cleanly, renders star/author reviews as airy
// individual 3-line-clamped cards, and progressively discloses long lists behind `更多` / `收起`.
import { signal, Text, View } from "nsh";
import type { Fact } from "ntv-native";
import { t } from "../../lib/i18n";
import {
  activeForm,
  Card,
  DividedList,
  FORM,
  focusRingClass,
  gutterMx,
  gutterX,
  isTv,
  LAYOUT_SPACE,
  PAD_X,
  PAD_Y,
  Pressable,
  SectionHeader,
  TABULAR,
} from "../../ui";

/** Only beyond this many characters is `TextBlock` collapsed with "更多" showing. */
const FOLD_LENGTH = 90;

/** Default visible rows/cards before "更多" disclosure on desktop and TV. */
const DESKTOP_FACTS_PREVIEW = 5;
const DESKTOP_REVIEWS_PREVIEW = 3;

/** Maximum reading measure for prose and structured fact cards (760pt desktop/TV, 720pt tablet, full width phone). */
const measureClass = (): string => {
  const f = activeForm();
  return f === "phone" ? "" : f === "desktop" || f === "tv" ? "max-w-[760px]" : "max-w-[720px]";
};

/** Detects review-style entries whose label carries an author + star/metadata line (`"作者\n★★★★★"`). */
function isReviewList(facts: readonly Fact[]): boolean {
  return facts.some((f) => f.label.includes("\n") || f.label.includes("★"));
}

/** Splits a review label (`"作者\n★★★★★"`) into author heading and optional trailing rating/meta. */
function splitReviewLabel(label: string): { author: string; meta: string | null } {
  const nl = label.indexOf("\n");
  if (nl < 0) return { author: label.trim(), meta: null };
  const author = label.slice(0, nl).trim();
  const meta = label.slice(nl + 1).trim() || null;
  return { author: author || meta || label.trim(), meta: author ? meta : null };
}

/** Splits slash-separated multi-award values (`"奖项A / 奖项B"`) into readable lines when multiple entries exist. */
function splitFactLines(value: string): readonly string[] {
  if (!value.includes(" / ")) return [value];
  const parts = value
    .split(" / ")
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length > 1 ? parts : [value];
}

/** Subtle inline disclosure toggle ("更多" / "收起") aligned with section content. */
function ExpandToggle(props: { expanded: boolean; onToggle: () => void; class?: string }) {
  return (
    <Pressable
      onPress={props.onToggle}
      hitSlop={10}
      accessibilityLabel={props.expanded ? t("common.less") : t("common.more")}
      class={`self-start rounded-[8px] py-1 hover:opacity-80 ${focusRingClass()} ${props.class ?? ""}`}
    >
      <Text class="text-[13px] font-medium text-muted-foreground">
        {props.expanded ? t("common.less") : t("common.more")}
      </Text>
    </Pressable>
  );
}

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
      <View class={`gap-1 ${props.flush ? "" : `${gutterX()} ${measureClass()}`}`}>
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
            class={`self-start rounded-(--radius) py-1 hover:opacity-80 ${focusRingClass()}`}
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

/** Desktop editorial review card: clean author + star header above 3-line-clamped prose that expands on click. */
function DesktopReviewCard(props: { fact: Fact }) {
  const expanded = signal(false);
  const parsed = () => splitReviewLabel(props.fact.label);
  const hasStars = () => !!parsed().meta?.includes("★");
  return (
    <Card testID="desktop-review-card">
      <Pressable
        onPress={() => expanded.update((e) => !e)}
        accessibilityLabel={parsed().author}
        class="gap-2 rounded-none px-5 py-4 hover:bg-foreground/4 active:bg-foreground/8"
      >
        <View class="flex-row items-center justify-between gap-3">
          <Text class="min-w-0 flex-1 text-[13px] font-medium text-foreground line-clamp-1">{parsed().author}</Text>
          <If when={parsed().meta}>
            {(meta) => (
              <Text
                class={`text-[12px] ${hasStars() ? "text-warning" : "text-muted-foreground"}`}
                style={TABULAR}
              >
                {meta()}
              </Text>
            )}
          </If>
        </View>
        <Text
          class="text-[14px] leading-[22px] text-foreground/85"
          style={{ numberOfLines: expanded() ? 0 : 3 }}
        >
          {props.fact.value}
        </Text>
      </Pressable>
    </Card>
  );
}

/** Desktop structured key/value & awards card: adaptive label lane, clean multi-award line breaks, and 5-row disclosure. */
function DesktopFactList(props: { title: string; facts: readonly Fact[] }) {
  const showAll = signal(false);

  if (isReviewList(props.facts)) {
    const visible = () => (showAll() ? props.facts : props.facts.slice(0, DESKTOP_REVIEWS_PREVIEW));
    const hasMore = () => props.facts.length > DESKTOP_REVIEWS_PREVIEW;
    return (
      <View class="gap-3">
        <SectionHeader title={props.title} />
        <View class={`gap-3 ${gutterX()} ${measureClass()}`}>
          <Each of={visible()} key={(f, i) => `${f.label}-${i}`}>
            {(fact) => <DesktopReviewCard fact={fact()} />}
          </Each>
          <If when={hasMore()}>
            <ExpandToggle expanded={showAll()} onToggle={() => showAll.update((v) => !v)} />
          </If>
        </View>
      </View>
    );
  }

  const longLabels = () => props.facts.some((f) => f.label.length > 7);
  const visible = () => (showAll() ? props.facts : props.facts.slice(0, DESKTOP_FACTS_PREVIEW));
  const hasMore = () => props.facts.length > DESKTOP_FACTS_PREVIEW;

  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <View class={`gap-2 ${gutterX()} ${measureClass()}`}>
        <Card testID="desktop-facts-card" class="py-1">
          <DividedList each={visible()} key={(f, i) => `${f.label}-${i}`}>
            {(fact) => {
              const lines = () => splitFactLines(fact().value);
              return (
                <View
                  class={`flex-row items-start px-5 py-3 ${longLabels() ? "gap-6" : "gap-4"}`}
                >
                  <Text
                    class={`${longLabels() ? "w-44" : "w-28"} text-[13px] leading-[20px] text-muted-foreground`}
                  >
                    {fact().label}
                  </Text>
                  <View class="min-w-0 flex-1 gap-1">
                    <Each of={lines()} key={(_, i) => i}>
                      {(line) => <Text class="text-[14px] leading-[20px] text-foreground">{line()}</Text>}
                    </Each>
                  </View>
                </View>
              );
            }}
          </DividedList>
        </Card>
        <If when={hasMore()}>
          <ExpandToggle expanded={showAll()} onToggle={() => showAll.update((v) => !v)} />
        </If>
      </View>
    </View>
  );
}

/** A set of "name: value" pairs: adaptive desktop/TV editorial layout, clean grouped list on phone/tablet. */
export function FactList(props: { title: string; facts: readonly Fact[] }) {
  if (FORM === "desktop" || isTv()) {
    return <DesktopFactList title={props.title} facts={props.facts} />;
  }
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <Card class={`${gutterMx()} ${measureClass()}`}>
        <DividedList each={props.facts} key={(f, i) => `${f.label}-${i}`}>
          {(fact) => (
            <View class={`min-h-11 ${PAD_X.container} flex-row ${LAYOUT_SPACE.rowColumns} ${PAD_Y.compact}`}>
              <Text class="w-24 text-[15px] text-muted-foreground">{fact().label}</Text>
              <Text class="flex-1 text-[15px] text-foreground">{fact().value}</Text>
            </View>
          )}
        </DividedList>
      </Card>
    </View>
  );
}
