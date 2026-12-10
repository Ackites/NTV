// When a loading indicator may show: the two rules that keep a spinner or a skeleton from flashing.
//
// - **Below `DELAY` nothing shows**: most loads from a warm cache or a fast plugin finish in well under 300 ms, and a loader that appears and
//   vanishes within a few frames reads as a glitch, not as progress. Waiting first makes the fast case look instant.
// - **Once it shows it stays for `MIN_VISIBLE`**: a loader that appears just as the data arrives would otherwise blink. Holding it a moment
//   also keeps the layout still, since the content takes the loader's place in one step instead of two.
//
// It is the loading counterpart of `Button`'s `busy` (which holds its spinner for 600 ms for the same reason).
import { cleanup, effect, signal, untracked } from "nsh";

/** A load shorter than this shows no indicator at all (ms). */
const DELAY = 300;

/** Once an indicator is up it stays at least this long (ms). */
const MIN_VISIBLE = 400;

/**
 * Whether to show a loading indicator for `loading`: false while the load is still young (`delay`), true once it has lasted `delay`
 * (or immediately when `delay <= 0`), and then true for at least `minVisible` even when the data has already arrived.
 *
 * Used where the wait is covered by a spinner or a skeleton; a resource whose previous content is still on screen needs none of this
 * (keeping the old content is better than any indicator).
 */
export function pending(loading: () => boolean, delay = DELAY, minVisible = MIN_VISIBLE): () => boolean {
  const shown = signal(false);
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  effect(() => {
    const busy = loading();
    untracked(() => {
      clearTimeout(timer);
      if (busy) {
        // Already up: it stays (a second load does not restart the delay and make it blink)
        if (shown()) return;
        const show = () => {
          since = Date.now();
          shown.set(true);
        };
        if (delay <= 0) show();
        else timer = setTimeout(show, delay);
        return;
      }
      if (!shown()) return;
      const left = minVisible - (Date.now() - since);
      if (left <= 0) shown.set(false);
      else timer = setTimeout(() => shown.set(false), left);
    });
  });
  return () => shown();
}

/** An AbortSignal tied to the current component's lifetime: aborts on unmount (used for cancellable calls and alive guards). */
export function pageSignal(): AbortSignal {
  const controller = new AbortController();
  cleanup(() => controller.abort());
  return controller.signal;
}
