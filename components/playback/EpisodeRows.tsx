// Season and episode picking on the detail page: horizontally scrolling chip rows filling the page width.
// Supports NTV.Source matched episodes, Stremio `meta.videos[]` episode videoIds, and TMDB/Douban
// numbered season episodes when Stremio stream addons are active.
import { computed } from "nsh";
import type { Season, StremioVideo } from "ntv-native";
import { t } from "../../lib/i18n";
import { formatStremioVideoLabel } from "../../lib/stremio-meta";
import { seasonLabel } from "../../store/snapshot";
import { Chip, createSelector } from "../../ui";
import { ScrollRow } from "../MediaRow";
import type { PlaybackController } from "./controller";

const MAX_SYNTHETIC_EPISODES = 200;

export function EpisodeRows(props: {
  playback: PlaybackController;
  seasons: readonly Season[];
  onSeason: (season: number) => void;
  /** Episode videos for the active season from a Stremio `meta` response. */
  stremioVideos?: readonly StremioVideo[];
  /** Episode count for the active season on TMDB/Douban TV shows (used when Stremio stream addons are active without a bound NTV.Source). */
  episodeCount?: number | null;
  /** Active season number (for building `(season, episode)` targets on TMDB/Douban series). */
  seasonNumber?: number | null;
}) {
  const p = props.playback;
  const isSeason = createSelector(() => p.media().season);
  const isEpisode = createSelector(() => p.resume()?.episode ?? -1);
  const isSelectedVideo = createSelector(() => p.stremioSelection()?.videoId ?? "");
  const isSelectedNumber = createSelector(() => p.stremioSelection()?.episode ?? -1);

  const stremioVideos = computed<readonly StremioVideo[]>(() => props.stremioVideos ?? []);
  const showStremioVideos = computed(
    () =>
      p.episodes().length <= 1 &&
      stremioVideos().length > 0 &&
      (stremioVideos().length > 1 || props.seasons.length > 0),
  );
  const syntheticNumbers = computed<number[]>(() => {
    if (p.episodes().length > 1 || showStremioVideos() || !p.stremioAvailable()) return [];
    const raw = props.episodeCount ?? 0;
    if (!Number.isInteger(raw) || raw <= 1) return [];
    const count = Math.min(raw, MAX_SYNTHETIC_EPISODES);
    return Array.from({ length: count }, (_, idx) => idx + 1);
  });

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
      <If when={showStremioVideos()}>
        <ScrollRow title={t("playback.episodes_count", { count: stremioVideos().length })} gap="gap-2">
          <Each of={stremioVideos()} key={(v) => v.id}>
            {(video, i) => (
              <Chip
                label={formatStremioVideoLabel(video(), i())}
                selected={isSelectedVideo(video().id)}
                class="max-w-56"
                onPress={() =>
                  p.openStreamsFor({
                    season: video().season ?? props.seasonNumber ?? null,
                    episode: video().episode ?? i() + 1,
                    videoId: video().id,
                    title: video().title,
                  })
                }
              />
            )}
          </Each>
        </ScrollRow>
      </If>
      <If when={syntheticNumbers().length > 1}>
        <ScrollRow title={t("playback.episodes_count", { count: syntheticNumbers().length })} gap="gap-2">
          <Each of={syntheticNumbers()} key={(n) => n}>
            {(epNum) => (
              <Chip
                label={`E${epNum()}`}
                selected={isSelectedNumber(epNum())}
                class="max-w-56"
                onPress={() =>
                  p.openStreamsFor({
                    season: props.seasonNumber ?? 1,
                    episode: epNum(),
                  })
                }
              />
            )}
          </Each>
        </ScrollRow>
      </If>
    </>
  );
}
