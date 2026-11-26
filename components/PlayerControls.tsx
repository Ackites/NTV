// The player controls: over the video with a gradient scrim at the top and at the bottom.
// It only displays and reports actions while the playback page holds the playback state.
import { Text, View } from "nsh";
import { formatDuration } from "../lib/time";
import { IconButton, SeekBar, Spinner } from "../ui";

export function PlayerControls(props: {
  title: string;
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
  onBack: () => void;
  onTogglePaused: () => void;
  /** A relative seek (seconds, negative meaning back). */
  onSkip: (seconds: number) => void;
  onNext: () => void;
  onToggleFullscreen: () => void;
  onSeeking: (seconds: number) => void;
  onSeek: (seconds: number) => void;
}) {
  const seekable = () => props.duration > 0;
  return (
    <View class="absolute inset-0" style={{ pointerEvents: "box-none" }}>
      {/* 上：渐变遮罩上的返回、标题与右侧操作 */}
      <View
        class="absolute inset-x-0 top-0 flex-row items-center gap-3 bg-linear-to-b from-player/80 to-transparent px-3 pt-2 pb-8"
        style={{ pointerEvents: "box-none" }}
      >
        <IconButton icon="back" label="返回" variant="glass" size="sm" onPress={props.onBack} />
        <View class="flex-1 gap-0.5" style={{ pointerEvents: "none" }}>
          <Text class="text-[15px] font-semibold text-scrim-foreground line-clamp-1">{props.title}</Text>
          <Text class="text-[13px] text-scrim-foreground/70 line-clamp-1">{props.subtitle}</Text>
        </View>
        <If when={props.hasNext}>
          <IconButton icon="forward" label="下一集" variant="glass" size="sm" onPress={props.onNext} />
        </If>
        <IconButton
          icon={props.fullscreen ? "fullscreen-exit" : "fullscreen"}
          label={props.fullscreen ? "退出全屏" : "全屏"}
          variant="glass"
          size="sm"
          onPress={props.onToggleFullscreen}
        />
      </View>

      {/* 中：后退、播放/暂停、前进 */}
      <If when={!props.error}>
        <View class="absolute inset-0 flex-row items-center justify-center gap-10" style={{ pointerEvents: "box-none" }}>
          <If when={seekable()}>
            <IconButton icon="skip-back" label="后退 10 秒" variant="glass" onPress={() => props.onSkip(-10)} />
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
              label={props.paused ? "播放" : "暂停"}
              variant="glass"
              size="lg"
              onPress={props.onTogglePaused}
            />
          </If>
          <If when={seekable()}>
            <IconButton icon="skip-forward" label="前进 10 秒" variant="glass" onPress={() => props.onSkip(10)} />
          </If>
        </View>
      </If>

      {/* 下：时间与进度条 */}
      <If when={seekable()}>
        <View
          class="absolute inset-x-0 bottom-0 flex-row items-center gap-3 bg-linear-to-t from-player/80 to-transparent px-4 pt-8 pb-1"
          style={{ pointerEvents: "box-none" }}
        >
          <Text class="min-w-11 text-[13px] text-scrim-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {formatDuration(props.time)}
          </Text>
          <SeekBar
            value={props.time}
            max={props.duration}
            class="flex-1"
            onSeeking={props.onSeeking}
            onSeek={props.onSeek}
          />
          <Text class="min-w-11 text-right text-[13px] text-scrim-foreground" style={{ fontVariant: ["tabular-nums"] }}>
            {`-${formatDuration(Math.max(0, props.duration - props.time))}`}
          </Text>
        </View>
      </If>
    </View>
  );
}
