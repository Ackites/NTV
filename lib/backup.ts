// Local backup export/import and WebDAV cross-device sync orchestration.
// Coordinates Wave 1C native crypto/WebDAV (`Backup`), Wave 2C Android Downloads/Share (`BackupExport`),
// Wave 1D domain snapshot/merge (`lib/backup-{envelope,merge}.ts`), and device-local sync state (`store/sync.ts`).
import { Clipboard, platform, untracked } from "nsh";
import { Backup, type WebdavConfig, type WebdavTestResult } from "ntv-native";
import { BackupExport } from "ntv-player";
import {
  type ApplyBackupMode,
  type ApplyBackupResult,
  applyBackupPayload,
  BackupParseError,
  type BackupPayload,
  createBackupPayload,
  MAX_BACKUP_JSON_BYTES,
  type ParsedBackup,
  parseBackupPayload,
  serializeBackupPayload,
  stripBackupSecrets,
} from "./backup-envelope";
import { mergeBackupPayloads } from "./backup-merge";
import { errorMessage } from "./error";
import { t } from "./i18n";
import {
  canAutoSync,
  effectiveSyncPath,
  isSyncBusy,
  recordSyncError,
  recordSyncSuccess,
  setSyncStatus,
  type SyncConfig,
  syncConfig,
  syncStatus,
  updateSyncConfig,
} from "../store/sync";

/** Stable sentinel returned by `BackupExport.exportFile` off Android so callers fall back cleanly. */
export const ERR_BACKUP_EXPORT_UNSUPPORTED = "ERR_BACKUP_EXPORT_UNSUPPORTED";

const MAX_BACKUP_MIB = MAX_BACKUP_JSON_BYTES / (1024 * 1024);
const MAX_SYNC_ATTEMPTS = 2;

export interface LocalBackupExportOptions {
  /** Whether to include stored credentials/tokens (requires a non-empty `passphrase`). */
  includeCredentials?: boolean;
  /** Optional passphrase for AES-256-GCM encryption (mandatory when `includeCredentials` is true). */
  passphrase?: string;
  /** Whether to launch the Android Share Sheet after writing to `Downloads/NTV/` (default `true`). */
  share?: boolean;
  /** Injectable timestamp (ms) for deterministic testing; defaults to `Date.now()`. */
  now?: number;
}

export interface LocalBackupExportResult {
  filename: string;
  encrypted: boolean;
  includeCredentials: boolean;
  destination: "android" | "desktop" | "clipboard";
  path: string | null;
  bytes: number;
  shared: boolean;
}

export interface ImportBackupOptions {
  rawText: string;
  passphrase?: string;
  mode: ApplyBackupMode;
  /** Injectable timestamp (ms) for deterministic testing; defaults to `Date.now()`. */
  now?: number;
}

export interface ImportBackupResult extends ApplyBackupResult {
  encrypted: boolean;
  includeCredentials: boolean;
  exportedAt: number;
}

export interface WebdavSyncOptions {
  /** Session passphrase for encrypting/decrypting remote snapshots (falls back to in-memory session cache). */
  passphrase?: string;
  /** Optional cancellation token forwarded to `Backup.webdav*` (cancelled via `Backup.cancel(token)`). */
  token?: string;
  /** Injectable timestamp (ms) for deterministic testing; defaults to `Date.now()`. */
  now?: number;
}

export interface WebdavSyncResult {
  syncedAt: number;
  etag: string | null;
  encrypted: boolean;
  hadRemote: boolean;
  attempts: number;
  restoredKeys: string[];
}

/** In-memory session-only WebDAV sync passphrase (never persisted to Storage or exported in backups). */
let sessionSyncPassphrase = "";

/** Returns the current in-memory WebDAV sync passphrase for this app session. */
export function getSyncPassphrase(): string {
  return sessionSyncPassphrase;
}

/** Updates the in-memory WebDAV sync passphrase for this app session (never written to disk). */
export function setSyncPassphrase(passphrase: string): void {
  sessionSyncPassphrase = passphrase;
}

/** Clears the in-memory WebDAV sync passphrase. */
export function clearSyncPassphrase(): void {
  sessionSyncPassphrase = "";
}

