// Comprehensive unit and headless UI tests for Batch 1 Wave 2C (`b1-backup-ui`):
// - Local backup export/import (plain & AES-256-GCM encrypted), strict passphrase enforcement with credentials
// - Platform export routing (Android Downloads+Share via BackupExport, Desktop Backup.exportLocalFile, Web Clipboard)
// - WebDAV sync orchestration (PROPFIND test, pull-merge-push, HTTP 412 conflict retry, secret preservation, auto-sync)
// - BackupSync page interactions in EN & ZH + strict zero-explanatory-copy compliance.
import { setLocale } from "nsh/i18n";
import { expect, open, type OpenOptions, test } from "nsh/test";
import { Backup, type WebdavFileRequest, type WebdavPushRequest } from "ntv-native";
import { Texts } from "ntv-player";
import {
  clearSyncPassphrase,
  exportLocalBackup,
  formatBackupFilename,
  getSyncPassphrase,
  importBackupFile,
  inspectBackupFile,
  maybeAutoSync,
  setSyncPassphrase,
} from "../lib/backup";
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  BackupParseError,
  type BackupPayload,
  createBackupPayload,
  serializeBackupPayload,
} from "../lib/backup-envelope";
import { allFavorites, clearFavorites, clearFavoriteTombstones, toggleFavorite } from "../store/favorites";
import { allHistory, clearHistory, type HistoryEntry, recordHistory } from "../store/history";
import { addInstance, allInstances, removeInstance } from "../store/instances";
import { setLanguageChoice } from "../store/language";
import { clearPersistedUpdatedAt, restorePersistedMap } from "../store/persist";
import { playbackRate, setPlaybackRate } from "../store/player-prefs";
import type { MediaSnapshot } from "../store/snapshot";
import {
  AUTO_SYNC_INTERVAL_MS,
  resetSyncConfig,
  type SyncConfig,
  updateSyncConfig,
} from "../store/sync";

const encoder = new TextEncoder();

function openBackupScreen(options: OpenOptions = {}) {
  return open("./backup-sync-harness.tsx", {
    locale: "en-US",
    ...options,
  });
}

function snap(id: string, title = id): MediaSnapshot {
  return {
    catalog: "douban",
    id,
    title,
    poster: null,
    backdrop: null,
    year: "2025",
    rating: 8.6,
  };
}

function makeHistory(id: string, title: string, updatedAt: number): HistoryEntry {
  return {
    media: snap(id, title),
    instance: "inst-1",
    itemId: id,
    lineName: "HD",
    episodeIndex: 0,
    episodeName: "EP1",
    position: 420,
    duration: 3600,
    updatedAt,
  };
}

function makePayload(overrides: Partial<BackupPayload> = {}): BackupPayload {
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    encrypted: false,
    exportedAt: 1_800_000_000_000,
    includeCredentials: false,
    stores: {},
    manualMatches: {},
    favoriteTombstones: {},
    ...overrides,
  };
}

/** Asserts that no rendered UI text violates the zero-explanatory-copy rule. */
function assertNoExplanatoryCopy(texts: readonly string[]) {
  const forbidden = [
    /\byou can\b/i,
    /\btap to\b/i,
    /\bclick here\b/i,
    /\ballows you\b/i,
    /\bused to\b/i,
    /\bplease enter\b/i,
    /\brecommended\b/i,
    /\bkeep your\b/i,
    /你可以/,
    /点击此处/,
    /用于同步/,
    /在这里可以/,
    /请妥善保管/,
  ];
  for (const text of texts) {
    for (const pattern of forbidden) {
      expect(pattern.test(text)).toBe(false);
    }
    expect(text.length).toBeLessThan(120);
  }
}

function resetDirectUnitState() {
  clearHistory();
  clearFavorites();
  clearFavoriteTombstones();
  setPlaybackRate(1);
  setLanguageChoice("system");
  for (const inst of allInstances()) removeInstance(inst.id);
  restorePersistedMap({
    "ntv.bindings.v2": {},
    "ntv.player.v1": {
      rate: 1,
      resizeMode: "fit",
      decoderMode: "auto",
      quality: "auto",
      subtitleSize: "normal",
      subtitleBox: false,
      skips: {},
    },
  });
  clearPersistedUpdatedAt();
  resetSyncConfig();
  clearSyncPassphrase();
}

// ---------------------------------------------------------------- 1. Orchestrator unit tests (real native crypto)

