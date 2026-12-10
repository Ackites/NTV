// The playback page's casting control: starting and ending a cast, casting the new episode on an episode change,
// passing external text subtitles & capability-gated speed, enforcing skip intro/outro during casting, handing the
// TV's progress back to the playback page, and telling it to move on when the TV finishes an episode.
// Casting happens in one place only: the current episode (by its file identity, the key) is cast when it differs from
// the one last cast (starting a cast, changing episodes by hand, and the automatic next episode all come through here).
// It compares keys rather than URLs: a signed direct link renewed has a new URL but is the same episode, so it is not
// cast again (the proxy uses the transfer engine, which picks up the renewed URL by itself).
import { cleanup, effect, signal, untracked } from "nsh";
import type { CastState, MediaSubtitle, PlayMedia } from "ntv-player";
import { t, uiLanguage } from "../../lib/i18n";
import { castSpeed, castStatus, castSubtitle, startCast, stopCast, watchCast } from "../../store/cast";
import type { Skip } from "../../store/player-prefs";
import type { Track } from "../VideoPlayer";

/** The TV stopping this close to the end counts as finishing the episode. */
const END_MARGIN = 20;

const BITMAP_FORMATS = new Set(["sup", "sub", "idx"]);

const LANG_NAMES: Record<string, readonly [en: string, zh: string]> = {
  "zh-hans": ["Chinese (Simplified)", "简体中文"],
  "zh-cn": ["Chinese (Simplified)", "简体中文"],
  "zh-sg": ["Chinese (Simplified)", "简体中文"],
  chs: ["Chinese (Simplified)", "简体中文"],
  zhs: ["Chinese (Simplified)", "简体中文"],
  "zh-hant": ["Chinese (Traditional)", "繁体中文"],
  "zh-tw": ["Chinese (Traditional)", "繁体中文"],
  "zh-hk": ["Chinese (Traditional)", "繁体中文"],
  "zh-mo": ["Chinese (Traditional)", "繁体中文"],
  cht: ["Chinese (Traditional)", "繁体中文"],
  zht: ["Chinese (Traditional)", "繁体中文"],
  zh: ["Chinese", "中文"],
  chi: ["Chinese", "中文"],
  zho: ["Chinese", "中文"],
  yue: ["Cantonese", "粤语"],
  en: ["English", "英语"],
  eng: ["English", "英语"],
  ja: ["Japanese", "日语"],
  jpn: ["Japanese", "日语"],
  ko: ["Korean", "韩语"],
  kor: ["Korean", "韩语"],
  fr: ["French", "法语"],
  fre: ["French", "法语"],
  fra: ["French", "法语"],
  de: ["German", "德语"],
  ger: ["German", "德语"],
  deu: ["German", "德语"],
  es: ["Spanish", "西班牙语"],
  spa: ["Spanish", "西班牙语"],
  ru: ["Russian", "俄语"],
  rus: ["Russian", "俄语"],
};

/** Whether `sub` is a text external subtitle that DLNA TVs can display as proxied UTF-8 `.srt`. */
export function isCastableSubtitle(sub: MediaSubtitle): boolean {
  return sub.url.trim().length > 0 && !BITMAP_FORMATS.has(sub.format);
}

/** Merges base episode subtitles with runtime-discovered (Stremio) subtitles, deduplicated by URL. */
export function mergeExternalSubtitles(
  base: readonly MediaSubtitle[],
  runtime: readonly MediaSubtitle[],
): MediaSubtitle[] {
  if (runtime.length === 0) return base as MediaSubtitle[];
  const seen = new Set<string>();
  const merged: MediaSubtitle[] = [];
  for (const sub of base) {
    const key = sub.url.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(sub);
  }
  for (const sub of runtime) {
    const key = sub.url.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(sub);
  }
  return merged;
}

/** Returns the first castable text subtitle index, or `-1` when none exist. */
export function firstCastableSubtitleIndex(subtitles: readonly MediaSubtitle[]): number {
  return subtitles.findIndex(isCastableSubtitle);
}

/**
 * Picks the initial cast subtitle index:
 * 1. `-1` if the user explicitly turned subtitles off;
 * 2. the currently selected local external subtitle (`ext:<i>`) when castable;
 * 3. otherwise the first castable text subtitle (`0` when available), or `-1` if none exist.
 */
export function defaultCastSubtitleIndex(
  subtitles: readonly MediaSubtitle[],
  localTracks: readonly Track[],
  userDisabled: boolean,
): number {
  if (userDisabled) return -1;
  const selectedExt = localTracks.find((tr) => tr.selected && tr.id.startsWith("ext:"));
  if (selectedExt) {
    const idx = Number(selectedExt.id.slice(4));
    if (Number.isInteger(idx) && idx >= 0 && idx < subtitles.length && isCastableSubtitle(subtitles[idx])) {
      return idx;
    }
  }
  return firstCastableSubtitleIndex(subtitles);
}

/** Builds a localized label for an external cast subtitle track (reusing local `ext:<i>` labels when present). */
export function castSubtitleLabel(
  sub: MediaSubtitle,
  index: number,
  ordinal: number,
  localTracks: readonly Track[],
): string {
  const local = localTracks.find((tr) => tr.id === `ext:${index}`);
  if (local?.label) return local.label;
  const name = sub.name?.trim();
  if (name) return name;
  const rawLang = sub.language?.trim();
  if (rawLang) {
    const normalized = rawLang.toLowerCase().replace(/_/g, "-");
    const pair = LANG_NAMES[normalized] ?? LANG_NAMES[normalized.split("-")[0]];
    if (pair) return uiLanguage() === "zh" ? pair[1] : pair[0];
    if (normalized !== "und" && normalized !== "unknown") return rawLang;
  }
  return t("codec.subtitle_track", { number: ordinal });
}

