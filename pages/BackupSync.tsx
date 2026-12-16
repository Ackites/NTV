// Local backup export/import and WebDAV cross-device sync settings page.
// Zero explanatory copy: conveys state strictly through titles, badges, timestamps, input placeholders, and error reasons.
import { effect, Picker, platform, signal, Text, untracked, View } from "nsh";
import { Backup } from "ntv-native";
import {
  exportLocalBackup,
  formatBackupError,
  getSyncPassphrase,
  importBackupFile,
  inspectBackupFile,
  setSyncPassphrase,
  syncWebdavNow,
  testWebdavConnection,
} from "../lib/backup";
import { type ApplyBackupMode, MAX_BACKUP_JSON_BYTES } from "../lib/backup-envelope";
import { t, tn } from "../lib/i18n";
import { nav } from "../nav";
import {
  clearSyncError,
  DEFAULT_ENCRYPTED_SYNC_PATH,
  DEFAULT_SYNC_PATH,
  isSyncBusy,
  syncConfig,
  syncConfigLoaded,
  syncStatus,
  updateSyncConfig,
} from "../store/sync";
import {
  Badge,
  Button,
  ButtonRow,
  Chip,
  createFeedback,
  Feedback,
  Field,
  FORM,
  GAP,
  LAYOUT_SPACE,
  ListItem,
  ListSection,
  PAD_X,
  PAD_Y,
  Page,
  PageBody,
  pageSignal,
  Panel,
  SegmentedControl,
  Separator,
  TABULAR,
  TextField,
  Toggle,
  touchFill,
} from "../ui";

const MAX_BACKUP_MIB = MAX_BACKUP_JSON_BYTES / (1024 * 1024);

interface PendingImport {
  name: string;
  rawText: string;
  encrypted: boolean;
}

let nextWebdavTicket = 1;

