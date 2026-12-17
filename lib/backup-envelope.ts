// Versioned backup envelope creation, strict schema validation, secret stripping, and single-batch reactive restore.
// Pure TypeScript domain module: imports every syncable store so the reactive registry in `store/persist.ts`
// always knows all 17 syncable keys even before individual pages mount.
import { batch, untracked } from "nsh";
import { type PluginManifest, Plugins, Stremio } from "ntv-native";
// Side-effect imports ensure every syncable store registers in `store/persist.ts` before snapshot/restore.
import "../store/bindings";
import "../store/catalog";
import {
  exportFavoriteTombstones,
  type FavoriteTombstones,
  parseFavoriteTombstones,
  restoreFavoriteTombstones,
} from "../store/favorites";
import "../store/history";
import "../store/indexes";
import type { Instance } from "../store/instances";
import "../store/language";
import "../store/library";
import type { LibraryRoot } from "../store/library";
import {
  exportManualMatches,
  type ManualMatch,
  manualMatchesUpdatedAt,
  parseManualMatches,
  restoreManualMatches,
} from "../store/library-index";
import {
  parsePersistedValue,
  restorePersistedMap,
  snapshotPersistedKeys,
  snapshotPersistedUpdatedAt,
} from "../store/persist";
import "../store/player-prefs";
import { allPlugins } from "../store/plugins";
import "../store/resolvers";
import "../store/settings";
import type { StremioAddonInstance } from "../store/stremio";
import "../store/stremio-catalogs";
import "../store/subscriptions";
import "../store/theme";
import "../store/torrent";
import { mergeBackupPayloads } from "./backup-merge";

export const BACKUP_FORMAT = "ntv-backup" as const;
export const BACKUP_VERSION = 1 as const;
/** Upper bound on accepted backup JSON payloads (matches native crypto/WebDAV 16 MiB cap). */
export const MAX_BACKUP_JSON_BYTES = 16 * 1024 * 1024;

/** Always-synced user data & configuration keys (14 keys). */
export const ALWAYS_SYNCED_KEYS = [
  "ntv.history.v3",
  "ntv.favorites.v3",
  "ntv.player.v1",
  "ntv.bindings.v2",
  "ntv.plugins.v1",
  "ntv.plugin-indexes.v1",
  "ntv.stremio-home.v1",
  "ntv.catalog.v1",
  "ntv.resolvers.v1",
  "ntv.theme.v1",
  "ntv.appearance.v1",
  "ntv.language.v1",
  "ntv.torrent-settings.v1",
  "ntv.library.v1",
] as const;

/** Store keys that may carry passwords, API tokens, cookies, or configured Debrid URLs (3 keys). */
export const SECRET_BEARING_KEYS = [
  "ntv.instances.v1",
  "ntv.plugin-settings.v1",
  "ntv.stremio-addons.v1",
] as const;

/** Complete allowlist of all 17 syncable Storage keys. */
export const SYNCABLE_STORE_KEYS = [...ALWAYS_SYNCED_KEYS, ...SECRET_BEARING_KEYS] as const;

/** Device-local ephemeral keys that are NEVER exported or overwritten by backups. */
export const DEVICE_LOCAL_KEYS = [
  "ntv.imdb-bridge.v1",
  "ntv.update.v1",
  "ntv.sync.v1",
  "ntv.tv-mode.v1",
] as const;

export type SyncableStoreKey = (typeof SYNCABLE_STORE_KEYS)[number];

const SYNCABLE_KEY_SET: ReadonlySet<string> = new Set(SYNCABLE_STORE_KEYS);
const BASE64_PATTERN = /^[A-Za-z0-9+/=_-]+$/;
const MIN_KDF_ITERATIONS = 10_000;
const MAX_KDF_ITERATIONS = 10_000_000;

export interface CreateBackupOptions {
  /** Whether to include secret fields, tokens, and secret Stremio addon URLs (default `false`). */
  includeCredentials?: boolean;
  /** Injectable timestamp (ms) for deterministic testing; defaults to `Date.now()`. */
  now?: number;
}

