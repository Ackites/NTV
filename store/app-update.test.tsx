// Unit tests for the 1-click desktop update pipeline (store/app-update): progress clamping,
// AbortSignal cancellation (both rejecting AbortError and racing late resolution), flush ordering,
// and distinguishing download vs install failures.
import { expect, test } from "nsh/test";
import { runDesktopUpdatePipeline } from "./app-update";

test("1-click desktop pipeline reports progress, flushes native writes, and invokes installAndRestart in order", async () => {
  const events: string[] = [];
  const percents: number[] = [];
  const controller = new AbortController();

  await runDesktopUpdatePipeline({
    download: async (onProgress, signal) => {
      expect(signal).toBe(controller.signal);
      events.push("download:start");
      onProgress({ received: 25, total: 100 });
      onProgress({ received: 150, total: 100 });
      onProgress({ received: 50, total: null });
      events.push("download:done");
    },
    flush: () => events.push("flush"),
    installAndRestart: async () => {
      events.push("installAndRestart");
    },
    signal: controller.signal,
    isCurrent: () => true,
    onProgress: (p) => percents.push(p),
    onInstalling: () => events.push("installing"),
    onAborted: () => events.push("aborted"),
    onError: (reason, installError) => events.push(`error:${installError}:${reason}`),
  });

  expect(percents).toEqual([25, 100, 0]);
  expect(events).toEqual(["download:start", "download:done", "installing", "flush", "installAndRestart"]);
});

test("cancelling via AbortController aborts download cleanly without flushing, restarting, or reporting an error", async () => {
  const events: string[] = [];
  const controller = new AbortController();
  let abortedObserved = false;

  const running = runDesktopUpdatePipeline({
    download: (_onProgress, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          abortedObserved = true;
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
    flush: () => events.push("flush"),
    installAndRestart: async () => {
      events.push("installAndRestart");
    },
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
    onProgress: () => events.push("progress"),
    onInstalling: () => events.push("installing"),
    onAborted: () => events.push("aborted"),
    onError: (reason) => events.push(`error:${reason}`),
  });

  controller.abort();
  await running;

  expect(abortedObserved).toBe(true);
  expect(events).toEqual(["aborted"]);
});

test("late-resolving download after cancel never flushes or restarts", async () => {
  const events: string[] = [];
  const controller = new AbortController();
  let finish!: () => void;

  const running = runDesktopUpdatePipeline({
    download: () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    flush: () => events.push("flush"),
    installAndRestart: async () => {
      events.push("installAndRestart");
    },
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted,
    onProgress: () => {},
    onInstalling: () => events.push("installing"),
    onAborted: () => events.push("aborted"),
    onError: (reason) => events.push(`error:${reason}`),
  });

  controller.abort();
  finish();
  await running;

  expect(events).toEqual(["aborted"]);
});

test("distinguishes download failures from installAndRestart failures", async () => {
  const errors: Array<{ reason: string; installError: boolean }> = [];
  const c1 = new AbortController();
  await runDesktopUpdatePipeline({
    download: async () => {
      throw new Error("timeout");
    },
    flush: () => {},
    installAndRestart: async () => {},
    signal: c1.signal,
    isCurrent: () => true,
    onProgress: () => {},
    onInstalling: () => {},
    onAborted: () => {},
    onError: (reason, installError) => errors.push({ reason, installError }),
  });

  const c2 = new AbortController();
  let flushed = 0;
  await runDesktopUpdatePipeline({
    download: async () => {},
    flush: () => {
      flushed += 1;
    },
    installAndRestart: async () => {
      throw new Error("locked");
    },
    signal: c2.signal,
    isCurrent: () => true,
    onProgress: () => {},
    onInstalling: () => {},
    onAborted: () => {},
    onError: (reason, installError) => errors.push({ reason, installError }),
  });

  expect(flushed).toBe(1);
  expect(errors).toEqual([
    { reason: "timeout", installError: false },
    { reason: "locked", installError: true },
  ]);
});
