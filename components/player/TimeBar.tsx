// Playback time bar, chapter navigation bar, and pure chapter navigation / OP-ED skip helpers.
// TimeBar renders elapsed time, SeekBar (with optional chapter marker ticks), and remaining time,
// quantized to integer seconds so 4Hz progress updates only reformat text once per second.
import { computed, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { formatDuration } from "../../lib/time";
import type { Skip } from "../../store/player-prefs";
import { Button, GAP, Icon, IconButton, LAYOUT_SPACE, PAD_X, PAD_Y, Pressable, SeekBar, TABULAR } from "../../ui";
import type { Chapter, ChapterKind } from "../VideoPlayer";

const BOX_NONE = { pointerEvents: "box-none" } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;

/** Seconds past a chapter's start after which "previous chapter" restarts the current chapter instead of jumping back one. */
export const PREV_CHAPTER_RESTART_SECONDS = 3;

/** Returns the index of the active chapter at `position` (seconds), or `-1` when none applies. */
export function activeChapterIndex(chapters: readonly Chapter[], position: number): number {
  if (chapters.length === 0) return -1;
  const pos = Number.isFinite(position) ? position : 0;
  let active = -1;
  for (let i = 0; i < chapters.length; i++) {
    if (chapters[i].time <= pos) active = i;
    else break;
  }
  return active;
}

/** Display title for a chapter, falling back to localized 1-based chapter numbering when untitled. */
export function chapterTitle(chapter: Chapter, index: number): string {
  const title = chapter.title?.trim();
  return title ? title : t("player.chapter_number", { index: index + 1 });
}

/** Extracts chapter timestamps for SeekBar tick rendering when multiple chapters exist. */
export function chapterMarkers(chapters: readonly Chapter[]): number[] {
  return chapters.length > 1 ? chapters.map((c) => c.time) : [];
}

/**
 * Target timestamp (seconds) for the "previous chapter" command:
 * restarts the current chapter when `position - current.time > 3s`, otherwise jumps to the previous chapter.
 * Returns `null` when fewer than 2 chapters exist or playback is already within 3s of the first chapter.
 */
export function prevChapterTarget(chapters: readonly Chapter[], position: number): number | null {
  if (chapters.length <= 1) return null;
  const pos = Number.isFinite(position) ? position : 0;
  const idx = activeChapterIndex(chapters, pos);
  if (idx < 0) return null;
  const current = chapters[idx];
  if (pos - current.time > PREV_CHAPTER_RESTART_SECONDS) return current.time;
  if (idx > 0) return chapters[idx - 1].time;
  return null;
}

/**
 * Target timestamp (seconds) for the "next chapter" command.
 * Returns `null` when fewer than 2 chapters exist or playback is already inside the final chapter.
 */
export function nextChapterTarget(chapters: readonly Chapter[], position: number): number | null {
  if (chapters.length <= 1) return null;
  const pos = Number.isFinite(position) ? position : 0;
  const idx = activeChapterIndex(chapters, pos);
  if (idx < 0) return chapters[0].time;
  if (idx + 1 < chapters.length) return chapters[idx + 1].time;
  return null;
}

/** Transient one-tap OP/ED skip pill descriptor derived from container chapters. */
export interface ChapterSkipPrompt {
  /** Zero-based index of the active intro/outro chapter in `chapters`. */
  chapterIndex: number;
  kind: ChapterKind;
  /** `"next-episode"` advances to the next episode; `"seek"` jumps to `seekTime` seconds. */
  action: "seek" | "next-episode";
  seekTime?: number;
}

/**
 * Computes the active transient one-tap OP/ED skip prompt for `position`.
 * Suppressed when a manual `Skip` is configured for that side (`intro`/`outro`), when the user
 * dismissed that chapter in this episode, or when no valid skip target exists.
 */
export function chapterSkipPrompt(params: {
  chapters: readonly Chapter[];
  position: number;
  duration: number;
  skip: Skip;
  dismissed: ReadonlySet<number>;
  hasNext: boolean;
}): ChapterSkipPrompt | null {
  const { chapters, position, duration, skip, dismissed, hasNext } = params;
  if (chapters.length === 0 || !Number.isFinite(duration) || duration <= 0) return null;
  const idx = activeChapterIndex(chapters, position);
  if (idx < 0 || dismissed.has(idx)) return null;
  const chapter = chapters[idx];
  if (chapter.kind === "intro") {
    if (skip.intro > 0) return null;
    const next = chapters[idx + 1];
    if (!next || next.time >= duration) return null;
    return { chapterIndex: idx, kind: "intro", action: "seek", seekTime: next.time };
  }
  if (chapter.kind === "outro") {
    if (skip.outro > 0) return null;
    if (hasNext) {
      return { chapterIndex: idx, kind: "outro", action: "next-episode" };
    }
    const next = chapters[idx + 1];
    const target = next && next.time < duration ? next.time : duration;
    if (position >= target - 1) return null;
    return { chapterIndex: idx, kind: "outro", action: "seek", seekTime: target };
  }
  return null;
}

/** Elapsed time, progress slider (with optional chapter markers), and remaining time. */
export function TimeBar(props: {
  time: number;
  duration: number;
  /** Optional chapter timestamps in seconds rendered as tick marks along the seek bar. */
  markers?: readonly number[];
  onSeeking: (seconds: number) => void;
  onSeek: (seconds: number) => void;
}) {
  const elapsedSec = computed(() => Math.floor(Math.max(0, props.time)));
  const remainingSec = computed(() => Math.floor(Math.max(0, props.duration - props.time)));
  const elapsedText = computed(() => formatDuration(elapsedSec()));
  const remainingText = computed(() => `-${formatDuration(remainingSec())}`);
  return (
    <>
      <Text class="min-w-11 text-[13px] text-scrim-foreground" style={TABULAR}>
        {elapsedText()}
      </Text>
      <SeekBar
        value={props.time}
        max={props.duration}
        markers={props.markers}
        class="flex-1"
        onSeeking={props.onSeeking}
        onSeek={props.onSeek}
      />
      <Text class="min-w-11 text-right text-[13px] text-scrim-foreground" style={TABULAR}>
        {remainingText()}
      </Text>
    </>
  );
}

/** Compact chapter strip shown above TimeBar when a stream carries multiple chapters. */
export function ChapterBar(props: {
  chapters: readonly Chapter[];
  time: number;
  onPrevChapter: () => void;
  onNextChapter: () => void;
  /** Opens the full interactive chapter list when the active chapter pill is pressed. */
  onOpenChapters?: () => void;
}) {
  const activeIdx = computed(() => activeChapterIndex(props.chapters, props.time));
  const label = computed(() => {
    const idx = activeIdx();
    return idx >= 0 ? chapterTitle(props.chapters[idx], idx) : null;
  });
  const canPrev = computed(() => prevChapterTarget(props.chapters, props.time) !== null);
  const canNext = computed(() => nextChapterTarget(props.chapters, props.time) !== null);
  const prevTooltip = computed(() => {
    const idx = activeIdx();
    if (idx < 0 || !canPrev()) return t("player.prev_chapter");
    const targetIdx = props.time - props.chapters[idx].time > PREV_CHAPTER_RESTART_SECONDS ? idx : idx - 1;
    if (targetIdx < 0) return t("player.prev_chapter");
    const target = props.chapters[targetIdx];
    return `${t("player.prev_chapter")} · ${chapterTitle(target, targetIdx)} · ${formatDuration(Math.floor(Math.max(0, target.time)))}`;
  });
  const nextTooltip = computed(() => {
    const idx = activeIdx();
    const targetIdx = idx < 0 ? 0 : idx + 1;
    if (targetIdx >= props.chapters.length) return t("player.next_chapter");
    const target = props.chapters[targetIdx];
    return `${t("player.next_chapter")} · ${chapterTitle(target, targetIdx)} · ${formatDuration(Math.floor(Math.max(0, target.time)))}`;
  });
  const pillContent = (title: () => string) => (
    <>
      <Text class="min-w-0 shrink text-[12px] font-semibold text-scrim-foreground line-clamp-1">{title()}</Text>
      <Text class="flex-none text-[12px] text-scrim-foreground/70" style={TABULAR}>
        {`${activeIdx() + 1}/${props.chapters.length}`}
      </Text>
      <If when={props.onOpenChapters}>
        <Icon name="chevron-up" size="sm" tone="on-scrim" />
      </If>
    </>
  );
  return (
    <View class="flex-row items-center gap-2" style={BOX_NONE}>
      <IconButton
        icon="back"
        label={t("player.prev_chapter")}
        tooltipText={prevTooltip()}
        variant="video"
        size="sm"
        disabled={!canPrev()}
        onPress={props.onPrevChapter}
      />
      <If when={label()}>
        {(title) => (
          <If
            when={props.onOpenChapters}
            else={
              <View
                testID="active-chapter-pill"
                class={`max-w-72 shrink flex-row items-center ${GAP.compact} rounded-full border border-glass-border bg-scrim ${PAD_X.element} ${PAD_Y.tight}`}
                style={POINTER_NONE}
              >
                {pillContent(title)}
              </View>
            }
          >
            {(openChapters) => (
              <Pressable
                testID="active-chapter-pill"
                accessibilityLabel={`${t("player.chapters")} · ${title()} · ${activeIdx() + 1}/${props.chapters.length}`}
                onPress={() => openChapters()()}
                class={`max-w-72 shrink flex-row items-center ${GAP.compact} rounded-full border border-glass-border bg-scrim ${PAD_X.element} ${PAD_Y.tight} hover:bg-scrim-foreground/20 active:bg-scrim-foreground/25`}
              >
                {pillContent(title)}
              </Pressable>
            )}
          </If>
        )}
      </If>
      <IconButton
        icon="forward"
        label={t("player.next_chapter")}
        tooltipText={nextTooltip()}
        variant="video"
        size="sm"
        disabled={!canNext()}
        onPress={props.onNextChapter}
      />
    </View>
  );
}

/** Transient one-tap OP/ED skip pill with dismiss button; sits above controls when visible and shifts cleanly to safe-area corner when hidden. */
export function ChapterSkipPill(props: {
  kind: ChapterKind;
  fullscreen: boolean;
  controlsVisible: boolean;
  hasChapters: boolean;
  onSkip: () => void;
  onDismiss: () => void;
}) {
  return (
    <View
      testID="chapter-skip-pill"
      class={`absolute right-0 bottom-0 flex-row items-center ${LAYOUT_SPACE.actionRow}`}
      classList={{
        "pr-[calc(env(safe-area-inset-right)+16px)]": props.fullscreen,
        "pr-4": !props.fullscreen,
        "pb-[calc(env(safe-area-inset-bottom)+100px)]": props.fullscreen && props.controlsVisible && props.hasChapters,
        "pb-[calc(env(safe-area-inset-bottom)+64px)]": props.fullscreen && props.controlsVisible && !props.hasChapters,
        "pb-[calc(env(safe-area-inset-bottom)+20px)]": props.fullscreen && !props.controlsVisible,
        "pb-24": !props.fullscreen && props.controlsVisible && props.hasChapters,
        "pb-14": !props.fullscreen && props.controlsVisible && !props.hasChapters,
        "pb-4": !props.fullscreen && !props.controlsVisible,
      }}
      style={BOX_NONE}
    >
      <Button
        label={props.kind === "intro" ? t("player.skip_intro") : t("player.skip_outro")}
        icon="forward"
        variant="video"
        size="sm"
        onPress={props.onSkip}
      />
      <IconButton
        icon="close"
        label={t("common.close")}
        variant="video"
        size="sm"
        onPress={props.onDismiss}
      />
    </View>
  );
}
