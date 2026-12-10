// Season and episode picking on the detail page: horizontally scrolling chip rows filling the page width.
import type { Season } from "ntv-native";
import { t } from "../../lib/i18n";
import { seasonLabel } from "../../store/snapshot";
import { Chip, createSelector } from "../../ui";
import { ScrollRow } from "../MediaRow";
import type { PlaybackController } from "./controller";

export function EpisodeRows(props: {
  playback: PlaybackController;
  seasons: readonly Season[];
  onSeason: (season: number) => void;
}) {
  const p = props.playback;
  const isSeason = createSelector(() => p.media().season);
  const isEpisode = createSelector(() => p.resume()?.episode ?? -1);
  return (
    <>
      <If when={props.seasons.length > 0}>
        <ScrollRow title={t("playback.seasons")} gap="gap-2">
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
        </ScrollRow>
      </If>
      <If when={p.episodes().length > 1}>
        <ScrollRow title={t("playback.episodes_count", { count: p.episodes().length })} gap="gap-2">
          <Each of={p.episodes()} key={(e, i) => `${i}-${e.name}`}>
            {(episode, i) => (
              <Chip label={episode().name} selected={isEpisode(i())} class="max-w-56" onPress={() => p.play(i(), 0)} />
            )}
          </Each>
        </ScrollRow>
      </If>
    </>
  );
}
