import { cleanup, signal, Text, View } from "nsh";
import type { PlayLine } from "ntv-native";
import { stateLabel } from "../../lib/download-label";
import { errorMessage } from "../../lib/error";
import { canPlay } from "../../lib/playability";
import { type DownloadMeta, downloadOf, removeDownload, startDownload, watchDownloads } from "../../store/downloads";
import type { MediaSnapshot } from "../../store/snapshot";
import { Button, Chip, SectionHeader } from "../../ui";

export function DownloadPanel(props: { media: MediaSnapshot; instance: string; itemId: string; line: PlayLine }) {
  cleanup(watchDownloads());
  const error = signal<string | null>(null);
  const busy = signal(false);

  const metaOf = (index: number): DownloadMeta => ({
    media: props.media,
    instance: props.instance,
    itemId: props.itemId,
    lineName: props.line.name,
    episodeIndex: index,
    episodeName: props.line.episodes[index]?.name ?? "",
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
      await startDownload(metaOf(index), episode);
    } catch (e) {
      error.set(`下载失败：${errorMessage(e)}`);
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
    <View class="gap-3">
      <SectionHeader title={props.line.name} />
      <View class="flex-row flex-wrap gap-2 px-4">
        <Each of={props.line.episodes}>
          {(e, index) => {
            const d = () => downloadOf(props.media, props.line.name, index());
            return (
              <Chip
                label={d() ? `${e().name} · ${stateLabel(d()!)}` : e().name}
                accessibilityLabel={d() ? `${e().name}，${stateLabel(d()!)}` : `下载${e().name}`}
                selected={d()?.state === "done"}
                disabled={!canPlay(e())}
                class="max-w-64"
                onPress={() => void download(index())}
              />
            );
          }}
        </Each>
      </View>
      <View class="flex-row items-center gap-3 px-4">
        <Button label="全部下载" icon="download" size="sm" variant="secondary" disabled={!pending()} busy={busy()} onPress={() => void downloadAll()} />
      </View>
      <If when={error()}>{(message) => <Text class="px-4 text-[13px] text-destructive">{message()}</Text>}</If>
    </View>
  );
}