export interface CastMedia {
  media: PlayMedia;
  title: string;
  /** This episode is downloaded locally. */
  local: boolean;
  /** Live broadcast: disables intro/outro automation during casting. */
  live?: boolean;
}

export function castControl(deps: {
  /** The current episode (null before its playback URL is resolved). */
  current: () => CastMedia | null;
  /** The local playback position: a cast starts playing from here. */
  time: () => number;
  /** Current media intro/outro skip configuration. */
  skip?: () => Skip;
  /** Whether a subsequent episode exists for outro auto-advance. */
  hasNext?: () => boolean;
  /** Computes initial external subtitle index (`-1` for off) when starting/changing episode. */
  initialSubtitle?: (subtitles: readonly MediaSubtitle[]) => number;
  /** The TV's progress. */
  onProgress: (position: number, duration: number) => void;
  /** The episode finished on the TV (or reached skip-outro threshold). */
  onEnded: () => void;
  /** The user ended the cast: playback carries on from `position` on the phone. */
  onEnd: (position: number) => void;
}) {
  const castingTo = signal<string | null>(null);
  /** Exact subtitle list registered with the active native cast session (keeps UI indices 1:1 with CastProxy). */
  const activeSubtitles = signal<MediaSubtitle[]>([]);
  /** The episode last cast (its file identity). */
  let castKey: string | null = null;
  /** Whether the currently cast episode is a live stream. */
  let castLive = false;
  /** Where the next cast starts: the local position when starting a cast and 0 after an episode change. */
  let nextStart = 0;
  /** Whether the current cast episode has already auto-advanced for skip-outro. */
  let outroDone = false;
  /** Desired playback speed persisted across episode switches within the same cast session. */
  let desiredSpeed = 1;
  /** Tracks explicit user preference to keep external subtitles off while casting. */
  let subtitleOff = false;
  /** The TV's last reported state and position (to tell whether the episode finished). */
  const fresh = (): { state: CastState; position: number; duration: number } => ({ state: "idle", position: 0, duration: 0 });
  let last = fresh();

  const cast = (device: string, media: CastMedia, start: number) => {
    const snapshotSubs = [...media.media.subtitles];
    castKey = media.media.key;
    castLive = media.live === true;
    outroDone = false;
    last = fresh();
    activeSubtitles.set(snapshotSubs);
    const intro = castLive ? 0 : (deps.skip?.().intro ?? 0);
    const effectiveStart = intro > 0 && start < intro ? intro : start;
    const subtitle = subtitleOff
      ? -1
      : deps.initialSubtitle
        ? deps.initialSubtitle(snapshotSubs)
        : firstCastableSubtitleIndex(snapshotSubs);
    void startCast({
      device,
      media: { ...media.media, subtitles: snapshotSubs },
      title: media.title,
      start: effectiveStart,
      local: media.local,
      subtitle,
      speed: desiredSpeed,
    });
  };

  // Poll cast status only while actively casting (zero overhead during local playback).
  effect(() => {
    if (!castingTo()) return;
    return watchCast();
  });
  // Leaving the playback page ends the cast: nothing else can control it
  cleanup(() => {
    if (untracked(castingTo)) stopCast();
  });

  // A cast starting or an episode changing (a new URL): it is cast. Short-circuit before reading `deps.current()` when idle.
  effect(() => {
    const device = castingTo();
    if (!device) return;
    const media = deps.current();
    if (!media || media.media.key === castKey) return;
    untracked(() => cast(device, media, nextStart));
    nextStart = 0;
  });

  // The TV's progress goes back to the playback page, skip-outro triggers advance, and a stop near the end counts as finishing.
  effect(() => {
    if (!castingTo()) return;
    const s = castStatus();
    untracked(() => {
      if ((s.state === "playing" || s.state === "paused") && s.duration > 0) deps.onProgress(s.position, s.duration);
      const outro = castLive ? 0 : (deps.skip?.().outro ?? 0);
      const canAdvance = deps.hasNext ? deps.hasNext() : true;
      if (!outroDone && s.state === "playing" && outro > 0 && s.duration > 0 && s.duration - s.position <= outro && canAdvance) {
        outroDone = true;
        last = { state: s.state, position: s.position, duration: s.duration };
        deps.onEnded();
        return;
      }
      const ended = s.state === "stopped" && last.state === "playing" && last.duration > 0 && last.position >= last.duration - END_MARGIN;
      last = { state: s.state, position: s.position, duration: s.duration || last.duration };
      if (ended && !outroDone) deps.onEnded();
    });
  });

  return {
    castingTo: () => castingTo(),
    /** Snapshot of external subtitles registered with the active cast session (1:1 index alignment with native CastProxy). */
    subtitles: () => activeSubtitles(),
    /** Casts to `device`, carrying on from the local position. */
    begin(device: string) {
      nextStart = untracked(deps.time);
      desiredSpeed = 1;
      castingTo.set(device);
    },
    end() {
      const position = untracked(castStatus).position || untracked(deps.time);
      stopCast();
      castingTo.set(null);
      activeSubtitles.set([]);
      castKey = null;
      castLive = false;
      desiredSpeed = 1;
      subtitleOff = false;
      deps.onEnd(position);
    },
    /** Switches active external subtitle on the TV (`-1` turns external subtitles off). */
    setSubtitle(index: number) {
      subtitleOff = index < 0;
      castSubtitle(index);
    },
    /** Sets playback speed multiplier on the TV (capability-gated by renderer). */
    setSpeed(rate: number) {
      desiredSpeed = rate;
      castSpeed(rate);
    },
    /** Syncs explicit local subtitle off/on preference before casting starts. */
    setSubtitleOff(off: boolean) {
      subtitleOff = off;
    },
  };
}
