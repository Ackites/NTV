import { effect, type JSX, resource, Scroll, signal, Text, untracked, View } from "nsh";
import type { VodDetail } from "ntv-native";
import { errorMessage } from "../lib/error";
import { type Playback, resolvePlayback } from "../lib/playback-source";
import { formatDuration } from "../lib/time";
import { nav } from "../nav";
import { bindingOf, bindingsLoaded, setBinding } from "../store/bindings";
import { historyOf, progressOf, resumeTarget, type ResumeTarget } from "../store/history";
import type { MediaSnapshot } from "../store/snapshot";
import { allSources, sourcesLoaded } from "../store/sources";
import { ActionButton, Button, Chip, SectionHeader } from "../ui";

export function PlaybackSection(props: {
  media: MediaSnapshot;
  target: { title: string; year: string | null } | null;
  children?: JSX.Element;
}) {
  const key = { ext: props.media.ext, id: props.media.id };
  /** The user tapped "播放": a search by title starts. */
  const requested = signal(false);
  const pendingPlay = signal(false);
  const started = () =>
    requested() || !!bindingOf(key) || (sourcesLoaded() && allSources().length === 0);
  let last: Extract<Playback, { state: "ready" }> | null = null;
  const playback = resource(
    () => {
      if (!sourcesLoaded() || !bindingsLoaded() || !started() || !props.target) return null;
      return { target: props.target, binding: bindingOf(key), sources: allSources() };
    },
    async ({ target, binding, sources }) => {
      if (last && binding && last.source.api === binding.api && last.vod.summary.id === binding.vodId) return last;
      const result = await resolvePlayback(target, binding, sources);
      if (result.state === "ready") {
        last = result;
        if (result.matched) {
          untracked(() => setBinding(key, { api: result.source.api, vodId: result.vod.summary.id, name: result.vod.summary.name }));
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
  const entry = () => historyOf(key);
  const resume = (): ResumeTarget | null => {
    const r = ready();
    const e = entry();
    return r && e ? resumeTarget(r.vod.lines, e) : null;
  };
  const firstLine = (vod: VodDetail) => Math.max(0, vod.lines.findIndex((l) => l.playable && l.episodes.length > 0));
  const line = () => {
    const r = ready();
    return r ? (resume()?.line ?? firstLine(r.vod)) : 0;
  };
  const episodes = () => ready()?.vod.lines[line()]?.episodes ?? [];

  const choose = () =>
    nav.push({ name: "match", ext: key.ext, id: key.id, title: props.target?.title ?? props.media.title, year: props.target?.year ?? null });
  const play = (episode: number, start: number) => {
    const r = ready();
    if (!r) return;
    nav.push({
      name: "player",
      media: props.media,
      api: r.source.api,
      vodId: r.vod.summary.id,
      lines: r.vod.lines,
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

  effect(() => {
    if (!pendingPlay() || playback.loading()) return;
    const p = playback();
    if (!p && !playback.error()) return;
    untracked(() => {
      pendingPlay.set(false);
      if (p?.state === "ready") playResume();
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
        return "添加资源站";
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
      pendingPlay.set(true);
      return;
    }
    const p = playback();
    if (playback.error() || p?.state === "error") {
      pendingPlay.set(true);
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
    const lineName = r.vod.lines[line()]?.name;
    return `更换播放源，当前：${r.source.name}${lineName ? ` · ${lineName}` : ""}`;
  };
  const canChoose = () => !searching() && playback()?.state !== "no-sources";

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
      <View class="flex-row justify-center gap-6">
        <ActionButton
          icon="server"
          label={ready()?.source.name ?? "播放源"}
          accessibilityLabel={sourceLabel()}
          disabled={!canChoose()}
          onPress={choose}
        />
        {props.children}
      </View>
      <SourceNote playback={playback()} error={playback.error()} searching={searching()} />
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
        return "没有找到片名一致的播放源";
      case "no-sources":
        return "播放需要先添加苹果 CMS 资源站";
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
