// Season and episode picking on the detail page: one row of seasons for a multi-season show (a media library presenting several seasons as one entry, TMDB) and one row of episodes; both horizontally scrolling chips filling the page width.
// A season tap goes to the detail page (the playback area starts over with the new season) and an episode tap plays that episode at once, with the one to resume selected.
import { Scroll, View } from "nsh";
import type { Season } from "ntv-native";
import { seasonLabel } from "../../store/snapshot";
import { Chip, createSelector, GUTTER_X, SectionHeader } from "../../ui";
import type { PlaybackController } from "./controller";
import { t } from "../../lib/i18n";

export function EpisodeRows(props: {
  playback: PlaybackController;
  /** The seasons of a multi-season show (empty without seasons); the current one is `playback.media().season`. */
  seasons: readonly Season[];
  onSeason: (season: number) => void;
}) {
  const p = props.playback;
  const isSeason = createSelector(() => p.media().season);
  const isEpisode = createSelector(() => p.resume()?.episode ?? -1);
  return (
    <>
      <If when={props.seasons.length > 0}>
        <View class="gap-3">
          <SectionHeader title={t("playback.seasons")} />
          <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-2 ${GUTTER_X}`}>
            <Each of={props.seasons} key={(s) => s.number}>
              {(season) => (
                <Chip
                  label={seasonLabel(season())}
                  selected={isSeason(season().number)}
                  class="max-w-56"
                  onPress={() => props.onSeason(season().number)}
                />
              )}
            </Each>
          </Scroll>
        </View>
      </If>
      <If when={p.episodes().length > 1}>
        <View class="gap-3">
          <SectionHeader title={t("playback.episodes_count", { count: p.episodes().length })} />
          <Scroll horizontal scrollbar={false} contentClass={`flex-row gap-2 ${GUTTER_X}`}>
            <Each of={p.episodes()} key={(e, i) => `${i}-${e.name}`}>
              {(episode, i) => (
                <Chip label={episode().name} selected={isEpisode(i())} class="max-w-56" onPress={() => p.play(i(), 0)} />
              )}
            </Each>
          </Scroll>
        </View>
      </If>
    </>
  );
}
