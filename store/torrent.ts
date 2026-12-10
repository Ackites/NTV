// Torrent playback settings ("ntv.torrent-settings.v1"), native `Torrent.configure` sync,
// and reactive active-stream handle + 1 Hz live transfer stats polling.
import { batch, signal, untracked } from "nsh";
import { type StreamHandle, Torrent, type TorrentConfig, type TorrentMode, type TorrentStats } from "ntv-torrent";
import { persisted } from "./persist";

/** Persisted user preferences for P2P BitTorrent and external Stremio Streaming Server playback. */
export interface TorrentSettings {
  mode: TorrentMode;
  /** Disk cache budget in MiB (default 2048 = 2 GiB). */
  cacheMaxMb: number;
  /** Maximum upload throughput in KiB/s (default 512; 0 disables upload throttling). */
  maxUploadKbps: number;
  /** Enables BitTorrent DHT peer discovery (default true). */
  dhtEnabled: boolean;
  /** Enables uTP transport alongside TCP (default false). */
  utpEnabled: boolean;
  /** Base URL of an external Stremio Streaming Server (e.g. `http://127.0.0.1:11470`). */
  externalServerUrl: string;
}

/** Default torrent settings matching `ext/ntv-torrent` defaults. */
export const DEFAULT_TORRENT_SETTINGS: TorrentSettings = Object.freeze({
  mode: "embedded",
  cacheMaxMb: 2048,
  maxUploadKbps: 512,
  dhtEnabled: true,
  utpEnabled: false,
  externalServerUrl: "",
});

const STORAGE_KEY = "ntv.torrent-settings.v1";
const MIN_CACHE_MB = 64;
const MAX_CACHE_MB = 131_072;
const MAX_UPLOAD_KBPS = 1_048_576;
const STATS_POLL_MS = 1000;

const state = persisted<TorrentSettings>(STORAGE_KEY, DEFAULT_TORRENT_SETTINGS, parseTorrentSettings);

/** Whether startup hydration from Storage has finished. */
export const torrentSettingsLoaded = (): boolean => state.loaded();

/** Current torrent settings (subscribed where read). */
export const torrentSettings = (): TorrentSettings => state.get();

function sanitizeMode(value: unknown, fallback: TorrentMode): TorrentMode {
  return value === "embedded" || value === "external" ? value : fallback;
}

function sanitizeCacheMaxMb(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return rounded >= MIN_CACHE_MB && rounded <= MAX_CACHE_MB ? rounded : fallback;
}

function sanitizeMaxUploadKbps(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  return rounded >= 0 && rounded <= MAX_UPLOAD_KBPS ? rounded : fallback;
}

function sanitizeExternalUrl(value: unknown, fallback: string): string {
  return typeof value === "string" ? value.trim() : fallback;
}

/** Updates persisted torrent settings with validated fields and returns the resulting settings. */
export function updateTorrentSettings(patch: Partial<TorrentSettings>): TorrentSettings {
  let result = untracked(torrentSettings);
  state.update((prev) => {
    const next: TorrentSettings = {
      mode: patch.mode !== undefined ? sanitizeMode(patch.mode, prev.mode) : prev.mode,
      cacheMaxMb: patch.cacheMaxMb !== undefined ? sanitizeCacheMaxMb(patch.cacheMaxMb, prev.cacheMaxMb) : prev.cacheMaxMb,
      maxUploadKbps:
        patch.maxUploadKbps !== undefined ? sanitizeMaxUploadKbps(patch.maxUploadKbps, prev.maxUploadKbps) : prev.maxUploadKbps,
      dhtEnabled: typeof patch.dhtEnabled === "boolean" ? patch.dhtEnabled : prev.dhtEnabled,
      utpEnabled: typeof patch.utpEnabled === "boolean" ? patch.utpEnabled : prev.utpEnabled,
      externalServerUrl:
        patch.externalServerUrl !== undefined
          ? sanitizeExternalUrl(patch.externalServerUrl, prev.externalServerUrl)
          : prev.externalServerUrl,
    };
    const unchanged =
      next.mode === prev.mode &&
      next.cacheMaxMb === prev.cacheMaxMb &&
      next.maxUploadKbps === prev.maxUploadKbps &&
      next.dhtEnabled === prev.dhtEnabled &&
      next.utpEnabled === prev.utpEnabled &&
      next.externalServerUrl === prev.externalServerUrl;
    result = unchanged ? prev : next;
    return result;
  });
  return result;
}

/** Resets torrent settings back to defaults. */
export function resetTorrentSettings(): void {
  state.set({ ...DEFAULT_TORRENT_SETTINGS });
}

/** Converts UI `TorrentSettings` into a native `TorrentConfig` payload for `Torrent.configure`. */
export function toTorrentConfig(settings: TorrentSettings, cacheDir?: string): TorrentConfig {
  const externalUrl = settings.externalServerUrl.trim();
  return {
    ...(cacheDir !== undefined ? { cacheDir } : {}),
    cacheMaxBytes: Math.round(settings.cacheMaxMb) * 1024 * 1024,
    maxUploadKbps: Math.max(0, Math.round(settings.maxUploadKbps)),
    dhtEnabled: settings.dhtEnabled,
    utpEnabled: settings.utpEnabled,
    externalServerUrl: externalUrl ? externalUrl : null,
  };
}