test("lib/backup: filename formatting, passphrase enforcement, real AES-256-GCM round-trip, and maybeAutoSync guards", async () => {
  setLocale("en-US");
  Texts.setLanguage("en");
  resetDirectUnitState();
  try {
    const fixedDate = new Date(2026, 11, 11, 9, 5); // 2026-12-11 09:05 local
    expect(formatBackupFilename(false, fixedDate)).toBe("ntv-backup-20261211-0905.json");
    expect(formatBackupFilename(true, fixedDate)).toBe("ntv-backup-20261211-0905.ntvbak");

    // Security rule: includeCredentials without passphrase MUST reject before writing anywhere.
    await expect(exportLocalBackup({ includeCredentials: true })).rejects.toThrow("Passphrase required");
    await expect(exportLocalBackup({ includeCredentials: true, passphrase: "   " })).rejects.toThrow(
      "Passphrase required",
    );

    // Seed local data + secret NAS password, create real encrypted envelope via native Rust crypto.
    toggleFavorite(snap("movie/101", "Interstellar"));
    recordHistory(makeHistory("movie/101", "Interstellar", 1_800_000_000_500));
    addInstance("webdav", "Home NAS", {
      url: "https://nas.example/dav/",
      username: "alice",
      password: "NAS_SECRET_PASSWORD_42",
    });
    setPlaybackRate(1.5);

    const fullPayload = createBackupPayload({ includeCredentials: true, now: 1_800_000_001_000 });
    const fullJson = serializeBackupPayload(fullPayload);
    const encryptedText = await Backup.encryptEnvelope(fullJson, "vault-pass-123");

    expect(encryptedText).not.toContain("NAS_SECRET_PASSWORD_42");
    expect(encryptedText).not.toContain("Interstellar");

    const inspectedEncrypted = inspectBackupFile(encryptedText);
    expect(inspectedEncrypted.kind).toBe("encrypted");

    const inspectedPlain = inspectBackupFile(fullJson);
    expect(inspectedPlain.kind).toBe("plain");

    expect(() => inspectBackupFile("not-json")).toThrow(BackupParseError);

    // Clear local state and test encrypted import: missing/wrong passphrase fails; right passphrase restores all.
    resetDirectUnitState();
    expect(allFavorites()).toHaveLength(0);
    expect(allInstances()).toHaveLength(0);

    await expect(importBackupFile({ rawText: encryptedText, mode: "replace" })).rejects.toThrow("Passphrase required");
    await expect(
      importBackupFile({ rawText: encryptedText, passphrase: "wrong-password", mode: "replace" }),
    ).rejects.toThrow("Incorrect passphrase");

    const imported = await importBackupFile({
      rawText: encryptedText,
      passphrase: "vault-pass-123",
      mode: "replace",
      now: 1_800_000_002_000,
    });
    expect(imported.encrypted).toBe(true);
    expect(imported.includeCredentials).toBe(true);
    expect(allFavorites().map((f) => f.media.title)).toEqual(["Interstellar"]);
    expect(allHistory().map((h) => h.media.title)).toEqual(["Interstellar"]);
    expect(playbackRate()).toBe(1.5);
    expect(allInstances()[0]?.config.password).toBe("NAS_SECRET_PASSWORD_42");

    // maybeAutoSync guards: disabled by default -> skips silently.
    expect(await maybeAutoSync({ now: 1_800_000_010_000 })).toBe(false);

    // Enabled + autoSync + includeCredentials WITHOUT session passphrase -> skips silently without error.
    updateSyncConfig({
      enabled: true,
      autoSync: true,
      url: "https://dav.example/ntv/",
      includeCredentials: true,
      encrypted: true,
    });
    clearSyncPassphrase();
    expect(await maybeAutoSync({ now: 1_800_000_010_000 })).toBe(false);

    // Session passphrase getter/setter stays strictly in-memory.
    setSyncPassphrase("ephemeral-secret");
    expect(getSyncPassphrase()).toBe("ephemeral-secret");
    clearSyncPassphrase();
    expect(getSyncPassphrase()).toBe("");
  } finally {
    resetDirectUnitState();
  }
});

// ---------------------------------------------------------------- 2. Android Local Export & Share + Security Enforcement

