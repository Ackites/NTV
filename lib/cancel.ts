// Cancelling a plugin call: when the UI no longer needs the result (leaving the page, a new keyword, a fresh load starting) the plugin side stops too
// instead of wasting network and plugin threads. nsh's resource gives every load an AbortSignal while other places manage an AbortController themselves.
//
// Every call gets a token (PluginRef.cancel): when the signal aborts, Plugins.cancel(token) makes the Rust side drop the network it is waiting on and interrupt the running script
// while the call fails as cancelled (its caller no longer looks at the result anyway).
import { type PluginRef, Plugins } from "ntv-native";

let nextTicket = 1;

/** The reference carrying the cancellation token: the call is cancelled when `signal` aborts. Without a `signal` it is returned as it is (not cancellable). */
export function cancellable(ref: PluginRef, signal?: AbortSignal | null): PluginRef {
  if (!signal) return ref;
  const ticket = nextTicket;
  nextTicket = nextTicket >= 0x7fffffff ? 1 : nextTicket + 1;
  if (signal.aborted) Plugins.cancel(ticket);
  else signal.addEventListener("abort", () => Plugins.cancel(ticket), { once: true });
  return { ...ref, cancel: ticket };
}

/** Runs an async plugin call with automatic abort-listener detachment on completion (prevents listener accumulation on long-lived signals). */
export function withCancel<T>(ref: PluginRef, signal: AbortSignal | null | undefined, run: (bound: PluginRef) => Promise<T>): Promise<T> {
  if (!signal) return run(ref);
  const ticket = nextTicket;
  nextTicket = nextTicket >= 0x7fffffff ? 1 : nextTicket + 1;
  if (signal.aborted) {
    Plugins.cancel(ticket);
    return run({ ...ref, cancel: ticket });
  }
  const onAbort = () => Plugins.cancel(ticket);
  signal.addEventListener("abort", onAbort, { once: true });
  return run({ ...ref, cancel: ticket }).finally(() => signal.removeEventListener("abort", onAbort));
}

/**
 * A series of loads where only the latest counts: every `next()` aborts the previous signal and gives a new one and `dispose()` aborts the last
 * (called on unmount). The paged lists and the playback source search use it.
 */
export function latest(): { next: () => AbortSignal; dispose: () => void } {
  let current: AbortController | null = null;
  return {
    next() {
      current?.abort();
      current = new AbortController();
      return current.signal;
    },
    dispose() {
      current?.abort();
      current = null;
    },
  };
}
