// P2P BitTorrent & External Stremio Streaming Server settings page:
// mode selector, external server URL + live probe, disk cache budget + live usage/clear,
// upload rate limit, and DHT / uTP switches synced to the native Torrent module via applyTorrentConfig().
import { computed, effect, resource, signal, Text, untracked, View } from "nsh";
import { Torrent, type TorrentMode } from "ntv-torrent";
import { formatBytes } from "../lib/download-label";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { nav } from "../nav";
import {
  applyTorrentConfig,
  type TorrentSettings as TorrentSettingsState,
  torrentSettings,
  updateTorrentSettings,
} from "../store/torrent";
import {
  Button,
  createFeedback,
  Feedback,
  Field,
  IconButton,
  IconTile,
  ListItem,
  ListSection,
  Page,
  PageBody,
  pageSignal,
  SelectRow,
  Separator,
  TextField,
  Toggle,
} from "../ui";

const CACHE_LIMIT_OPTIONS = [
  { value: "1024", label: "1 GB" },
  { value: "2048", label: "2 GB" },
  { value: "4096", label: "4 GB" },
  { value: "8192", label: "8 GB" },
] as const;

/** Engine minimum upload floor (16 KiB/s in ext/ntv-torrent) mapped to the UI "Off" cap; 0 is "Unlimited". */
export const UPLOAD_LIMIT_OFF_KBPS = 16;

function formatCustomCacheOption(mb: number): { value: string; label: string } {
  const bytes = mb * 1024 * 1024;
  return { value: String(mb), label: formatBytes(bytes) };
}

function formatCustomUploadOption(kbps: number): { value: string; label: string } {
  if (kbps >= 1024 && kbps % 1024 === 0) {
    return { value: String(kbps), label: `${kbps / 1024} MB/s` };
  }
  return { value: String(kbps), label: `${kbps} KB/s` };
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && !!parsed.hostname;
  } catch {
    return false;
  }
}

