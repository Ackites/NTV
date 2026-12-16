// Interactive chapter list rendered inside the player's Chapters panel: shows 1-based index, chapter title,
// tabular start timestamp, and active checkmark; selecting a row seeks directly to that chapter.
import { computed, Text, View } from "nsh";
import { formatDuration } from "../../lib/time";
import { DividedList, Icon, ListItem, TABULAR } from "../../ui";
import type { Chapter } from "../VideoPlayer";
import { activeChapterIndex, chapterTitle } from "./TimeBar";

export function ChapterPanel(props: {
  chapters: readonly Chapter[];
  time: number;
  onSelect: (time: number) => void;
}) {
  const activeIdx = computed(() => activeChapterIndex(props.chapters, props.time));
  return (
    <View testID="chapter-panel-list">
      <DividedList each={props.chapters} key={(ch, i) => `${i}|${ch.time}`}>
        {(ch, idx) => {
          const active = () => activeIdx() === idx();
          return (
            <ListItem
              title={chapterTitle(ch(), idx())}
              value={formatDuration(Math.floor(Math.max(0, ch().time)))}
              selected={active()}
              chevron={false}
              leading={
                <View class="w-7 items-center justify-center">
                  <Text
                    class="text-[13px] font-semibold"
                    classList={{ "text-highlight": active(), "text-muted-foreground": !active() }}
                    style={TABULAR}
                  >
                    {`${idx() + 1}`}
                  </Text>
                </View>
              }
              trailing={
                <If when={active()}>
                  <Icon name="check" size="sm" tone="highlight" />
                </If>
              }
              onPress={() => props.onSelect(ch().time)}
            />
          );
        }}
      </DividedList>
    </View>
  );
}
