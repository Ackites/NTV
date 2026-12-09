// One media's downloads: the episodes and their states grouped by line with the group title holding the source name (the name the user gave, such as "我的资源站"; a resource site's line names are mostly
// codes such as lzm3u8, added after it only to tell several downloaded lines apart; the name recorded at download time once the source is deleted). A tap on a downloaded episode plays it offline (resuming from the playback history),
// a downloading one can be paused and a paused or failed one resumed, and every episode can be deleted. Deleting everything goes back.
import { cleanup, computed, effect, View } from "nsh";
import { formatBytes, stateLabel } from "../lib/download-label";
import { nav } from "../nav";
import {
  type Download,
  downloadGroupOf,
  offlineLines,
  pauseDownload,
  removeDownload,
  resumeDownload,
  sourceNameOf,
  watchDownloads,
} from "../store/downloads";
import { historyOf } from "../store/history";
import { IconButton, IconTile, ListItem, ListSection, Page, PageBody, Separator } from "../ui";
import { t } from "../lib/i18n";

export function DownloadDetail(props: { catalog: string; id: string; season: number | null }) {
  cleanup(watchDownloads());
  const key = { catalog: props.catalog, id: props.id, season: props.season };
  const group = computed(() => downloadGroupOf(key));
  /** Grouped by line: name is the line name (the group's key) and title the group's title. */
  const lines = computed(() => {
    const byName = new Map<string, { name: string; title: string; items: Download[] }>();
    for (const d of group()?.items ?? []) {
      let line = byName.get(d.meta.lineName);
      if (!line) {
        line = { name: d.meta.lineName, title: "", items: [] };
        byName.set(d.meta.lineName, line);
      }
      line.items.push(d);
    }
    const out = [...byName.values()];
    for (const line of out) {
      const source = sourceNameOf(line.items[0].meta);
      line.title = !source ? line.name : out.length > 1 ? `${source} · ${line.name}` : source;
    }
    return out;
  });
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
    const episode = offline[line].episodes.findIndex((e) => e.url === d.media.url);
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
    <Page title={group()?.media.title ?? t("mine.downloads")} onBack={() => nav.pop()}>
      <PageBody>
        <Each of={lines()} key={(l) => l.name}>
          {(line) => (
            <ListSection title={line().title}>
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
      </PageBody>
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
        <IconButton icon="pause" label={t("downloads.pause_label", { name: name() })} size="sm" onPress={() => pauseDownload(d().id)} />
      </If>
      <If when={d().state === "paused" || d().state === "failed"}>
        <IconButton icon="play" label={t("downloads.resume_label", { name: name() })} size="sm" onPress={() => resumeDownload(d().id)} />
      </If>
      <IconButton icon="trash" label={t("common.delete_label", { name: name() })} size="sm" onPress={() => removeDownload(d().id)} />
    </View>
  );
}
