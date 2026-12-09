// Time display.

/** Precomputed two-digit strings for 00..59 (avoids per-tick closure + String.padStart allocations). */
const TWO_DIGIT: readonly string[] = Array.from({ length: 60 }, (_, i) => (i < 10 ? `0${i}` : `${i}`));

/** Seconds → `mm:ss` and `h:mm:ss` beyond an hour, with invalid values shown as 00:00. */
export function formatDuration(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(total / 3600);
  const rem = total - h * 3600;
  const m = Math.floor(rem / 60);
  const s = rem - m * 60;
  return h > 0 ? `${h}:${TWO_DIGIT[m]}:${TWO_DIGIT[s]}` : `${TWO_DIGIT[m]}:${TWO_DIGIT[s]}`;
}