test("BackupSync UI (Android): enforces passphrase when credentials included, exports encrypted .ntvbak & plain .json via BackupExport", async () => {
  const androidExports: Array<{ filename: string; content: string; share: boolean }> = [];
  const nasSecret = "ANDROID_NAS_SECRET_999";

  const app = await openBackupScreen({
    platform: "android",
    storage: {
      "ntv.instances.v1": JSON.stringify([
        {
          id: "nas-1",
          plugin: "webdav",
          name: "Home NAS",
          config: { url: "https://nas.local/dav/", username: "admin", password: nasSecret },
          enabled: true,
        },
      ]),
      "ntv.favorites.v3": JSON.stringify([{ media: snap("movie/7", "Arrival"), addedAt: 1_750_000_000_000 }]),
    },
    modules: {
      "ntv-player": {
        "BackupExport.exportFile": (filename: string, content: string, share: boolean) => {
          androidExports.push({ filename, content, share });
          return { path: `Downloads/NTV/${filename}`, bytes: content.length, shared: share };
        },
      },
    },
  });

  await app.waitFor("Backup & Sync");
  await app.waitFor("Local Backup");
  await app.waitFor("WebDAV Sync");
  await app.waitFor("role:button[Export & Share]");
  const webdavTop = app.layout("WebDAV Sync")!.y;
  assertNoExplanatoryCopy(app.texts());

  // 1. Plain export (credentials OFF by default): strips NAS password cleanly and invokes Android Share Sheet.
  await app.press("role:button[Export & Share]");
  await app.waitFor("Exported");
  expect(app.layout("WebDAV Sync")!.y).toBe(webdavTop);
  expect(androidExports).toHaveLength(1);
  expect(androidExports[0].filename.endsWith(".json")).toBe(true);
  expect(androidExports[0].share).toBe(true);
  expect(androidExports[0].content).toContain("Arrival");
  expect(androidExports[0].content).not.toContain(nasSecret);
  await app.waitFor(`text:Saved to Downloads/NTV/${androidExports[0].filename}`);

  // 2. Enable "Include credentials" -> requires passphrase + confirmation.
  await app.press("label:Local Backup · Include credentials");
  await app.waitFor("Passphrase required");
  await app.waitFor("label:Local Backup · Confirm passphrase");
  assertNoExplanatoryCopy(app.texts());

  // Attempt export without passphrase -> blocked cleanly, zero calls to BackupExport.
  await app.press("role:button[Export & Share]");
  expect(androidExports).toHaveLength(1);

  // Attempt export with mismatched confirmation -> shows mismatch error, zero calls to BackupExport.
  await app.type("label:Local Backup · Passphrase", "StrongPass!1");
  await app.type("label:Local Backup · Confirm passphrase", "DifferentPass!2");
  await app.waitFor("Passphrases do not match");
  await app.press("role:button[Export & Share]");
  expect(androidExports).toHaveLength(1);

  // Fix confirmation -> encrypts with real native PBKDF2+AES-256-GCM and exports .ntvbak with share: true!
  await app.clear("label:Local Backup · Confirm passphrase");
  await app.type("label:Local Backup · Confirm passphrase", "StrongPass!1");
  await app.press("role:button[Export & Share]");
  await app.waitUntil(() => androidExports.length === 2);

  expect(androidExports[1].filename.endsWith(".ntvbak")).toBe(true);
  expect(androidExports[1].share).toBe(true);
  expect(androidExports[1].content).not.toContain(nasSecret);
  const decrypted = await Backup.decryptEnvelope(androidExports[1].content, "StrongPass!1");
  expect(decrypted).toContain(nasSecret);
  expect(decrypted).toContain("Arrival");
  await app.waitFor(`text:Saved to Downloads/NTV/${androidExports[1].filename}`);
  assertNoExplanatoryCopy(app.texts());
});

// ---------------------------------------------------------------- 3. Desktop & Clipboard Export Fallbacks

test("BackupSync UI (Desktop & Web): routes Desktop to Backup.exportLocalFile and Web to Clipboard fallback", async () => {
  const desktopExports: Array<{ filename: string; content: string }> = [];

  const desktopApp = await openBackupScreen({
    platform: "windows",
    modules: {
      "ntv-native": {
        "Backup.exportLocalFile": (filename: string, content: string) => {
          desktopExports.push({ filename, content });
          return { path: `C:\\Users\\Test\\Downloads\\NTV\\${filename}`, bytes: content.length };
        },
      },
    },
  });

  await desktopApp.waitFor("role:button[Export]");
  await desktopApp.press("role:button[Export]");
  await desktopApp.waitUntil(() => desktopExports.length === 1);
  expect(desktopExports[0].filename.endsWith(".json")).toBe(true);
  await desktopApp.waitFor(`text:Saved to C:\\Users\\Test\\Downloads\\NTV\\${desktopExports[0].filename}`);

  // Web platform falls back cleanly to Clipboard.writeText.
  const webApp = await openBackupScreen({ platform: "web" });
  await webApp.waitFor("role:button[Export]");
  await webApp.press("role:button[Export]");
  await webApp.waitFor("Copied to clipboard");
  assertNoExplanatoryCopy(webApp.texts());
});

