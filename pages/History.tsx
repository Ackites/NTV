import { Image, List, View } from "nsh";
import { NavPage } from "nsh/base";
import { formatDuration } from "../lib/time";
import { nav } from "../nav";
import { allHistory, clearHistory, type HistoryEntry, isFinished, removeHistory } from "../store/history";
import { Card, confirm, Empty, IconButton, ListItem, PageHeader } from "../ui";

const progressText = (e: HistoryEntry) =>
  `${e.episodeName} · ${isFinished(e) ? "已看完" : `看到 ${formatDuration(e.position)}`}`;

export function History() {
  const clear = async () => {
    const ok = await confirm({ title: "清空播放历史？", confirmLabel: "清空", destructive: true });
    if (ok) clearHistory();
  };
  const clearButton = () => (
    <If when={allHistory().length > 0}>
      <IconButton icon="trash" label="清空播放历史" onPress={clear} />
    </If>
  );

  return (
    <NavPage
      title="播放历史"
      header={<PageHeader title="播放历史" onBack={() => nav.pop()} trailing={clearButton()} />}
      headerRight={clearButton()}
    >
      <View class="flex-1 bg-background">
        <List
          each={allHistory()}
          keyExtractor={(e) => `${e.api}|${e.vodId}`}
          estimatedItemSize={104}
          class="flex-1"
          contentClass="gap-2 p-4"
          empty={<Empty icon="history" title="还没有播放记录" description="看过的影片会出现在这里" />}
        >
          {/* 单元格会被复用：在用到的地方读 entry()，不在这里存状态 */}
          {(entry) => (
            <Card>
              <ListItem
                title={entry().name}
                subtitle={progressText(entry())}
                leading={
                  <View class="w-12 overflow-hidden rounded-(--radius) bg-muted" style={{ aspectRatio: 2 / 3 }}>
                    <If when={entry().pic}>
                      {(pic) => <Image src={pic()} class="size-full" style={{ objectFit: "cover" }} />}
                    </If>
                  </View>
                }
                trailing={
                  <IconButton
                    icon="trash"
                    label={`删除${entry().name}的记录`}
                    onPress={() => removeHistory(entry().api, entry().vodId)}
                  />
                }
                onPress={() => nav.push({ name: "detail", api: entry().api, id: entry().vodId, title: entry().name })}
              />
            </Card>
          )}
        </List>
      </View>
    </NavPage>
  );
}
