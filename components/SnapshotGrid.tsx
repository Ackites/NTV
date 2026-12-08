// A poster grid of media snapshots (playback history, favorites, downloads; the column count is in PosterGrid) where a poster tap opens the detail (or the caller's onPress).
// In edit mode every poster carries a delete button at its top right, stacked outside the poster rather than nested inside the poster's button. The top bar's "编辑 / 完成 / 清空" is in EditActions.
import { type JSX, LayoutAnimation, View } from "nsh";
import { openMedia } from "../nav";
import { refererFor } from "../store/plugins";
import { type MediaSnapshot, mediaKeyOf } from "../store/snapshot";
import { Button, IconButton, PAGE_END, SPRING } from "../ui";
import { PosterTile } from "./MediaTiles";
import { PosterGrid } from "./PosterGrid";
import { t } from "../lib/i18n";

export function SnapshotGrid<T extends { media: MediaSnapshot }>(props: {
  items: T[];
  /** Edit mode: the delete buttons show. */
  editing: boolean;
  /** The caption under the poster; only the title without one. */
  caption?: (item: T) => string;
  /** 0 to 1: the watch progress (the ring at the poster's bottom right). */
  progress?: (item: T) => number;
  /** The delete button's screen reader text, such as "删除某某的记录". */
  removeLabel: (item: T) => string;
  onRemove: (item: T) => void;
  /** A poster tap; without one it opens this media's detail. */
  onPress?: (item: T) => void;
  /** Shown when there is nothing at all. */
  empty: JSX.Element;
}) {
  return (
    <PosterGrid
      each={props.items}
      keyExtractor={(e) => mediaKeyOf(e.media)}
      contentClass={`pt-2 ${PAGE_END}`}
      empty={props.empty}
    >
      {/* Cells are recycled: read item() where it is used and keep no state here */}
      {(item) => (
        <>
          <PosterTile
            media={item().media}
            referer={refererFor(item().media.catalog)}
            caption={props.caption?.(item())}
            progress={props.progress?.(item())}
            onPress={() => (props.onPress ? props.onPress(item()) : openMedia(item().media.catalog, item().media))}
          />
          <If when={props.editing}>
            <View class="absolute top-0 right-0">
              <IconButton
                icon="close"
                label={props.removeLabel(item())}
                variant="glass"
                size="sm"
                onPress={() => {
                  // Animate the gap closing after the item is removed: neighbors spring into place instead of jumping
                  LayoutAnimation.configureNext({
                    duration: 320,
                    update: { type: "spring", stiffness: SPRING.reflow.stiffness, damping: SPRING.reflow.damping },
                    delete: { type: "easeIn", property: "opacity", duration: 160 },
                  });
                  props.onRemove(item());
                }}
              />
            </View>
          </If>
        </>
      )}
    </PosterGrid>
  );
}

/** The right of the top bar: "编辑" when there is content and, while editing, "清空" (a frosted glass bin) and "完成". */
export function EditActions(props: {
  count: number;
  editing: boolean;
  /** The clear button's screen reader text. */
  clearLabel: string;
  onToggle: () => void;
  onClear: () => void;
}) {
  return (
    <If when={props.count > 0}>
      <If when={props.editing}>
        <IconButton icon="trash" variant="glass" label={props.clearLabel} onPress={() => props.onClear()} />
      </If>
      <Button label={props.editing ? t("common.done") : t("common.edit")} variant="glass" size="sm" onPress={() => props.onToggle()} />
    </If>
  );
}
