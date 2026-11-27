// It only displays and reports choices while the playback page holds the playback state.
import { type JSX, Scroll, View } from "nsh";
import type { PlayLine } from "ntv-native";
import { canPlay, lineCanPlay } from "../../lib/playability";
import { Chip, PanelSection, SectionHeader } from "../../ui";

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
  const current = () => props.lines[props.line];
  const playableLines = () => props.lines.filter(lineCanPlay).length;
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
        <Section title="线路">
          <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4">
            <Each of={props.lines}>
              {(l, index) => (
                <If when={lineCanPlay(l())}>
                  <Chip
                    label={l().name}
                    selected={props.line === index()}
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
      <Section title={`选集（${current()?.episodes.length ?? 0}）`}>
        <View class="flex-row flex-wrap gap-2 px-4">
          <Each of={current()?.episodes ?? []}>
            {(e, index) => (
              <Chip
                label={e().name}
                selected={props.episode === index()}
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
