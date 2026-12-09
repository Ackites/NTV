// The playback history: the recently watched media in a poster grid, each poster carrying a small play button with a progress ring at its bottom right and the episode name below (three columns are too narrow for the remaining time, which only the home page's landscape cards show);
// a tap opens the detail (where playback continues) and "编辑" allows deleting one entry or clearing everything.
import { signal } from "nsh";
import { EditActions, SnapshotGrid } from "../components/SnapshotGrid";
import { nav } from "../nav";
import { allHistory, clearHistory, hasHistory, historyCount, progressOf, recordHistory, removeHistory } from "../store/history";
import { confirm, Empty, Page, showUndoToast } from "../ui";
import { t } from "../lib/i18n";

export function History() {
  const editing = signal(false);
  /** Deleting everything leaves edit mode by itself. */
  const isEditing = () => editing() && hasHistory();
  const clear = async () => {
    const ok = await confirm({ title: t("history.clear_confirm"), confirmLabel: t("common.clear_all"), destructive: true });
    if (ok) clearHistory();
  };
  const actions = () => (
    <EditActions
      count={historyCount()}
      editing={isEditing()}
      clearLabel={t("history.clear")}
      onToggle={() => editing.update((e) => !e)}
      onClear={clear}
    />
  );

  return (
    <Page title={t("mine.history")} onBack={() => nav.pop()} actions={actions()}>
      <SnapshotGrid
        items={allHistory()}
        editing={isEditing()}
        caption={(e) => e.episodeName}
        progress={progressOf}
        removeLabel={(e) => t("history.remove_label", { name: e.media.title })}
        onRemove={(e) => {
          removeHistory(e.media);
          // recordHistory already stamps updatedAt; pass the saved fields to restore the entry
          showUndoToast(t("common.removed"), () => recordHistory(e));
        }}
        empty={<Empty icon="history" title={t("history.empty")} />}
      />
    </Page>
  );
}