// ---------------------------------------------------------------- 4. Local Import UI (Plain Merge + Encrypted Replace + Invalid File)

test("BackupSync UI: Picker import handles plain merge, encrypted passphrase prompt/retry, replace mode, and invalid files", async () => {
  const plainBackup = serializeBackupPayload(
    makePayload({
      exportedAt: 1_800_000_010_000,
      stores: {
        "ntv.favorites.v3": [{ media: snap("movie/remote-1", "Dune"), addedAt: 1_800_000_009_000 }],
      },
    }),
  );

  const encryptedPlain = serializeBackupPayload(
    makePayload({
      exportedAt: 1_800_000_020_000,
      includeCredentials: true,
      stores: {
        "ntv.favorites.v3": [{ media: snap("movie/vault-2", "Blade Runner"), addedAt: 1_800_000_019_000 }],
        "ntv.language.v1": "en",
      },
    }),
  );
  const encryptedBackup = await Backup.encryptEnvelope(encryptedPlain, "open-sesame");

  const app = await openBackupScreen({
    platform: "windows",
    storage: {
      "ntv.favorites.v3": JSON.stringify([{ media: snap("movie/local-0", "Local Film"), addedAt: 1_800_000_001_000 }]),
    },
  });

  await app.waitFor("role:button[Import]");

  // 1. Invalid file -> shows concise localized error without opening confirmation sheet.
  app.onPick(() => [{ name: "broken.json", type: "application/json", data: encoder.encode("{not valid") }]);
  await app.press("role:button[Import]");
  await app.waitFor("Import failed: Invalid backup file");

  // 2. Plain .json file -> opens bottom sheet with Merge selected by default -> merges without losing local favorite!
  app.onPick(() => [{ name: "home.json", type: "application/json", data: encoder.encode(plainBackup) }]);
  await app.press("role:button[Import]");
  await app.waitFor("home.json");
  await app.waitFor("Import mode");
  await app.waitFor("role:button[Confirm]");
  expect(app.count("label:Encrypted backup · Passphrase")).toBe(0);
  assertNoExplanatoryCopy(app.texts());

  await app.press("role:button[Confirm]");
  await app.waitFor("Imported");
  await app.waitUntil(() => {
    const favs = JSON.parse(app.storage()["ntv.favorites.v3"] ?? "[]") as { media: MediaSnapshot }[];
    const ids = favs.map((f) => f.media.id).sort();
    return ids.length === 2 && ids[0] === "movie/local-0" && ids[1] === "movie/remote-1";
  });

  // 3. Encrypted .ntvbak file -> prompts for passphrase; rejects empty & wrong pass; succeeds in Replace mode!
  app.onPick(() => [
    { name: "vault.ntvbak", type: "application/octet-stream", data: encoder.encode(encryptedBackup) },
  ]);
  await app.press("role:button[Import]");
  await app.waitFor("Encrypted backup");
  await app.waitFor("vault.ntvbak");
  await app.waitFor("label:Encrypted backup · Passphrase");

  // Empty passphrase rejected cleanly.
  await app.press("role:button[Confirm]");
  await app.waitFor("Passphrase required");

  // Wrong passphrase rejected cleanly; sheet stays open for retry.
  await app.type("label:Encrypted backup · Passphrase", "wrong-pass");
  await app.press("role:button[Confirm]");
  await app.waitFor("Import failed: Incorrect passphrase or corrupted backup");

  // Switch to Replace mode + enter correct passphrase -> replaces favorites cleanly.
  await app.press("label:Replace");
  await app.clear("label:Encrypted backup · Passphrase");
  await app.type("label:Encrypted backup · Passphrase", "open-sesame");
  await app.press("role:button[Confirm]");
  await app.waitFor("Imported");
  await app.waitUntil(() => {
    const favs = JSON.parse(app.storage()["ntv.favorites.v3"] ?? "[]") as { media: MediaSnapshot }[];
    return favs.length === 1 && favs[0].media.id === "movie/vault-2";
  });
  assertNoExplanatoryCopy(app.texts());
});

