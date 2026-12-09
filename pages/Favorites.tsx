// Favorites: the favorited media in a poster grid where a tap opens the detail and "编辑" allows deleting one entry or clearing everything.
import { signal } from "nsh";
import { EditActions, SnapshotGrid } from "../components/SnapshotGrid";
import { nav } from "../nav";
import { addFavoriteBack, allFavorites, clearFavorites, favoritesCount, removeFavorite } from "../store/favorites";
import { confirm, Empty, Page, showUndoToast } from "../ui";
import { t } from "../lib/i18n";

export function Favorites() {
  const editing = signal(false);
  /** Deleting everything leaves edit mode by itself. */
  const isEditing = () => editing() && favoritesCount() > 0;
  const clear = async () => {
    const ok = await confirm({ title: t("favorites.clear_confirm"), confirmLabel: t("common.clear_all"), destructive: true });
    if (ok) clearFavorites();
  };
  const actions = () => (
    <EditActions
      count={favoritesCount()}
      editing={isEditing()}
      clearLabel={t("favorites.clear")}
      onToggle={() => editing.update((e) => !e)}
      onClear={clear}
    />
  );

  return (
    <Page title={t("mine.favorites")} onBack={() => nav.pop()} actions={actions()}>
      <SnapshotGrid
        items={allFavorites()}
        editing={isEditing()}
        removeLabel={(e) => t("favorites.remove_label", { name: e.media.title })}
        onRemove={(e) => {
          const { media, addedAt } = e;
          removeFavorite(media);
          showUndoToast(t("common.removed"), () => addFavoriteBack({ media, addedAt }));
        }}
        empty={<Empty icon="star" title={t("favorites.empty")} />}
      />
    </Page>
  );
}
