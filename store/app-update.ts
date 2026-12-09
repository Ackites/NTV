// The app's own update: what the daily check found, what the user skipped, and the download handed to the system installer.
//
// The check is lib/app-update's (it reads the release's manifest); the download and the install are ntv-player's `Update`, whose progress
// is polled while a download runs. Every start checks once in the background (the manifest is a few KB, and `releases/latest/download`
// is not GitHub's rate-limited API); only the build the user skipped is stored. The update found is kept in memory, so a release withdrawn
// between two starts is simply not offered again, and the downloaded APK lives in the cache the native side owns.
import { signal, untracked } from "nsh";
import { Update, type UpdateState } from "ntv-player";
import { type Abi, type AppUpdate, checkForUpdate, currentBuild, type UpdateApk } from "../lib/app-update";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { persisted } from "./persist";

interface Kept {
  /** The build number the user chose to skip; 0 for none. */
  skippedBuild: number;
}

/** How often the download's progress is read while one runs (ms). */
const POLL_INTERVAL = 500;

const state = persisted<Kept>("ntv.update.v1", { skippedBuild: 0 }, parseKept);

/** The newer release found, or null while none is known (not stored: every start checks again). */
const found = signal<AppUpdate | null>(null);

/** Whether a check is running now. */
const checking = signal(false);

/** Why the last check failed; null when it did not. */
const checkError = signal<string | null>(null);

/** The download's state, as the native side reports it (idle until one starts). */
const download = signal<{ state: UpdateState; percent: number; error: string | null }>({
  state: "idle",
  percent: 0,
  error: null,
});

let timer: ReturnType<typeof setTimeout> | undefined;

/** Whether the system install confirmation is up, so polling continues through the `ready` state until the user's answer. */
let awaitingInstall = false;

/**
 * Whether the app can update itself here: only an Android build downloads and installs an APK (`abi` is empty everywhere else). Read once,
 * since neither the platform nor the device's ABI changes while the app runs.
 */
const deviceAbi = Update.abi();
export const canUpdateApp = () => deviceAbi !== "";

export const appUpdateFound = () => found();
export const appUpdateChecking = () => checking();
export const appUpdateError = () => checkError();
export const appUpdateDownload = () => download();

/** The update to tell the user about: the one found, unless they skipped that build (subscribed where read). */
export function appUpdateToOffer(): AppUpdate | null {
  const update = found();
  return update && update.build !== state.get().skippedBuild ? update : null;
}

/** The APK of this device's ABI, or null when the release carries none for it. */
export const apkForDevice = (update: AppUpdate): UpdateApk | null => update.apks[deviceAbi as Abi] ?? null;

/**
 * Checks for a newer release. `quiet` is the automatic check: it keeps silent about a failure, where a check the user asked for records the
 * reason. Resolves with what was found (null when up to date or the check failed).
 */
export async function checkAppUpdate(quiet = false): Promise<AppUpdate | null> {
  if (untracked(checking)) return untracked(found);
  checking.set(true);
  checkError.set(null);
  try {
    const update = await checkForUpdate();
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

/** Called once after start-up: checks quietly for a newer release where the app can install one. */
export async function autoCheckAppUpdate() {
  if (!canUpdateApp()) return;
  await checkAppUpdate(true);
}

/** Never offers this build again (the next, higher one is offered as usual). */
export function skipAppUpdate(build: number) {
  state.set({ skippedBuild: build });
}

/**
 * Downloads the update's APK for this device and reports progress through `appUpdateDownload`. A release without an APK for this ABI
 * fails at once with a reason, as does a download the native side refuses to start.
 */
export function startAppUpdateDownload(update: AppUpdate) {
  const apk = apkForDevice(update);
  if (!apk) {
    download.set({ state: "failed", percent: 0, error: t("update.no_apk") });
    return;
  }
  download.set({ state: "downloading", percent: 0, error: null });
  try {
    Update.download(apk.url, apk.sha256, apk.size);
  } catch (e) {
    download.set({ state: "failed", percent: 0, error: errorMessage(e) });
    return;
  }
  poll();
}

/** Hands the downloaded APK to the system installer; the reason is recorded when it refuses. */
export function installAppUpdate() {
  try {
    Update.install();
    // The system's confirmation and its outcome arrive on the native side; poll so a refusal shows here (a success replaces the app)
    awaitingInstall = true;
    poll();
  } catch (e) {
    download.set({ state: "failed", percent: 0, error: errorMessage(e) });
  }
}

/** Forgets a download (its file too) and its failure, so the update can be downloaded again. */
export function resetAppUpdateDownload() {
  stopPolling();
  awaitingInstall = false;
  download.set({ state: "idle", percent: 0, error: null });
  try {
    Update.cancel();
  } catch (e) {
    console.warn("forgetting the downloaded update failed", e);
  }
}

/** Reads the native progress; keeps polling while a download runs, or while an install confirmation is awaiting the user's answer. */
function poll() {
  stopPolling();
  const status = Update.status();
  const error = status.error ?? null;
  const prev = untracked(download);
  if (prev.state !== status.state || prev.percent !== status.percent || prev.error !== error) {
    download.set({ state: status.state, percent: status.percent, error });
  }
  if (status.state !== "ready") awaitingInstall = false;
  if (status.state === "downloading" || (status.state === "ready" && awaitingInstall)) timer = setTimeout(poll, POLL_INTERVAL);
}

function stopPolling() {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
}

/** Validates the stored data; anything damaged falls back to nothing skipped. */
function parseKept(raw: unknown): Kept | null {
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  const skipped = typeof v.skippedBuild === "number" && Number.isSafeInteger(v.skippedBuild) ? v.skippedBuild : 0;
  // A build at or below this one is no update any more (it was installed, or passed): nothing is skipped then
  return { skippedBuild: skipped > currentBuild() ? skipped : 0 };
}
