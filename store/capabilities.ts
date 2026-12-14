// Single capability store fed by native module availability probes and platform support.
// UI components read from here to hide unsupported commands (Downloads, DLNA Cast, Disc, Update)
// instead of scattering `platform.os` checks across pages.
import { platform } from "nsh";
import { Cast, Downloads } from "ntv-player";
import { canUpdateApp } from "./app-update";

interface AvailabilityModule {
  available?: () => boolean;
}

/**
 * Probes an optional native `available()` export on a Rust module.
 * Falls back to `!platform.desktop` until `ext/ntv-player` exposes explicit availability probes.
 */
function probeNativeAvailability(mod: AvailabilityModule): boolean {
  if (typeof mod.available === "function") return Boolean(mod.available());
  return !platform.desktop;
}

const downloadsSupported = probeNativeAvailability(Downloads as AvailabilityModule);
const castSupported = probeNativeAvailability(Cast as AvailabilityModule);
const discSupported = !platform.desktop;

/** Whether offline episode downloads are supported on this build (Media3 on Android; hidden on desktop v1). */
export const canDownloadMedia = (): boolean => downloadsSupported;

/** Whether DLNA / UPnP TV casting is supported on this build (Android CastProxy; hidden on desktop v1). */
export const canCast = (): boolean => castSupported;

/** Whether Blu-ray ISO / disc image playback is supported on this build (Android only in v1). */
export const canPlayDisc = (): boolean => discSupported;

/** Whether self-update is available on this build (delegates to `store/app-update`). */
export const canUpdate = (): boolean => canUpdateApp();
