// with a row of round action buttons below: the playback source (its current site written underneath and tapping it switches), downloads (opening the same bottom download panel as the playback page) and whatever the caller puts in (the favorite);
// Opening a detail does not search the playback sources by title: only a tap on "播放" searches them (lib/playback-source), and a hit is remembered and played at once;
import { effect, type JSX, resource, Scroll, signal, Text, untracked, View } from "nsh";
import type { Season } from "ntv-native";
import { errorMessage } from "../lib/error";
import { firstPlayableLine } from "../lib/playability";
import { type MatchTarget, titleTarget } from "../lib/match/target";
import { type Playback, resolvePlayback } from "../lib/playback-source";
import { formatDuration } from "../lib/time";
import { nav } from "../nav";
import { bindingOf, bindingsLoaded, sameBinding, setBinding } from "../store/bindings";
import { historyOf, progressOf, resumeTarget, type ResumeTarget } from "../store/history";
import { type MediaKey, mediaKeyOf, type MediaSnapshot, seasonLabel } from "../store/snapshot";
import { activeInstances, instancesLoaded } from "../store/instances";
import { ActionButton, Button, Chip, Panel, SectionHeader } from "../ui";
import { DownloadPanel } from "./player/DownloadPanel";

/** The binding of the found playback source film. */
const bindingFor = (r: Extract<Playback, { state: "ready" }>) => ({
  instance: r.source.instance.id,
  itemId: r.detail.item.id,
  title: r.detail.item.title,
});

