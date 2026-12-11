// Device-local WebDAV sync settings ("ntv.sync.v1") and reactive runtime sync status.
// Never included in exported backups or WebDAV sync payloads (strictly device-local).
import { computed, signal, untracked } from "nsh";
import { persisted } from "./persist";

export const SYNC_STORAGE_KEY = "ntv.sync.v1";
/** Minimum interval between automatic background WebDAV syncs (5 minutes). */
export const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_SYNC_PATH = "ntv-sync.json";
export const DEFAULT_ENCRYPTED_SYNC_PATH = "ntv-sync.ntvbak";

/** Persisted device-local WebDAV sync settings and last sync metadata. */
export interface SyncConfig {
  enabled: boolean;
  autoSync: boolean;
  url: string;
  username: string;
  password: string;
  path: string;
  includeCredentials: boolean;
  encrypted: boolean;
  lastSyncAt: number | null;
  lastEtag: string | null;
  lastError: string | null;
}

/** Transient in-memory sync activity state (not persisted). */
export type SyncRunStatus = "idle" | "syncing" | "testing";

export const DEFAULT_SYNC_CONFIG: SyncConfig = Object.freeze({
  enabled: false,
  autoSync: false,
  url: "",
  username: "",
  password: "",
  path: DEFAULT_SYNC_PATH,
  includeCredentials: false,
  encrypted: false,
  lastSyncAt: null,
  lastEtag: null,
  lastError: null,
});

const state = persisted<SyncConfig>(SYNC_STORAGE_KEY, DEFAULT_SYNC_CONFIG, parseSyncConfig);
const runtimeStatus = signal<SyncRunStatus>("idle");
let lastAttemptAt: number | null = null;

/** Whether startup hydration from Storage has finished. */
export const syncConfigLoaded = (): boolean => state.loaded();

/** Current persisted WebDAV sync configuration (subscribed where read). */
export const syncConfig = (): SyncConfig => state.get();

/** Current in-memory runtime sync status (subscribed where read). */
export const syncStatus = (): SyncRunStatus => runtimeStatus();

/** Whether a sync or connection test is currently running (equality-deduplicated). */
export const isSyncBusy = computed(() => runtimeStatus() !== "idle");

/** Updates the transient runtime sync status. */
export function setSyncStatus(status: SyncRunStatus): void {
  if (untracked(runtimeStatus) !== status) runtimeStatus.set(status);
}

/** Resolves the effective remote file path under the configured WebDAV base URL. */
export function effectiveSyncPath(cfg: Pick<SyncConfig, "path" | "encrypted"> = untracked(syncConfig)): string {
  const trimmed = cfg.path.trim();
  if (trimmed) return trimmed;
  return cfg.encrypted ? DEFAULT_ENCRYPTED_SYNC_PATH : DEFAULT_SYNC_PATH;
}

/** Updates persisted sync configuration fields and returns the resulting config. */
export function updateSyncConfig(patch: Partial<SyncConfig>): SyncConfig {
  let result = untracked(syncConfig);
  const connectionChanged =
    patch.url !== undefined ||
    patch.username !== undefined ||
    patch.password !== undefined ||
    patch.path !== undefined ||
    patch.enabled !== undefined ||
    patch.autoSync !== undefined;

  state.update((prev) => {
    const next: SyncConfig = {
      enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
      autoSync: typeof patch.autoSync === "boolean" ? patch.autoSync : prev.autoSync,
      url: typeof patch.url === "string" ? patch.url.trim() : prev.url,
      username: typeof patch.username === "string" ? patch.username.trim() : prev.username,
      // Do not trim passwords: leading/trailing whitespace may be significant.
      password: typeof patch.password === "string" ? patch.password : prev.password,
      path: typeof patch.path === "string" ? patch.path.trim() : prev.path,
      includeCredentials: typeof patch.includeCredentials === "boolean" ? patch.includeCredentials : prev.includeCredentials,
      encrypted: typeof patch.encrypted === "boolean" ? patch.encrypted : prev.encrypted,
      lastSyncAt: patch.lastSyncAt !== undefined ? sanitizeTimestamp(patch.lastSyncAt, prev.lastSyncAt) : prev.lastSyncAt,
      lastEtag: patch.lastEtag !== undefined ? sanitizeOptionalString(patch.lastEtag) : prev.lastEtag,
      lastError: patch.lastError !== undefined ? sanitizeOptionalString(patch.lastError) : prev.lastError,
    };

    const unchanged =
      next.enabled === prev.enabled &&
      next.autoSync === prev.autoSync &&
      next.url === prev.url &&
      next.username === prev.username &&
      next.password === prev.password &&
      next.path === prev.path &&
      next.includeCredentials === prev.includeCredentials &&
      next.encrypted === prev.encrypted &&
      next.lastSyncAt === prev.lastSyncAt &&
      next.lastEtag === prev.lastEtag &&
      next.lastError === prev.lastError;

    result = unchanged ? prev : next;
    return result;
  });

  if (connectionChanged) lastAttemptAt = null;
  return result;
}

