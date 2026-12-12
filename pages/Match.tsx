// Choosing a playback source: the matching keywords (the title, the main title without its season number, the alternative titles, see lib/match/keywords) searched across every source,
// listing only the matches by default (lib/match/score, by confidence); a pick is remembered as this media's source and goes back to the detail.
// The source in use is marked as selected (listed even when it does not match) and "自动匹配" forgets the choice so a tap on play in the detail matches again.
// It is entered from the detail page when automatic matching fails or another source is wanted.
import { computed, effect, Scroll, signal, Text, untracked, View } from "nsh";
import type { SourceItem } from "ntv-native";
import { SourceSection } from "../components/SourceResults";
import { searchKeywords } from "../lib/match/keywords";
import { createMatcher, rankItems } from "../lib/match/score";
import type { MatchTarget } from "../lib/match/target";
import { sourceSearch } from "../lib/source-search";
import { nav } from "../nav";
import { bindingOf, removeBinding, setBinding } from "../store/bindings";
import { type ActiveInstance, activeInstances, instancesLoaded } from "../store/instances";
import type { MediaKey } from "../store/snapshot";
import { Button, Centered, Empty, GUTTER_X, Page, PAGE_END, SegmentedControl } from "../ui";
import { t } from "../lib/i18n";

export function Match(props: { media: MediaKey; target: MatchTarget }) {
  /** This media (this season of a multi-season show), which the choice is remembered against. */
  const key = props.media;
  const search = sourceSearch();
  const matcher = createMatcher(props.target);
  /** The matches, by confidence from highest down. */
  const rank = (items: readonly SourceItem[]) => rankItems(items, matcher).map((r) => r.item);
  const showAll = signal(false);
  // The source list is read asynchronously at start-up, searching once it arrives
  let started = false;
  effect(() => {
    if (started || !instancesLoaded()) return;
    started = true;
    untracked(() => search.run(searchKeywords(props.target), activeInstances()));
  });
  const choose = (source: ActiveInstance, item: SourceItem) => {
    setBinding(key, { instance: source.instance.id, itemId: item.id, title: item.title });
    nav.pop();
  };
  const current = computed(() => bindingOf(key));
  /** The title: the name (with the season number for a multi-season show) and the year. */
  const heading = computed(() => {
    const target = props.target;
    const name = target.season ? `${target.title} ${t("media.season", { number: target.season })}` : target.title;
    return target.year ? t("media.title_year", { title: name, year: target.year }) : name;
  });

  return (
    <Page title={t("playback.choose_source")} onBack={() => nav.pop()}>
      <If
        when={activeInstances().length > 0}
        else={
          <Centered>
            <Empty icon="server" title={t("match.no_sources")}>
              <Button label={t("playback.add_source")} icon="plus" onPress={() => nav.push({ name: "source-add" })} />
            </Empty>
          </Centered>
        }
      >
        <Scroll class="flex-1" scrollbar={false}>
          <View class={`gap-5 ${PAGE_END}`}>
            <View class={`gap-3 ${GUTTER_X}`}>
              <Text class="text-[22px] font-bold text-foreground line-clamp-2">
                {heading()}
              </Text>
              <Text class="text-[13px] text-muted-foreground">{search.summary()}</Text>
              <View class="flex-row items-center gap-3 max-w-md">
                <SegmentedControl
                  label={t("playback.choose_source")}
                  items={[{ id: "matched", label: t("match.matched") }, { id: "all", label: t("match.all_results") }]}
                  selected={showAll() ? "all" : "matched"}
                  onSelect={(id) => showAll.set(id === "all")}
                />
                <If when={current()}>
                  <Button
                    label={t("match.auto")}
                    size="sm"
                    variant="toolbar"
                    class="px-1"
                    onPress={() => {
                      removeBinding(key);
                      nav.pop();
                    }}
                  />
                </If>
              </View>
            </View>
            <Each of={search.searched()} key={(s) => s.instance.id}>
              {(source) => (
                <SourceSection
                  source={source()}
                  result={search.resultOf(source().instance.id)}
                  selectedId={current()?.instance === source().instance.id ? current()?.itemId : undefined}
                  rank={showAll() ? undefined : rank}
                  onOpen={(item) => choose(source(), item)}
                />
              )}
            </Each>
          </View>
        </Scroll>
      </If>
    </Page>
  );
}
