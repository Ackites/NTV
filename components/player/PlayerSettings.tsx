import { type JSX, Text, View } from "nsh";
import { formatDuration } from "../../lib/time";
import { RATES, RESIZE_MODES, type Skip } from "../../store/player-prefs";
import { Button, Chip, SectionHeader } from "../../ui";
import type { ResizeMode, Track } from "../VideoPlayer";

export function PlayerSettings(props: {
  rate: number;
  onRate: (rate: number) => void;
  resizeMode: ResizeMode;
  onResizeMode: (mode: ResizeMode) => void;
  skip: Skip;
  /** The current position and this episode's duration (seconds), for "设为当前". */
  time: number;
  duration: number;
  onSkip: (next: Partial<Skip>) => void;
  audio: Track[];
  text: Track[];
  textOff: boolean;
  onTrack: (type: "audio" | "text", id: string) => void;
}) {
  return (
    <>
      <Row title="倍速">
        <Each of={[...RATES]}>
          {(rate) => <Chip label={`${rate()}×`} selected={props.rate === rate()} onPress={() => props.onRate(rate())} />}
        </Each>
      </Row>
      <Row title="画面">
        <Each of={RESIZE_MODES}>
          {(r) => <Chip label={r().label} selected={props.resizeMode === r().mode} onPress={() => props.onResizeMode(r().mode)} />}
        </Each>
      </Row>
      <SkipRow
        title="跳过片头"
        value={props.skip.intro}
        disabled={props.duration <= 0}
        onSet={() => props.onSkip({ intro: Math.round(props.time) })}
        onClear={() => props.onSkip({ intro: 0 })}
      />
      <SkipRow
        title="跳过片尾"
        value={props.skip.outro}
        disabled={props.duration <= 0}
        onSet={() => props.onSkip({ outro: Math.round(Math.max(0, props.duration - props.time)) })}
        onClear={() => props.onSkip({ outro: 0 })}
      />
      <If when={props.audio.length > 1}>
        <Row title="音轨">
          <Each of={props.audio} key={(t) => t.id}>
            {(t) => <Chip label={t().label} selected={t().selected} onPress={() => props.onTrack("audio", t().id)} />}
          </Each>
        </Row>
      </If>
      <If when={props.text.length > 0}>
        <Row title="字幕">
          <Chip label="关闭" selected={props.textOff} onPress={() => props.onTrack("text", "")} />
          <Each of={props.text} key={(t) => t.id}>
            {(t) => <Chip label={t().label} selected={t().selected} onPress={() => props.onTrack("text", t().id)} />}
          </Each>
        </Row>
      </If>
    </>
  );
}

function Row(props: { title: string; children: JSX.Element }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <View class="flex-row flex-wrap gap-2 px-4">{props.children}</View>
    </View>
  );
}

/** The intro and the end credits: the set duration shows (unless it is off), "设为当前" takes the current position (the remaining duration for the credits) and "清除" turns it off. */
function SkipRow(props: { title: string; value: number; disabled: boolean; onSet: () => void; onClear: () => void }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} />
      <View class="flex-row items-center gap-2 px-4">
        <Text class="min-w-16 text-[17px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {props.value > 0 ? formatDuration(props.value) : "关"}
        </Text>
        <Button
          label="设为当前"
          accessibilityLabel={`${props.title}设为当前位置`}
          size="sm"
          variant="secondary"
          disabled={props.disabled}
          onPress={props.onSet}
        />
        <If when={props.value > 0}>
          <Button label="清除" accessibilityLabel={`清除${props.title}`} size="sm" variant="ghost" onPress={props.onClear} />
        </If>
      </View>
    </View>
  );
}
