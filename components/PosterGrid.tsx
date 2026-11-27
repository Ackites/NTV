// When a rotation changes the column count the list is rebuilt (the scroll position back at the top); nothing is drawn before the width is measured, so a frame is not laid out with the wrong column count.
import { type JSX, List, type ListSlot, signal, View } from "nsh";
import { posterColumns, TABLET } from "../ui";

const CONTENT_X = TABLET ? "px-6" : "px-2.5";
const CELL = TABLET ? "p-2" : "p-1.5";

export function PosterGrid<T>(props: {
  each: readonly T[];
  keyExtractor: (item: T, index: number) => string;
  contentClass?: string;
  footer?: ListSlot;
  empty?: ListSlot;
  onLoadMore?: () => void;
  /** Dismisses the keyboard while dragging (search results). */
  dismissKeyboard?: boolean;
  /** One cell's content; the cell already has its spacing, so overlays (`absolute`) can go inside it. */
  children: (item: () => T) => JSX.Element;
}) {
  const width = signal(0);
  /** The column count: always 3 on a phone and on a tablet it waits for the measured width (nothing is drawn while it is 0). */
  const columns = () => (TABLET ? (width() > 0 ? posterColumns(width()) : 0) : posterColumns(0));
  return (
    <View class="flex-1" onLayout={TABLET ? (e) => width.set(Math.round(e.bounds.size.width)) : undefined}>
      <Each of={columns() > 0 ? [columns()] : []} key={(n) => String(n)}>
        {(n) => (
          <List
            scrollbar={false}
            each={props.each}
            numColumns={n()}
            keyExtractor={props.keyExtractor}
            estimatedItemSize={220}
            class="flex-1"
            contentClass={`${CONTENT_X} ${props.contentClass ?? ""}`}
            keyboardDismissMode={props.dismissKeyboard ? "on-drag" : undefined}
            footer={props.footer}
            empty={props.empty}
            onLoadMore={props.onLoadMore}
          >
            {(item) => <View class={`flex-1 ${CELL}`}>{props.children(item)}</View>}
          </List>
        )}
      </Each>
    </View>
  );
}