/** Plain (unencrypted) NTV v1 backup payload. */
export interface BackupPayload {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  encrypted: false;
  exportedAt: number;
  includeCredentials: boolean;
  stores: Partial<Record<SyncableStoreKey, unknown>>;
  /** Per-store last local/synced mutation timestamps (ms); `0` marks an untouched store. Falls back to `exportedAt` when omitted. */
  storeUpdatedAt?: Partial<Record<SyncableStoreKey, number>>;
  manualMatches: Record<string, ManualMatch>;
  /** Last local/synced mutation timestamp (ms) of `manualMatches`; `0` when untouched. Falls back to `exportedAt` when omitted. */
  manualMatchesUpdatedAt?: number;
  favoriteTombstones: FavoriteTombstones;
}

/** Encrypted `.ntvbak` envelope produced by native PBKDF2-HMAC-SHA256 + AES-256-GCM encryption. */
export interface EncryptedBackupEnvelope {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  encrypted: true;
  kdf: "pbkdf2-sha256";
  iterations: number;
  salt: string;
  nonce: string;
  ciphertext: string;
}

export type ParsedBackup =
  | { kind: "plain"; payload: BackupPayload }
  | { kind: "encrypted"; envelope: EncryptedBackupEnvelope };

export type BackupParseErrorCode =
  | "payload_too_large"
  | "invalid_json"
  | "invalid_envelope"
  | "unsupported_format"
  | "unsupported_version"
  | "invalid_encrypted_envelope"
  | "invalid_stores"
  | "invalid_manual_matches"
  | "invalid_favorite_tombstones";

export class BackupParseError extends Error {
  readonly code: BackupParseErrorCode;

  constructor(code: BackupParseErrorCode, message: string) {
    super(message);
    this.name = "BackupParseError";
    this.code = code;
  }
}

export type ApplyBackupMode = "replace" | "merge";

export interface ApplyBackupOptions {
  /** Injectable timestamp (ms) for tombstone pruning & merge; defaults to `Date.now()`. */
  now?: number;
}

export interface ApplyBackupResult {
  mode: ApplyBackupMode;
  restoredKeys: string[];
  skippedKeys: string[];
  manualMatchCount: number;
  favoriteTombstoneCount: number;
}

/**
 * Snapshots all 16 syncable stores, library manual matches, and active 90-day favorite deletion tombstones
 * into a clean versioned `BackupPayload`.
 *
 * When `includeCredentials` is `false` (the default), all `@field secret`, `@setting secret`,
 * login credential fields, and secret-bearing Stremio addon URLs are stripped before returning.
 */
export function createBackupPayload(options: CreateBackupOptions = {}): BackupPayload {
  const includeCredentials = options.includeCredentials === true;
  const now = options.now ?? Date.now();

  const rawStores = snapshotPersistedKeys(SYNCABLE_STORE_KEYS);
  const rawUpdatedAt = snapshotPersistedUpdatedAt(SYNCABLE_STORE_KEYS);
  const stores: Partial<Record<SyncableStoreKey, unknown>> = {};
  const storeUpdatedAt: Partial<Record<SyncableStoreKey, number>> = {};
  for (const key of SYNCABLE_STORE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawStores, key)) {
      stores[key] = key === "ntv.library.v1" ? normalizeLibraryStore(rawStores[key]) : rawStores[key];
      storeUpdatedAt[key] = rawUpdatedAt[key] ?? 0;
    }
  }

  const full: BackupPayload = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    encrypted: false,
    exportedAt: now,
    includeCredentials: true,
    stores,
    storeUpdatedAt,
    manualMatches: exportManualMatches(),
    manualMatchesUpdatedAt: manualMatchesUpdatedAt(),
    favoriteTombstones: exportFavoriteTombstones(now),
  };

  return includeCredentials ? full : stripBackupSecrets(full);
}

