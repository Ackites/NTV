// The state and actions of a media detail's playback area (drawing no UI), shared by the play button (PlayActions) and the season and episode picking (EpisodeRows)
// while the detail page places them by layout (centered under the still on a phone; the buttons in the side column and the episodes full width below on a sideways tablet).
//
// Opening a detail does not search the playback sources by title: only a tap on "播放" searches them (lib/playback-source), and a hit is remembered and played at once;
// a tap on "下载" without a source searched yet searches first too and opens the download panel on a hit. With no match or on failure the button states the next step (choose or add a source, search again)
// and a small line below gives the reason for no match and for a failure.
// A media with a remembered source (watched or picked before) loads that source as it opens, so the episodes list and "继续播放" shows; with no source at all "添加播放源" is offered at once.
// Changing the season starts over with the new one: the earlier search is cancelled and a season without a remembered source waits for another tap on play (the source binding and the resume position are per season).
import { computed, effect, resource, signal, untracked } from "nsh";
import { errorMessage } from "../../lib/error";
import { type MatchTarget, titleTarget } from "../../lib/match/target";
import { firstPlayableLine } from "../../lib/playability";
import { type Playback, resolvePlayback } from "../../lib/playback-source";
import { formatDuration } from "../../lib/time";
import { nav } from "../../nav";
import { bindingOf, bindingsLoaded, sameBinding, setBinding } from "../../store/bindings";
import { historyOf, progressOf, resumeTarget, type ResumeTarget } from "../../store/history";
import { activeInstances, instancesLoaded } from "../../store/instances";
import { type MediaKey, mediaKeyOf, type MediaSnapshot } from "../../store/snapshot";
import { t } from "../../lib/i18n";

type Ready = Extract<Playback, { state: "ready" }>;

/** The binding of the found playback source film. */
const bindingFor = (r: Ready) => ({
  instance: r.source.instance.id,
  itemId: r.detail.item.id,
  title: r.detail.item.title,
});

export type PlaybackController = ReturnType<typeof createPlaybackController>;

