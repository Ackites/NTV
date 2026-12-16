// The play button and action controls of the detail page:
// - Desktop (`FORM === "desktop"`): compact horizontal action bar with a standard-width primary Play button
//   side-by-side with inline secondary Favorite / Source / Stremio Streams / Match actions (never a stretched
//   mobile capsule stacked over a solitary icon).
// - Phone & tablet: wide Play capsule with a row of secondary `ActionButton`s below (`center` in portrait, `start` in tablet landscape).
import { type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ActionButton, Button, FORM, GAP, isTv, LAYOUT_SPACE, Panel } from "../../ui";
import { DownloadPanel } from "../player/DownloadPanel";
import { StreamPicker } from "../stremio/StreamPicker";
import type { PlaybackController } from "./controller";

export function FavoriteButton(props: {
  favorite: boolean;
  disabled?: boolean;
  size?: "sm" | "md" | "lg";
  onPress: () => void;
}) {
  return (
    <Button
      icon={props.favorite ? "star-filled" : "star"}
      iconTone={props.favorite ? "highlight" : "foreground"}
      label={props.favorite ? t("media.unfavorite") : t("media.favorite")}
      variant="secondary"
      size={props.size ?? "lg"}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

export function PlayActions(props: {
  playback: PlaybackController;
  align: "center" | "start";
  /** Desktop only: inline secondary actions rendered beside Play on the same horizontal row (e.g. Favorite, non-catalog Match/Cover). */
  trailing?: JSX.Element;
}) {
  const p = props.playback;
  const start = () => props.align === "start";
  const tv = isTv();
  const horizontal = FORM === "desktop" || tv;

  return (
    <View class={horizontal ? GAP.compact : GAP.container}>
      <If
        when={horizontal}
        else={
          <>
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
          </>
        }
      >
        <View testID="desktop-play-actions" class={`flex-row flex-wrap items-center ${LAYOUT_SPACE.actionRow} ${tv ? "py-1" : ""}`}>
          <Button
            label={p.label()}
            icon={p.searching() ? undefined : p.addingSource() ? "plus" : "play"}
            size="lg"
            busy={p.searching()}
            progress={p.progress()}
            class="min-w-[148px]"
            onPress={p.press}
          />
          {props.trailing}
          <If when={p.showSources()}>
            <Button
              icon="server"
              label={p.ready()?.source.instance.name ?? t("playback.source")}
              accessibilityLabel={p.sourceLabel()}
              variant="secondary"
              size="lg"
              disabled={!p.canChoose()}
              onPress={p.choose}
            />
          </If>
          <If when={p.stremioAvailable()}>
            <Button
              icon="bolt"
              label={t("stremio.streams")}
              accessibilityLabel={t("stremio.streams")}
              variant="secondary"
              size="lg"
              onPress={p.openStreams}
            />
          </If>
          <If when={p.showDownload()}>
            <Button
              icon="download"
              label={t("playback.download")}
              variant="secondary"
              size="lg"
              disabled={!p.canDownload()}
              onPress={p.download}
            />
          </If>
        </View>
      </If>
      <If when={p.note()}>
        {(note) => (
          <Text class={`text-[13px] text-muted-foreground line-clamp-2 ${horizontal || start() ? "" : "px-1 text-center"}`}>{note()}</Text>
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