/**
 * Returns a credential-free copy of `payload` (`includeCredentials: false`) without mutating the input:
 * - `ntv.instances.v1`: strips `@field secret` and instance login fields (fail-closed to `{}` if plugin manifest is unknown).
 * - `ntv.plugin-settings.v1`: strips `@setting secret` and plugin login fields (fail-closed omitting unknown plugins).
 * - `ntv.stremio-addons.v1`: drops addons whose `transportUrl` carries secrets (preserving public addons like Cinemeta/OpenSubtitles)
 *   and scrubs any secret `configureUrl`.
 */
export function stripBackupSecrets(payload: BackupPayload): BackupPayload {
  const manifests = buildManifestMap(payload.stores);
  const nextStores: Partial<Record<SyncableStoreKey, unknown>> = {};

  for (const key of SYNCABLE_STORE_KEYS) {
    const value = payload.stores[key];
    if (value === undefined) continue;
    if (key === "ntv.instances.v1") {
      nextStores[key] = stripInstanceSecrets(value, manifests);
    } else if (key === "ntv.plugin-settings.v1") {
      nextStores[key] = stripPluginSettingSecrets(value, manifests);
    } else if (key === "ntv.stremio-addons.v1") {
      nextStores[key] = stripStremioAddonSecrets(value);
    } else if (key === "ntv.library.v1") {
      nextStores[key] = normalizeLibraryStore(cloneJson(value));
    } else {
      nextStores[key] = cloneJson(value);
    }
  }

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    encrypted: false,
    exportedAt: payload.exportedAt,
    includeCredentials: false,
    stores: nextStores,
    ...(payload.storeUpdatedAt !== undefined ? { storeUpdatedAt: cloneJson(payload.storeUpdatedAt) } : {}),
    manualMatches: cloneJson(payload.manualMatches),
    ...(payload.manualMatchesUpdatedAt !== undefined ? { manualMatchesUpdatedAt: payload.manualMatchesUpdatedAt } : {}),
    favoriteTombstones: cloneJson(payload.favoriteTombstones),
  };
}

/** Serializes a plain `BackupPayload` to compact UTF-8 JSON. */
export function serializeBackupPayload(payload: BackupPayload): string {
  return JSON.stringify(payload);
}

/**
 * Strictly parses, validates, and classifies a raw backup JSON string as either a plain `BackupPayload`
 * or an `EncryptedBackupEnvelope`. Throws `BackupParseError` on any malformed, unsupported, or oversized input.
 */