/** Formats a safe timestamped backup filename: `ntv-backup-YYYYMMDD-HHmm.{json,ntvbak}`. */
export function formatBackupFilename(encrypted: boolean, date: Date = new Date()): string {
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}`;
  return `ntv-backup-${stamp}.${encrypted ? "ntvbak" : "json"}`;
}

/** Formats backup parse/crypto/transport errors into concise localized text without leaking secrets. */
export function formatBackupError(error: unknown): string {
  if (error instanceof BackupParseError) {
    if (error.code === "payload_too_large") {
      return t("backup.payload_too_large", { max: MAX_BACKUP_MIB });
    }
    return t("backup.invalidFormat");
  }
  return errorMessage(error);
}

/**
 * Exports local app state as plain `.json` or encrypted `.ntvbak`.
 *
 * Security rule: including credentials without a non-empty passphrase is always rejected so
 * plaintext passwords, tokens, and cookies are never written to Downloads or shared.
 */
export async function exportLocalBackup(options: LocalBackupExportOptions = {}): Promise<LocalBackupExportResult> {
  const includeCredentials = options.includeCredentials === true;
  const passphrase = options.passphrase ?? "";
  const hasPassphrase = passphrase.trim().length > 0;

  if (includeCredentials && !hasPassphrase) {
    throw new Error(t("backup.passphraseRequired"));
  }

  const now = options.now ?? Date.now();
  const payload = createBackupPayload({ includeCredentials, now });
  const plainJson = serializeBackupPayload(payload);
  const content = hasPassphrase ? await Backup.encryptEnvelope(plainJson, passphrase) : plainJson;
  const filename = formatBackupFilename(hasPassphrase, new Date(payload.exportedAt));
  const share = options.share ?? true;

  if (platform.os === "android") {
    try {
      const exported = await BackupExport.exportFile(filename, content, share);
      return {
        filename,
        encrypted: hasPassphrase,
        includeCredentials,
        destination: "android",
        path: exported.path,
        bytes: exported.bytes,
        shared: exported.shared,
      };
    } catch (err) {
      if (!isUnsupportedAndroidExport(err)) throw err;
    }
  }

  if (isDesktopOs(platform.os)) {
    const exported = await Backup.exportLocalFile(filename, content);
    return {
      filename,
      encrypted: hasPassphrase,
      includeCredentials,
      destination: "desktop",
      path: exported.path,
      bytes: exported.bytes,
      shared: false,
    };
  }

  const status = await Clipboard.writeText(content);
  if (status === "failed") {
    throw new Error(t("backup.export_no_dir"));
  }
  return {
    filename,
    encrypted: hasPassphrase,
    includeCredentials,
    destination: "clipboard",
    path: null,
    bytes: utf8ByteLength(content),
    shared: false,
  };
}

/** Inspects a raw backup file string, classifying it as plain or encrypted (throws `BackupParseError` if invalid). */
export function inspectBackupFile(rawText: string): ParsedBackup {
  return parseBackupPayload(rawText);
}

/**
 * Validates, optionally decrypts, and applies a backup file in `"merge"` or `"replace"` mode.
 * Updates all 16 syncable stores, manual matches, and favorite tombstones in one reactive `batch()`.
 */
export async function importBackupFile(options: ImportBackupOptions): Promise<ImportBackupResult> {
  const inspected = inspectBackupFile(options.rawText);
  let payload: BackupPayload;
  let encrypted = false;

  if (inspected.kind === "encrypted") {
    encrypted = true;
    const passphrase = options.passphrase ?? "";
    if (!passphrase.trim()) {
      throw new Error(t("backup.passphraseRequired"));
    }
    const decryptedJson = await Backup.decryptEnvelope(options.rawText, passphrase);
    const decrypted = parseBackupPayload(decryptedJson);
    if (decrypted.kind !== "plain") {
      throw new BackupParseError("invalid_envelope", "Decrypted payload is not a plain backup.");
    }
    payload = decrypted.payload;
  } else {
    payload = inspected.payload;
  }

  const applied = applyBackupPayload(payload, options.mode, { now: options.now });
  return {
    ...applied,
    encrypted,
    includeCredentials: payload.includeCredentials,
    exportedAt: payload.exportedAt,
  };
}

/** Tests WebDAV connectivity and credentials via `PROPFIND` (`Depth: 0`). */
export async function testWebdavConnection(
  cfg: Pick<SyncConfig, "url" | "username" | "password"> | WebdavConfig,
  token?: string,
): Promise<WebdavTestResult> {
  if (untracked(isSyncBusy)) {
    return { ok: false, status: null, error: t("backup.syncing") };
  }
  setSyncStatus("testing");
  try {
    return await Backup.webdavTest(
      {
        url: cfg.url.trim(),
        username: cfg.username?.trim() || null,
        password: cfg.password && cfg.password.length > 0 ? cfg.password : null,
      },
      token ?? null,
    );
  } finally {
    if (untracked(syncStatus) === "testing") setSyncStatus("idle");
  }
}

/**
 * Executes a full pull -> deterministic merge -> conditional `If-Match` push cycle against the
 * configured WebDAV endpoint, retrying once on HTTP 412 concurrent modification conflicts.
 *
 * Security invariants:
 * - Refuses to sync credentials without a non-empty passphrase.
 * - Preserves local secrets untouched when `includeCredentials` is `false`, while stripping all
 *   secrets before uploading to WebDAV.
 * - Never downgrades an encrypted remote backup to plaintext.
 */
export async function syncWebdavNow(options: WebdavSyncOptions = {}): Promise<WebdavSyncResult> {
  const cfg = untracked(syncConfig);
  const nowBase = options.now ?? Date.now();
  const passphrase = options.passphrase !== undefined ? options.passphrase : sessionSyncPassphrase;
  const hasPassphrase = passphrase.trim().length > 0;

  if (!cfg.url.trim()) {
    const msg = t("backup.webdav_url_empty");
    recordSyncError(msg, nowBase);
    throw new Error(msg);
  }
  if ((cfg.includeCredentials || cfg.encrypted) && !hasPassphrase) {
    const msg = t("backup.passphraseRequired");
    recordSyncError(msg, nowBase);
    throw new Error(msg);
  }
  if (untracked(isSyncBusy)) {
    throw new Error(t("backup.syncing"));
  }

  const baseEncrypted = cfg.includeCredentials || cfg.encrypted || hasPassphrase;
  const reqBase = {
    url: cfg.url.trim(),
    username: cfg.username.trim() || null,
    password: cfg.password.length > 0 ? cfg.password : null,
    path: effectiveSyncPath({ path: cfg.path, encrypted: baseEncrypted }),
    encrypted: baseEncrypted,
  };

  setSyncStatus("syncing");
  try {
    for (let attempt = 1; attempt <= MAX_SYNC_ATTEMPTS; attempt++) {
      const now = options.now ?? Date.now();
      const pull = await Backup.webdavPull(reqBase, options.token ?? null);

      // Always snapshot local WITH credentials so merging a credential-stripped remote payload
      // never erases local passwords, tokens, cookies, or Debrid addons.
      const fullLocal = createBackupPayload({ includeCredentials: true, now });

      let mergedLocal: BackupPayload = fullLocal;
      let hadRemote = false;
      let remoteWasEncrypted = false;

      if (pull.exists && pull.content != null) {
        hadRemote = true;
        const inspected = parseBackupPayload(pull.content);
        let remotePayload: BackupPayload;
        if (inspected.kind === "encrypted") {
          remoteWasEncrypted = true;
          if (!hasPassphrase) {
            throw new Error(t("backup.passphraseRequired"));
          }
          const decryptedJson = await Backup.decryptEnvelope(pull.content, passphrase);
          const decrypted = parseBackupPayload(decryptedJson);
          if (decrypted.kind !== "plain") {
            throw new BackupParseError("invalid_envelope", "Decrypted remote backup is not a plain payload.");
          }
          remotePayload = decrypted.payload;
        } else {
          remotePayload = inspected.payload;
        }

        mergedLocal = mergeBackupPayloads(fullLocal, remotePayload, now);
      }

      const outboundPayload = cfg.includeCredentials ? mergedLocal : stripBackupSecrets(mergedLocal);
      const outboundPlainJson = serializeBackupPayload(outboundPayload);
      const shouldEncrypt = baseEncrypted || remoteWasEncrypted;
      if (shouldEncrypt && !hasPassphrase) {
        throw new Error(t("backup.passphraseRequired"));
      }
      const outboundContent = shouldEncrypt
        ? await Backup.encryptEnvelope(outboundPlainJson, passphrase)
        : outboundPlainJson;

      const push = await Backup.webdavPush(
        {
          ...reqBase,
          encrypted: shouldEncrypt,
          content: outboundContent,
          expectedEtag: pull.exists ? (pull.etag ?? null) : null,
        },
        options.token ?? null,
      );

      if (push.conflict) {
        if (attempt < MAX_SYNC_ATTEMPTS) continue;
        throw new Error(t("backup.syncConflict"));
      }

      let restoredKeys: string[] = [];
      if (hadRemote) {
        // Apply converged state locally in one reactive batch(); local secrets remain intact in `mergedLocal`.
        const applied = applyBackupPayload(mergedLocal, "replace", { now });
        restoredKeys = applied.restoredKeys;
      }

      const etag = push.etag ?? null;
      if (shouldEncrypt && !cfg.encrypted) {
        updateSyncConfig({ encrypted: true });
      }
      recordSyncSuccess({ syncedAt: now, etag });
      return {
        syncedAt: now,
        etag,
        encrypted: shouldEncrypt,
        hadRemote,
        attempts: attempt,
        restoredKeys,
      };
    }

    throw new Error(t("backup.syncConflict"));
  } catch (err) {
    const msg = formatBackupError(err);
    recordSyncError(msg, options.now ?? Date.now());
    throw new Error(msg);
  } finally {
    if (untracked(syncStatus) === "syncing") setSyncStatus("idle");
  }
}

/**
 * Opportunistic background WebDAV sync entry point for `App.tsx` (e.g. on app active).
 * Honors opt-in `enabled && autoSync` and the 5-minute throttle in `store/sync.ts`, silently
 * skipping if busy or if credentials/encryption require a passphrase not in session memory.
 */
export async function maybeAutoSync(options: { now?: number } = {}): Promise<boolean> {
  const now = options.now ?? Date.now();
  if (!canAutoSync(now)) return false;

  const cfg = untracked(syncConfig);
  if ((cfg.includeCredentials || cfg.encrypted) && !sessionSyncPassphrase.trim()) {
    return false;
  }

  try {
    await syncWebdavNow({ passphrase: sessionSyncPassphrase, now });
    return true;
  } catch {
    return false;
  }
}

function isUnsupportedAndroidExport(err: unknown): boolean {
  return errorMessage(err).includes(ERR_BACKUP_EXPORT_UNSUPPORTED);
}

function isDesktopOs(os: string): boolean {
  return os === "macos" || os === "windows" || os === "linux";
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}
