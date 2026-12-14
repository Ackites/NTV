// The app's own update state: what the start-up or manual check found, what the user skipped, and download/install progress.
//
// Two platform backends share one reactive store:
// - Android (`Update.abi() !== ""`): reads `update.json` (`lib/app-update`), downloads the ABI APK via ntv-player's `Update`
//   and hands it to the system installer; skipped updates are tracked by `build` number.
// - Desktop (`hasDesktopUpdater()`): delegates to `nsh/updater` (`latest.json` + optional signature + localized notes),
//   downloading with progress and immediately flushing native writes + replacing in place + restarting (`installAndRestart`),
//   or opening the download URL when the install directory is read-only; skipped updates are tracked by semver `version`.
import { computed, signal, untracked } from "nsh";
import { Update, type UpdateState } from "ntv-player";
import {
  type Abi,
  type AppUpdate,
  checkForDesktopUpdate,
  checkForUpdate,
  currentBuild,
  currentVersion,
  type DesktopUpdate,
  downloadDesktopUpdate,
  hasDesktopUpdater,
  installDesktopUpdateAndRestart,
  syncDesktopInstalledVersion,
  type UpdateApk,
} from "../lib/app-update";
import { errorMessage } from "../lib/error";
import { t, type UiLanguage, uiLanguage } from "../lib/i18n";
import { flushPendingNativeWrites } from "../lib/native-flush";
import { persisted } from "./persist";

/** Unified update record offered to the UI on Android and desktop. */
export type OfferedUpdate = ({ kind: "android" } & AppUpdate) | ({ kind: "desktop" } & DesktopUpdate);

/** Download/install lifecycle state shared by Android (`ready` triggers manual APK install) and desktop (`installing` auto-restarts). */
export type AppUpdatePhase = UpdateState | "installing";

export interface AppUpdateDownloadState {
  state: AppUpdatePhase;
  percent: number;
  error: string | null;
  /** True when `error` happened while applying a downloaded desktop update rather than downloading it. */
  installError?: boolean;
}

interface Kept {
  /** The Android build number the user chose to skip; 0 for none. */
  skippedBuild: number;
  /** The desktop version string the user chose to skip; empty for none. */
  skippedVersion: string;
}

/** How often Android download progress is read while one runs (ms). */
const POLL_INTERVAL = 500;
const IDLE_DOWNLOAD: AppUpdateDownloadState = { state: "idle", percent: 0, error: null };

const state = persisted<Kept>("ntv.update.v1", { skippedBuild: 0, skippedVersion: "" }, parseKept);
/** The newer release found, or null while none is known (not stored: every start checks again). */
const found = signal<OfferedUpdate | null>(null);
const checking = signal(false);
const checkError = signal<string | null>(null);
const download = signal<AppUpdateDownloadState>(IDLE_DOWNLOAD);

let timer: ReturnType<typeof setTimeout> | undefined;
/** Whether Android's system install confirmation is up, so polling continues through `ready` until answered. */
let awaitingInstall = false;
/** AbortController for an in-flight desktop update download. */
let desktopAbort: AbortController | null = null;
/** The locale used by the last desktop update check (so language switches re-fetch localized notes). */
let checkedDesktopLocale: UiLanguage | null = null;

/** Android ABI reported by ntv-player (empty on desktop/other platforms). */
const deviceAbi = Update.abi();
const isAndroidUpdater = () => deviceAbi !== "";
const isDesktopUpdater = () => !isAndroidUpdater() && hasDesktopUpdater();

/** Whether this build can check for and apply app updates (Android APK or packaged desktop `nsh/updater`). */
export const canUpdateApp = () => isAndroidUpdater() || isDesktopUpdater();
export const appUpdateChecking = () => checking();
export const appUpdateError = () => checkError();
export const appUpdateDownload = () => download();

/** Whether a previously fetched desktop update's notes were loaded in a different language than active now. */
export const desktopUpdateNeedsLocaleRefresh = (): boolean => {
  const current = untracked(found);
  return current?.kind === "desktop" && checkedDesktopLocale !== untracked(uiLanguage);
};

