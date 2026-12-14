// Checking for a newer app on Android and desktop:
// - Android reads `update.json` from the release assets (`tools/update-manifest.mjs`), validates its
//   manifest and compares its build number against this build's; download and install live in ntv-player's `Update`.
// - Desktop delegates to `nsh/updater` (`latest.json` + optional `latest.json.sig` + localized `notes.<lang>.md`
//   from `nsh update-manifest`), which checks, verifies, downloads, replaces the app directory, and restarts.
//
// This module holds no UI state (`store/app-update.ts` owns check/skip/download signals).
import { appInfo, platform } from "nsh";
import {
  checkForUpdate as nshCheckForUpdate,
  downloadUpdate as nshDownloadUpdate,
  installAndRestart as nshInstallAndRestart,
  shellInfo as nshShellInfo,
  type UpdateProgress,
} from "nsh/updater";
import { DesktopInstall } from "ntv-native";
import { errorMessage } from "./error";
import { t, type UiLanguage } from "./i18n";
import { fetchLimited, TooLargeBody } from "./read-limit";

/** Where the Android manifest and APKs live (a fork publishing its own builds changes this). */
const RELEASE = "https://github.com/Ackites/NTV/releases/latest/download/";
/** The Android manifest's name among the release's assets. */
const MANIFEST = "update.json";
/** The size limit of the Android manifest (bytes): a few KB of version, notes and three APK entries. */
const MAX_MANIFEST = 64 * 1024;
/** The timeout of the Android manifest check (ms). */
const TIMEOUT = 20_000;

/** The ABIs the Android app is packaged for, as `nsh package --abi` and Android's `Build.SUPPORTED_ABIS` name them. */
export type Abi = "arm64-v8a" | "armeabi-v7a" | "x86_64";

/** The APK of one ABI. */
export interface UpdateApk {
  /** Where to download it (absolute, resolved against RELEASE). */
  url: string;
  /** Its SHA-256 in lowercase hex, which the download is checked against. */
  sha256: string;
  /** Its size in bytes. */
  size: number;
}

/** A newer Android release, as `update.json` describes it. */
export interface AppUpdate {
  /** The version users see (`nsh.json` `"version"`). */
  version: string;
  /** Android's versionCode: higher than this build's. */
  build: number;
  /** What changed, per language (`en`, `zh`); read with `updateNotes` in the language shown. */
  notes: Partial<Record<UiLanguage, string>>;
  /** The APK of each ABI the release carries. */
  apks: Partial<Record<Abi, UpdateApk>>;
}

/** A newer desktop release reported by `nsh/updater` (`latest.json`). */
export interface DesktopUpdate {
  /** The version users see (semver). */
  version: string;
  /** Release notes in the requested locale (LF-normalized; empty when absent). */
  notes: string;
  /** Download archive or release page URL (for `openUrl` when `canInstall` is false). */
  url: string;
  /** True when the desktop app can replace itself in place; false in read-only install directories. */
  canInstall: boolean;
}

const ABIS: readonly Abi[] = ["arm64-v8a", "armeabi-v7a", "x86_64"];

/** This build's number (0 where the build gives none, so nothing counts as newer). */
export const currentBuild = () => appInfo().build ?? 0;

/** This build's display version (empty when unavailable). */
export const currentVersion = () => appInfo().version ?? "";

/** Normalizes CRLF/CR line endings and trims surrounding whitespace. */
function normalizeNotesText(text: unknown): string {
  return typeof text === "string" ? text.replace(/\r\n?/g, "\n").trim() : "";
}

/**
 * Whether this run is a packaged desktop build configured with `nsh/updater`.
 * Development hosts (`nsh run`) and web runs report `shellInfo().version == null`.
 */
