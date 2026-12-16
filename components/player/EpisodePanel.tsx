// The lines and episodes: below the video when not full screen (page: the section title and margins matching the page) and in the side panel when full screen (panel: the panel's small title with 16 point margins).
// It only displays and reports choices while the playback page holds the playback state.
import { computed, type JSX, Scroll, View } from "nsh";
import type { PlayLine } from "ntv-native";
import { canPlay, lineCanPlay } from "../../lib/playability";
import { Chip, createSelector, gutterX, isTv, PanelSection, SectionHeader } from "../../ui";
import { t } from "../../lib/i18n";

export function EpisodePanel(props: {
  lines: PlayLine[];
  line: number;
  episode: number;
  /** Where it goes, which decides the heading level of the section title. */
  variant: "page" | "panel";
  /** Switches the line (the playback page tries to stay on the same episode). */
  onLine: (index: number) => void;
  onEpisode: (index: number) => void;
}) {
  const current = computed(() => props.lines[props.line]);
  const episodes = computed(() => current()?.episodes ?? []);
  const playableLines = computed(() => props.lines.filter(lineCanPlay).length);
  const isLine = createSelector(() => props.line);
  const isEpisode = createSelector(() => props.episode);
  const tv = isTv();
  /** The horizontal margins of the chip row, aligned with the section title. */
  const inset = props.variant === "panel" ? "px-4" : gutterX();
  const Section = (section: { title: string; children: JSX.Element }) =>
    props.variant === "panel" ? (
      <PanelSection title={section.title}>{section.children}</PanelSection>
    ) : (
      <View class="gap-3">
        <SectionHeader title={section.title} />
        {section.children}
      </View>
    );
  return (
    <>
      <If when={playableLines() > 1}>
        <Section title={t("player.lines")}>
          <Scroll horizontal scrollbar={false} contentClass={tv ? `flex-row gap-2 ${inset} py-2` : `flex-row gap-2 ${inset}`}>
            <Each of={props.lines} key={(l, i) => `${i}-${l.name}`}>
              {(l, index) => (
                <If when={lineCanPlay(l())}>
                  <Chip
                    label={l().name}
                    selected={isLine(index())}
                    onPress={() => {
                      if (props.line !== index()) props.onLine(index());
                    }}
                  />
                </If>
              )}
            </Each>
          </Scroll>
        </Section>
      </If>
      <Section title={t("playback.episodes_count", { count: episodes().length })}>
        <View class={tv ? `flex-row flex-wrap gap-2 ${inset} py-1` : `flex-row flex-wrap gap-2 ${inset}`}>
          <Each of={episodes()} key={(e, i) => `${i}-${e.name}`}>
            {(e, index) => (
              <Chip
                label={e().name}
                selected={isEpisode(index())}
                disabled={!canPlay(e())}
                class="max-w-56"
                onPress={() => {
                  if (props.episode !== index()) props.onEpisode(index());
                }}
              />
            )}
          </Each>
        </View>
      </Section>
    </>
  );
}
