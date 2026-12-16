// Stremio addon install & update preview page: accepts stremio:// or https://.../manifest.json URLs,
// fetches and previews manifest capabilities with secret-safe URL redaction, supports hosted/native configure,
// offers one-tap preset chips when empty, and syncs pinned catalogs on install.
import { Clipboard, signal, Text, untracked, View } from "nsh";
import { Stremio, type StremioManifest, type StremioManifestResult } from "ntv-native";
import { StremioConfigForm } from "../components/stremio/StremioConfigForm";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { formatStremioType } from "../lib/stremio-labels";
import { nav } from "../nav";
import {
  addonByTransportUrl,
  installStremioAddon,
  STREMIO_PRESET_ADDONS,
  type StremioPresetAddon,
  updateStremioAddon,
} from "../store/stremio";
import { syncPinnedCatalogsForAddon } from "../store/stremio-catalogs";
import {
  Artwork,
  Badge,
  Button,
  ButtonRow,
  Card,
  Chip,
  Field,
  FORM,
  GAP,
  type IconName,
  IconTile,
  LAYOUT_SPACE,
  Page,
  PageBody,
  pageSignal,
  TABULAR,
  TextField,
  touchFill,
} from "../ui";

const RESOURCE_ORDER = ["catalog", "meta", "stream", "subtitles", "addon_catalog"] as const;
type ResourceKey = (typeof RESOURCE_ORDER)[number];

let nextFetchTicket = 1;

function resourceKeysOf(manifest: StremioManifest): ResourceKey[] {
  const present = new Set<string>();
  for (const spec of manifest.resources) present.add(spec.name);
  if (manifest.catalogs.length > 0) present.add("catalog");
  if (manifest.addonCatalogs.length > 0) present.add("addon_catalog");
  return RESOURCE_ORDER.filter((key) => present.has(key));
}

function resourceLabel(key: ResourceKey): string {
  switch (key) {
    case "catalog":
      return t("stremio.resource.catalog");
    case "meta":
      return t("stremio.resource.meta");
    case "stream":
      return t("stremio.resource.stream");
    case "subtitles":
      return t("stremio.resource.subtitles");
    case "addon_catalog":
      return t("stremio.resource.addonCatalog");
  }
}

function addonFallbackIcon(manifest: StremioManifest): IconName {
  const keys = resourceKeysOf(manifest);
  if (keys.includes("stream")) return "play";
  if (keys.includes("catalog")) return "film";
  if (keys.includes("subtitles")) return "list";
  return "grid";
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Never renders a raw secret URL when prefilled from a deep link or configure callback. */
function safeDisplayUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const redacted = Stremio.redactUrl(trimmed);
  return redacted === "[invalid-url]" ? trimmed : redacted;
}

