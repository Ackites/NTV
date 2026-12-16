// Single capability store fed directly by native module availability probes and platform support.
// UI components read from here to hide unsupported commands (Downloads, DLNA Cast, Disc, Update)
// instead of scattering `platform.os` checks across pages.
import { platform } from "nsh";
import { Cast, Downloads } from "ntv-player";
import { isTv } from "../ui/layout";
import { canUpdateApp } from "./app-update";

const downloadsSupported = Downloads.available();
const castSupported = Cast.available();
const discSupported = !platform.desktop;

/** Whether offline episode downloads are supported on this build (Media3 on Android; hidden on desktop v1). */
export const canDownloadMedia = (): boolean => downloadsSupported;

/** Whether DLNA / UPnP TV casting is supported on this build (hidden on desktop v1 and on TV itself). */
export const canCast = (): boolean => castSupported && !isTv();

/** Whether Blu-ray ISO / disc image playback is supported on this build (Android only in v1). */
export const canPlayDisc = (): boolean => discSupported;

/** Whether self-update is available on this build (delegates to `store/app-update`). */
export const canUpdate = (): boolean => canUpdateApp();
