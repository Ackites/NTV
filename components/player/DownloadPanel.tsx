// The "下载" panel (shared by the playback and detail pages): the current line's episodes with the download state on each chip, a tap on an undownloaded episode adding it and a tap on a failed one downloading it again;
// "全部下载" at the right of the section title adds every playable one. Downloads in progress and finished are managed on the downloads page (pause, delete).
import { cleanup, signal, Text, View } from "nsh";
import type { Episode, PlayLine } from "ntv-native";
import { stateLabel } from "../../lib/download-label";
import { errorMessage } from "../../lib/error";
import { canPlay } from "../../lib/playability";
import { type DownloadMeta, downloadOf, removeDownload, startDownload, watchDownloads } from "../../store/downloads";
import { instanceById } from "../../store/instances";
import type { MediaSnapshot } from "../../store/snapshot";
import { Button, Chip, PanelSection } from "../../ui";
import { t } from "../../lib/i18n";

export function DownloadPanel(props: { media: MediaSnapshot; instance: string; itemId: string; line: PlayLine }) {
  cleanup(watchDownloads());
  const error = signal<string | null>(null);
  const busy = signal(false);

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
    const existing = downloadOf(props.media, props.line.name, index);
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
        if (canPlay(props.line.episodes[i]) && !downloadOf(props.media, props.line.name, i)) await download(i);
      }
    } finally {
      busy.set(false);
    }
  };

  const pending = () => props.line.episodes.some((e, i) => canPlay(e) && !downloadOf(props.media, props.line.name, i));

  return (
    <PanelSection
      title={t("playback.episodes_count", { count: props.line.episodes.length })}
      trailing={
        <Button label={t("downloads.all")} icon="download" size="sm" variant="ghost" disabled={!pending()} busy={busy()} onPress={() => void downloadAll()} />
      }
    >
      <View class="flex-row flex-wrap gap-2 px-4">
        <Each of={props.line.episodes}>
          {(e, index) => {
            const d = () => downloadOf(props.media, props.line.name, index());
            return (
              <Chip
                label={d() ? `${e().name} · ${stateLabel(d()!)}` : e().name}
                accessibilityLabel={d() ? t("common.label_value", { label: e().name, value: stateLabel(d()!) }) : t("downloads.episode_label", { name: e().name })}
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