export function createPlaybackController(source: {
  /** This media (this season of a multi-season show, for the history; only the card's information before the detail loads). */
  media: () => MediaSnapshot;
  /** The information used to match a source (null while the detail loads and only the title after it failed). */
  target: () => MatchTarget | null;
}) {
  /** The key of this media (of this season of a multi-season show), used for the binding, the history and the downloads. */
  const key = computed<MediaKey>(
    () => {
      const m = source.media();
      return { catalog: m.catalog, id: m.id, season: m.season ?? null };
    },
    { equals: (a, b) => a.catalog === b.catalog && a.id === b.id && a.season === b.season },
  );
  /** The user tapped "播放": a search by title starts. */
  const requested = signal(false);
  /** "播放" or "下载" was tapped before a source was ready: it carries on once one is. */
  const pending = signal<"play" | "download" | null>(null);
  /** The download panel is open. */
  const downloading = signal(false);
  /** Whether to load the sources: the user asked, a source is remembered, or no source is available (a result that needs no network). */
  const started = computed(() => requested() || !!bindingOf(key()) || (instancesLoaded() && activeInstances().length === 0));
  // The last result found: writing the binding after an automatic match changes the playback below, so it is reused instead of requested again
  let last: Ready | null = null;
  // A season change discards the earlier requests and results (the search itself is cancelled when the playback's source changes)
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
      const target = source.target();
      if (!instancesLoaded() || !bindingsLoaded() || !started() || !target) return null;
      const k = key();
      return { key: k, target, binding: bindingOf(k), sources: activeInstances() };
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

  const ready = computed<Ready | null>(() => {
    const p = playback();
    return p?.state === "ready" ? p : null;
  });
  /** This media's history (kept across a source change, the line and episode being found again by name). */
  const entry = computed(() => historyOf(key()));
  const resume = computed<ResumeTarget | null>(
    () => {
      const r = ready();
      const e = entry();
      return r && e ? resumeTarget(r.detail.lines, e) : null;
    },
    { equals: (a, b) => a === b || (!!a && !!b && a.line === b.line && a.episode === b.episode && a.position === b.position) },
  );
  const line = computed(() => {
    const r = ready();
    return r ? (resume()?.line ?? Math.max(0, firstPlayableLine(r.detail.lines))) : 0;
  });
  const episodes = computed(() => ready()?.detail.lines[line()]?.episodes ?? []);

  /** Opens "选择播放源". */
  const choose = () => {
    const m = source.media();
    nav.push({
      name: "match",
      catalog: m.catalog,
      id: m.id,
      season: m.season ?? null,
      target: source.target() ?? titleTarget(m.title),
    });
  };
  /** Plays one episode (from second `start`). */
  const play = (episode: number, start: number) => {
    const r = ready();
    if (!r) return;
    nav.push({
      name: "player",
      media: source.media(),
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

  const searching = computed(() => started() && (!source.target() || playback.loading() || (!playback() && !playback.error())));

  /** The play button's text. */
  const label = computed(() => {
    const p = playback();
    if (searching()) return t("playback.finding");
    if (playback.error()) return t("playback.find_again");
    if (!p) {
      // Not searched yet: with a history it resumes at the position
      const e = entry();
      return e && e.position > 0 ? t("playback.resume_at", { time: formatDuration(e.position) }) : t("playback.play");
    }
    switch (p.state) {
      case "no-sources":
        return t("playback.add_source");
      case "choose":
        return t("playback.choose_source");
      case "error":
        return t("playback.find_again");
      case "ready": {
        const r = resume();
        if (!r) return t("playback.play");
        const eps = episodes();
        const name = eps.length > 1 ? (eps[r.episode]?.name ?? "") : "";
        const time = r.position > 0 ? formatDuration(r.position) : "";
        if (name || time) return t("playback.resume_episode", { episode: name, time }).replace(/\s+/g, " ").trim();
        return t("playback.resume");
      }
    }
  });
  /** The progress on the button, shown only when resuming partway into this episode. */
  const progress = computed(() => {
    const e = entry();
    return e && (resume()?.position ?? 0) > 0 ? progressOf(e) : 0;
  });
  /** A tap on the play button: search when nothing was searched, search again after a failure and play once found. */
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
  const sourceLabel = computed(() => {
    const r = ready();
    if (!r) return t("playback.change_source");
    const lineName = r.detail.lines[line()]?.name;
    return t("playback.change_source_current", { name: `${r.source.instance.name}${lineName ? ` · ${lineName}` : ""}` });
  });
  /** Without a source there is nothing to choose and during a search it waits for the result. */
  const canChoose = computed(() => !searching() && playback()?.state !== "no-sources");
  /** Downloads: the panel opens when a source is found, a search comes first otherwise (opening it on a hit) and a failed search is retried. It is unavailable without a same-named match or without any source (the button and the caption already guide). */
  const canDownload = computed(
    () => !searching() && (!playback() || playback()?.state === "ready" || playback()?.state === "error" || !!playback.error()),
  );
  const download = () => {
    if (ready()) return downloading.set(true);
    pending.set("download");
    if (!started()) requested.set(true);
    else playback.refetch();
  };

  /** The small line under the play button, giving the reason only for no match or a failure; without any source the button itself asks to add one and nothing extra is written. */
  const note = computed(() => {
    const p = playback();
    if (searching()) return "";
    if (playback.error()) return t("playback.find_failed", { reason: errorMessage(playback.error()) });
    if (!p) return "";
    switch (p.state) {
      case "ready":
      case "no-sources":
        return "";
      case "choose":
        return t("playback.no_match");
      case "error":
        return t("playback.find_failed", { reason: p.message });
    }
  });

  return {
    media: source.media,
    ready,
    resume,
    line,
    episodes,
    searching,
    label,
    progress,
    note,
    press,
    play,
    choose,
    canChoose,
    sourceLabel,
    canDownload,
    download,
    /** The download panel is open. */
    downloading: () => downloading(),
    closeDownload: () => downloading.set(false),
  };
}
