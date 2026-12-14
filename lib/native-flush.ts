// Coordinates flushing queued native background disk writes (library index & plugin storage)
// before desktop window close or application quit.
import * as NtvNative from "ntv-native";

type Flushable = {
  flushAll?: () => void | Promise<void>;
  flush?: () => void | Promise<void>;
};

/**
 * Flushes all pending native `BackgroundWriter` queues (library files and plugin storage).
 * Invoked synchronously/asynchronously on `Application.on("quit")` and main `<Window onClosePress>`.
 */
export async function flushPendingNativeWrites(): Promise<void> {
  const native = NtvNative as unknown as {
    Storage?: Flushable;
    LibraryFiles?: Flushable;
    Plugins?: Flushable;
    flushAll?: () => void | Promise<void>;
  };
  try {
    if (typeof native.flushAll === "function") {
      await native.flushAll();
      return;
    }
    if (typeof native.Storage?.flushAll === "function") {
      await native.Storage.flushAll();
      return;
    }
    if (typeof native.LibraryFiles?.flushAll === "function") {
      await native.LibraryFiles.flushAll();
      return;
    }
    if (typeof native.Plugins?.flushAll === "function") {
      await native.Plugins.flushAll();
      return;
    }
    if (typeof native.LibraryFiles?.flush === "function") {
      await native.LibraryFiles.flush();
    }
    if (typeof native.Plugins?.flush === "function") {
      await native.Plugins.flush();
    }
  } catch (err) {
    console.warn("ntv.app: flushPendingNativeWrites failed", err);
  }
}