// ---------------------------------------------------------------- 5. WebDAV Sync UI: Test, Passphrase Gate, 412 Conflict Retry & Secret Isolation

test("BackupSync UI (WebDAV): tests connection, enforces passphrase with credentials, retries 412 conflict, and preserves local secrets", async () => {
  const localNasSecret = "LOCAL_ONLY_NAS_SECRET_777";
  const remotePassphrase = "sync-master-passphrase";

  // Remote state v1 (pulled on attempt 1) and v2 (updated concurrently before attempt 1 PUT -> 412 -> pulled on attempt 2).
  const remoteV1 = await Backup.encryptEnvelope(
    serializeBackupPayload(
      makePayload({
        exportedAt: 1_800_000_005_000,
        includeCredentials: true,
        stores: {
          "ntv.favorites.v3": [{ media: snap("movie/r1", "Remote V1"), addedAt: 1_800_000_005_000 }],
        },
      }),
    ),
    remotePassphrase,
  );
  const remoteV2 = await Backup.encryptEnvelope(
    serializeBackupPayload(
      makePayload({
        exportedAt: 1_800_000_008_000,
        includeCredentials: true,
        stores: {
          "ntv.favorites.v3": [
            { media: snap("movie/r1", "Remote V1"), addedAt: 1_800_000_005_000 },
            { media: snap("movie/r2", "Remote V2 Concurrent"), addedAt: 1_800_000_008_000 },
          ],
        },
      }),
    ),
    remotePassphrase,
  );

  let pullCount = 0;
  const pushedRequests: WebdavPushRequest[] = [];
  const testCalls: Array<{ url: string; username?: string | null; password?: string | null }> = [];

  const app = await openBackupScreen({
    platform: "windows",
    storage: {
      "ntv.favorites.v3": JSON.stringify([{ media: snap("movie/l1", "Local Film"), addedAt: 1_800_000_006_000 }]),
      "ntv.instances.v1": JSON.stringify([
        {
          id: "nas-1",
          plugin: "webdav",
          name: "Home NAS",
          config: { url: "https://nas.local/dav/", username: "alice", password: localNasSecret },
          enabled: true,
        },
      ]),
    },
    modules: {
      "ntv-native": {
        "Backup.webdavTest": (req: { url: string; username?: string | null; password?: string | null }) => {
          testCalls.push(req);
          return { ok: true, status: 207, error: null };
        },
        "Backup.webdavPull": (_req: WebdavFileRequest) => {
          pullCount += 1;
          if (pullCount === 1) return { exists: true, content: remoteV1, etag: "\"v1\"" };
          return { exists: true, content: remoteV2, etag: "\"v2\"" };
        },
        "Backup.webdavPush": (req: WebdavPushRequest) => {
          pushedRequests.push(req);
          // Force HTTP 412 conflict on first attempt to verify pull -> re-merge -> retry!
          if (req.expectedEtag === "\"v1\"") {
            return { conflict: true, etag: null };
          }
          return { conflict: false, etag: "\"v3\"" };
        },
      },
    },
  });

  await app.waitFor("WebDAV Sync");
  await app.press("role:tab[WebDAV Sync]");
  await app.waitFor("Never");

  // Fill WebDAV endpoint & credentials.
  await app.type("label:Server URL", "https://dav.example.com/ntv/");
  await app.type("label:Username", "syncuser");
  await app.type("label:Password", "WEBDAV_LOGIN_PASS");

  // Test connection -> Connected.
  await app.press("role:button[Test]");
  await app.waitFor("Connected");
  expect(testCalls).toHaveLength(1);
  expect(testCalls[0].url).toBe("https://dav.example.com/ntv/");
  expect(testCalls[0].username).toBe("syncuser");
  expect(testCalls[0].password).toBe("WEBDAV_LOGIN_PASS");

  // Toggle Include credentials ON -> path auto-updates to ntv-sync.ntvbak; Sync without passphrase fails cleanly!
  await app.press("label:WebDAV Sync · Include credentials");
  await app.waitFor("Passphrase required");
  await app.press("role:button[Sync now]");
  await app.waitFor("Sync failed: Passphrase required");
  expect(pullCount).toBe(0);
  expect(pushedRequests).toHaveLength(0);

  // Enter session passphrase and enable Auto-sync -> Sync now executes 412 conflict retry!
  await app.type("label:WebDAV Sync · Passphrase", remotePassphrase);
  await app.press("label:Auto-sync");
  await app.press("role:button[Sync now]");

  await app.waitFor("Synced");
  expect(pullCount).toBe(2);
  expect(pushedRequests).toHaveLength(2);
  expect(pushedRequests[0].expectedEtag).toBe("\"v1\"");
  expect(pushedRequests[1].expectedEtag).toBe("\"v2\"");

  // Pushed content is encrypted and contains zero plaintext secrets; decrypting reveals merged favorites & NAS secret!
  expect(pushedRequests[1].content).not.toContain(localNasSecret);
  expect(pushedRequests[1].content).not.toContain(remotePassphrase);
  const decryptedPushed = await Backup.decryptEnvelope(pushedRequests[1].content, remotePassphrase);
  expect(decryptedPushed).toContain("Remote V1");
  expect(decryptedPushed).toContain("Remote V2 Concurrent");
  expect(decryptedPushed).toContain("Local Film");
  expect(decryptedPushed).toContain(localNasSecret);
  // Sync passphrase and WebDAV sync config MUST NEVER appear in the backup payload or Storage!
  expect(decryptedPushed).not.toContain(remotePassphrase);
  expect(decryptedPushed).not.toContain("WEBDAV_LOGIN_PASS");
  expect(decryptedPushed).not.toContain("ntv.sync.v1");

  const storedSync = JSON.parse(app.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig;
  expect(storedSync.enabled).toBe(true);
  expect(storedSync.autoSync).toBe(true);
  expect(storedSync.lastEtag).toBe("\"v3\"");
  expect(storedSync.lastError).toBeNull();
  expect(app.storage()["ntv.sync.v1"]).not.toContain(remotePassphrase);

  // Local favorites received BOTH remote items + kept local item!
  await app.waitUntil(() => {
    const favs = JSON.parse(app.storage()["ntv.favorites.v3"] ?? "[]") as { media: MediaSnapshot }[];
    return favs.map((f) => f.media.id).sort().join(",") === "movie/l1,movie/r1,movie/r2";
  });
  assertNoExplanatoryCopy(app.texts());
});

// ---------------------------------------------------------------- 6. WebDAV Plain Sync Preserves Local Secrets + Persistent Conflict

test("BackupSync UI (WebDAV plain & conflict): strips outbound secrets while preserving local secrets, and surfaces persistent 412 conflict", async () => {
  const localSecret = "KEEP_ME_LOCAL_ONLY_888";
  const remotePlain = serializeBackupPayload(
    makePayload({
      exportedAt: 1_800_000_020_000,
      includeCredentials: false,
      stores: {
        "ntv.history.v3": [makeHistory("movie/remote-h", "Remote Watched", 1_800_000_020_000)],
        "ntv.instances.v1": [
          {
            id: "nas-1",
            plugin: "webdav",
            name: "Home NAS Renamed",
            config: { url: "https://nas.local/dav/", username: "alice" },
            enabled: true,
          },
        ],
      },
      storeUpdatedAt: {
        "ntv.history.v3": 1_800_000_020_000,
        "ntv.instances.v1": 1_800_000_020_000,
      },
    }),
  );

  let failConflicts = false;
  const pushed: WebdavPushRequest[] = [];

  const app = await openBackupScreen({
    platform: "windows",
    storage: {
      "ntv.sync.v1": JSON.stringify({
        enabled: true,
        autoSync: false,
        url: "https://dav.plain.example/ntv/",
        username: "bob",
        password: "bob-pass",
        path: "ntv-sync.json",
        includeCredentials: false,
        encrypted: false,
        lastSyncAt: null,
        lastEtag: null,
        lastError: null,
      }),
      "ntv.instances.v1": JSON.stringify([
        {
          id: "nas-1",
          plugin: "webdav",
          name: "Home NAS",
          config: { url: "https://nas.local/dav/", username: "alice", password: localSecret },
          enabled: true,
        },
      ]),
    },
    modules: {
      "ntv-native": {
        "Backup.webdavPull": () => ({ exists: true, content: remotePlain, etag: "\"e1\"" }),
        "Backup.webdavPush": (req: WebdavPushRequest) => {
          pushed.push(req);
          if (failConflicts) return { conflict: true, etag: null };
          return { conflict: false, etag: "\"e2\"" };
        },
      },
    },
  });

  await app.waitFor("WebDAV Sync");
  await app.press("role:tab[WebDAV Sync]");
  await app.press("role:button[Sync now]");
  await app.waitFor("Synced");

  expect(pushed).toHaveLength(1);
  // Outbound payload has ZERO local secrets!
  expect(pushed[0].content).not.toContain(localSecret);
  expect(pushed[0].content).toContain("Remote Watched");

  // Local NAS instance adopted remote rename while KEEPING its local secret password intact!
  await app.waitUntil(() => {
    const instances = JSON.parse(app.storage()["ntv.instances.v1"] ?? "[]") as {
      name: string;
      config: Record<string, string>;
    }[];
    return instances[0]?.name === "Home NAS Renamed" && instances[0]?.config.password === localSecret;
  });

  // Persistent 412 across both attempts surfaces localized Sync conflict cleanly.
  failConflicts = true;
  await app.press("role:button[Sync now]");
  await app.waitFor("Sync failed: Sync conflict");
  expect(pushed).toHaveLength(3); // 1 initial + 2 conflict attempts
});

// ---------------------------------------------------------------- 7. Chinese Locale & Zero Explanatory Copy

test("BackupSync UI (zh-CN): renders localized labels with zero explanatory prose", async () => {
  const app = await openBackupScreen({ locale: "zh-CN", platform: "android" });
  await app.waitFor("备份与同步");
  await app.waitFor("本地备份");
  await app.waitFor("WebDAV 同步");
  await app.waitFor("role:button[导出并分享]");
  await app.waitFor("role:button[导入]");
  assertNoExplanatoryCopy(app.texts());

  await app.press("role:tab[WebDAV 同步]");
  await app.waitFor("role:button[测试]");
  await app.waitFor("role:button[立即同步]");
  await app.waitFor("从未同步");
  assertNoExplanatoryCopy(app.texts());

  // Also ensure AUTO_SYNC_INTERVAL_MS constant matches the 5-minute contract.
  expect(AUTO_SYNC_INTERVAL_MS).toBe(5 * 60 * 1000);
});

// ---------------------------------------------------------------- 8. Opportunistic maybeAutoSync 5-minute throttle

test("maybeAutoSync: triggers on app active when enabled and throttles repeat runs within 5 minutes", async () => {
  let pulls = 0;
  let pushes = 0;
  const startMs = 1_800_000_000_000;

  const app = await openBackupScreen({
    platform: "windows",
    clock: { time: startMs },
    storage: {
      "ntv.sync.v1": JSON.stringify({
        enabled: true,
        autoSync: true,
        url: "https://dav.auto.example/ntv/",
        username: "auto",
        password: "pw",
        path: "ntv-sync.json",
        includeCredentials: false,
        encrypted: false,
        lastSyncAt: null,
        lastEtag: null,
        lastError: null,
      }),
    },
    modules: {
      "ntv-native": {
        "Backup.webdavPull": () => {
          pulls += 1;
          return { exists: false, content: null, etag: null };
        },
        "Backup.webdavPush": () => {
          pushes += 1;
          return { conflict: false, etag: `"auto-${pushes}"` };
        },
      },
    },
  });

  // Initial active hydration fires first opportunistic auto-sync.
  await app.waitUntil(() => pulls === 1 && pushes === 1);

  // Returning to active after only 1 minute is throttled (zero additional WebDAV calls).
  await app.setLifecycle("background");
  await app.clock!.runFor(60_000);
  await app.setLifecycle("active");
  await app.clock!.runFor(100);
  expect(pulls).toBe(1);
  expect(pushes).toBe(1);

  // Returning to active after the full 5-minute interval triggers a second auto-sync.
  await app.setLifecycle("background");
  await app.clock!.runFor(AUTO_SYNC_INTERVAL_MS);
  await app.setLifecycle("active");
  await app.waitUntil(() => pulls === 2 && pushes === 2);
});

// ---------------------------------------------------------------- 9. Restart regression: preserve encrypted: true without session passphrase

test("BackupSync UI (restart regression): preserves encrypted: true with includeCredentials: false across Test, blocked Sync now, and unmount, and persists encrypted on remote-encrypted sync", async () => {
  let pulls = 0;
  let pushes = 0;

  const app = await openBackupScreen({
    platform: "windows",
    storage: {
      __ntv_backup_test_nested: "nested",
      "ntv.sync.v1": JSON.stringify({
        enabled: true,
        autoSync: false,
        url: "https://dav.enc.example/ntv/",
        username: "alice",
        password: "secret",
        path: "",
        includeCredentials: false,
        encrypted: true,
        lastSyncAt: 1_800_000_000_000,
        lastEtag: "\"v5\"",
        lastError: null,
      }),
    },
    modules: {
      "ntv-native": {
        "Backup.webdavTest": () => ({ ok: true, status: 207, error: null }),
        "Backup.webdavPull": () => {
          pulls += 1;
          return { exists: false, content: null, etag: null };
        },
        "Backup.webdavPush": () => {
          pushes += 1;
          return { conflict: false, etag: "\"v6\"" };
        },
      },
    },
  });

  // After restart with empty session passphrase, WebDAV passphrase badge MUST show Passphrase required (not Plain).
  await app.waitFor("WebDAV Sync");
  await app.press("role:tab[WebDAV Sync]");
  await app.waitFor("Passphrase required");
  assertNoExplanatoryCopy(app.texts());

  // Tapping Test must NOT downgrade persisted encrypted: true.
  await app.press("role:button[Test]");
  await app.waitFor("Connected");
  expect((JSON.parse(app.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig).encrypted).toBe(true);

  // Tapping Sync now without passphrase blocks cleanly, makes ZERO WebDAV calls, and keeps encrypted: true.
  await app.press("role:button[Sync now]");
  await app.waitFor("Sync failed: Passphrase required");
  expect(pulls).toBe(0);
  expect(pushes).toBe(0);
  expect((JSON.parse(app.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig).encrypted).toBe(true);

  // Unmounting BackupSync via back (triggers abort -> flushWebdavDraft) MUST preserve encrypted: true in Storage!
  await app.back();
  await app.waitFor("Root");
  const afterUnmount = JSON.parse(app.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig;
  expect(afterUnmount.encrypted).toBe(true);
  expect(afterUnmount.path).toBe("");

  // Also verify pre-sync passphrase entry upgrades default path & clearing resets it, whereas post-sync clearing preserves `encrypted: true`.
  const remoteEncrypted = await Backup.encryptEnvelope(
    serializeBackupPayload(makePayload({ exportedAt: 1_800_000_010_000, includeCredentials: false })),
    "remote-only-pass",
  );
  const freshApp = await openBackupScreen({
    platform: "windows",
    storage: {
      "ntv.sync.v1": JSON.stringify({
        enabled: true,
        autoSync: false,
        url: "https://dav.fresh.example/ntv/",
        username: "bob",
        password: "pw",
        path: "ntv-sync.json",
        includeCredentials: false,
        encrypted: false,
        lastSyncAt: null,
        lastEtag: null,
        lastError: null,
      }),
    },
    modules: {
      "ntv-native": {
        "Backup.webdavPull": () => ({ exists: true, content: remoteEncrypted, etag: "\"r1\"" }),
        "Backup.webdavPush": () => ({ conflict: false, etag: "\"r2\"" }),
      },
    },
  });

  await freshApp.waitFor("WebDAV Sync");
  await freshApp.press("role:tab[WebDAV Sync]");
  // Pre-sync: typing passphrase upgrades default path to ntv-sync.ntvbak; clearing before any sync reverts cleanly.
  await freshApp.type("label:WebDAV Sync · Passphrase", "temp-pass");
  await freshApp.waitUntil(() => {
    const s = JSON.parse(freshApp.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig;
    return s.encrypted === true && s.path === "ntv-sync.ntvbak";
  });
  await freshApp.clear("label:WebDAV Sync · Passphrase");
  await freshApp.waitUntil(() => {
    const s = JSON.parse(freshApp.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig;
    return s.encrypted === false && s.path === "ntv-sync.json";
  });

  // Syncing with remote passphrase persists encrypted: true; clearing passphrase post-sync keeps encrypted: true.
  await freshApp.type("label:WebDAV Sync · Passphrase", "remote-only-pass");
  await freshApp.press("role:button[Sync now]");
  await freshApp.waitFor("Synced");
  await freshApp.clear("label:WebDAV Sync · Passphrase");
  await freshApp.waitFor("Passphrase required");
  expect((JSON.parse(freshApp.storage()["ntv.sync.v1"] ?? "{}") as SyncConfig).encrypted).toBe(true);
});
