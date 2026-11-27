// a downloading one can be paused and a paused or failed one resumed, and every episode can be deleted. Deleting everything goes back.
import { cleanup, effect, Scroll, View } from "nsh";
import { formatBytes, stateLabel } from "../lib/download-label";
import { nav } from "../nav";
import {
  type Download,
  downloadGroups,
  offlineLines,
  pauseDownload,
  removeDownload,
  resumeDownload,
  watchDownloads,
} from "../store/downloads";
import { historyOf } from "../store/history";
import { sameMedia } from "../store/snapshot";
import { IconButton, IconTile, ListItem, ListSection, Page, Separator } from "../ui";

export function DownloadDetail(props: { catalog: string; id: string; season: number | null }) {
  cleanup(watchDownloads());
  const key = { catalog: props.catalog, id: props.id, season: props.season };
  const group = () => downloadGroups().find((g) => sameMedia(g.media, key));
  const lines = () => {
    const out: { name: string; items: Download[] }[] = [];
    for (const d of group()?.items ?? []) {
      const line = out.find((l) => l.name === d.meta.lineName);
      if (line) line.items.push(d);
      else out.push({ name: d.meta.lineName, items: [d] });
    }
    return out;
  };
  // Everything deleted goes back
  let seen = false;
  effect(() => {
    if (group()) seen = true;
    else if (seen) nav.pop();
  });

  /** Offline playback: the lines hold only the downloaded episodes and an episode with a playback history resumes from it. */
  const play = (d: Download) => {
    const offline = offlineLines(key);
    const line = offline.findIndex((l) => l.name === d.meta.lineName);
    if (line < 0) return;
    const episode = offline[line].episodes.findIndex((e) => e.url === d.url);
    const entry = historyOf(key);
    const start = entry && entry.lineName === d.meta.lineName && entry.episodeName === d.meta.episodeName ? entry.position : 0;
    nav.push({
      name: "player",
      media: d.meta.media,
      instance: d.meta.instance,
      itemId: d.meta.itemId,
      lines: offline,
      line,
      episode: Math.max(episode, 0),
      start,
    });
  };

  return (
    <Page title={group()?.media.title ?? "下载"} onBack={() => nav.pop()}>
      <Scroll class="flex-1" scrollbar={false}>
        <View class="gap-6 p-4 pb-[env(safe-area-inset-bottom)]">
          <Each of={lines()} key={(l) => l.name}>
            {(line) => (
              <ListSection title={line().name}>
                <Each of={line().items} key={(d) => d.id}>
                  {(d, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator inset />
                      </If>
                      <ListItem
                        title={d().meta.episodeName}
                        subtitle={d().state === "done" ? formatBytes(d().bytes) : stateLabel(d())}
                        leading={<IconTile icon={d().state === "done" ? "play" : "download"} color={d().state === "done" ? "green" : d().state === "failed" ? "red" : "blue"} />}
                        trailing={<Actions download={d()} />}
                        chevron={false}
                        onPress={d().state === "done" ? () => play(d()) : undefined}
                      />
                    </View>
                  )}
                </Each>
              </ListSection>
            )}
          </Each>
        </View>
      </Scroll>
    </Page>
  );
}

/** The actions at the right of an episode: pause while downloading, resume when paused or failed, and delete either way. */
function Actions(props: { download: Download }) {
  const d = () => props.download;
  const name = () => d().meta.episodeName;
  return (
    <View class="flex-row gap-1">
      <If when={d().state === "downloading" || d().state === "queued"}>
        <IconButton icon="pause" label={`暂停${name()}`} size="sm" onPress={() => pauseDownload(d().id)} />
      </If>
      <If when={d().state === "paused" || d().state === "failed"}>
        <IconButton icon="play" label={`继续下载${name()}`} size="sm" onPress={() => resumeDownload(d().id)} />
      </If>
      <IconButton icon="trash" label={`删除${name()}`} size="sm" onPress={() => removeDownload(d().id)} />
    </View>
  );
}
