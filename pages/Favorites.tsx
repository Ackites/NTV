// Favorites: the favorited media in a poster grid where a tap opens the detail and "编辑" allows deleting one entry or clearing everything.
import { signal } from "nsh";
import { EditActions, SnapshotGrid } from "../components/SnapshotGrid";
import { nav } from "../nav";
import { allFavorites, clearFavorites, removeFavorite } from "../store/favorites";
import { confirm, Empty, Page } from "../ui";

export function Favorites() {
  const editing = signal(false);
  /** Deleting everything leaves edit mode by itself. */
  const isEditing = () => editing() && allFavorites().length > 0;
  const clear = async () => {
    const ok = await confirm({ title: "清空收藏？", confirmLabel: "清空", destructive: true });
    if (ok) clearFavorites();
  };
  const actions = () => (
    <EditActions
      count={allFavorites().length}
      editing={isEditing()}
      clearLabel="清空收藏"
      onToggle={() => editing.update((e) => !e)}
      onClear={clear}
    />
  );

  return (
    <Page title="收藏" onBack={() => nav.pop()} actions={actions()}>
      <SnapshotGrid
        items={allFavorites()}
        editing={isEditing()}
        removeLabel={(e) => `取消收藏${e.media.title}`}
        onRemove={(e) => removeFavorite(e.media)}
        empty={<Empty icon="star" title="还没有收藏" description="在影视详情页点右上角的星标即可收藏" />}
      />
    </Page>
  );
}
