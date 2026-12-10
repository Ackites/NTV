// Favorites: favorited media in an editable poster grid.
import { SnapshotPage } from "../components/SnapshotGrid";
import { t } from "../lib/i18n";
import { addFavoriteBack, allFavorites, clearFavorites, favoritesCount, removeFavorite } from "../store/favorites";
import { showUndoToast } from "../ui";

export function Favorites() {
  return (
    <SnapshotPage
      title={t("mine.favorites")}
      items={allFavorites()}
      count={favoritesCount()}
      clearLabel={t("favorites.clear")}
      clearConfirm={t("favorites.clear_confirm")}
      onClear={clearFavorites}
      removeLabel={(e) => t("favorites.remove_label", { name: e.media.title })}
      onRemove={({ media, addedAt }) => {
        removeFavorite(media);
        showUndoToast(t("common.removed"), () => addFavoriteBack({ media, addedAt }));
      }}
      emptyIcon="star"
      emptyTitle={t("favorites.empty")}
    />
  );
}