export function hasDesktopUpdater(): boolean {
  if (!platform.desktop) return false;
  try {
    const info = nshShellInfo();
    return typeof info?.version === "string" && info.version.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Checks for a newer desktop release through `nsh/updater` in `locale`.
 * Resolves with null when up to date, and throws a user-readable error on failure.
 */
export async function checkForDesktopUpdate(locale: UiLanguage): Promise<DesktopUpdate | null> {
  try {
    const found = await nshCheckForUpdate({ locale });
    if (!found) return null;
    return {
      version: found.version.trim(),
      notes: normalizeNotesText(found.notes),
      url: found.url,
      canInstall: found.canInstall,
    };
  } catch (e) {
    throw new Error(t("update.check_failed", { reason: errorMessage(e) }));
  }
}

/** Downloads the last desktop update found by `checkForDesktopUpdate`, forwarding progress and abort signal. */
export const downloadDesktopUpdate = (
  onProgress?: ((progress: UpdateProgress) => void) | null,
  signal?: AbortSignal | null,
): Promise<void> => nshDownloadUpdate(onProgress, signal ? { signal } : undefined);

/** Replaces the desktop app with the downloaded update and restarts it. */
export const installDesktopUpdateAndRestart = (): Promise<void> => nshInstallAndRestart();

/**
 * Syncs the Windows per-user Add/Remove Programs `DisplayVersion` with this running build.
 * Safe to invoke on every desktop startup: no-op outside Windows, in portable runs, or when current.
 */
export function syncDesktopInstalledVersion(): boolean {
  if (!platform.desktop) return false;
  const info = appInfo();
  const id = info.id?.trim() ?? "";
  const version = info.version?.trim() ?? "";
  if (!id || !version) return false;
  try {
    return DesktopInstall.syncDisplayVersion(id, version);
  } catch {
    return false;
  }
}

/**
 * The newer Android app the manifest describes, or null when it is not newer than `build`. Throws when the manifest is not one
 * (a damaged or truncated file, or a host answering with something else): the reason names what is wrong.
 */
export function parseManifest(text: string, build: number): AppUpdate | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(t("update.manifest_invalid"));
  }
  if (typeof raw !== "object" || raw === null) throw new Error(t("update.manifest_invalid"));
  const value = raw as Record<string, unknown>;
  const version = typeof value.version === "string" ? value.version.trim() : "";
  const next = typeof value.build === "number" && Number.isSafeInteger(value.build) ? value.build : 0;
  if (!version || next <= 0) throw new Error(t("update.manifest_invalid"));
  if (next <= build) return null;
  const apks = parseApks(value.apks);
  // A release describing no installable APK is as good as none: the user would be told of a version they cannot get
  if (Object.keys(apks).length === 0) throw new Error(t("update.manifest_invalid"));
  return { version, build: next, notes: parseNotes(value.notes), apks };
}

/** The APK entries that are complete and whose URL stays on the release (a relative name, or an absolute URL of the same origin). */
function parseApks(raw: unknown): Partial<Record<Abi, UpdateApk>> {
  const apks: Partial<Record<Abi, UpdateApk>> = {};
  if (typeof raw !== "object" || raw === null) return apks;
  const entries = raw as Record<string, unknown>;
  for (const abi of ABIS) {
    const entry = entries[abi];
    if (typeof entry !== "object" || entry === null) continue;
    const { name, sha256, size } = entry as Record<string, unknown>;
    if (typeof name !== "string" || typeof sha256 !== "string" || typeof size !== "number") continue;
    if (!/^[0-9a-f]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size <= 0) continue;
    const url = assetUrl(name);
    if (url) apks[abi] = { url, sha256, size };
  }
  return apks;
}

/**
 * The absolute URL of a release asset, or null when the name would leave the release: only a plain file name is accepted, so a manifest
 * cannot send the download to another host or another path.
 */
function assetUrl(name: string): string | null {
  if (!name || /[\\/:?#]/.test(name)) return null;
  const url = new URL(name, RELEASE);
  return url.href.startsWith(RELEASE) ? url.href : null;
}

/** The notes of each language the app shows: a plain string counts as English, line endings are normalized to LF, and anything but a non-empty string is left out. */
function parseNotes(raw: unknown): Partial<Record<UiLanguage, string>> {
  const notes: Partial<Record<UiLanguage, string>> = {};
  const add = (language: UiLanguage, text: unknown) => {
    const normalized = normalizeNotesText(text);
    if (normalized) notes[language] = normalized;
  };
  if (typeof raw === "string") add("en", raw);
  else if (typeof raw === "object" && raw !== null) {
    const map = raw as Record<string, unknown>;
    add("en", map.en);
    add("zh", map.zh);
  }
  return notes;
}

/** An Android update's notes in `language`, falling back to English then any available language; empty when it has none. */
export const updateNotes = (update: AppUpdate, language: UiLanguage) =>
  update.notes[language] ?? update.notes.en ?? update.notes.zh ?? "";

/**
 * Asks the release for a newer Android app: the manifest is downloaded (at most MAX_MANIFEST bytes) and compared with this build.
 * Resolves with null when the app is up to date, and throws a reason the user can read when the release cannot be reached or is invalid.
 */
export async function checkForUpdate(): Promise<AppUpdate | null> {
  let body: Blob;
  try {
    body = await fetchLimited(new URL(MANIFEST, RELEASE).href, MAX_MANIFEST, TIMEOUT);
  } catch (e) {
    if (e instanceof TooLargeBody) throw new Error(t("update.manifest_invalid"));
    throw new Error(t("update.check_failed", { reason: errorMessage(e) }));
  }
  return parseManifest(await body.text(), currentBuild());
}
