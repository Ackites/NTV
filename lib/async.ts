// Shared async coordination primitives: ref-counted in-flight joining, bounded FIFO concurrency limiting,
// bounded worker pools, abortable delays, and parent-linked child AbortControllers.

/** Standard AbortError used across cancellable caches, queues, and image downloads. */
export function abortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Joins a shared in-flight promise with ref-counted waiters.
 * When `signal` aborts, this caller rejects immediately and `onLastAbort` runs only once no live waiters remain.
 */
export function joinFlight<T>(
  flight: { promise: Promise<T>; waiters: number },
  signal: AbortSignal | undefined,
  onLastAbort: () => void,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(abortError());
  flight.waiters += 1;
  if (!signal) {
    return flight.promise.finally(() => {
      flight.waiters -= 1;
    });
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      flight.waiters -= 1;
      cb();
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      flight.waiters -= 1;
      if (flight.waiters <= 0) onLastAbort();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    flight.promise.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
}

/**
 * Creates an O(1) head-indexed FIFO concurrency limiter supporting optional AbortSignal cancellation while queued.
 * Slots are released immediately when a task settles (before any caller-side retry sleep).
 */
export function createLimiter(max: number) {
  let active = 0;
  let head = 0;
  const queue: Array<{ cancelled: boolean; run: () => void }> = [];

  const drain = () => {
    while (active < max && head < queue.length) {
      const next = queue[head++];
      if (head >= queue.length) {
        queue.length = 0;
        head = 0;
      } else if (head >= 256) {
        queue.splice(0, head);
        head = 0;
      }
      if (!next.cancelled) next.run();
    }
  };

  return <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
      let started = false;
      const onAbort = () => {
        if (started) return;
        item.cancelled = true;
        reject(abortError());
      };
      const item = {
        cancelled: false,
        run: () => {
          if (signal?.aborted) {
            reject(abortError());
            return;
          }
          started = true;
          signal?.removeEventListener("abort", onAbort);
          active += 1;
          task()
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              drain();
            });
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (active < max) item.run();
      else queue.push(item);
    });
  };
}

/** Runs `worker(0..count-1)` with at most `concurrency` active tasks, stopping early when `shouldContinue` returns false. */
export async function runPool(
  count: number,
  concurrency: number,
  worker: (index: number) => Promise<void>,
  shouldContinue?: () => boolean,
): Promise<void> {
  const width = Math.min(concurrency, count);
  if (width <= 0) return;
  let next = 0;
  const run = async () => {
    while (next < count && (!shouldContinue || shouldContinue())) {
      await worker(next++);
    }
  };
  if (width === 1) await run();
  else await Promise.all(Array.from({ length: width }, run));
}

/** Waits `ms` milliseconds, rejecting immediately with AbortError if `signal` aborts first. */
export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(id);
      reject(abortError());
    };
    const id = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Creates a child AbortController linked to `parent`, returning its signal and a `dispose()` that aborts & detaches cleanly. */
export function linkAbort(parent?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      controller.abort();
      parent?.removeEventListener("abort", onAbort);
    },
  };
}