export function StremioInstall(props: { url?: string; instanceId?: string }) {
  const initialRaw = untracked(() => props.url?.trim() ?? "");
  // Display value is redacted whenever prefilled or after a successful fetch so secrets never appear in the UI tree.
  const displayInput = signal(initialRaw ? safeDisplayUrl(initialRaw) : "");
  // Private raw URL held in memory only for network fetch / install; never rendered into any view.
  const rawUrl = signal(initialRaw);
  const preview = signal<StremioManifestResult | null>(null);
  const loading = signal(false);
  const installing = signal(false);
  const error = signal<string | null>(null);
  const logoFailed = signal(false);

  const sig = pageSignal();
  let activeToken: string | null = null;

  const cancelActive = () => {
    if (activeToken) {
      Stremio.cancel(activeToken);
      activeToken = null;
    }
  };
  sig.addEventListener("abort", cancelActive, { once: true });

  const loadManifest = async (overrideUrl?: string) => {
    const target = (overrideUrl ?? untracked(rawUrl)).trim();
    if (!target) {
      error.set(t("stremio.invalidUrl"));
      return;
    }
    cancelActive();
    const token = `stremio-install-${nextFetchTicket++}`;
    activeToken = token;
    loading.set(true);
    error.set(null);
    logoFailed.set(false);
    try {
      const result = await Stremio.fetchManifest(target, token);
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      preview.set(result);
      rawUrl.set(result.transportUrl);
      displayInput.set(result.redactedUrl || Stremio.redactUrl(result.transportUrl));
    } catch (err) {
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      preview.set(null);
      error.set(t("stremio.loadFailed", { reason: errorMessage(err) }));
    } finally {
      if (!sig.aborted && activeToken === null) loading.set(false);
    }
  };

  if (initialRaw) {
    void loadManifest(initialRaw);
  }

  const pasteUrl = async () => {
    if (loading() || installing()) return;
    try {
      const text = (await Clipboard.readText()).trim();
      if (sig.aborted) return;
      if (!text) {
        error.set(t("common.clipboard_empty"));
        return;
      }
      rawUrl.set(text);
      displayInput.set(safeDisplayUrl(text));
      error.set(null);
      void loadManifest(text);
    } catch (err) {
      if (!sig.aborted) error.set(errorMessage(err));
    }
  };

  const pickPreset = (preset: StremioPresetAddon) => {
    if (loading() || installing()) return;
    rawUrl.set(preset.url);
    displayInput.set(preset.url);
    error.set(null);
    void loadManifest(preset.url);
  };

  const commitInstall = async (result: StremioManifestResult) => {
    if (installing()) return;
    installing.set(true);
    error.set(null);
    try {
      const saved = props.instanceId
        ? await updateStremioAddon(props.instanceId, result.transportUrl, { manifestResult: result })
        : await installStremioAddon(result.transportUrl, { manifestResult: result });
      if (sig.aborted) return;
      syncPinnedCatalogsForAddon(saved, !props.instanceId);
      nav.replace({ name: "stremio-addon", instanceId: saved.instanceId });
    } catch (err) {
      if (!sig.aborted) {
        error.set(
          props.instanceId
            ? t("stremio.updateFailed", { reason: errorMessage(err) })
            : t("stremio.installFailed", { reason: errorMessage(err) }),
        );
      }
    } finally {
      if (!sig.aborted) installing.set(false);
    }
  };

  const submitNativeConfig = async (configuredUrl: string) => {
    if (installing()) return;
    cancelActive();
    const token = `stremio-install-cfg-${nextFetchTicket++}`;
    activeToken = token;
    installing.set(true);
    error.set(null);
    try {
      const fetched = await Stremio.fetchManifest(configuredUrl, token);
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      preview.set(fetched);
      rawUrl.set(fetched.transportUrl);
      displayInput.set(fetched.redactedUrl || Stremio.redactUrl(fetched.transportUrl));
      const saved = props.instanceId
        ? await updateStremioAddon(props.instanceId, fetched.transportUrl, { manifestResult: fetched })
        : await installStremioAddon(fetched.transportUrl, { manifestResult: fetched });
      if (sig.aborted) return;
      syncPinnedCatalogsForAddon(saved, !props.instanceId);
      nav.replace({ name: "stremio-addon", instanceId: saved.instanceId });
    } catch (err) {
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      error.set(
        props.instanceId
          ? t("stremio.updateFailed", { reason: errorMessage(err) })
          : t("stremio.installFailed", { reason: errorMessage(err) }),
      );
    } finally {
      if (!sig.aborted && activeToken === null) installing.set(false);
    }
  };

  const title = () => (props.instanceId ? t("stremio.update") : t("stremio.installTitle"));
  const showPresets = () => !props.instanceId && !displayInput().trim() && !preview() && !loading();

  return (
    <Page title={title()} onBack={() => nav.pop()}>
      <PageBody keyboardDismiss>
        <View class="gap-3">
          <Field label={t("stremio.url")} error={error()}>
            <TextField
              value={displayInput()}
              onChange={(next) => {
                displayInput.set(next);
                rawUrl.set(next);
                error.set(null);
                if (!next.trim()) preview.set(null);
              }}
              onSubmit={() => void loadManifest()}
              placeholder={t("stremio.urlPlaceholder")}
              accessibilityLabel={t("stremio.url")}
              keyboardType="url"
              returnKeyType="go"
              autoCapitalize="none"
              autoCorrect={false}
              clearable
              invalid={!!error()}
              readonly={loading() || installing()}
            />
          </Field>

          {(() => {
            const pasteBtn = () => (
              <Button
                label={t("common.paste")}
                icon="paste"
                variant="secondary"
                size="md"
                class={touchFill("flex-1")}
                disabled={loading() || installing()}
                onPress={() => void pasteUrl()}
              />
            );
            const loadBtn = () => (
              <Button
                label={t("stremio.fetchManifest")}
                busyLabel={t("stremio.loading")}
                accessibilityLabel={t("stremio.fetchManifest")}
                icon="refresh"
                variant="secondary"
                size="md"
                busy={loading()}
                disabled={!rawUrl().trim() || installing()}
                class={touchFill("flex-[2]")}
                onPress={() => void loadManifest()}
              />
            );
            return (
              <ButtonRow align="start" touchClass="flex-row gap-3">
                {FORM === "desktop" ? (
                  <>
                    {loadBtn()}
                    {pasteBtn()}
                  </>
                ) : (
                  <>
                    {pasteBtn()}
                    {loadBtn()}
                  </>
                )}
              </ButtonRow>
            );
          })()}
        </View>

        <If when={showPresets()}>
          <View class="gap-2">
            <Text role="header" class="px-1 text-[15px] text-muted-foreground">
              {t("stremio.presets")}
            </Text>
            <View class="flex-row flex-wrap gap-2">
              <Each of={STREMIO_PRESET_ADDONS} key={(p) => p.id}>
                {(preset) => (
                  <Chip
                    label={preset().name}
                    accessibilityLabel={preset().name}
                    onPress={() => pickPreset(preset())}
                  />
                )}
              </Each>
            </View>
          </View>
        </If>

        <If when={preview()}>
          {(result) => {
            const manifest = () => result().manifest;
            const redacted = () => result().redactedUrl || Stremio.redactUrl(result().transportUrl);
            const resources = () => resourceKeysOf(manifest());
            const configurable = () =>
              manifest().behaviorHints.configurable ||
              manifest().behaviorHints.configurationRequired ||
              manifest().config.length > 0;
            const alreadyInstalled = () =>
              !props.instanceId && addonByTransportUrl(result().transportUrl) !== null;
            const primaryLabel = () =>
              props.instanceId
                ? t("stremio.update")
                : alreadyInstalled()
                  ? t("stremio.reinstall")
                  : t("stremio.install");
            const primaryBusyLabel = () =>
              props.instanceId ? t("stremio.updating") : t("stremio.installing");

            const hasNativeConfig = () => manifest().config.length > 0;
            const showWebConfigure = () => configurable() && !!result().configureUrl;
            const configureIsPrimary = () => manifest().behaviorHints.configurationRequired && !hasNativeConfig();

            const renderConfigureButton = () => (
              <If when={showWebConfigure()}>
                <Button
                  label={t("stremio.configure")}
                  icon="gear"
                  variant={configureIsPrimary() ? "primary" : "secondary"}
                  size="lg"
                  disabled={installing()}
                  class={touchFill("self-stretch")}
                  onPress={() =>
                    nav.push({
                      name: "stremio-configure",
                      url: result().configureUrl!,
                      instanceId: props.instanceId,
                      title: manifest().name,
                    })
                  }
                />
              </If>
            );

            const renderInstallButton = () => (
              <Button
                label={primaryLabel()}
                busyLabel={primaryBusyLabel()}
                accessibilityLabel={primaryLabel()}
                icon="plus"
                variant={manifest().behaviorHints.configurationRequired ? "secondary" : "primary"}
                size="lg"
                busy={installing()}
                disabled={loading()}
                class={touchFill("self-stretch")}
                onPress={() => void commitInstall(result())}
              />
            );

            return (
              <View class="gap-4">
                <Card padded class="gap-4">
                  <View class="flex-row items-center gap-3">
                    <If
                      when={manifest().logo && !logoFailed()}
                      else={<IconTile icon={addonFallbackIcon(manifest())} color="indigo" />}
                    >
                      <Artwork
                        src={manifest().logo}
                        fit="contain"
                        onError={() => logoFailed.set(true)}
                        class="size-11 rounded-[10px] bg-secondary"
                      />
                    </If>
                    <View class={`min-w-0 flex-1 ${LAYOUT_SPACE.titleLockup}`}>
                      <Text class="text-[20px] font-bold text-foreground line-clamp-1">
                        {manifest().name}
                      </Text>
                      <View class="flex-row flex-wrap items-center gap-2">
                        <Text class="text-[13px] text-muted-foreground" style={TABULAR}>
                          {t("stremio.versionValue", { version: manifest().version })}
                        </Text>
                        <Text class="text-[13px] text-muted-foreground">
                          {hostOf(redacted())}
                        </Text>
                      </View>
                    </View>
                  </View>

                  <View class={`flex-row flex-wrap items-center ${GAP.compact}`}>
                    <If when={manifest().behaviorHints.configurationRequired}>
                      <Badge label={t("stremio.needsSetup")} variant="warning" />
                    </If>
                    <If
                      when={
                        !manifest().behaviorHints.configurationRequired &&
                        redacted().includes("[redacted]")
                      }
                    >
                      <Badge label={t("stremio.configured")} variant="success" />
                    </If>
                    <If when={manifest().behaviorHints.p2p}>
                      <Badge label={t("stremio.p2pBadge")} variant="warning" />
                    </If>
                    <If when={manifest().behaviorHints.adult}>
                      <Badge label={t("stremio.adultBadge")} variant="danger" />
                    </If>
                    <If when={alreadyInstalled()}>
                      <Badge label={t("stremio.installed")} variant="success" />
                    </If>
                  </View>

                  <If when={resources().length > 0}>
                    <View class={LAYOUT_SPACE.labelToBody}>
                      <Text class="text-[13px] text-muted-foreground">{t("stremio.resources")}</Text>
                      <View class={`flex-row flex-wrap ${GAP.tight}`}>
                        <Each of={resources()} key={(r) => r}>
                          {(res) => <Badge label={resourceLabel(res())} variant="neutral" />}
                        </Each>
                      </View>
                    </View>
                  </If>

                  <If when={manifest().types.length > 0}>
                    <View class={LAYOUT_SPACE.labelToBody}>
                      <Text class="text-[13px] text-muted-foreground">{t("stremio.types")}</Text>
                      <View class={`flex-row flex-wrap ${GAP.tight}`}>
                        <Each of={manifest().types} key={(tp) => tp}>
                          {(tp) => <Badge label={formatStremioType(tp())} variant="outline" />}
                        </Each>
                      </View>
                    </View>
                  </If>

                  <View class="gap-1 rounded-(--radius) bg-secondary px-3 py-2">
                    <Text class="text-[12px] text-muted-foreground">{t("stremio.url")}</Text>
                    <Text class="text-[13px] text-foreground line-clamp-2">{redacted()}</Text>
                  </View>
                </Card>

                <If when={hasNativeConfig()}>
                  <View class="gap-2">
                    <Text role="header" class="px-1 text-[15px] text-muted-foreground">
                      {t("stremio.configuration")}
                    </Text>
                    <StremioConfigForm
                      manifestUrl={result().transportUrl}
                      fields={manifest().config}
                      submitLabel={primaryLabel()}
                      busyLabel={primaryBusyLabel()}
                      busy={installing()}
                      trailingAction={FORM === "desktop" ? renderConfigureButton() : undefined}
                      onSubmit={submitNativeConfig}
                    />
                  </View>
                </If>

                {/* Desktop keeps one left-aligned row on the content spine with the primary action first (when native config fields exist,
                    StremioConfigForm owns that unified row); touch keeps its vertical Configure-over-Install stack. */}
                <If
                  when={FORM === "desktop"}
                  else={
                    <View class="gap-3">
                      {renderConfigureButton()}
                      <If when={!hasNativeConfig()}>{renderInstallButton()}</If>
                    </View>
                  }
                >
                  <If when={!hasNativeConfig()}>
                    <ButtonRow align="start">
                      <If
                        when={configureIsPrimary()}
                        else={
                          <>
                            {renderInstallButton()}
                            {renderConfigureButton()}
                          </>
                        }
                      >
                        {renderConfigureButton()}
                        {renderInstallButton()}
                      </If>
                    </ButtonRow>
                  </If>
                </If>
              </View>
            );
          }}
        </If>
      </PageBody>
    </Page>
  );
}