function formatSyncTimestamp(ts: number | null): string {
  if (ts === null) return t("backup.neverSynced");
  const d = new Date(ts);
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type BackupTab = "local" | "webdav";

export function BackupSync() {
  const cfg = () => syncConfig();
  const sig = pageSignal();
  const tab = signal<BackupTab>("local");

  // Local backup state (kept ephemeral in page signals; never persisted).
  const localIncludeCreds = signal(false);
  const localPassphrase = signal("");
  const localConfirm = signal("");
  const exporting = signal(false);
  const importing = signal(false);
  const feedback = createFeedback();
  const localError = signal<string | null>(null);

  // Import confirmation bottom sheet state.
  const pendingImport = signal<PendingImport | null>(null);
  const importMode = signal<ApplyBackupMode>("merge");
  const importPassphrase = signal("");
  const importError = signal<string | null>(null);

  // WebDAV form draft signals synchronized with persisted device-local syncConfig().
  const initial = untracked(cfg);
  const urlDraft = signal(initial.url);
  const usernameDraft = signal(initial.username);
  const passwordDraft = signal(initial.password);
  const pathDraft = signal(initial.path);
  // Session-only WebDAV encryption passphrase (in memory only; never persisted or exported).
  const webdavPassphrase = signal(getSyncPassphrase());
  const testError = signal<string | null>(null);

  let syncedUrl = initial.url;
  let syncedUsername = initial.username;
  let syncedPassword = initial.password;
  let syncedPath = initial.path;
  let activeWebdavToken: string | null = null;

  // Keep local drafts aligned if syncConfig() hydrates from Storage or resets after mount.
  effect(() => {
    const persisted = cfg();
    if (persisted.url !== syncedUrl) {
      syncedUrl = persisted.url;
      urlDraft.set(persisted.url);
    }
    if (persisted.username !== syncedUsername) {
      syncedUsername = persisted.username;
      usernameDraft.set(persisted.username);
    }
    if (persisted.password !== syncedPassword) {
      syncedPassword = persisted.password;
      passwordDraft.set(persisted.password);
    }
    if (persisted.path !== syncedPath) {
      syncedPath = persisted.path;
      pathDraft.set(persisted.path);
    }
  });

  const flushWebdavDraft = () => {
    // Never overwrite persisted sync config if the page unmounts before async Storage hydration finishes.
    if (!untracked(syncConfigLoaded)) return;

    const nextUrl = untracked(urlDraft).trim();
    const nextUsername = untracked(usernameDraft).trim();
    const nextPassword = untracked(passwordDraft);
    const nextPath = untracked(pathDraft).trim();
    const nextPass = untracked(webdavPassphrase);
    const current = untracked(cfg);

    syncedUrl = nextUrl;
    syncedUsername = nextUsername;
    syncedPassword = nextPassword;
    syncedPath = nextPath;

    // Preserve persisted `encrypted: true` across restarts when the in-memory session passphrase is empty.
    const shouldEncrypt = current.encrypted || current.includeCredentials || nextPass.trim().length > 0;
    updateSyncConfig({
      enabled: nextUrl.length > 0,
      url: nextUrl,
      username: nextUsername,
      password: nextPassword,
      path: nextPath,
      encrypted: shouldEncrypt,
    });
  };

  const cancelActiveWebdav = () => {
    if (activeWebdavToken) {
      Backup.cancel(activeWebdavToken);
      activeWebdavToken = null;
    }
  };

  sig.addEventListener(
    "abort",
    () => {
      flushWebdavDraft();
      cancelActiveWebdav();
    },
    { once: true },
  );

  // ---------------------------------------------------------------- Local backup handlers

  const localPassphraseMismatch = () => {
    const pass = localPassphrase();
    const confirm = localConfirm();
    return pass.length > 0 && confirm.length > 0 && pass !== confirm;
  };

  const handleLocalExport = async () => {
    if (untracked(exporting) || untracked(importing)) return;
    localError.set(null);
    feedback.clear();

    const includeCredentials = untracked(localIncludeCreds);
    const passphrase = untracked(localPassphrase);
    const confirm = untracked(localConfirm);
    const hasPassphrase = passphrase.trim().length > 0;

    if (includeCredentials && !hasPassphrase) {
      localError.set(t("backup.passphraseRequired"));
      return;
    }
    if (hasPassphrase && passphrase !== confirm) {
      localError.set(t("backup.passphraseMismatch"));
      return;
    }

    exporting.set(true);
    try {
      const result = await exportLocalBackup({
        includeCredentials,
        passphrase: hasPassphrase ? passphrase : undefined,
        share: platform.os === "android",
      });
      if (sig.aborted) return;
      feedback.show(
        t("backup.exported"),
        "ok",
        result.destination === "clipboard" || !result.path
          ? t("backup.copiedFallback")
          : t("backup.exportedTo", { path: result.path }),
        result.encrypted ? t("backup.encrypted") : t("backup.plain"),
      );
    } catch (err) {
      if (!sig.aborted) {
        localError.set(t("backup.exportFailed", { reason: formatBackupError(err) }));
      }
    } finally {
      if (!sig.aborted) exporting.set(false);
    }
  };

  const handlePickImportFile = async () => {
    if (untracked(exporting) || untracked(importing)) return;
    localError.set(null);
    feedback.clear();
    try {
      const picked = await Picker.pickFiles({
        multiple: false,
        filters: [{ name: t("backup.localBackup"), extensions: ["json", "ntvbak"] }],
        maxSize: MAX_BACKUP_JSON_BYTES,
      });
      if (sig.aborted || picked.length === 0) return;

      const entry = picked[0];
      if (entry.status === "tooLarge" || !entry.file) {
        localError.set(t("backup.importFailed", { reason: t("backup.payload_too_large", { max: MAX_BACKUP_MIB }) }));
        return;
      }

      const rawText = await entry.file.text();
      if (sig.aborted) return;

      const inspected = inspectBackupFile(rawText);
      importMode.set("merge");
      importPassphrase.set("");
      importError.set(null);
      pendingImport.set({
        name: entry.name,
        rawText,
        encrypted: inspected.kind === "encrypted",
      });
    } catch (err) {
      if (!sig.aborted) {
        localError.set(t("backup.importFailed", { reason: formatBackupError(err) }));
      }
    }
  };

  const closeImportPanel = () => {
    if (untracked(importing)) return;
    pendingImport.set(null);
    importPassphrase.set("");
    importError.set(null);
  };

  const confirmImport = async () => {
    const target = untracked(pendingImport);
    if (!target || untracked(importing)) return;
    importError.set(null);

    const passphrase = untracked(importPassphrase);
    if (target.encrypted && !passphrase.trim()) {
      importError.set(t("backup.passphraseRequired"));
      return;
    }

    importing.set(true);
    try {
      const res = await importBackupFile({
        rawText: target.rawText,
        passphrase: target.encrypted ? passphrase : undefined,
        mode: untracked(importMode),
      });
      if (sig.aborted) return;
      pendingImport.set(null);
      importPassphrase.set("");
      importError.set(null);
      localError.set(null);
      feedback.show(
        t("backup.imported"), "ok", tn("backup.importedCount", res.restoredKeys.length),
        res.encrypted ? t("backup.encrypted") : t("backup.plain"),
      );
    } catch (err) {
      if (!sig.aborted) {
        importError.set(t("backup.importFailed", { reason: formatBackupError(err) }));
      }
    } finally {
      if (!sig.aborted) importing.set(false);
    }
  };

  // ---------------------------------------------------------------- WebDAV sync handlers

  const toggleWebdavCredentials = (checked: boolean) => {
    flushWebdavDraft();
    const current = untracked(cfg);
    const currentPath = untracked(pathDraft).trim();
    const hasPass = untracked(webdavPassphrase).trim().length > 0;
    const keepEncrypted = checked || hasPass || (current.encrypted && current.lastSyncAt !== null);
    let nextPath = currentPath;
    if (keepEncrypted && (currentPath === "" || currentPath === DEFAULT_SYNC_PATH)) {
      nextPath = DEFAULT_ENCRYPTED_SYNC_PATH;
    } else if (!keepEncrypted && currentPath === DEFAULT_ENCRYPTED_SYNC_PATH) {
      nextPath = DEFAULT_SYNC_PATH;
    }
    if (nextPath !== currentPath) {
      syncedPath = nextPath;
      pathDraft.set(nextPath);
    }
    clearSyncError();
    updateSyncConfig({
      includeCredentials: checked,
      encrypted: keepEncrypted,
      path: nextPath,
    });
  };

  const onWebdavPassphraseChange = (next: string) => {
    webdavPassphrase.set(next);
    setSyncPassphrase(next);
    clearSyncError();
    const hasPass = next.trim().length > 0;
    const current = untracked(cfg);
    const currentPath = untracked(pathDraft).trim();
    if (hasPass) {
      const upgradedPath =
        currentPath === "" || currentPath === DEFAULT_SYNC_PATH ? DEFAULT_ENCRYPTED_SYNC_PATH : currentPath;
      if (upgradedPath !== currentPath) {
        syncedPath = upgradedPath;
        pathDraft.set(upgradedPath);
      }
      updateSyncConfig({
        encrypted: true,
        ...(upgradedPath !== currentPath ? { path: upgradedPath } : {}),
      });
      return;
    }
    // Only reset encryption when clearing passphrase before any encrypted sync has occurred and credentials are off.
    if (!current.includeCredentials && current.lastSyncAt === null) {
      const revertedPath = currentPath === DEFAULT_ENCRYPTED_SYNC_PATH ? DEFAULT_SYNC_PATH : currentPath;
      if (revertedPath !== currentPath) {
        syncedPath = revertedPath;
        pathDraft.set(revertedPath);
      }
      updateSyncConfig({
        encrypted: false,
        ...(revertedPath !== currentPath ? { path: revertedPath } : {}),
      });
    }
  };

  const toggleAutoSync = (checked: boolean) => {
    flushWebdavDraft();
    updateSyncConfig({
      autoSync: checked,
      enabled: untracked(urlDraft).trim().length > 0,
    });
  };

  const handleTestWebdav = async () => {
    if (untracked(isSyncBusy)) return;
    flushWebdavDraft();
    testError.set(null);
    feedback.clear();
    clearSyncError();
    const token = `webdav-test-${nextWebdavTicket++}`;
    activeWebdavToken = token;
    try {
      const current = untracked(cfg);
      const res = await testWebdavConnection(
        { url: current.url, username: current.username, password: current.password },
        token,
      );
      if (sig.aborted || activeWebdavToken !== token) return;
      activeWebdavToken = null;
      if (res.ok) feedback.show(t("backup.connectionOk"));
      else testError.set(t("backup.connectionFailed", { reason: res.error || "" }));
    } catch (err) {
      if (sig.aborted || activeWebdavToken !== token) return;
      activeWebdavToken = null;
      testError.set(t("backup.connectionFailed", { reason: formatBackupError(err) }));
    }
  };

  const handleSyncWebdav = async () => {
    if (untracked(isSyncBusy)) return;
    flushWebdavDraft();
    testError.set(null);
    feedback.clear();
    clearSyncError();
    const token = `webdav-sync-${nextWebdavTicket++}`;
    activeWebdavToken = token;
    try {
      await syncWebdavNow({ passphrase: untracked(webdavPassphrase), token });
      if (!sig.aborted && activeWebdavToken === token) {
        activeWebdavToken = null;
      }
    } catch {
      // Failure reason is already recorded in store/sync.ts (`lastError`).
      if (!sig.aborted && activeWebdavToken === token) {
        activeWebdavToken = null;
      }
    }
  };

  const localPassBadge = () => {
    if (localIncludeCreds() && !localPassphrase().trim()) {
      return { label: t("backup.passphraseRequired"), variant: "warning" as const };
    }
    if (localPassphrase().trim()) {
      return { label: t("backup.encrypted"), variant: "success" as const };
    }
    return { label: t("backup.plain"), variant: "neutral" as const };
  };

  const webdavPassBadge = () => {
    if ((cfg().includeCredentials || cfg().encrypted) && !webdavPassphrase().trim()) {
      return { label: t("backup.passphraseRequired"), variant: "warning" as const };
    }
    if (webdavPassphrase().trim()) {
      return { label: t("backup.encrypted"), variant: "success" as const };
    }
    return { label: t("backup.plain"), variant: "neutral" as const };
  };

  const exportButtonLabel = () => (platform.os === "android" ? t("backup.exportAndShare") : t("backup.export"));

  return (
    <Page title={t("backup.title")} onBack={() => nav.pop()}>
      <PageBody keyboardDismiss>
        <View class="flex-row">
          <SegmentedControl
            label={t("backup.title")}
            items={[
              { id: "local", label: t("backup.localBackup") },
              { id: "webdav", label: t("backup.webdavSync") },
            ]}
            selected={tab()}
            onSelect={(next) => {
              if (tab() === "webdav" && next !== "webdav") flushWebdavDraft();
              tab.set(next);
            }}
          />
        </View>

        <If
          when={tab() === "local"}
          else={
            <View class={GAP.section}>
              <ListSection>
                <ListItem
                  title={t("backup.lastSync")}
                  subtitle={formatSyncTimestamp(cfg().lastSyncAt)}
                  trailing={
                    <If
                      when={cfg().lastError}
                      else={
                        <If when={cfg().lastSyncAt !== null}>
                          <Badge label={t("backup.synced")} variant="success" />
                        </If>
                      }
                    >
                      <Badge label={t("common.failed")} variant="danger" />
                    </If>
                  }
                />
                <If when={cfg().lastError}>
                  {(err) => (
                    <>
                      <Separator />
                      <View class={`${FORM === "desktop" ? PAD_X.element : PAD_X.container} ${PAD_Y.compact}`}>
                        <Text class="text-[13px] text-destructive" style={TABULAR}>
                          {t("backup.syncFailed", { reason: err() })}
                        </Text>
                      </View>
                    </>
                  )}
                </If>
              </ListSection>

              <View class="gap-4">
                <Field label={t("backup.serverUrl")}>
                  <TextField
                    value={urlDraft()}
                    onChange={(next) => {
                      urlDraft.set(next);
                      testError.set(null);
                      feedback.clear();
                      clearSyncError();
                    }}
                    onSubmit={flushWebdavDraft}
                    placeholder={t("backup.serverUrlPlaceholder")}
                    accessibilityLabel={t("backup.serverUrl")}
                    keyboardType="url"
                    returnKeyType="next"
                    autoCapitalize="none"
                    autoCorrect={false}
                    clearable
                    readonly={isSyncBusy()}
                  />
                </Field>

                <Field label={t("backup.username")}>
                  <TextField
                    value={usernameDraft()}
                    onChange={(next) => {
                      usernameDraft.set(next);
                      testError.set(null);
                      feedback.clear();
                      clearSyncError();
                    }}
                    onSubmit={flushWebdavDraft}
                    placeholder={t("backup.usernamePlaceholder")}
                    accessibilityLabel={t("backup.username")}
                    returnKeyType="next"
                    autoCapitalize="none"
                    autoCorrect={false}
                    clearable
                    readonly={isSyncBusy()}
                  />
                </Field>

                <Field label={t("backup.password")}>
                  <TextField
                    value={passwordDraft()}
                    onChange={(next) => {
                      passwordDraft.set(next);
                      testError.set(null);
                      feedback.clear();
                      clearSyncError();
                    }}
                    onSubmit={flushWebdavDraft}
                    placeholder={t("backup.passwordPlaceholder")}
                    accessibilityLabel={t("backup.password")}
                    masked
                    returnKeyType="next"
                    autoCapitalize="none"
                    autoCorrect={false}
                    clearable
                    readonly={isSyncBusy()}
                  />
                </Field>

                <Field label={t("backup.remotePath")}>
                  <TextField
                    value={pathDraft()}
                    onChange={(next) => {
                      pathDraft.set(next);
                      clearSyncError();
                    }}
                    onSubmit={flushWebdavDraft}
                    placeholder={t("backup.remotePathPlaceholder")}
                    accessibilityLabel={t("backup.remotePath")}
                    returnKeyType="done"
                    autoCapitalize="none"
                    autoCorrect={false}
                    clearable
                    readonly={isSyncBusy()}
                  />
                </Field>
              </View>

              <ListSection>
                <ListItem
                  title={t("backup.autoSync")}
                  trailing={
                    <Toggle
                      checked={cfg().autoSync}
                      onChange={toggleAutoSync}
                      label={t("backup.autoSync")}
                      disabled={isSyncBusy()}
                    />
                  }
                />
                <Separator />
                <ListItem
                  title={t("backup.includeCredentials")}
                  trailing={
                    <Toggle
                      checked={cfg().includeCredentials}
                      onChange={toggleWebdavCredentials}
                      label={`${t("backup.webdavSync")} · ${t("backup.includeCredentials")}`}
                      disabled={isSyncBusy()}
                    />
                  }
                />
              </ListSection>

              <View class={LAYOUT_SPACE.labelToBody}>
                <View class="flex-row items-center justify-between px-1">
                  <Text class="text-[13px] text-muted-foreground">{t("backup.passphrase")}</Text>
                  <Badge label={webdavPassBadge().label} variant={webdavPassBadge().variant} />
                </View>
                <TextField
                  value={webdavPassphrase()}
                  onChange={onWebdavPassphraseChange}
                  placeholder={t("backup.passphrasePlaceholder")}
                  accessibilityLabel={`${t("backup.webdavSync")} · ${t("backup.passphrase")}`}
                  masked
                  clearable
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="done"
                  invalid={(cfg().includeCredentials || cfg().encrypted) && !webdavPassphrase().trim() && !!cfg().lastError}
                  readonly={isSyncBusy()}
                />
              </View>

              <View class="gap-2">
                {(() => {
                  const testBtn = () => (
                    <Button
                      label={t("backup.test")}
                      busyLabel={t("backup.testing")}
                      accessibilityLabel={t("backup.test")}
                      variant="secondary"
                      size="sm"
                      class={touchFill("flex-[2]")}
                      busy={syncStatus() === "testing"}
                      disabled={syncStatus() === "syncing" || !urlDraft().trim()}
                      onPress={() => void handleTestWebdav()}
                    />
                  );
                  const syncBtn = () => (
                    <Button
                      label={t("backup.syncNow")}
                      busyLabel={t("backup.syncing")}
                      accessibilityLabel={t("backup.syncNow")}
                      icon="refresh"
                      variant="primary"
                      size="sm"
                      class={touchFill("flex-[3]")}
                      busy={syncStatus() === "syncing"}
                      disabled={syncStatus() === "testing" || !urlDraft().trim()}
                      onPress={() => void handleSyncWebdav()}
                    />
                  );
                  return (
                    <ButtonRow align="start" touchClass="flex-row gap-3">
                      {FORM === "desktop" ? (
                        <>
                          {syncBtn()}
                          {testBtn()}
                        </>
                      ) : (
                        <>
                          {testBtn()}
                          {syncBtn()}
                        </>
                      )}
                    </ButtonRow>
                  );
                })()}
                <If when={testError()}>
                  {(message) => <Text class="px-1 text-[13px] text-destructive">{message()}</Text>}
                </If>
              </View>
            </View>
          }
        >
          <View class={GAP.section}>
            <ListSection>
              <ListItem
                title={t("backup.includeCredentials")}
                trailing={
                  <Toggle
                    checked={localIncludeCreds()}
                    onChange={(checked) => {
                      localIncludeCreds.set(checked);
                      localError.set(null);
                    }}
                    label={`${t("backup.localBackup")} · ${t("backup.includeCredentials")}`}
                    disabled={exporting() || importing()}
                  />
                }
              />
            </ListSection>

            <View class={GAP.container}>
              <View class={LAYOUT_SPACE.labelToBody}>
                <View class="flex-row items-center justify-between px-1">
                  <Text class="text-[13px] text-muted-foreground">{t("backup.passphrase")}</Text>
                  <Badge label={localPassBadge().label} variant={localPassBadge().variant} />
                </View>
                <TextField
                  value={localPassphrase()}
                  onChange={(next) => {
                    localPassphrase.set(next);
                    localError.set(null);
                  }}
                  placeholder={t("backup.passphrasePlaceholder")}
                  accessibilityLabel={`${t("backup.localBackup")} · ${t("backup.passphrase")}`}
                  masked
                  clearable
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="next"
                  invalid={localIncludeCreds() && !localPassphrase().trim() && !!localError()}
                  readonly={exporting() || importing()}
                />
              </View>

              <If when={localIncludeCreds() || localPassphrase().length > 0}>
                <Field
                  label={t("backup.confirmPassphrase")}
                  error={localPassphraseMismatch() ? t("backup.passphraseMismatch") : null}
                >
                  <TextField
                    value={localConfirm()}
                    onChange={(next) => {
                      localConfirm.set(next);
                      localError.set(null);
                    }}
                    onSubmit={() => void handleLocalExport()}
                    placeholder={t("backup.confirmPassphrasePlaceholder")}
                    accessibilityLabel={`${t("backup.localBackup")} · ${t("backup.confirmPassphrase")}`}
                    masked
                    clearable
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="done"
                    invalid={localPassphraseMismatch()}
                    readonly={exporting() || importing()}
                  />
                </Field>
              </If>
            </View>

            <If when={localError()}>
              {(err) => <Text class="px-1 text-[13px] text-destructive">{err()}</Text>}
            </If>

            <ButtonRow align="start" touchClass="flex-row gap-3">
              <Button
                label={exportButtonLabel()}
                busyLabel={t("backup.exporting")}
                accessibilityLabel={exportButtonLabel()}
                icon="download"
                variant="primary"
                size="sm"
                class={touchFill("flex-[3]")}
                busy={exporting()}
                disabled={importing()}
                onPress={() => void handleLocalExport()}
              />
              <Button
                label={t("backup.import")}
                busyLabel={t("backup.importing")}
                accessibilityLabel={t("backup.import")}
                icon="folder"
                variant="secondary"
                size="sm"
                class={touchFill("flex-[2]")}
                busy={importing()}
                disabled={exporting()}
                onPress={() => void handlePickImportFile()}
              />
            </ButtonRow>
          </View>
        </If>
      </PageBody>
      <Feedback state={feedback} />

      <Panel
        open={pendingImport() !== null}
        side="bottom"
        title={pendingImport()?.encrypted ? t("backup.decryptTitle") : t("backup.import")}
        onClose={closeImportPanel}
      >
        <If when={pendingImport()}>
          {(item) => (
            <View class="gap-4 px-4 pb-2">
              <View class="flex-row items-center gap-2">
                <Text class="flex-1 text-[15px] text-foreground line-clamp-1">{item().name}</Text>
                <Badge
                  label={item().encrypted ? t("backup.encrypted") : t("backup.plain")}
                  variant={item().encrypted ? "success" : "neutral"}
                />
              </View>

              <View class="gap-2">
                <Text class="text-[13px] text-muted-foreground">{t("backup.importMode")}</Text>
                <View class="flex-row gap-2">
                  <Chip
                    label={t("backup.modeMerge")}
                    accessibilityLabel={t("backup.modeMerge")}
                    selected={importMode() === "merge"}
                    disabled={importing()}
                    onPress={() => importMode.set("merge")}
                  />
                  <Chip
                    label={t("backup.modeReplace")}
                    accessibilityLabel={t("backup.modeReplace")}
                    selected={importMode() === "replace"}
                    disabled={importing()}
                    onPress={() => importMode.set("replace")}
                  />
                </View>
              </View>

              <If when={item().encrypted}>
                <Field label={t("backup.passphrase")} error={importError()}>
                  <TextField
                    value={importPassphrase()}
                    onChange={(next) => {
                      importPassphrase.set(next);
                      importError.set(null);
                    }}
                    onSubmit={() => void confirmImport()}
                    placeholder={t("backup.passphrasePlaceholder")}
                    accessibilityLabel={`${t("backup.decryptTitle")} · ${t("backup.passphrase")}`}
                    masked
                    clearable
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="done"
                    invalid={!!importError()}
                    readonly={importing()}
                  />
                </Field>
              </If>

              <If when={!item().encrypted && importError()}>
                {(err) => <Text class="text-[13px] text-destructive">{err()}</Text>}
              </If>

              <ButtonRow align="end" touchClass="flex-row gap-3 pt-1">
                <Button
                  label={t("backup.cancel")}
                  accessibilityLabel={t("backup.cancel")}
                  variant="secondary"
                  size="md"
                  class={touchFill("flex-1")}
                  disabled={importing()}
                  onPress={closeImportPanel}
                />
                <Button
                  label={t("backup.confirm")}
                  busyLabel={t("backup.importing")}
                  accessibilityLabel={t("backup.confirm")}
                  variant={importMode() === "replace" ? "danger" : "primary"}
                  size="md"
                  class={touchFill("flex-1")}
                  busy={importing()}
                  onPress={() => void confirmImport()}
                />
              </ButtonRow>
            </View>
          )}
        </If>
      </Panel>
    </Page>
  );
}