export function parseBackupPayload(rawJson: string): ParsedBackup {
  if (typeof rawJson !== "string" || !rawJson.trim()) {
    throw new BackupParseError("invalid_json", "Backup content is empty.");
  }
  if (rawJson.length > MAX_BACKUP_JSON_BYTES) {
    throw new BackupParseError("payload_too_large", "Backup payload exceeds maximum size limit.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new BackupParseError("invalid_json", "Backup content is not valid JSON.");
  }

  const obj = asPlainObject(parsed);
  if (!obj) {
    throw new BackupParseError("invalid_envelope", "Backup root must be a JSON object.");
  }
  if (obj.format !== BACKUP_FORMAT) {
    throw new BackupParseError("unsupported_format", `Unsupported backup format: ${String(obj.format)}`);
  }
  if (obj.version !== BACKUP_VERSION) {
    throw new BackupParseError("unsupported_version", `Unsupported backup version: ${String(obj.version)}`);
  }
  if (typeof obj.encrypted !== "boolean") {
    throw new BackupParseError("invalid_envelope", "Backup envelope missing boolean encrypted flag.");
  }

  if (obj.encrypted === true) {
    return { kind: "encrypted", envelope: parseEncryptedEnvelope(obj) };
  }

  return { kind: "plain", payload: parsePlainPayload(obj) };
}

/**
 * Applies a validated `BackupPayload` to all registered live stores, manual matches, and favorite tombstones
 * inside a single atomic reactive `batch()`.
 *
 * - `"replace"`: overwrites synced stores, manual matches, and tombstones directly from `payload`.
 * - `"merge"`: snapshots full local state (preserving local credentials even when `payload.includeCredentials` is `false`),
 *   runs `mergeBackupPayloads(local, payload, now)`, and commits the merged result in one `batch()`.
 */
export function applyBackupPayload(
  payload: BackupPayload,
  mode: ApplyBackupMode,
  options: ApplyBackupOptions = {},
): ApplyBackupResult {
  const now = options.now ?? Date.now();
  const target =
    mode === "merge"
      ? mergeBackupPayloads(createBackupPayload({ includeCredentials: true, now }), payload, now)
      : payload;

  const storesToRestore: Record<string, unknown> = {};
  const storeTimestamps: Record<string, number> = {};
  for (const key of SYNCABLE_STORE_KEYS) {
    const value = target.stores[key];
    if (value === undefined) continue;
    storesToRestore[key] = key === "ntv.library.v1" ? normalizeLibraryStore(cloneJson(value)) : cloneJson(value);
    const keyTs = target.storeUpdatedAt?.[key];
    storeTimestamps[key] =
      typeof keyTs === "number" && Number.isFinite(keyTs) && keyTs >= 0 ? keyTs : target.exportedAt;
  }
  const manualTs =
    typeof target.manualMatchesUpdatedAt === "number" &&
    Number.isFinite(target.manualMatchesUpdatedAt) &&
    target.manualMatchesUpdatedAt >= 0
      ? target.manualMatchesUpdatedAt
      : target.exportedAt;

  let restoredKeys: string[] = [];
  let skippedKeys: string[] = [];
  let manualMatchCount = 0;

  batch(() => {
    const result = restorePersistedMap(storesToRestore, storeTimestamps);
    restoredKeys = result.restored;
    skippedKeys = result.skipped;
    manualMatchCount = restoreManualMatches(target.manualMatches, "replace", manualTs);
    restoreFavoriteTombstones(target.favoriteTombstones, now);
  });

  return {
    mode,
    restoredKeys,
    skippedKeys,
    manualMatchCount,
    favoriteTombstoneCount: Object.keys(exportFavoriteTombstones(now)).length,
  };
}

// ---------------------------------------------------------------- Envelope validation helpers

function parseEncryptedEnvelope(obj: Record<string, unknown>): EncryptedBackupEnvelope {
  if (obj.kdf !== "pbkdf2-sha256") {
    throw new BackupParseError("invalid_encrypted_envelope", "Unsupported backup key derivation function.");
  }
  const iterations = obj.iterations;
  if (
    typeof iterations !== "number" ||
    !Number.isInteger(iterations) ||
    iterations < MIN_KDF_ITERATIONS ||
    iterations > MAX_KDF_ITERATIONS
  ) {
    throw new BackupParseError("invalid_encrypted_envelope", "Invalid PBKDF2 iteration count.");
  }
  const salt = obj.salt;
  const nonce = obj.nonce;
  const ciphertext = obj.ciphertext;
  if (!isBase64Field(salt) || !isBase64Field(nonce) || !isBase64Field(ciphertext)) {
    throw new BackupParseError("invalid_encrypted_envelope", "Encrypted backup is missing valid cryptographic fields.");
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    encrypted: true,
    kdf: "pbkdf2-sha256",
    iterations,
    salt,
    nonce,
    ciphertext,
  };
}

function parsePlainPayload(obj: Record<string, unknown>): BackupPayload {
  const exportedAt = obj.exportedAt;
  if (typeof exportedAt !== "number" || !Number.isFinite(exportedAt) || exportedAt < 0) {
    throw new BackupParseError("invalid_envelope", "Backup payload missing valid exportedAt timestamp.");
  }
  if (typeof obj.includeCredentials !== "boolean") {
    throw new BackupParseError("invalid_envelope", "Backup payload missing boolean includeCredentials flag.");
  }

  const rawStores = asPlainObject(obj.stores);
  if (!rawStores) {
    throw new BackupParseError("invalid_stores", "Backup payload stores must be a plain object.");
  }

  const stores: Partial<Record<SyncableStoreKey, unknown>> = {};
  for (const [key, rawValue] of Object.entries(rawStores)) {
    // Strictly enforce syncable store allowlist; ignore device-local/unknown keys safely.
    if (!SYNCABLE_KEY_SET.has(key)) continue;
    const validated = parsePersistedValue(key, rawValue);
    if (!validated.ok) {
      throw new BackupParseError("invalid_stores", `Invalid data for backup store "${key}".`);
    }
    const storeKey = key as SyncableStoreKey;
    stores[storeKey] = storeKey === "ntv.library.v1" ? normalizeLibraryStore(validated.value) : validated.value;
  }

  let storeUpdatedAt: Partial<Record<SyncableStoreKey, number>> | undefined;
  if (obj.storeUpdatedAt !== undefined) {
    const rawUpdatedAt = asPlainObject(obj.storeUpdatedAt);
    if (!rawUpdatedAt) {
      throw new BackupParseError("invalid_envelope", "Backup payload storeUpdatedAt must be a plain object.");
    }
    storeUpdatedAt = {};
    for (const [key, ts] of Object.entries(rawUpdatedAt)) {
      if (!SYNCABLE_KEY_SET.has(key)) continue;
      if (typeof ts !== "number" || !Number.isFinite(ts) || ts < 0) {
        throw new BackupParseError("invalid_envelope", `Invalid storeUpdatedAt timestamp for "${key}".`);
      }
      storeUpdatedAt[key as SyncableStoreKey] = ts;
    }
  }

  let manualMatchesUpdatedAt: number | undefined;
  if (obj.manualMatchesUpdatedAt !== undefined) {
    if (
      typeof obj.manualMatchesUpdatedAt !== "number" ||
      !Number.isFinite(obj.manualMatchesUpdatedAt) ||
      obj.manualMatchesUpdatedAt < 0
    ) {
      throw new BackupParseError("invalid_envelope", "Invalid manualMatchesUpdatedAt timestamp.");
    }
    manualMatchesUpdatedAt = obj.manualMatchesUpdatedAt;
  }

  const manualMatches = parseManualMatches(obj.manualMatches);
  if (!manualMatches) {
    throw new BackupParseError("invalid_manual_matches", "Backup payload manualMatches must be a plain object.");
  }

  const favoriteTombstones = parseFavoriteTombstones(obj.favoriteTombstones);
  if (!favoriteTombstones) {
    throw new BackupParseError("invalid_favorite_tombstones", "Backup payload favoriteTombstones must be a plain object.");
  }

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    encrypted: false,
    exportedAt,
    includeCredentials: obj.includeCredentials,
    stores,
    ...(storeUpdatedAt !== undefined ? { storeUpdatedAt } : {}),
    manualMatches,
    ...(manualMatchesUpdatedAt !== undefined ? { manualMatchesUpdatedAt } : {}),
    favoriteTombstones,
  };
}

