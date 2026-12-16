// Editable poster-grid page shell shared by playback history, favorites and downloads.
// In edit mode every poster gets a delete button at its top right and the top bar offers Clear + Done.
import { LayoutAnimation, signal, View } from "nsh";
import { t } from "../lib/i18n";
import { nav, openMedia } from "../nav";
import { refererFor } from "../store/plugins";
import { type MediaSnapshot, mediaKeyOf } from "../store/snapshot";
import { Button, confirm, Empty, FORM, IconButton, type IconName, isTv, Page, PAGE_END, SPRING } from "../ui";
import { PosterTile } from "./MediaTiles";
import { PosterGrid } from "./PosterGrid";

export function SnapshotPage<T extends { media: MediaSnapshot }>(props: {
  title: string;
  items: T[];
  /** Count shown for edit button visibility (defaults to `items.length`). */
  count?: number;
  clearLabel: string;
  clearConfirm: string;
  clearConfirmLabel?: string;
  onClear: () => void;
  caption?: (item: T) => string;
  progress?: (item: T) => number;
  removeLabel: (item: T) => string;
  onRemove: (item: T) => void;
  onPress?: (item: T) => void;
  emptyIcon: IconName;
  emptyTitle: string;
}) {
  const workspace = FORM === "desktop" || isTv();
  const editing = signal(false);
  const count = () => props.count ?? props.items.length;
  /** Deleting everything exits edit mode automatically. */
  const isEditing = () => editing() && props.items.length > 0;
  const clear = async () => {
    const ok = await confirm({
      title: props.clearConfirm,
      confirmLabel: props.clearConfirmLabel ?? t("common.clear_all"),
      destructive: true,
    });
    if (ok) props.onClear();
  };

  return (
    <Page
      title={props.title}
      onBack={() => nav.pop()}
      actions={
        <If when={count() > 0}>
          <If when={isEditing()}>
            <IconButton icon="trash" variant="ghost" tone="destructive" label={props.clearLabel} onPress={clear} />
          </If>
          {workspace ? (
            <IconButton
              icon={isEditing() ? "check" : "edit"}
              variant="ghost"
              tone={isEditing() ? "highlight" : "foreground"}
              label={isEditing() ? t("common.done") : t("common.edit")}
              onPress={() => editing.update((e) => !e)}
            />
          ) : (
            <Button
              label={isEditing() ? t("common.done") : t("common.edit")}
              variant="ghost"
              size="sm"
              class="px-2"
              onPress={() => editing.update((e) => !e)}
            />
          )}
        </If>
      }
    >
      <PosterGrid
        each={props.items}
        keyExtractor={(e) => mediaKeyOf(e.media)}
        contentClass={`pt-2 ${PAGE_END}`}
        empty={<Empty icon={props.emptyIcon} title={props.emptyTitle} />}
      >
        {/* Cells are recycled: read item() where used and keep no state here */}
        {(item) => (
          <>
            <PosterTile
              media={item().media}
              referer={refererFor(item().media.catalog)}
              caption={props.caption?.(item())}
              progress={props.progress?.(item())}
              onPress={() => (props.onPress ? props.onPress(item()) : openMedia(item().media.catalog, item().media))}
            />
            <If when={isEditing()}>
              <View class="absolute top-0 right-0">
                <IconButton
                  icon="close"
                  label={props.removeLabel(item())}
                  variant="glass"
                  size="sm"
                  onPress={() => {
                    // Animate the gap closing on touch layouts; desktop/TV swaps cleanly without motion.
                    if (!workspace) {
                      LayoutAnimation.configureNext({
                        duration: 320,
                        update: { type: "spring", stiffness: SPRING.reflow.stiffness, damping: SPRING.reflow.damping },
                        delete: { type: "easeIn", property: "opacity", duration: 160 },
                      });
                    }
                    props.onRemove(item());
                  }}
                />
              </View>
            </If>
          </>
        )}
      </PosterGrid>
    </Page>
  );
}
