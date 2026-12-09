// The playback page's casting control: starting and ending a cast, casting the new episode on an episode change, handing the TV's progress back to the playback page and telling it to move on when the TV finishes an episode.
// Casting happens in one place only: the current episode (by its file identity, the key) is cast when it differs from the one last cast (starting a cast, changing episodes by hand and the automatic next episode all come through here).
// It compares keys rather than URLs: a signed direct link renewed has a new URL but is the same episode, so it is not cast again (the proxy uses the transfer engine, which picks up the renewed URL by itself).
import { cleanup, effect, signal, untracked } from "nsh";
import type { CastState, PlayMedia } from "ntv-player";
import { castStatus, startCast, stopCast, watchCast } from "../../store/cast";

/** The TV stopping this close to the end counts as finishing the episode. */
const END_MARGIN = 20;

export interface CastMedia {
  media: PlayMedia;
  title: string;
  /** This episode is downloaded locally. */
  local: boolean;
}

export function castControl(deps: {
  /** The current episode (null before its playback URL is resolved). */
  current: () => CastMedia | null;
  /** The local playback position: a cast starts playing from here. */
  time: () => number;
  /** The TV's progress. */
  onProgress: (position: number, duration: number) => void;
  /** The episode finished on the TV. */
  onEnded: () => void;
  /** The user ended the cast: playback carries on from `position` on the phone. */
  onEnd: (position: number) => void;
}) {
  const castingTo = signal<string | null>(null);
  /** The episode last cast (its file identity). */
  let castKey: string | null = null;
  /** Where the next cast starts: the local position when starting a cast and 0 after an episode change. */
  let nextStart = 0;
  /** The TV's last reported state and position (to tell whether the episode finished). */
  const fresh = (): { state: CastState; position: number; duration: number } => ({ state: "idle", position: 0, duration: 0 });
  let last = fresh();

  const cast = (device: string, media: CastMedia, start: number) => {
    castKey = media.media.key;
    last = fresh();
    void startCast({ device, media: media.media, title: media.title, start, local: media.local });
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

  // The TV's progress goes back to the playback page, and a stop near the end counts as finishing
  effect(() => {
    if (!castingTo()) return;
    const s = castStatus();
    untracked(() => {
      if ((s.state === "playing" || s.state === "paused") && s.duration > 0) deps.onProgress(s.position, s.duration);
      const ended = s.state === "stopped" && last.state === "playing" && last.duration > 0 && last.position >= last.duration - END_MARGIN;
      last = { state: s.state, position: s.position, duration: s.duration || last.duration };
      if (ended) deps.onEnded();
    });
  });

  return {
    castingTo: () => castingTo(),
    /** Casts to `device`, carrying on from the local position. */
    begin(device: string) {
      nextStart = untracked(deps.time);
      castingTo.set(device);
    },
    end() {
      const position = untracked(castStatus).position || untracked(deps.time);
      stopCast();
      castingTo.set(null);
      castKey = null;
      deps.onEnd(position);
    },
  };
}
