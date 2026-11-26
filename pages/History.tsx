// The playback history: the recently watched media in a poster grid, each poster carrying a small play button with a progress ring at its bottom right and the episode name below (three columns are too narrow for the remaining time, which only the home page's landscape cards show);
// a tap opens the detail (where playback continues) and "编辑" allows deleting one entry or clearing everything.
import { signal } from "nsh";
import { EditActions, SnapshotGrid } from "../components/SnapshotGrid";
import { nav } from "../nav";
import { allHistory, clearHistory, progressOf, removeHistory } from "../store/history";
import { confirm, Empty, Page } from "../ui";

export function History() {
  const editing = signal(false);
  /** Deleting everything leaves edit mode by itself. */
  const isEditing = () => editing() && allHistory().length > 0;
  const clear = async () => {
    const ok = await confirm({ title: "清空播放历史？", confirmLabel: "清空", destructive: true });
    if (ok) clearHistory();
  };
  const actions = () => (
    <EditActions
      count={allHistory().length}
      editing={isEditing()}
      clearLabel="清空播放历史"
      onToggle={() => editing.update((e) => !e)}
      onClear={clear}
    />
  );

  return (
    <Page title="播放历史" onBack={() => nav.pop()} actions={actions()}>
      <SnapshotGrid
        items={allHistory()}
        editing={isEditing()}
        caption={(e) => e.episodeName}
        progress={progressOf}
        removeLabel={(e) => `删除${e.media.title}的记录`}
        onRemove={(e) => removeHistory(e.media)}
        empty={<Empty icon="history" title="还没有播放记录" description="看过的影视会出现在这里" />}
      />
    </Page>
  );
}
