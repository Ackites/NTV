// The source matching, the resume position and the playback page's lines and episodes all decide by this, so the rules live in one place.
import type { Episode, PlayLine } from "ntv-native";

/** This episode can play. */
export const canPlay = (episode: Episode): boolean => episode.playable;

/** This line has a playable episode. */
export const lineCanPlay = (line: PlayLine): boolean => line.episodes.some(canPlay);

/** The index of the first playable line; -1 without one. */
export const firstPlayableLine = (lines: readonly PlayLine[]): number => lines.findIndex(lineCanPlay);