/** The update to tell the user about: the one found, unless the user skipped it (subscribed where read). */
export const appUpdateToOffer = computed<OfferedUpdate | null>(() => {
  const update = found();
  if (!update) return null;
  const kept = state.get();
  if (update.kind === "android") return update.build !== kept.skippedBuild ? update : null;
  return update.version !== kept.skippedVersion ? update : null;
});

/** The APK of this Android device's ABI, or null when the release carries none for it. */
export const apkForDevice = (update: AppUpdate): UpdateApk | null => update.apks[deviceAbi as Abi] ?? null;

/**
 * Checks for a newer release. `quiet` is the automatic start-up check: it keeps silent about a failure,
 * whereas a check the user asked for records the reason. Resolves with what was found (null when up to date or failed).
 */
export async function checkAppUpdate(quiet = false): Promise<OfferedUpdate | null> {
  if (untracked(checking)) return untracked(found);
  checking.set(true);
  checkError.set(null);
  try {
    let update: OfferedUpdate | null = null;
    if (isAndroidUpdater()) {
      const android = await checkForUpdate();
      update = android ? { kind: "android", ...android } : null;
    } else if (isDesktopUpdater()) {
      const locale = untracked(uiLanguage);
      const desktop = await checkForDesktopUpdate(locale);
      checkedDesktopLocale = locale;
      update = desktop ? { kind: "desktop", ...desktop } : null;
    }
    found.set(update);
    return update;
  } catch (e) {
    if (!quiet) checkError.set(errorMessage(e));
    else console.warn("checking for an app update failed", e);
    return null;
  } finally {
    checking.set(false);
  }
}

/** Called once after start-up: syncs Windows ARP DisplayVersion and checks quietly for a newer release. */
export async function autoCheckAppUpdate() {
  if (isDesktopUpdater()) syncDesktopInstalledVersion();
  if (canUpdateApp()) await checkAppUpdate(true);
}

/** Never offers this release again (the next newer release is offered as usual). */
export function skipAppUpdate(update: OfferedUpdate) {
  const kept = state.get();
  if (update.kind === "android") {
    state.set({ ...kept, skippedBuild: update.build });
  } else {
    state.set({ ...kept, skippedVersion: update.version });
  }
}

const failDownload = (error: string, installError = false) =>
  download.set({ state: "failed", percent: 0, error, installError });

function isAbortError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  return e.name === "AbortError" || e.code === "ABORT_ERR";
}

/**
 * Downloads the update (ABI APK on Android, release archive via `nsh/updater` on desktop)
 * and reports progress through `appUpdateDownload`.
 */
export function startAppUpdateDownload(update: OfferedUpdate) {
  if (update.kind === "desktop") {
    void startDesktopDownload();
    return;
  }
  const apk = apkForDevice(update);
  if (!apk) return failDownload(t("update.no_apk"));
  download.set({ state: "downloading", percent: 0, error: null });
  try {
    Update.download(apk.url, apk.sha256, apk.size);
  } catch (e) {
    return failDownload(errorMessage(e));
  }
  poll();
}

/**
 * Runs the 1-click desktop update lifecycle: download with progress -> flush native persistence ->
 * replace in place and restart. Cancelling via `signal` (or superseding via `isCurrent`) aborts
 * cleanly without flushing, restarting, or reporting an error.
 */