// ---------------------------------------------------------------- Secret stripping helpers

function buildManifestMap(stores: Partial<Record<SyncableStoreKey, unknown>>): Map<string, PluginManifest> {
  const map = new Map<string, PluginManifest>();
  for (const plugin of untracked(allPlugins)) {
    map.set(plugin.manifest.id, plugin.manifest);
  }
  const subs = stores["ntv.plugins.v1"];
  if (Array.isArray(subs)) {
    for (const sub of subs) {
      const source = asPlainObject(sub)?.source;
      if (typeof source !== "string") continue;
      try {
        const manifest = Plugins.manifest(source, "en");
        if (!map.has(manifest.id)) map.set(manifest.id, manifest);
      } catch {
        // Ignore unparseable plugin sources; instances/settings for unknown plugins fail closed.
      }
    }
  }
  return map;
}

function stripInstanceSecrets(raw: unknown, manifests: ReadonlyMap<string, PluginManifest>): Instance[] {
  if (!Array.isArray(raw)) return [];
  const out: Instance[] = [];
  for (const item of raw as Instance[]) {
    const manifest = manifests.get(item.plugin);
    if (!manifest) {
      // Fail-closed: if the plugin manifest is unavailable, never risk exporting unknown secret fields.
      out.push({ ...cloneJson(item), config: {} });
      continue;
    }
    const secretFields = new Set<string>();
    for (const field of manifest.fields) {
      if (field.kind === "secret") secretFields.add(field.name);
    }
    if (manifest.login?.level === "instance") {
      secretFields.add(manifest.login.field);
    }
    const cleanConfig: Record<string, string> = {};
    for (const [k, v] of Object.entries(item.config)) {
      if (!secretFields.has(k)) cleanConfig[k] = v;
    }
    out.push({ ...cloneJson(item), config: cleanConfig });
  }
  return out;
}