/** Pushes the current `torrentSettings()` into the native `Torrent` module without starting P2P threads. */
export async function applyTorrentConfig(cacheDir?: string): Promise<void> {
  const current = untracked(torrentSettings);
  await Torrent.configure(toTorrentConfig(current, cacheDir));
}

// ---------------------------------------------------------------- Active stream handle & 1 Hz stats polling

const activeHandle = signal<StreamHandle | null>(null);
const activeStats = signal<TorrentStats | null>(null);

let pollGeneration = 0;
let pollTimer: ReturnType<typeof setTimeout> | undefined;

function clearPollTimer(): void {
  if (pollTimer !== undefined) {
    clearTimeout(pollTimer);
    pollTimer = undefined;
  }
}

async function pollStatsOnce(handleId: string, gen: number): Promise<void> {
  try {
    const snapshot = await Torrent.stats(handleId);
    if (gen !== pollGeneration) return;
    if (snapshot === null) {
      activeStats.set(null);
      clearPollTimer();
      return;
    }
    activeStats.set(snapshot);
  } catch (e) {
    if (gen !== pollGeneration) return;
    console.warn(`ntv.torrent: polling stats for ${handleId} failed`, e);
  }
  if (gen !== pollGeneration) return;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void pollStatsOnce(handleId, gen);
  }, STATS_POLL_MS);
}

/** Active torrent stream handle currently attached to playback, or null (subscribed where read). */
export const activeTorrentHandle = (): StreamHandle | null => activeHandle();

/** Latest 1 Hz transfer stats snapshot for `activeTorrentHandle()`, or null (subscribed where read). */
export const activeTorrentStats = (): TorrentStats | null => activeStats();

/**
 * Sets or clears the active torrent stream handle and manages its 1 Hz stats polling lifecycle.
 * Passing `null` immediately cancels polling and clears `activeTorrentStats()`.
 */
export function setActiveTorrentHandle(handle: StreamHandle | null): void {
  const prev = untracked(activeHandle);
  const sameId = prev !== null && handle !== null && prev.handleId === handle.handleId;
  pollGeneration += 1;
  clearPollTimer();
  const gen = pollGeneration;

  batch(() => {
    activeHandle.set(handle);
    if (!sameId) activeStats.set(null);
  });

  if (handle !== null) {
    void pollStatsOnce(handle.handleId, gen);
  }
}

/** Stops the active torrent stream (if any), clears reactive state, and revokes its loopback URL token. */
export async function stopActiveTorrent(deleteFiles = false): Promise<void> {
  const current = untracked(activeHandle);
  setActiveTorrentHandle(null);
  if (!current) return;
  await Torrent.stop(current.handleId, deleteFiles);
}

/** Pauses transfers on the active torrent stream (no-op when no handle is active). */
export async function pauseActiveTorrent(): Promise<void> {
  const current = untracked(activeHandle);
  if (!current) return;
  const gen = pollGeneration;
  await Torrent.pause(current.handleId);
  if (gen !== pollGeneration) return;
  try {
    const snapshot = await Torrent.stats(current.handleId);
    if (gen === pollGeneration) activeStats.set(snapshot);
  } catch {
    // Next 1 Hz tick will refresh.
  }
}

/** Resumes transfers on the active torrent stream (no-op when no handle is active). */
export async function resumeActiveTorrent(): Promise<void> {
  const current = untracked(activeHandle);
  if (!current) return;
  const gen = pollGeneration;
  await Torrent.resume(current.handleId);
  if (gen !== pollGeneration) return;
  try {
    const snapshot = await Torrent.stats(current.handleId);
    if (gen === pollGeneration) activeStats.set(snapshot);
  } catch {
    // Next 1 Hz tick will refresh.
  }
}

// ---------------------------------------------------------------- Storage validation

function parseTorrentSettings(raw: unknown): TorrentSettings | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  return {
    mode: sanitizeMode(v.mode, DEFAULT_TORRENT_SETTINGS.mode),
    cacheMaxMb: sanitizeCacheMaxMb(v.cacheMaxMb, DEFAULT_TORRENT_SETTINGS.cacheMaxMb),
    maxUploadKbps: sanitizeMaxUploadKbps(v.maxUploadKbps, DEFAULT_TORRENT_SETTINGS.maxUploadKbps),
    dhtEnabled: typeof v.dhtEnabled === "boolean" ? v.dhtEnabled : DEFAULT_TORRENT_SETTINGS.dhtEnabled,
    utpEnabled: typeof v.utpEnabled === "boolean" ? v.utpEnabled : DEFAULT_TORRENT_SETTINGS.utpEnabled,
    externalServerUrl: sanitizeExternalUrl(v.externalServerUrl, DEFAULT_TORRENT_SETTINGS.externalServerUrl),
  };
}
