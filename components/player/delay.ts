// The subtitle and audio delay (seconds, positive meaning later): adjusted in steps of 0.1 and 0.5 seconds in the playback settings, within ±10 seconds.
// Kept only within the playback page (held across episodes, cleared on leaving it): out-of-sync subtitles are usually this source's problem and the next film need not share it.
import { t } from "../../lib/i18n";

/** The step of one adjustment (seconds). */
export const DELAY_STEPS = [0.1, 0.5] as const;
const LIMIT = 10;

/** One step: the result keeps one decimal and stays within ±10 seconds (so floating point error does not accumulate). */
export const stepDelay = (current: number, delta: number): number =>
  Math.max(-LIMIT, Math.min(LIMIT, Math.round((current + delta) * 10) / 10));

/** Display: 0 alone and the rest with a sign and one decimal ("+0.3 s", "−1.5 s"), in the language shown. */
export function formatDelay(seconds: number): string {
  if (seconds === 0) return t("player.delay_zero");
  return t("player.delay_value", { value: `${seconds > 0 ? "+" : "−"}${Math.abs(seconds).toFixed(1)}` });
}