function stripPluginSettingSecrets(
  raw: unknown,
  manifests: ReadonlyMap<string, PluginManifest>,
): Record<string, Record<string, string>> {
  const record = asPlainObject(raw);
  if (!record) return {};
  const out: Record<string, Record<string, string>> = {};
  for (const [pluginId, rawSettings] of Object.entries(record)) {
    const settings = asPlainObject(rawSettings);
    if (!settings) continue;
    const manifest = manifests.get(pluginId);
    // Fail-closed: omit settings belonging to unknown/uninstalled plugins so credentials never leak.
    if (!manifest) continue;

    const secretSettings = new Set<string>();
    for (const setting of manifest.settings) {
      if (setting.kind === "secret") secretSettings.add(setting.name);
    }
    if (manifest.login?.level === "plugin") {
      secretSettings.add(manifest.login.field);
    }

    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(settings)) {
      if (typeof v === "string" && !secretSettings.has(k)) clean[k] = v;
    }
    if (Object.keys(clean).length > 0) out[pluginId] = clean;
  }
  return out;
}

function stripStremioAddonSecrets(raw: unknown): StremioAddonInstance[] {
  if (!Array.isArray(raw)) return [];
  const kept: StremioAddonInstance[] = [];
  for (const addon of raw as StremioAddonInstance[]) {
    if (hasSecretStremioTransportUrl(addon)) continue;
    const cloned = cloneJson(addon);
    if (cloned.configureUrl !== null && !isSafePublicStremioUrl(cloned.configureUrl)) {
      cloned.configureUrl = null;
    }
    cloned.order = kept.length;
    kept.push(cloned);
  }
  return kept;
}

function hasSecretStremioTransportUrl(addon: StremioAddonInstance): boolean {
  const canonical = normalizeStremioScheme(addon.transportUrl.trim());
  const liveRedacted = Stremio.redactUrl(addon.transportUrl);
  if (canonical !== liveRedacted) return true;
  const storedRedacted = normalizeStremioScheme(addon.redactedUrl.trim());
  return storedRedacted !== canonical;
}

function isSafePublicStremioUrl(url: string): boolean {
  const canonical = normalizeStremioScheme(url.trim());
  return canonical.length > 0 && Stremio.redactUrl(url) === canonical;
}

function normalizeStremioScheme(url: string): string {
  return url.replace(/^stremio:\/\//i, "https://");
}

function normalizeLibraryStore(raw: unknown): { roots: LibraryRoot[]; scannedAt: null } {
  const obj = asPlainObject(raw);
  const rawRoots = Array.isArray(obj?.roots) ? obj.roots : [];
  const roots: LibraryRoot[] = [];
  for (const item of rawRoots) {
    const r = asPlainObject(item);
    if (!r || typeof r.instance !== "string" || typeof r.path !== "string" || typeof r.name !== "string") continue;
    roots.push({
      instance: r.instance,
      path: r.path,
      name: r.name,
      within: typeof r.within === "string" ? r.within : null,
      scrape: r.scrape !== false,
    });
  }
  return { roots, scannedAt: null };
}

function isBase64Field(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && BASE64_PATTERN.test(value);
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
