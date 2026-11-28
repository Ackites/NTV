// The playback page's casting control: starting and ending a cast, casting the new episode on an episode change, handing the TV's progress back to the playback page and telling it to move on when the TV finishes an episode.
import { cleanup, effect, signal, untracked } from "nsh";
import type { CastState } from "ntv-player";
import { castStatus, startCast, stopCast, watchCast } from "../../store/cast";

/** The TV stopping this close to the end counts as finishing the episode. */
const END_MARGIN = 20;

export interface CastMedia {
  url: string;
  headers: Record<string, string>;
  title: string;
  /** This episode is downloaded locally. */
  local: boolean;
}

export function castControl(deps: {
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
  let castUrl: string | null = null;
  /** Where the next cast starts: the local position when starting a cast and 0 after an episode change. */
  let nextStart = 0;
  /** The TV's last reported state and position (to tell whether the episode finished). */
  const fresh = (): { state: CastState; position: number; duration: number } => ({ state: "idle", position: 0, duration: 0 });
  let last = fresh();

  const cast = (device: string, media: CastMedia, start: number) => {
    castUrl = media.url;
    last = fresh();
    void startCast({ device, url: media.url, headers: media.headers, title: media.title, start, local: media.local });
  };

  cleanup(watchCast());
  // Leaving the playback page ends the cast: nothing else can control it
  cleanup(() => {
    if (untracked(castingTo)) stopCast();
  });

  // A cast starting or an episode changing (a new URL): it is cast. Casting happens only here, so starting a cast does not cast separately and twice
  effect(() => {
    const device = castingTo();
    const media = deps.current();
    if (!device || !media || media.url === castUrl) return;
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
      castUrl = null;
      deps.onEnd(position);
    },
  };
}
