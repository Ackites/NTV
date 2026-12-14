// Synchronously drains queued native background disk writes (library index & plugin storage)
// before desktop window close or application quit.
import { LibraryFiles } from "ntv-native";

/**
 * Flushes all pending native `BackgroundWriter` queues (library index and plugin storage) via `LibraryFiles.flushAll()`.
 * Invoked synchronously on `Application.on("quit")` and main `<Window onClosePress>`.
 */
export function flushPendingNativeWrites(): void {
  try {
    LibraryFiles.flushAll();
  } catch (err) {
    console.warn("ntv.app: flushPendingNativeWrites failed", err);
  }
}