export async function runDesktopUpdatePipeline(ops: {
  download: (onProgress: (progress: { received: number; total?: number | null }) => void, signal: AbortSignal) => Promise<void>;
  flush: () => void;
  installAndRestart: () => Promise<void>;
  signal: AbortSignal;
  isCurrent: () => boolean;
  onProgress: (percent: number) => void;
  onInstalling: () => void;
  onAborted: () => void;
  onError: (reason: string, installError: boolean) => void;
}): Promise<void> {
  try {
    await ops.download(({ received, total }) => {
      if (!ops.isCurrent() || ops.signal.aborted) return;
      const percent = total && total > 0 ? Math.min(100, Math.max(0, (received / total) * 100)) : 0;
      ops.onProgress(percent);
    }, ops.signal);
  } catch (e) {
    if (isAbortError(e) || ops.signal.aborted || !ops.isCurrent()) {
      ops.onAborted();
      return;
    }
    ops.onError(errorMessage(e), false);
    return;
  }
  // Never proceed into file replacement if the user cancelled right as the download resolved.
  if (!ops.isCurrent() || ops.signal.aborted) {
    ops.onAborted();
    return;
  }
  ops.onInstalling();
  ops.flush();
  try {
    await ops.installAndRestart();
  } catch (e) {
    ops.onError(errorMessage(e), true);
  }
}

async function startDesktopDownload() {
  desktopAbort?.abort();
  const controller = new AbortController();
  desktopAbort = controller;
  download.set({ state: "downloading", percent: 0, error: null });
  await runDesktopUpdatePipeline({
    download: (onProgress, signal) => downloadDesktopUpdate(onProgress, signal),
    flush: flushPendingNativeWrites,
    installAndRestart: installDesktopUpdateAndRestart,
    signal: controller.signal,
    isCurrent: () => desktopAbort === controller,
    onProgress: (percent) => {
      const prev = untracked(download);
      if (prev.state !== "downloading" || Math.round(prev.percent) !== Math.round(percent)) {
        download.set({ state: "downloading", percent, error: null });
      }
    },
    onInstalling: () => {
      if (desktopAbort === controller) desktopAbort = null;
      download.set({ state: "installing", percent: 100, error: null });
    },
    onAborted: () => {
      if (desktopAbort === controller) {
        desktopAbort = null;
        download.set(IDLE_DOWNLOAD);
      }
    },
    onError: (reason, installError) => {
      if (desktopAbort === controller) desktopAbort = null;
      failDownload(reason, installError);
    },
  });
}

/** Hands a downloaded Android APK update to the system installer. */
export function installAppUpdate() {
  try {
    Update.install();
    // The system's confirmation and its outcome arrive on the native side; poll so a refusal shows here (a success replaces the app)
    awaitingInstall = true;
    poll();
  } catch (e) {
    failDownload(errorMessage(e));
  }
}

/** Forgets an in-flight or failed download so the update can be downloaded again. */
export function resetAppUpdateDownload() {
  clearTimeout(timer);
  timer = undefined;
  awaitingInstall = false;
  if (desktopAbort) {
    desktopAbort.abort();
    desktopAbort = null;
  }
  download.set(IDLE_DOWNLOAD);
  if (isAndroidUpdater()) {
    try {
      Update.cancel();
    } catch (e) {
      console.warn("forgetting the downloaded update failed", e);
    }
  }
}

/** Reads Android native progress; keeps polling while downloading or awaiting the install prompt. */
function poll() {
  clearTimeout(timer);
  timer = undefined;
  const status = Update.status();
  const error = status.error ?? null;
  const prev = untracked(download);
  if (prev.state !== status.state || prev.percent !== status.percent || prev.error !== error) {
    download.set({ state: status.state, percent: status.percent, error });
  }
  if (status.state !== "ready") awaitingInstall = false;
  if (status.state === "downloading" || (status.state === "ready" && awaitingInstall)) {
    timer = setTimeout(poll, POLL_INTERVAL);
  }
}

/** Validates stored skip state; anything damaged falls back to nothing skipped. */
function parseKept(raw: unknown): Kept | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  const skippedBuild = typeof v.skippedBuild === "number" && Number.isSafeInteger(v.skippedBuild) ? v.skippedBuild : 0;
  const rawVersion = typeof v.skippedVersion === "string" ? v.skippedVersion.trim() : "";
  // A build or version already installed is no longer skipped
  return {
    skippedBuild: skippedBuild > currentBuild() ? skippedBuild : 0,
    skippedVersion: rawVersion && rawVersion !== currentVersion() ? rawVersion : "",
  };
}