export function TorrentSettings() {
  const settings = () => torrentSettings();
  const externalUrlDraft = signal(untracked(() => settings().externalServerUrl));
  const testing = signal(false);
  const feedback = createFeedback();
  const clearing = signal(false);
  const configError = signal<string | null>(null);
  const usageTick = signal(0);
  const sig = pageSignal();

  // Keep the local draft synchronized if settings reset or hydrate from Storage after mount.
  let syncedExternalUrl = untracked(() => settings().externalServerUrl);
  effect(() => {
    const persisted = settings().externalServerUrl;
    if (persisted !== syncedExternalUrl) {
      syncedExternalUrl = persisted;
      externalUrlDraft.set(persisted);
    }
  });

  const usage = resource(
    () => usageTick(),
    () => Torrent.cacheUsage(),
  );

  const modeOptions = () => [
    { value: "embedded", label: t("torrent.modeEmbedded") },
    { value: "external", label: t("torrent.modeExternal") },
  ];

  const cacheLimitOptions = computed(() => {
    const current = String(settings().cacheMaxMb);
    if (CACHE_LIMIT_OPTIONS.some((o) => o.value === current)) return [...CACHE_LIMIT_OPTIONS];
    return [...CACHE_LIMIT_OPTIONS, formatCustomCacheOption(settings().cacheMaxMb)];
  });

  const uploadLimitOptions = computed(() => {
    const base = [
      { value: String(UPLOAD_LIMIT_OFF_KBPS), label: t("torrent.uploadOff") },
      { value: "256", label: "256 KB/s" },
      { value: "512", label: "512 KB/s" },
      { value: "2048", label: "2 MB/s" },
      { value: "0", label: t("torrent.uploadUnlimited") },
    ];
    const current = String(settings().maxUploadKbps);
    if (base.some((o) => o.value === current)) return base;
    return [...base, formatCustomUploadOption(settings().maxUploadKbps)];
  });

  /** Returns a changed valid/empty draft URL ready to persist, keeping `syncedExternalUrl` aligned. */
  const takeFlushableDraftUrl = (): string | null => {
    const trimmed = untracked(externalUrlDraft).trim();
    const persisted = untracked(settings).externalServerUrl;
    if (trimmed === persisted) return null;
    if (trimmed !== "" && !isValidHttpUrl(trimmed)) return null;
    syncedExternalUrl = trimmed;
    return trimmed;
  };

  // Flush any edited valid server URL when leaving the screen without pressing Enter or Test.
  sig.addEventListener(
    "abort",
    () => {
      const pendingUrl = takeFlushableDraftUrl();
      if (pendingUrl === null) return;
      updateTorrentSettings({ externalServerUrl: pendingUrl });
      void applyTorrentConfig().catch(() => {});
    },
    { once: true },
  );

  const applyPatch = async (patch: Partial<TorrentSettingsState>, refreshUsage = false) => {
    configError.set(null);
    const pendingUrl = patch.externalServerUrl === undefined ? takeFlushableDraftUrl() : null;
    const nextPatch: Partial<TorrentSettingsState> =
      pendingUrl !== null ? { ...patch, externalServerUrl: pendingUrl } : patch;
    updateTorrentSettings(nextPatch);
    try {
      await applyTorrentConfig();
      if (!sig.aborted && refreshUsage) {
        usageTick.update((n) => n + 1);
      }
    } catch (err) {
      if (!sig.aborted) configError.set(errorMessage(err));
    }
  };

  const commitExternalUrl = async (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      syncedExternalUrl = "";
      feedback.clear();
      await applyPatch({ externalServerUrl: "" });
      return;
    }
    if (!isValidHttpUrl(trimmed)) {
      configError.set(t("torrent.invalid_server_url"));
      return;
    }
    syncedExternalUrl = trimmed;
    await applyPatch({ externalServerUrl: trimmed });
  };

  const testExternalServer = async () => {
    const target = untracked(externalUrlDraft).trim();
    if (!target || testing()) return;
    testing.set(true);
    feedback.clear();
    configError.set(null);
    const isCurrent = () => !sig.aborted && externalUrlDraft().trim() === target;
    try {
      const result = await Torrent.checkExternalServer(target);
      if (!isCurrent()) return;
      if (!result.ok) {
        feedback.show(t("torrent.serverFailed", { reason: result.error || t("torrent.error") }), "error");
        return;
      }
      syncedExternalUrl = target;
      await applyPatch({ externalServerUrl: target });
      if (isCurrent() && !configError()) {
        feedback.show(result.version ? t("torrent.serverOkVersion", { version: result.version }) : t("torrent.serverOk"));
      }
    } catch (err) {
      if (isCurrent()) feedback.show(t("torrent.serverFailed", { reason: errorMessage(err) }), "error");
    } finally {
      if (!sig.aborted) testing.set(false);
    }
  };

  const handleClearCache = async () => {
    if (clearing()) return;
    clearing.set(true);
    configError.set(null);
    try {
      await Torrent.clearCache();
      if (!sig.aborted) {
        usageTick.update((n) => n + 1);
      }
    } catch (err) {
      if (!sig.aborted) configError.set(errorMessage(err));
    } finally {
      if (!sig.aborted) clearing.set(false);
    }
  };

  const cacheUsageText = () => {
    if (usage.error()) return errorMessage(usage.error());
    const snapshot = usage();
    if (!snapshot) return t("common.loading");
    const ratio = t("torrent.cacheUsageValue", {
      used: formatBytes(snapshot.bytes),
      limit: formatBytes(snapshot.limitBytes),
    });
    return snapshot.entries > 0 ? `${ratio} · ${tn("torrent.cacheEntries", snapshot.entries)}` : ratio;
  };

  return (
    <Page title={t("torrent.title")} onBack={() => nav.pop()}>
      <PageBody keyboardDismiss>
        <ListSection>
          <ListItem
            leading={<IconTile icon="film" color="indigo" />}
            title={t("torrent.openTitle")}
            onPress={() => nav.push({ name: "torrent-open" })}
          />
        </ListSection>

        <ListSection title={t("torrent.mode")}>
          <SelectRow
            label={t("torrent.mode")}
            value={settings().mode}
            options={modeOptions()}
            onChange={(value) => void applyPatch({ mode: value as TorrentMode })}
          />
        </ListSection>

        <View class="gap-2">
          <Field label={t("torrent.externalUrl")}>
            <View class="flex-row items-center gap-2">
              <TextField
                value={externalUrlDraft()}
                onChange={(next) => {
                  externalUrlDraft.set(next);
                  feedback.clear();
                  configError.set(null);
                  if (!next.trim()) {
                    void commitExternalUrl("");
                  }
                }}
                onSubmit={() => void commitExternalUrl(externalUrlDraft())}
                placeholder={t("torrent.externalUrlPlaceholder")}
                accessibilityLabel={t("torrent.externalUrl")}
                keyboardType="url"
                returnKeyType="done"
                autoCapitalize="none"
                autoCorrect={false}
                clearable
                class="flex-1"
              />
              <IconButton
                icon="refresh"
                variant="secondary"
                label={t("torrent.test")}
                busy={testing()}
                disabled={!externalUrlDraft().trim()}
                onPress={() => void testExternalServer()}
              />
            </View>
          </Field>
        </View>

        <ListSection title={t("torrent.cache")}>
          <SelectRow
            label={t("torrent.cacheLimit")}
            value={String(settings().cacheMaxMb)}
            options={cacheLimitOptions()}
            onChange={(value) => void applyPatch({ cacheMaxMb: Number(value) }, true)}
          />
          <Separator />
          <ListItem
            title={t("torrent.cacheUsage")}
            subtitle={cacheUsageText()}
            trailing={
              <Button
                label={t("torrent.clearCache")}
                busyLabel={t("torrent.clearingCache")}
                accessibilityLabel={t("torrent.clearCache")}
                size="sm"
                variant="secondary"
                busy={clearing()}
                onPress={() => void handleClearCache()}
              />
            }
          />
        </ListSection>

        <ListSection title={t("torrent.network")}>
          <SelectRow
            label={t("torrent.uploadLimit")}
            value={String(settings().maxUploadKbps)}
            options={uploadLimitOptions()}
            onChange={(value) => void applyPatch({ maxUploadKbps: Number(value) })}
          />
          <Separator />
          <ListItem
            title={t("torrent.dht")}
            trailing={
              <Toggle
                checked={settings().dhtEnabled}
                onChange={(checked) => void applyPatch({ dhtEnabled: checked })}
                label={t("torrent.dht")}
              />
            }
          />
          <Separator />
          <ListItem
            title={t("torrent.utp")}
            trailing={
              <Toggle
                checked={settings().utpEnabled}
                onChange={(checked) => void applyPatch({ utpEnabled: checked })}
                label={t("torrent.utp")}
              />
            }
          />
        </ListSection>

        <If when={configError()}>
          {(err) => <Text class="px-1 text-[13px] text-destructive">{err()}</Text>}
        </If>
      </PageBody>
      <Feedback state={feedback} />
    </Page>
  );
}
