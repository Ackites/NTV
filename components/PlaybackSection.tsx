import { resource, Scroll, Text, untracked, View } from "nsh";
import type { VodDetail } from "ntv-native";
import { errorMessage } from "../lib/error";
import { type Playback, resolvePlayback } from "../lib/playback-source";
import { formatDuration } from "../lib/time";
import { nav } from "../nav";
import { bindingOf, bindingsLoaded, setBinding } from "../store/bindings";
import { historyOf, resumeTarget, type ResumeTarget } from "../store/history";
import type { MediaRef } from "../store/library";
import { allSources, sourcesLoaded } from "../store/sources";
import { Button, Chip, Pressable, SectionHeader, Spinner } from "../ui";

export function PlaybackSection(props: {
  media: MediaRef;
  target: { title: string; year: string | null } | null;
  poster: string | null;
}) {
  const key = { ext: props.media.ext, id: props.media.id };
  let last: Extract<Playback, { state: "ready" }> | null = null;
  const playback = resource(
    () => {
      if (!props.target || !sourcesLoaded() || !bindingsLoaded()) return null;
      const binding = bindingOf(key);
      return { target: props.target, binding, sources: allSources() };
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
  const resume = (): ResumeTarget | null => {
    const r = ready();
    const entry = r ? historyOf(r.source.api, r.vod.summary.id) : null;
    return r && entry ? resumeTarget(r.vod.lines, entry) : null;
  };
  const firstLine = (vod: VodDetail) => Math.max(0, vod.lines.findIndex((l) => l.playable && l.episodes.length > 0));
  const line = () => {
    const r = ready();
    return r ? (resume()?.line ?? firstLine(r.vod)) : 0;
  };
  const episodes = () => ready()?.vod.lines[line()]?.episodes ?? [];

  const choose = () =>
    nav.push({ name: "match", ext: props.media.ext, id: props.media.id, title: props.target?.title ?? props.media.title, year: props.target?.year ?? null });
  const play = (episode: number, start: number) => {
    const r = ready();
    if (!r) return;
    nav.push({
      name: "player",
      api: r.source.api,
      id: r.vod.summary.id,
      title: props.target?.title ?? props.media.title,
      pic: props.poster,
      lines: r.vod.lines,
      line: line(),
      episode,
      start,
    });
  };

  const searching = () => !props.target || playback.loading() || (!playback() && !playback.error());
  const label = () => {
    const p = playback();
    if (searching()) return "正在查找播放源";
    if (playback.error()) return "重新查找播放源";
    if (!p) return "播放";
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
        const name = episodes()[r.episode]?.name ?? "";
        const many = episodes().length > 1;
        return [`继续播放`, many ? name : "", r.position > 0 ? formatDuration(r.position) : ""].filter(Boolean).join(" ");
      }
    }
  };
  const progress = () => {
    const r = ready();
    const entry = r ? historyOf(r.source.api, r.vod.summary.id) : null;
    return resume() && entry && entry.duration > 0 && resume()!.position > 0 ? entry.position / entry.duration : 0;
  };
  const press = () => {
    const p = playback();
    if (playback.error() || p?.state === "error") return playback.refetch();
    if (p?.state === "no-sources") return nav.push({ name: "source-add" });
    if (p?.state === "choose") return choose();
    const r = resume();
    play(r?.episode ?? 0, r?.position ?? 0);
  };

  return (
    <View class="gap-3">
      <Button
        label={label()}
        icon={searching() ? undefined : "play"}
        size="lg"
        busy={searching()}
        progress={progress()}
        class="self-stretch"
        onPress={press}
      />
      <SourceLine playback={playback()} error={playback.error()} searching={searching()} lineName={ready()?.vod.lines[line()]?.name} onChoose={choose} />
      <If when={episodes().length > 1}>
        <View class="-mx-4 gap-3 pt-4">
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

function SourceLine(props: {
  playback: Playback | undefined;
  error: unknown;
  searching: boolean;
  lineName?: string;
  onChoose: () => void;
}) {
  const text = () => {
    const p = props.playback;
    if (props.searching) return "正在各资源站查找同名影片…";
    if (props.error) return `查找失败：${errorMessage(props.error)}`;
    if (!p) return "";
    switch (p.state) {
      case "ready":
        return `播放源：${p.source.name}${props.lineName ? ` · ${props.lineName}` : ""}`;
      case "choose":
        return "没有找到片名一致的播放源";
      case "no-sources":
        return "播放需要先添加苹果 CMS 资源站";
      case "error":
        return `查找失败：${p.message}`;
    }
  };
  const canChoose = () => props.playback?.state === "ready" || props.playback?.state === "choose";
  return (
    <View class="min-h-6 flex-row items-center gap-2 px-1">
      <If when={props.searching}>
        <Spinner size="sm" tone="muted" />
      </If>
      <Text class="flex-1 text-[13px] text-muted-foreground line-clamp-2">{text()}</Text>
      <If when={canChoose()}>
        <Pressable onPress={props.onChoose} accessibilityLabel="更换播放源">
          <Text class="text-[15px] text-highlight">{props.playback?.state === "ready" ? "更换" : "手动选择"}</Text>
        </Pressable>
      </If>
    </View>
  );
}
