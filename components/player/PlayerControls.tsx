// The player controls: over the video with a gradient scrim at the top and at the bottom.
// Top: back, title and "playback source · episode name" with actions at the right; middle: skip-back, play/pause (or buffering spinner), skip-forward;
// bottom: elapsed time, progress bar, remaining time and fullscreen toggle. Locked, only the unlock button remains.
// Also exports TransportRow, TimeBar and fullscreen safe-area inset helpers shared with CastOverlay.
import { computed, type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { GAP, IconButton, LAYOUT_SPACE, PAD_X, PAD_Y, SeekBar, Spinner } from "../../ui";
import type { Chapter } from "../VideoPlayer";
import { ChapterBar, chapterMarkers, TimeBar } from "./TimeBar";

export { TimeBar };

const BOX_NONE = { pointerEvents: "box-none" } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;

/** Safe-area top bar insets for fullscreen (reaching under Android 11+ display cutouts) vs windowed player bars. */
export const topBarInsets = (fullscreen: boolean) => ({
  "pl-[calc(env(safe-area-inset-left)+12px)] pr-[calc(env(safe-area-inset-right)+12px)] pt-[calc(env(safe-area-inset-top)+8px)]":
    fullscreen,
  "px-3 pt-2": !fullscreen,
});

/** Safe-area bottom bar insets for fullscreen vs windowed player bars. */
export const bottomBarInsets = (fullscreen: boolean, trailingButton = false) => ({
  "pl-[calc(env(safe-area-inset-left)+16px)] pb-[calc(env(safe-area-inset-bottom)+4px)]": fullscreen,
  "pr-[calc(env(safe-area-inset-right)+8px)]": fullscreen && trailingButton,
  "pr-[calc(env(safe-area-inset-right)+16px)]": fullscreen && !trailingButton,
  "pl-4 pr-2 pb-1": !fullscreen && trailingButton,
  "px-4 pb-1": !fullscreen && !trailingButton,
});

/** Skip-back, play/pause (or buffering spinner) and skip-forward transport buttons shared by PlayerControls and CastOverlay. */
export function TransportRow(props: {
  paused: boolean;
  busy: boolean;
  seekable?: boolean;
  gap?: string;
  onToggle: () => void;
  onSkip: (delta: number) => void;
}) {
  const showSkip = () => props.seekable !== false;
  return (
    <View class={`flex-row items-center ${props.gap ?? GAP.region}`} style={BOX_NONE}>
      <If when={showSkip()}>
        <IconButton icon="skip-back" label={t("player.skip_back")} variant="video" onPress={() => props.onSkip(-10)} />
      </If>
      <If
        when={!props.busy}
        else={
          <View class="size-16 items-center justify-center" style={POINTER_NONE}>
            <Spinner size="lg" />
          </View>
        }
      >
        <IconButton
          icon={props.paused ? "play" : "pause"}
          label={props.paused ? t("playback.play") : t("player.pause")}
          variant="video"
          size="lg"
          onPress={props.onToggle}
        />
      </If>
      <If when={showSkip()}>
        <IconButton icon="skip-forward" label={t("player.skip_forward")} variant="video" onPress={() => props.onSkip(10)} />
      </If>
    </View>
  );
}

export function PlayerControls(props: {
  title: string;
  /** Below the title: "playback source · episode name" (adding the line name when there are several). */
  subtitle: string;
  paused: boolean;
  /** Shows the spinner (the playback page has already filtered out the brief buffering a seek causes). */
  buffering: boolean;
  /** On an error only the top and bottom bars stay (back and full screen still work) and the middle goes to the error message. */
  error: boolean;
  /** The current position (the dragged one while dragging) and the total duration (seconds). */
  time: number;
  duration: number;
  /** Marks a live broadcast: renders a compact LIVE badge instead of seek scrubber/duration and hides VOD-only controls. */
  live?: boolean;
  hasNext: boolean;
  fullscreen: boolean;
  locked: boolean;
  /** Desktop layout: hides mobile touch lock, places transport in the bottom bar so the video center stays free for click/double-click. */
  desktop?: boolean;
  /** Android TV 10-foot layout: overscan-safe bars, bottom transport row, no touch lock, no inline volume slider, and no fullscreen toggle. */
  tv?: boolean;
  /** Desktop inline volume slider & mute button in the bottom bar (omitted on mobile/tablet). */
  volume?: number;
  muted?: boolean;
  onToggleMute?: () => void;
  onVolumeChange?: (value: number) => void;
  /** Notifies when the pointer enters or leaves interactive control bars so auto-hide pauses while hovered. */
  onControlsHoverChange?: (hovered: boolean) => void;
  onToggleLock: () => void;
  onSettings: () => void;
  /** Opens the episodes panel when full screen; no episodes button without one. */
  onEpisodes?: () => void;
  /** Opens the download panel; hidden during live broadcasts. */
  onDownload?: () => void;
  /** Extra actions at the top right (downloads, casting), placed before the settings button. */
  actions?: JSX.Element;
  onBack: () => void;
  /** The back button: button puts it here (the default), slot leaves an equally sized gap (where the playback page's back button is pinned) and none leaves it out. */
  back?: "button" | "slot" | "none";
  onTogglePaused: () => void;
  /** A relative seek (seconds, negative meaning back). */
  onSkip: (seconds: number) => void;
  onNext: () => void;
  onToggleFullscreen: () => void;
  onSeeking: (seconds: number) => void;
  onSeek: (seconds: number) => void;
  /** Optional container chapters rendered as seek-bar markers and an interactive chapter navigation bar. */
  chapters?: readonly Chapter[];
  onPrevChapter?: () => void;
  onNextChapter?: () => void;
  onOpenChapters?: () => void;
}) {
  const isLive = computed(() => props.live === true || (props.live !== false && props.duration <= 0 && props.time > 0));
  const seekable = computed(() => !isLive() && props.duration > 0);
  const chapterList = computed(() => props.chapters ?? []);
  const hasChapters = computed(() => seekable() && chapterList().length > 1);
  const markers = computed(() => chapterMarkers(chapterList()));
  const compactBar = () => !!props.desktop || !!props.tv;
  const topButtonSize = () => (props.tv ? "md" : "sm") as "md" | "sm";
  return (
    <If when={!props.locked || compactBar()} else={<LockButton locked onPress={props.onToggleLock} />}>
      <View class="absolute inset-0" style={BOX_NONE}>
        {/* Mobile/tablet touch lock only in full screen (hidden on desktop and TV). */}
        <If when={props.fullscreen && !compactBar()}>
          <LockButton locked={false} onPress={props.onToggleLock} />
        </If>
        <View class="absolute inset-x-0 top-0 bg-linear-to-b from-player/80 to-transparent pb-8" style={BOX_NONE}>
          <View
            class={props.tv ? "flex-row items-center gap-4 px-12 pt-8" : "flex-row items-center gap-3"}
            classList={props.tv ? undefined : topBarInsets(props.fullscreen)}
            style={props.desktop ? undefined : BOX_NONE}
            onMouseEnter={props.onControlsHoverChange ? () => props.onControlsHoverChange?.(true) : undefined}
            onMouseLeave={props.onControlsHoverChange ? () => props.onControlsHoverChange?.(false) : undefined}
          >
            <If when={(props.back ?? "button") === "button"}>
              <IconButton icon="back" label={t("common.back")} variant="video" size={topButtonSize()} onPress={props.onBack} />
            </If>
            <If when={props.back === "slot"}>
              <View class="size-9" />
            </If>
            {/* Windowed desktop renders title/subtitle in the seamless window top bar; suppress duplicate inside the video frame. */}
            <If when={!props.desktop || props.fullscreen} else={<View class="flex-1" style={POINTER_NONE} />}>
              <View testID="player-overlay-title" class={`flex-1 ${LAYOUT_SPACE.titleLockup}`} style={POINTER_NONE}>
                <Text class={props.tv ? "text-[18px] font-semibold text-scrim-foreground line-clamp-1" : "text-[15px] font-semibold text-scrim-foreground line-clamp-1"}>
                  {props.title}
                </Text>
                <Text class={props.tv ? "text-[14px] text-scrim-foreground/75 line-clamp-1" : "text-[13px] text-scrim-foreground/70 line-clamp-1"}>
                  {props.subtitle}
                </Text>
              </View>
            </If>
            {/* Mobile/tablet fullscreen shows next episode in top bar; desktop and TV place transport inline in the bottom bar. */}
            <If when={!compactBar() && props.hasNext && props.fullscreen && !isLive()}>
              <IconButton icon="forward" label={t("player.next_episode")} variant="video" size="sm" onPress={props.onNext} />
            </If>
            <If when={props.onEpisodes}>
              {(open) => <IconButton icon="list" label={t("player.episodes")} variant="video" size={topButtonSize()} onPress={open()} />}
            </If>
            {props.actions}
            <If when={!isLive() ? props.onDownload : undefined}>
              {(open) => <IconButton icon="download" label={t("playback.download")} variant="video" size={topButtonSize()} onPress={open()} />}
            </If>
            <IconButton icon="gear" label={t("player.settings")} variant="video" size={topButtonSize()} onPress={props.onSettings} />
          </View>
        </View>

        <If when={!props.error}>
          <If
            when={!compactBar()}
            else={
              <If when={props.buffering}>
                <View class="absolute inset-0 items-center justify-center" style={POINTER_NONE}>
                  <Spinner size="lg" />
                </View>
              </If>
            }
          >
            <View class="absolute inset-0 items-center justify-center" style={BOX_NONE}>
              <TransportRow
                paused={props.paused}
                busy={props.buffering}
                seekable={seekable()}
                onToggle={props.onTogglePaused}
                onSkip={props.onSkip}
              />
            </View>
          </If>
        </If>

        <View class="absolute inset-x-0 bottom-0 bg-linear-to-t from-player/80 to-transparent pt-8" style={BOX_NONE}>
          <View
            class={props.tv ? "gap-2 px-12 pb-8" : "gap-1"}
            classList={props.tv ? undefined : bottomBarInsets(props.fullscreen, true)}
            style={props.desktop ? undefined : BOX_NONE}
            onMouseEnter={props.onControlsHoverChange ? () => props.onControlsHoverChange?.(true) : undefined}
            onMouseLeave={props.onControlsHoverChange ? () => props.onControlsHoverChange?.(false) : undefined}
          >
            <If when={hasChapters() && props.onPrevChapter && props.onNextChapter}>
              <ChapterBar
                chapters={chapterList()}
                time={props.time}
                onPrevChapter={() => props.onPrevChapter?.()}
                onNextChapter={() => props.onNextChapter?.()}
                onOpenChapters={props.onOpenChapters}
              />
            </If>
            <View class={`flex-row items-center justify-end ${props.desktop ? "gap-2" : "gap-3"}`} style={BOX_NONE}>
              <If when={compactBar() && !props.error}>
                <View class={`flex-row items-center ${props.tv ? GAP.compact : GAP.tight}`} style={BOX_NONE}>
                  <IconButton
                    icon={props.paused ? "play" : "pause"}
                    label={props.paused ? t("playback.play") : t("player.pause")}
                    size="md"
                    onPress={props.onTogglePaused}
                  />
                  <If when={seekable()}>
                    <IconButton icon="skip-back" label={t("player.skip_back")} size="md" onPress={() => props.onSkip(-10)} />
                    <IconButton icon="skip-forward" label={t("player.skip_forward")} size="md" onPress={() => props.onSkip(10)} />
                  </If>
                  <If when={props.hasNext && !isLive()}>
                    <IconButton icon="forward" label={t("player.next_episode")} size="md" onPress={props.onNext} />
                  </If>
                </View>
              </If>
              <If
                when={!isLive()}
                else={
                  <View class="flex-1 flex-row items-center" style={POINTER_NONE}>
                    <View class={`flex-row items-center ${GAP.tight} rounded-[5px] bg-destructive ${PAD_X.compact} ${PAD_Y.micro}`}>
                      <View class="size-1.5 rounded-full bg-scrim-foreground" />
                      <Text class="text-[12px] font-semibold text-scrim-foreground">LIVE</Text>
                    </View>
                  </View>
                }
              >
                <If
                  when={seekable()}
                  else={compactBar() ? <View class="flex-1" style={POINTER_NONE} /> : undefined}
                >
                  <TimeBar
                    time={props.time}
                    duration={props.duration}
                    markers={markers()}
                    onSeeking={props.onSeeking}
                    onSeek={props.onSeek}
                  />
                </If>
              </If>
              <If when={props.onVolumeChange}>
                {(setVol) => (
                  <View class="flex-row items-center gap-1" style={BOX_NONE}>
                    <IconButton
                      icon={props.muted || (props.volume ?? 0.5) <= 0.001 ? "volume-mute" : "volume"}
                      label={props.muted ? t("player.unmute") : t("player.mute")}
                      size="md"
                      onPress={() => props.onToggleMute?.()}
                    />
                    <SeekBar
                      value={props.muted ? 0 : (props.volume ?? 0.5)}
                      max={1}
                      accessibilityLabel={t("player.volume")}
                      class="w-20"
                      onSeeking={setVol()}
                      onSeek={setVol()}
                    />
                  </View>
                )}
              </If>
              <If when={!props.tv}>
                <IconButton
                  icon={props.fullscreen ? "fullscreen-exit" : "fullscreen"}
                  label={props.fullscreen ? t("player.exit_fullscreen") : t("player.fullscreen")}
                  size={props.desktop ? "md" : "sm"}
                  onPress={props.onToggleFullscreen}
                />
              </If>
            </View>
          </View>
        </View>
      </View>
    </If>
  );
}

/** The lock button, centered on the left (clear of a landscape camera cutout). Locked, it is all the controls leave. */
function LockButton(props: { locked: boolean; onPress: () => void }) {
  return (
    <View class="absolute inset-y-0 left-0 justify-center pl-[calc(env(safe-area-inset-left)+12px)]" style={BOX_NONE}>
      <IconButton
        icon={props.locked ? "lock" : "unlock"}
        label={props.locked ? t("player.unlock") : t("player.lock")}
        variant="video"
        size="sm"
        onPress={props.onPress}
      />
    </View>
  );
}
