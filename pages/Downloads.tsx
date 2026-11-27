// Downloads: a poster grid grouped by media with "已下载 3 集 · 下载中 2" under each poster, and a tap opening that media's downloads (the episodes, pausing, deleting, offline playback).
// "编辑" allows deleting all of one media's downloads or clearing everything.
import { cleanup, signal } from "nsh";
import { EditActions, SnapshotGrid } from "../components/SnapshotGrid";
import { groupCaption } from "../lib/download-label";
import { nav } from "../nav";
import { allDownloads, downloadGroups, removeDownloads, watchDownloads } from "../store/downloads";
import { confirm, Empty, Page } from "../ui";

export function Downloads() {
  cleanup(watchDownloads());
  const editing = signal(false);
  const groups = () => downloadGroups();
  const isEditing = () => editing() && groups().length > 0;
  const clear = async () => {
    const ok = await confirm({ title: "删除全部下载？", confirmLabel: "删除", destructive: true });
    if (ok) for (const g of groups()) removeDownloads(g.media);
  };
  const actions = () => (
    <EditActions
      count={allDownloads().length}
      editing={isEditing()}
      clearLabel="删除全部下载"
      onToggle={() => editing.update((e) => !e)}
      onClear={clear}
    />
  );

  return (
    <Page title="下载" onBack={() => nav.pop()} actions={actions()}>
      <SnapshotGrid
        items={groups()}
        editing={isEditing()}
        caption={(g) => groupCaption(g.items)}
        removeLabel={(g) => `删除${g.media.title}的下载`}
        onRemove={(g) => removeDownloads(g.media)}
        onPress={(g) => nav.push({ name: "download-detail", catalog: g.media.catalog, id: g.media.id, season: g.media.season ?? null })}
        empty={<Empty icon="download" title="还没有下载" />}
      />
    </Page>
  );
}