export function PlaybackSection(props: {
  media: MediaSnapshot;
  /** The information used to match a source (null while the detail loads and only the title after it failed). */
  target: MatchTarget | null;
  seasons: readonly Season[];
  onSeason: (season: number) => void;
  children?: JSX.Element;
}) {
  /** The key of this media (of this season of a multi-season show), used for the binding, the history and the downloads. */
  const key = (): MediaKey => ({ catalog: props.media.catalog, id: props.media.id, season: props.media.season ?? null });
  /** The user tapped "播放": a search by title starts. */
  const requested = signal(false);
  /** "播放" or "下载" was tapped before a source was ready: it carries on once one is. */
  const pending = signal<"play" | "download" | null>(null);
  /** The download panel is open. */
  const downloading = signal(false);
  /** Whether to load the sources: the user asked, a source is remembered, or no source is available (a result that needs no network). */
  const started = () =>
    requested() || !!bindingOf(key()) || (instancesLoaded() && activeInstances().length === 0);
  let last: Extract<Playback, { state: "ready" }> | null = null;
  let shown = mediaKeyOf(untracked(key));
  effect(() => {
    const k = mediaKeyOf(key());
    if (k === shown) return;
    shown = k;
    last = null;
    untracked(() => {
      requested.set(false);
      pending.set(null);
      downloading.set(false);
    });
  });
  const playback = resource(
    () => {
      if (!instancesLoaded() || !bindingsLoaded() || !started() || !props.target) return null;
      const k = key();
      return { key: k, target: props.target, binding: bindingOf(k), sources: activeInstances() };
    },
    async ({ key: k, target, binding, sources }, { signal }) => {
      if (last && binding && sameBinding(bindingFor(last), binding)) return last;
      const result = await resolvePlayback(target, binding, sources, signal);
      if (result.state === "ready") {
        last = result;
        if (result.matched) {
          untracked(() => setBinding(k, bindingFor(result)));
        }
      }
      return result;
    },
  );

  const ready = () => {
    const p = playback();
    return p?.state === "ready" ? p : null;
  };
  /** This media's history (kept across a source change, the line and episode being found again by name). */
  const entry = () => historyOf(key());
  const resume = (): ResumeTarget | null => {
    const r = ready();
    const e = entry();
    return r && e ? resumeTarget(r.detail.lines, e) : null;
  };
  const line = () => {
    const r = ready();
    return r ? (resume()?.line ?? Math.max(0, firstPlayableLine(r.detail.lines))) : 0;
  };
  const episodes = () => ready()?.detail.lines[line()]?.episodes ?? [];

  const choose = () =>
    nav.push({
      name: "match",
      catalog: props.media.catalog,
      id: props.media.id,
      season: props.media.season ?? null,
      target: props.target ?? titleTarget(props.media.title),
    });
  const play = (episode: number, start: number) => {
    const r = ready();
    if (!r) return;
    nav.push({
      name: "player",
      media: props.media,
      instance: r.source.instance.id,
      itemId: r.detail.item.id,
      lines: r.detail.lines,
      line: line(),
      episode,
      start,
    });
  };
  /** Plays from the resume position (the start of the first episode without a history). */
  const playResume = () => {
    const r = resume();
    play(r?.episode ?? 0, r?.position ?? 0);
  };

  // The search ends after a tap on "播放" or "下载": a hit plays on or opens the download panel while a miss or a failure goes to the button and the caption, waiting for the user's next step
  effect(() => {
    const action = pending();
    if (!action || playback.loading()) return;
    const p = playback();
    if (!p && !playback.error()) return;
    untracked(() => {
      pending.set(null);
      if (p?.state !== "ready") return;
      if (action === "play") playResume();
      else downloading.set(true);
    });
  });

  const searching = () => started() && (!props.target || playback.loading() || (!playback() && !playback.error()));
  const label = () => {
    const p = playback();
    if (searching()) return "正在查找播放源";
    if (playback.error()) return "重新查找播放源";
    if (!p) {
      // Not searched yet: with a history it reads "继续播放 12:34"
      const e = entry();
      return e && e.position > 0 ? `继续播放 ${formatDuration(e.position)}` : "播放";
    }
    switch (p.state) {
      case "no-sources":
        return "添加播放源";
      case "choose":
        return "选择播放源";
      case "error":
        return "重新查找播放源";
      case "ready": {
        const r = resume();
        if (!r) return "播放";
        const name = episodes().length > 1 ? (episodes()[r.episode]?.name ?? "") : "";
        return ["继续播放", name, r.position > 0 ? formatDuration(r.position) : ""].filter(Boolean).join(" ");
      }
    }
  };
  /** The progress on the button, shown only when resuming partway into this episode. */
  const progress = () => {
    const e = entry();
    return e && (resume()?.position ?? 0) > 0 ? progressOf(e) : 0;
  };
  const press = () => {
    if (!started()) {
      requested.set(true);
      pending.set("play");
      return;
    }
    const p = playback();
    if (playback.error() || p?.state === "error") {
      pending.set("play");
      return playback.refetch();
    }
    if (p?.state === "no-sources") return nav.push({ name: "source-add" });
    if (p?.state === "choose") return choose();
    playResume();
  };

  /** The playback source button's screen reader text, reading out the current site and line when found. */
  const sourceLabel = () => {
    const r = ready();
    if (!r) return "更换播放源";
    const lineName = r.detail.lines[line()]?.name;
    return `更换播放源，当前：${r.source.instance.name}${lineName ? ` · ${lineName}` : ""}`;
  };
  /** Without a source there is nothing to choose and during a search it waits for the result. */
  const canChoose = () => !searching() && playback()?.state !== "no-sources";
  /** Downloads: the panel opens when a source is found, a search comes first otherwise (opening it on a hit) and a failed search is retried. It is unavailable without a same-named match or without any source (the button and the caption already guide). */
  const canDownload = () => !searching() && (!playback() || playback()?.state === "ready" || playback()?.state === "error" || !!playback.error());
  const download = () => {
    if (ready()) return downloading.set(true);
    pending.set("download");
    if (!started()) requested.set(true);
    else playback.refetch();
  };

  return (
    <View class="gap-4">
      {/* 宽度随文字：至少 224 点，长的“继续播放 集名 时间”再加宽 */}
      <Button
        label={label()}
        icon={searching() ? undefined : "play"}
        busy={searching()}
        progress={progress()}
        class="min-w-56 self-center px-8"
        onPress={press}
      />
      <View class="flex-row justify-center gap-1">
        <ActionButton
          icon="server"
          label={ready()?.source.instance.name ?? "播放源"}
          accessibilityLabel={sourceLabel()}
          disabled={!canChoose()}
          onPress={choose}
        />
        <ActionButton icon="download" label="下载" disabled={!canDownload()} onPress={download} />
        {props.children}
      </View>
      <SourceNote playback={playback()} error={playback.error()} searching={searching()} />
      <If when={props.seasons.length > 0}>
        <View class="-mx-4 gap-3 pt-3">
          <SectionHeader title="季" />
          <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4">
            <Each of={props.seasons} key={(s) => s.number}>
              {(season) => (
                <Chip
                  label={seasonLabel(season())}
                  selected={props.media.season === season().number}
                  class="max-w-56"
                  onPress={() => props.onSeason(season().number)}
                />
              )}
            </Each>
          </Scroll>
        </View>
      </If>
      <If when={episodes().length > 1}>
        <View class="-mx-4 gap-3 pt-3">
          <SectionHeader title={`选集（${episodes().length}）`} />
          <Scroll horizontal scrollbar={false} contentClass="flex-row gap-2 px-4">
            <Each of={episodes()} key={(e, i) => `${i}-${e.name}`}>
              {(episode, i) => (
                <Chip label={episode().name} selected={resume()?.episode === i()} class="max-w-56" onPress={() => play(i(), 0)} />
              )}
            </Each>
          </Scroll>
        </View>
      </If>
      <Panel open={downloading()} side="bottom" title="下载" onClose={() => downloading.set(false)}>
        <If when={ready()}>
          {(r) => (
            <If when={r().detail.lines[line()]}>
              {(l) => <DownloadPanel media={props.media} instance={r().source.instance.id} itemId={r().detail.item.id} line={l()} />}
            </If>
          )}
        </If>
      </Panel>
    </View>
  );
}

function SourceNote(props: { playback: Playback | undefined; error: unknown; searching: boolean }) {
  const text = () => {
    const p = props.playback;
    if (props.searching) return "";
    if (props.error) return `查找失败：${errorMessage(props.error)}`;
    if (!p) return "";
    switch (p.state) {
      case "ready":
        return "";
      case "choose":
        return "没有找到匹配的播放源";
      case "no-sources":
        return "播放需要先添加播放源（如苹果 CMS 资源站）";
      case "error":
        return `查找失败：${p.message}`;
    }
  };
  return (
    <If when={text()}>
      {(t) => <Text class="px-1 text-[13px] text-muted-foreground text-center line-clamp-2">{t()}</Text>}
    </If>
  );
}
