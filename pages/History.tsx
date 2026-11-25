import { List, View } from "nsh";
import { formatDuration } from "../lib/time";
import { nav, openMedia } from "../nav";
import { allHistory, clearHistory, type HistoryEntry, isFinished, removeHistory } from "../store/history";
import { refererFor } from "../store/library";
import { Artwork, Card, confirm, Empty, IconButton, ListItem, Page } from "../ui";

const progressText = (e: HistoryEntry) =>
  `${e.episodeName} · ${isFinished(e) ? "已看完" : `看到 ${formatDuration(e.position)}`}`;

export function History() {
  const clear = async () => {
    const ok = await confirm({ title: "清空播放历史？", confirmLabel: "清空", destructive: true });
    if (ok) clearHistory();
  };
  const clearButton = () => (
    <If when={allHistory().length > 0}>
      <IconButton icon="trash" variant="glass" label="清空播放历史" onPress={clear} />
    </If>
  );

  return (
    <Page title="播放历史" onBack={() => nav.pop()} actions={clearButton()}>
      <View class="flex-1">
        <List
          each={allHistory()}
          keyExtractor={(e) => `${e.media.ext}|${e.media.id}`}
          estimatedItemSize={104}
          class="flex-1"
          contentClass="gap-2 p-4 pb-[env(safe-area-inset-bottom)]"
          empty={<Empty icon="history" title="还没有播放记录" description="看过的影视会出现在这里" />}
        >
          {/* 单元格会被复用：在用到的地方读 entry()，不在这里存状态 */}
          {(entry) => (
            <Card>
              <ListItem
                title={entry().media.title}
                subtitle={progressText(entry())}
                leading={
                  <Artwork
                    src={entry().media.poster}
                    referer={refererFor(entry().media.ext)}
                    ratio={2 / 3}
                    class="w-12 rounded-[6px]"
                  />
                }
                trailing={
                  <IconButton
                    icon="trash"
                    label={`删除${entry().media.title}的记录`}
                    onPress={() => removeHistory(entry().media)}
                  />
                }
                onPress={() => openMedia(entry().media.ext, entry().media)}
              />
            </Card>
          )}
        </List>
      </View>
    </Page>
  );
}
