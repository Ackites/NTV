// Downloads: poster grid grouped by media, opening per-media episodes on tap.
import { cleanup } from "nsh";
import { SnapshotPage } from "../components/SnapshotGrid";
import { groupCaption } from "../lib/download-label";
import { t } from "../lib/i18n";
import { nav } from "../nav";
import { allDownloads, downloadGroups, removeDownloads, watchDownloads } from "../store/downloads";

export function Downloads() {
  cleanup(watchDownloads());
  return (
    <SnapshotPage
      title={t("mine.downloads")}
      items={downloadGroups()}
      count={allDownloads().length}
      clearLabel={t("downloads.delete_all")}
      clearConfirm={t("downloads.delete_all_confirm")}
      clearConfirmLabel={t("common.delete")}
      onClear={() => {
        for (const g of downloadGroups()) removeDownloads(g.media);
      }}
      caption={(g) => groupCaption(g.items)}
      removeLabel={(g) => t("downloads.delete_media_label", { name: g.media.title })}
      onRemove={(g) => removeDownloads(g.media)}
      onPress={(g) => nav.push({ name: "download-detail", catalog: g.media.catalog, id: g.media.id, season: g.media.season ?? null })}
      emptyIcon="download"
      emptyTitle={t("downloads.empty")}
    />
  );
}
