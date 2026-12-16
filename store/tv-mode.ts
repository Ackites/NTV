// Device-local Android TV / 10-foot UI mode preference (`"auto" | "on" | "off"`).
// Intentionally excluded from cross-device WebDAV backups (`DEVICE_LOCAL_KEYS` in `lib/backup-envelope.ts`)
// so enabling TV mode on an Android box never alters a synced phone or tablet.
import { persisted } from "./persist";

/** User override for 10-foot TV mode on non-desktop devices. */
export type TvModePref = "auto" | "on" | "off";

/** Storage key persisted locally per device (never synced). */
export const TV_MODE_STORAGE_KEY = "ntv.tv-mode.v1";

/** Validates a stored TV mode preference value. */
export function parseTvMode(raw: unknown): TvModePref | null {
  return raw === "auto" || raw === "on" || raw === "off" ? raw : null;
}

const pref = persisted<TvModePref>(TV_MODE_STORAGE_KEY, "auto", parseTvMode);

/** Current device-local TV mode preference (reactive). */
export const tvModePref = (): TvModePref => pref.get();

/** Whether the initial TV mode preference hydration from Storage has finished. */
export const tvModeLoaded = (): boolean => pref.loaded();

/** Persists a new device-local TV mode preference (`"auto"`, `"on"`, or `"off"`). */
export function setTvModePref(next: TvModePref): void {
  if (pref.get() !== next) pref.set(next);
}
