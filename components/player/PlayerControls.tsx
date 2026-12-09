// The player controls: over the video with a gradient scrim at the top and at the bottom.
// Top: back, the title and "playback source · episode name" with the next episode and the episodes (full screen only), casting, downloads and playback settings at the right; on the left, centered, the lock (full screen only);
// middle: back 10 seconds, play / pause (a spinner while buffering) and forward 10 seconds; bottom: the elapsed time, the progress bar, the remaining time and full screen / exit full screen at the far right.
// Before this episode's duration is loaded (or on an error) the bottom bar holds only the full screen button with a spinner in the middle (or the error message in its place). Locked, only the unlock button remains.
// The back button: here when full screen; when not, the playback page pins a permanent back button to the video's top left and this leaves its place.
// It only displays and reports actions while the playback page holds the playback state.
import { computed, type JSX, Text, View } from "nsh";
import { formatDuration } from "../../lib/time";
import { IconButton, SeekBar, Spinner, TABULAR } from "../../ui";
import { t } from "../../lib/i18n";

const BOX_NONE = { pointerEvents: "box-none" } as const;
const POINTER_NONE = { pointerEvents: "none" } as const;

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
  hasNext: boolean;
  fullscreen: boolean;
  locked: boolean;
  onToggleLock: () => void;
  onSettings: () => void;
  /** Opens the episodes panel when full screen; no episodes button without one. */
  onEpisodes?: () => void;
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
}) {
  const seekable = computed(() => props.duration > 0);
  // Quantize displayed timestamps to integer seconds so 4Hz progress ticks only reformat text once per second.
  const elapsedSec = computed(() => Math.floor(Math.max(0, props.time)));
  const remainingSec = computed(() => Math.floor(Math.max(0, props.duration - props.time)));
  const elapsedText = computed(() => formatDuration(elapsedSec()));
  const remainingText = computed(() => `-${formatDuration(remainingSec())}`);
  return (
    <If when={!props.locked} else={<LockButton locked onPress={props.onToggleLock} />}>
    <View class="absolute inset-0" style={BOX_NONE}>
      {/* The lock only in full screen: the upright video area has no room for it on the left */}
      <If when={props.fullscreen}>
        <LockButton locked={false} onPress={props.onToggleLock} />
      </If>
      {/* Top: back, the title and the actions at the right, over a gradient scrim. Fullscreen reaches under the display cutout on Android 11+, so clear the safe-area edges */}
      <View
        class="absolute inset-x-0 top-0 flex-row items-center gap-3 bg-linear-to-b from-player/80 to-transparent pb-8"
        classList={{
          "pl-[calc(env(safe-area-inset-left)+12px)] pr-[calc(env(safe-area-inset-right)+12px)] pt-[calc(env(safe-area-inset-top)+8px)]": props.fullscreen,
          "px-3 pt-2": !props.fullscreen,
        }}
        style={BOX_NONE}
      >
        <If when={(props.back ?? "button") === "button"}>
          <IconButton icon="back" label={t("common.back")} variant="video" size="sm" onPress={props.onBack} />
        </If>
        <If when={props.back === "slot"}>
          <View class="size-9" />
        </If>
        <View class="flex-1 gap-0.5" style={POINTER_NONE}>
          <Text class="text-[15px] font-semibold text-scrim-foreground line-clamp-1">{props.title}</Text>
          <Text class="text-[13px] text-scrim-foreground/70 line-clamp-1">{props.subtitle}</Text>
        </View>
        {/* Upright the episodes sit right below the video and the top bar has no room for more buttons: next episode only in full screen */}
        <If when={props.hasNext && props.fullscreen}>
          <IconButton icon="forward" label={t("player.next_episode")} variant="video" size="sm" onPress={props.onNext} />
        </If>
        <If when={props.onEpisodes}>
          {(open) => <IconButton icon="list" label={t("player.episodes")} variant="video" size="sm" onPress={open()} />}
        </If>
        {props.actions}
        <IconButton icon="gear" label={t("player.settings")} variant="video" size="sm" onPress={props.onSettings} />
      </View>

      {/* Middle: back, play / pause, forward */}
      <If when={!props.error}>
        <View class="absolute inset-0 flex-row items-center justify-center gap-10" style={BOX_NONE}>
          <If when={seekable()}>
            <IconButton icon="skip-back" label={t("player.skip_back")} variant="video" onPress={() => props.onSkip(-10)} />
          </If>
          <If
            when={!props.buffering}
            else={
              <View class="size-16 items-center justify-center">
                <Spinner size="lg" />
              </View>
            }
          >
            <IconButton
              icon={props.paused ? "play" : "pause"}
              label={props.paused ? t("playback.play") : t("player.pause")}
              variant="video"
              size="lg"
              onPress={props.onTogglePaused}
            />
          </If>
          <If when={seekable()}>
            <IconButton icon="skip-forward" label={t("player.skip_forward")} variant="video" onPress={() => props.onSkip(10)} />
          </If>
        </View>
      </If>

      {/* Bottom: the times and the progress bar (once the duration is known), the full screen button at the far right (always) */}
      <View
        class="absolute inset-x-0 bottom-0 flex-row items-center justify-end gap-3 bg-linear-to-t from-player/80 to-transparent pt-8"
        classList={{
          "pl-[calc(env(safe-area-inset-left)+16px)] pr-[calc(env(safe-area-inset-right)+8px)] pb-[calc(env(safe-area-inset-bottom)+4px)]": props.fullscreen,
          "pl-4 pr-2 pb-1": !props.fullscreen,
        }}
        style={BOX_NONE}
      >
        <If when={seekable()}>
          <Text class="min-w-11 text-[13px] text-scrim-foreground" style={TABULAR}>
            {elapsedText()}
          </Text>
          <SeekBar
            value={props.time}
            max={props.duration}
            class="flex-1"
            onSeeking={props.onSeeking}
            onSeek={props.onSeek}
          />
          <Text class="min-w-11 text-right text-[13px] text-scrim-foreground" style={TABULAR}>
            {remainingText()}
          </Text>
        </If>
        <IconButton
          icon={props.fullscreen ? "fullscreen-exit" : "fullscreen"}
          label={props.fullscreen ? t("player.exit_fullscreen") : t("player.fullscreen")}
          size="sm"
          onPress={props.onToggleFullscreen}
        />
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
