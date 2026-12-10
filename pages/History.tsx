// Playback history: recently watched media with progress ring and episode caption.
import { SnapshotPage } from "../components/SnapshotGrid";
import { t } from "../lib/i18n";
import { allHistory, clearHistory, historyCount, progressOf, recordHistory, removeHistory } from "../store/history";
import { showUndoToast } from "../ui";

export function History() {
  return (
    <SnapshotPage
      title={t("mine.history")}
      items={allHistory()}
      count={historyCount()}
      clearLabel={t("history.clear")}
      clearConfirm={t("history.clear_confirm")}
      onClear={clearHistory}
      caption={(e) => e.episodeName}
      progress={progressOf}
      removeLabel={(e) => t("history.remove_label", { name: e.media.title })}
      onRemove={(e) => {
        removeHistory(e.media);
        // recordHistory stamps updatedAt; pass saved fields to restore the entry
        showUndoToast(t("common.removed"), () => recordHistory(e));
      }}
      emptyIcon="history"
      emptyTitle={t("history.empty")}
    />
  );
}