/** Records a successful sync completion, updating timestamp/ETag and clearing any prior error. */
export function recordSyncSuccess(options: { syncedAt?: number; etag?: string | null } = {}): void {
  const syncedAt = options.syncedAt ?? Date.now();
  lastAttemptAt = syncedAt;
  state.update((prev) => ({
    ...prev,
    lastSyncAt: syncedAt,
    lastEtag: options.etag !== undefined ? sanitizeOptionalString(options.etag) : prev.lastEtag,
    lastError: null,
  }));
}

/** Records a failed sync attempt so auto-sync backs off for the throttle window. */
export function recordSyncError(error: string, at = Date.now()): void {
  lastAttemptAt = at;
  const trimmed = error.trim();
  state.update((prev) => ({
    ...prev,
    lastError: trimmed || prev.lastError,
  }));
}

/** Clears the stored last sync error without changing sync timestamps. */
export function clearSyncError(): void {
  state.update((prev) => (prev.lastError === null ? prev : { ...prev, lastError: null }));
}

/** Resets WebDAV sync configuration and transient status back to clean defaults. */
export function resetSyncConfig(): void {
  lastAttemptAt = null;
  runtimeStatus.set("idle");
  state.set({ ...DEFAULT_SYNC_CONFIG });
}

/**
 * Returns whether an automatic background sync is allowed to run at `now` (ms).
 * Enforces opt-in flags, non-empty endpoint URL, idle runtime state, and the 5-minute throttle interval.
 */
export function canAutoSync(now = Date.now()): boolean {
  const cfg = untracked(syncConfig);
  if (!cfg.enabled || !cfg.autoSync || !cfg.url.trim()) return false;
  if (untracked(runtimeStatus) !== "idle") return false;
  if (cfg.lastSyncAt !== null && now - cfg.lastSyncAt < AUTO_SYNC_INTERVAL_MS) return false;
  if (lastAttemptAt !== null && now - lastAttemptAt < AUTO_SYNC_INTERVAL_MS) return false;
  return true;
}

// ---------------------------------------------------------------- Storage validation

function sanitizeTimestamp(value: unknown, fallback: number | null): number | null {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function sanitizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function parseSyncConfig(raw: unknown): SyncConfig | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    autoSync: v.autoSync === true,
    url: typeof v.url === "string" ? v.url.trim() : DEFAULT_SYNC_CONFIG.url,
    username: typeof v.username === "string" ? v.username.trim() : DEFAULT_SYNC_CONFIG.username,
    password: typeof v.password === "string" ? v.password : DEFAULT_SYNC_CONFIG.password,
    path: typeof v.path === "string" ? v.path.trim() : DEFAULT_SYNC_CONFIG.path,
    includeCredentials: v.includeCredentials === true,
    encrypted: v.encrypted === true,
    lastSyncAt: sanitizeTimestamp(v.lastSyncAt, null),
    lastEtag: sanitizeOptionalString(v.lastEtag),
    lastError: sanitizeOptionalString(v.lastError),
  };
}
