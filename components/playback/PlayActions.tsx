// The play button and action buttons of the detail page: the play button (with a history it reads "继续播放 第02集 12:34" and carries the progress)
// with a row of round action buttons below: the playback source (its current site written underneath and tapping it switches), downloads (opening the same bottom download panel as the playback page) and whatever the caller puts in (the favorite);
// only when nothing was found or something failed does a small line below give the reason.
// align: center centers them (on a phone and an upright tablet, under the still) and start puts them left (in the side column of a sideways tablet).
import { type JSX, Text, View } from "nsh";
import { ActionButton, Button, Panel } from "../../ui";
import { DownloadPanel } from "../player/DownloadPanel";
import type { PlaybackController } from "./controller";

export function PlayActions(props: {
  playback: PlaybackController;
  align: "center" | "start";
  /** The action buttons placed after "播放源" and "下载" (`ActionButton`). */
  children?: JSX.Element;
}) {
  const p = props.playback;
  const start = () => props.align === "start";
  return (
    <View class="gap-4">
      {/* 宽度随文字：至少 224 点，长的“继续播放 集名 时间”再加宽 */}
      <Button
        label={p.label()}
        icon={p.searching() ? undefined : "play"}
        busy={p.searching()}
        progress={p.progress()}
        class={`min-w-56 px-8 ${start() ? "self-start" : "self-center"}`}
        onPress={p.press}
      />
      {/* 靠左时整排左移 8 点：圆钮（48）在 64 宽的格子里居中，这样第一枚圆钮的左缘与播放按钮对齐 */}
      <View class={`flex-row gap-1 ${start() ? "-ml-2 justify-start" : "justify-center"}`}>
        <ActionButton
          icon="server"
          label={p.ready()?.source.instance.name ?? "播放源"}
          accessibilityLabel={p.sourceLabel()}
          disabled={!p.canChoose()}
          onPress={p.choose}
        />
        <ActionButton icon="download" label="下载" disabled={!p.canDownload()} onPress={p.download} />
        {props.children}
      </View>
      <If when={p.note()}>
        {(note) => (
          <Text class={`text-[13px] text-muted-foreground line-clamp-2 ${start() ? "" : "px-1 text-center"}`}>{note()}</Text>
        )}
      </If>
      <Panel open={p.downloading()} side="bottom" title="下载" onClose={p.closeDownload}>
        <If when={p.ready()}>
          {(r) => (
            <If when={r().detail.lines[p.line()]}>
              {(l) => <DownloadPanel media={p.media()} instance={r().source.instance.id} itemId={r().detail.item.id} line={l()} />}
            </If>
          )}
        </If>
      </Panel>
    </View>
  );
}
