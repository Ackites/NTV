// The "下载" panel (shared by the playback and detail pages): the current line's episodes with the download state on each chip, a tap on an undownloaded episode adding it and a tap on a failed one downloading it again;
// "全部下载" at the right of the section title adds every playable one. Downloads in progress and finished are managed on the downloads page (pause, delete).
import { cleanup, computed, signal, Text, View } from "nsh";
import type { Episode, PlayLine } from "ntv-native";
import { stateLabel } from "../../lib/download-label";
import { errorMessage } from "../../lib/error";
import { canPlay } from "../../lib/playability";
import {
  downloadForEpisode,
  downloadGroupOf,
  downloadId,
  downloadItemOf,
  type DownloadMeta,
  removeDownload,
  startDownload,
  watchDownloads,
} from "../../store/downloads";
import { instanceById } from "../../store/instances";
import type { MediaSnapshot } from "../../store/snapshot";
import { Button, Chip, PanelSection } from "../../ui";
import { t } from "../../lib/i18n";

export function DownloadPanel(props: { media: MediaSnapshot; instance: string; itemId: string; line: PlayLine }) {
  cleanup(watchDownloads());
  const error = signal<string | null>(null);
  const busy = signal(false);

  /** Stable file keys already downloaded on this exact media and line, scoped via O(1) downloadGroupOf. */
  const lineDownloaded = computed(() => {
    const lineName = props.line.name;
    const keys = new Set<string>();
    const group = downloadGroupOf(props.media);
    if (group) {
      for (const d of group.items) {
        if (d.meta.lineName === lineName) keys.add(d.media.key);
      }
    }
    return keys;
  });

  const metaOf = (index: number, episode: Episode): DownloadMeta => ({
    media: props.media,
    instance: props.instance,
    sourceName: instanceById(props.instance)?.name ?? "",
    itemId: props.itemId,
    lineName: props.line.name,
    episodeIndex: index,
    episodeName: episode.name,
    episode,
  });

  const download = async (index: number) => {
    const episode = props.line.episodes[index];
    if (!episode) return;
    const existing = downloadForEpisode(props.media, props.line.name, index, episode.key || episode.url);
    if (existing && existing.state !== "failed") return;
    error.set(null);
    try {
      // A failed one is deleted first and added again (with a new URL resolved)
      if (existing) removeDownload(existing.id);
      await startDownload(metaOf(index, episode));
    } catch (e) {
      error.set(t("downloads.failed_reason", { reason: errorMessage(e) }));
    }
  };

  /** Adds every playable episode not downloaded yet (in order, one failing not affecting the rest). */
  const downloadAll = async () => {
    busy.set(true);
    try {
      for (let i = 0; i < props.line.episodes.length; i++) {
        const ep = props.line.episodes[i];
        if (canPlay(ep) && !lineDownloaded().has(ep.key || ep.url)) await download(i);
      }
    } finally {
      busy.set(false);
    }
  };

  const pending = computed(() => {
    const existing = lineDownloaded();
    return props.line.episodes.some((e) => canPlay(e) && !existing.has(e.key || e.url));
  });

  return (
    <PanelSection
      title={t("playback.episodes_count", { count: props.line.episodes.length })}
      trailing={
        <Button label={t("downloads.all")} icon="download" size="sm" variant="ghost" disabled={!pending()} busy={busy()} onPress={() => void downloadAll()} />
      }
    >
      <View class="flex-row flex-wrap gap-2 px-4">
        <Each of={props.line.episodes} key={(e, i) => `${i}-${e.name}`}>
          {(e, index) => {
            // Subscribe per-episode via downloadItemOf so 1Hz progress ticks only re-render the actively downloading chip;
            // fall back to key matching when dense offlineLines indices differ from original download indices.
            const d = computed(() => {
              const key = e().key || e().url;
              const cur = downloadItemOf(downloadId(props.media, props.line.name, index()));
              if (cur && cur.meta.lineName === props.line.name && cur.media.key === key) return cur;
              return downloadForEpisode(props.media, props.line.name, index(), key);
            });
            const status = computed(() => {
              const cur = d();
              return cur ? stateLabel(cur) : null;
            });
            return (
              <Chip
                label={status() ? `${e().name} · ${status()}` : e().name}
                accessibilityLabel={status() ? t("common.label_value", { label: e().name, value: status()! }) : t("downloads.episode_label", { name: e().name })}
                selected={d()?.state === "done"}
                disabled={!canPlay(e())}
                class="max-w-64"
                onPress={() => void download(index())}
              />
            );
          }}
        </Each>
      </View>
      <If when={error()}>{(message) => <Text class="px-4 text-[13px] text-destructive">{message()}</Text>}</If>
    </PanelSection>
  );
}
