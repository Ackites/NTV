// The play button and action buttons of the detail page: the play button (with a history it reads "继续播放 第02集 12:34" and carries the progress)
// with a row of secondary actions below: playback source, Stremio streams (when Stremio stream addons or inline streams are available),
// and downloads (opening the same bottom download panel as the playback page);
// only when nothing was found or something failed does a small line below give the reason.
// align: center centers them (on a phone and an upright tablet, under the still) and start puts them left (in the side column of a sideways tablet).
import { Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ActionButton, Button, Panel } from "../../ui";
import { DownloadPanel } from "../player/DownloadPanel";
import { StreamPicker } from "../stremio/StreamPicker";
import type { PlaybackController } from "./controller";

export function PlayActions(props: {
  playback: PlaybackController;
  align: "center" | "start";
}) {
  const p = props.playback;
  const start = () => props.align === "start";
  return (
    <View class="gap-4">
      {/* A stable play target regardless of episode title or loading state. */}
      <Button
        label={p.label()}
        icon={p.searching() ? undefined : p.addingSource() ? "plus" : "play"}
        size="lg"
        busy={p.searching()}
        progress={p.progress()}
        class={`w-full max-w-sm ${start() ? "self-start" : "self-center"}`}
        onPress={p.press}
      />
      <If when={p.showSources() || p.stremioAvailable() || p.showDownload()}>
        <View class={`w-full max-w-sm flex-row gap-1 ${start() ? "self-start justify-start" : "self-center justify-center"}`}>
          <If when={p.showSources()}>
            <ActionButton
              icon="server"
              label={p.ready()?.source.instance.name ?? t("playback.source")}
              accessibilityLabel={p.sourceLabel()}
              disabled={!p.canChoose()}
              onPress={p.choose}
            />
          </If>
          <If when={p.stremioAvailable()}>
            <ActionButton
              icon="bolt"
              label={t("stremio.streams")}
              accessibilityLabel={t("stremio.streams")}
              onPress={p.openStreams}
            />
          </If>
          <If when={p.showDownload()}>
            <ActionButton icon="download" label={t("playback.download")} disabled={!p.canDownload()} onPress={p.download} />
          </If>
        </View>
      </If>
      <If when={p.note()}>
        {(note) => (
          <Text class={`text-[13px] text-muted-foreground line-clamp-2 ${start() ? "" : "px-1 text-center"}`}>{note()}</Text>
        )}
      </If>
      <Panel open={p.downloading()} side="bottom" title={t("playback.download")} onClose={p.closeDownload}>
        <If when={p.ready()}>
          {(r) => (
            <If when={r().detail.lines[p.line()]}>
              {(l) => <DownloadPanel media={p.media()} instance={r().source.instance.id} itemId={r().detail.item.id} line={l()} />}
            </If>
          )}
        </If>
      </Panel>
      <Panel open={p.stremioOpen()} side="bottom" title={p.stremioPanelTitle()} onClose={p.closeStreams}>
        <StreamPicker
          groups={p.stremioGroups()}
          loading={p.stremioLoading()}
          error={p.stremioError()}
          launchingStreamKey={p.stremioLaunchingKey()}
          live={p.stremioLive()}
          onSelect={(stream, group) => void p.selectStremioStream(stream, group)}
          onRetry={(addonId) => void p.retryStreams(addonId)}
        />
      </Panel>
    </View>
  );
}
