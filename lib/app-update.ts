// Checking for a newer app: the release that `tools/update-manifest.mjs` publishes beside the APKs is read, its manifest validated and its
// build number compared with this build's. It holds no state (store/app-update keeps what was checked and skipped) and installs nothing
// (the download and the system installer are ntv-player's `Update`).
//
// The manifest (`update.json`) and the APKs are assets of the same GitHub release, so every URL is relative to RELEASE and a fork only
// changes that one line. `latest/download/` always serves the newest published release (drafts and prereleases are skipped), so the
// manifest and the APK it describes come from the same release; when a newer one appears between the check and the download, the APK no
// longer matches the manifest's hash and the download fails rather than installing something that was not checked.
import { appInfo } from "nsh";
import { errorMessage } from "./error";
import { t, type UiLanguage } from "./i18n";
import { readAtMost, TooLargeBody } from "./read-limit";

/** Where the manifest and the APKs live (a fork publishing its own builds changes this). */
const RELEASE = "https://github.com/Ackites/NTV/releases/latest/download/";

/** The manifest's name among the release's assets. */
const MANIFEST = "update.json";

/** The size limit of the manifest (bytes): it is a few KB of version, notes and three APK entries. */
const MAX_MANIFEST = 64 * 1024;

/** The timeout of the check (ms). */
const TIMEOUT = 20_000;

/** The ABIs the app is packaged for, as `nsh package --abi` and Android's `Build.SUPPORTED_ABIS` name them. */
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

/** A newer app, as the manifest describes it. */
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

const ABIS: readonly Abi[] = ["arm64-v8a", "armeabi-v7a", "x86_64"];

/** This build's number (0 where the build gives none, so nothing counts as newer). */
export const currentBuild = () => appInfo().build ?? 0;

/**
 * The newer app the manifest describes, or null when it is not newer than `build`. Throws when the manifest is not one (a damaged or
 * truncated file, or a host answering with something else): the reason names what is wrong.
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

/** The notes of each language the app shows: a plain string counts as English, and anything but a non-empty string is left out. */
function parseNotes(raw: unknown): Partial<Record<UiLanguage, string>> {
  const notes: Partial<Record<UiLanguage, string>> = {};
  const add = (language: UiLanguage, text: unknown) => {
    if (typeof text === "string" && text.trim()) notes[language] = text.trim();
  };
  if (typeof raw === "string") add("en", raw);
  else if (typeof raw === "object" && raw !== null) {
    const map = raw as Record<string, unknown>;
    add("en", map.en);
    add("zh", map.zh);
  }
  return notes;
}

/** An update's notes in `language`, else in English; empty when it has none. */
export const updateNotes = (update: AppUpdate, language: UiLanguage) => update.notes[language] ?? update.notes.en ?? "";

/**
 * Asks the release for a newer app: the manifest is downloaded (at most MAX_MANIFEST bytes) and compared with this build. Resolves with
 * null when the app is up to date, and throws a reason the user can read when the release cannot be reached or does not describe one.
 */
export async function checkForUpdate(): Promise<AppUpdate | null> {
  let body: Blob;
  try {
    const response = await fetch(new URL(MANIFEST, RELEASE).href, { signal: AbortSignal.timeout(TIMEOUT) });
    if (!response.ok) throw new Error(t("common.http_status", { status: response.status }));
    body = await readAtMost(response, MAX_MANIFEST);
  } catch (e) {
    if (e instanceof TooLargeBody) throw new Error(t("update.manifest_invalid"));
    throw new Error(t("update.check_failed", { reason: errorMessage(e) }));
  }
  return parseManifest(await body.text(), currentBuild());
}
