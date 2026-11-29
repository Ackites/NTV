// The subtitle and audio delay (seconds, positive meaning later): adjusted in steps of 0.1 and 0.5 seconds in the playback settings, within ±10 seconds.
// Kept only within the playback page (held across episodes, cleared on leaving it): out-of-sync subtitles are usually this source's problem and the next film need not share it.

/** The step of one adjustment (seconds). */
export const DELAY_STEPS = [0.1, 0.5] as const;
const LIMIT = 10;

/** One step: the result keeps one decimal and stays within ±10 seconds (so floating point error does not accumulate). */
export const stepDelay = (current: number, delta: number): number =>
  Math.max(-LIMIT, Math.min(LIMIT, Math.round((current + delta) * 10) / 10));

/** Display: 0 reads "0 秒" and the rest carry a sign and one decimal ("+0.3 秒", "−1.5 秒"). */
export function formatDelay(seconds: number): string {
  if (seconds === 0) return "0 秒";
  return `${seconds > 0 ? "+" : "−"}${Math.abs(seconds).toFixed(1)} 秒`;
}
