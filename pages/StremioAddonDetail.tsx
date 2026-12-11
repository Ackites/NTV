// Stremio addon detail page: header with secret-safe redacted URL chip, in-app WebView/external browser configure,
// manifest refresh, native manifest.config[] form, per-addon home catalog pin toggles, and confirmed deletion.
import { computed, openUrl, signal, Text, View } from "nsh";
import { Stremio, type StremioCatalogSpec, type StremioManifest } from "ntv-native";
import { StremioConfigForm } from "../components/stremio/StremioConfigForm";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { formatStremioCatalogTitle, type StremioCatalogLabelEntry } from "../lib/stremio-labels";
import { catalogRequiresSearch } from "../lib/stremio-match";
import { nav } from "../nav";
import {
  addonByInstanceId,
  refreshStremioAddon,
  removeStremioAddon,
  type StremioAddonInstance,
  toggleStremioAddon,
  updateStremioAddon,
} from "../store/stremio";
import {
  pinnedCatalogKey,
  pinnedStremioCatalogs,
  removePinnedCatalogsForAddon,
  syncPinnedCatalogsForAddon,
  togglePinnedStremioCatalog,
} from "../store/stremio-catalogs";
import {
  Artwork,
  Badge,
  Button,
  Card,
  Centered,
  confirm,
  DividedList,
  Empty,
  type IconName,
  IconTile,
  ListItem,
  ListSection,
  Page,
  PageBody,
  pageSignal,
  TABULAR,
  Toggle,
} from "../ui";

const RESOURCE_ORDER = ["catalog", "meta", "stream", "subtitles", "addon_catalog"] as const;
type ResourceKey = (typeof RESOURCE_ORDER)[number];

type Status = { ok: boolean; text: string };

let nextDetailTicket = 1;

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

function isBrowsableCatalog(spec: StremioCatalogSpec): boolean {
  return !catalogRequiresSearch(spec) && !spec.extra.some((extra) => extra.isRequired);
}

export function StremioAddonDetail(props: { instanceId: string }) {
  const addon = () => addonByInstanceId(props.instanceId);

  return (
    <Page title={addon()?.manifest.name ?? t("stremio.addonDetail")} onBack={() => nav.pop()}>
      <If
        when={addon()}
        else={
          <Centered>
            <Empty icon="alert" title={t("stremio.notFound")} />
          </Centered>
        }
      >
        {(current) => <AddonDetailBody instanceId={current().instanceId} />}
      </If>
    </Page>
  );
}

function AddonDetailBody(props: { instanceId: string }) {
  const addon = () => addonByInstanceId(props.instanceId);
  const logoFailed = signal(false);
  const refreshing = signal(false);
  const savingConfig = signal(false);
  const status = signal<Status | null>(null);
  const configError = signal<string | null>(null);
  const sig = pageSignal();

  let activeToken: string | null = null;
  const cancelActive = () => {
    if (activeToken) {
      Stremio.cancel(activeToken);
      activeToken = null;
    }
  };
  sig.addEventListener("abort", cancelActive, { once: true });

  const pinnedMap = computed(() => new Map(pinnedStremioCatalogs().map((item) => [item.key, item])));
  const browsableCatalogs = computed<StremioCatalogSpec[]>(() => {
    const current = addon();
    if (!current) return [];
    const out: StremioCatalogSpec[] = [];
    const seen = new Set<string>();
    for (const spec of current.manifest.catalogs) {
      if (!isBrowsableCatalog(spec)) continue;
      const key = pinnedCatalogKey(current.instanceId, spec.type, spec.id);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(spec);
    }
    return out;
  });

  const browsableCatalogEntries = computed<StremioCatalogLabelEntry[]>(() => {
    const current = addon();
    if (!current) return [];
    return browsableCatalogs().map((spec) => ({
      title: spec.name?.trim() || spec.id,
      type: spec.type,
      catalogId: spec.id,
      instanceId: current.instanceId,
      addonName: current.manifest.name,
    }));
  });

  const openConfigureInApp = () => {
    const current = addon();
    if (!current?.configureUrl) return;
    nav.push({
      name: "stremio-configure",
      url: current.configureUrl,
      instanceId: current.instanceId,
      title: current.manifest.name,
    });
  };

  const openConfigureInBrowser = async () => {
    const current = addon();
    if (!current?.configureUrl) return;
    status.set(null);
    try {
      const res = await openUrl(current.configureUrl);
      if (!sig.aborted && !res.opened) {
        status.set({ ok: false, text: t("stremio.externalFailed") });
      }
    } catch (err) {
      if (!sig.aborted) {
        status.set({ ok: false, text: errorMessage(err) });
      }
    }
  };

  const refresh = async () => {
    const current = addon();
    if (!current || refreshing() || savingConfig()) return;
    cancelActive();
    const token = `stremio-refresh-${nextDetailTicket++}`;
    activeToken = token;
    refreshing.set(true);
    status.set(null);
    try {
      const updated = await refreshStremioAddon(current.instanceId, token);
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      logoFailed.set(false);
      syncPinnedCatalogsForAddon(updated, false);
      status.set({ ok: true, text: t("stremio.updated") });
    } catch (err) {
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      status.set({ ok: false, text: t("stremio.updateFailed", { reason: errorMessage(err) }) });
    } finally {
      if (!sig.aborted && activeToken === null) refreshing.set(false);
    }
  };

  const saveNativeConfig = async (configuredUrl: string) => {
    const current = addon();
    if (!current || savingConfig() || refreshing()) return;
    cancelActive();
    const token = `stremio-config-${nextDetailTicket++}`;
    activeToken = token;
    savingConfig.set(true);
    configError.set(null);
    status.set(null);
    try {
      const updated = await updateStremioAddon(current.instanceId, configuredUrl, { token });
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      syncPinnedCatalogsForAddon(updated, false);
      status.set({ ok: true, text: t("stremio.saved") });
    } catch (err) {
      if (sig.aborted || activeToken !== token) return;
      activeToken = null;
      configError.set(t("stremio.updateFailed", { reason: errorMessage(err) }));
    } finally {
      if (!sig.aborted && activeToken === null) savingConfig.set(false);
    }
  };

  const toggleCatalogPin = (current: StremioAddonInstance, spec: StremioCatalogSpec, enabled: boolean) => {
    const key = pinnedCatalogKey(current.instanceId, spec.type, spec.id);
    if (!pinnedMap().has(key)) {
      syncPinnedCatalogsForAddon(current, false);
    }
    togglePinnedStremioCatalog(key, enabled);
  };

  const remove = async () => {
    const current = addon();
    if (!current) return;
    const ok = await confirm({
      title: t("stremio.removeConfirm", { name: current.manifest.name }),
      confirmLabel: t("stremio.remove"),
      destructive: true,
    });
    if (!ok || sig.aborted) return;
    removePinnedCatalogsForAddon(current.instanceId);
    removeStremioAddon(current.instanceId);
    nav.pop();
  };

  return (
    <If when={addon()}>
      {(current) => {
        const manifest = () => current().manifest;
        const redacted = () => current().redactedUrl;
        const resources = () => resourceKeysOf(manifest());
        const needsSetup = () => manifest().behaviorHints.configurationRequired;
        const configured = () => !needsSetup() && redacted().includes("[redacted]");

        return (
          <PageBody keyboardDismiss>
            <Card padded class="gap-4">
              <View class="flex-row items-center gap-3">
                <If
                  when={manifest().logo && !logoFailed()}
                  else={
                    <IconTile
                      icon={addonFallbackIcon(manifest())}
                      color={current().enabled && !needsSetup() ? "indigo" : "gray"}
                    />
                  }
                >
                  <Artwork
                    src={manifest().logo}
                    fit="contain"
                    onError={() => logoFailed.set(true)}
                    class="size-11 rounded-[10px] bg-secondary"
                  />
                </If>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-[22px] font-bold text-foreground line-clamp-1">
                    {manifest().name}
                  </Text>
                  <View class="flex-row flex-wrap items-center gap-2">
                    <Text class="text-[13px] text-muted-foreground" style={TABULAR}>
                      {t("stremio.versionValue", { version: manifest().version })}
                    </Text>
                    <Text class="text-[13px] text-muted-foreground">{hostOf(redacted())}</Text>
                  </View>
                </View>
              </View>

              <View class="flex-row flex-wrap items-center gap-1.5">
                <Each of={resources()} key={(r) => r}>
                  {(res) => <Badge label={resourceLabel(res())} variant="neutral" />}
                </Each>
                <If when={needsSetup()}>
                  <Badge label={t("stremio.needsSetup")} variant="warning" />
                </If>
                <If when={configured()}>
                  <Badge label={t("stremio.configured")} variant="highlight" />
                </If>
                <If when={manifest().behaviorHints.p2p}>
                  <Badge label={t("stremio.p2pBadge")} variant="warning" />
                </If>
                <If when={manifest().behaviorHints.adult}>
                  <Badge label={t("stremio.adultBadge")} variant="danger" />
                </If>
              </View>

              <View class="gap-1 rounded-(--radius) bg-secondary px-3 py-2">
                <Text class="text-[12px] text-muted-foreground">{t("stremio.url")}</Text>
                <Text class="text-[13px] text-foreground line-clamp-2">{redacted()}</Text>
              </View>
            </Card>

            <ListSection>
              <ListItem
                title={current().enabled ? t("stremio.enabled") : t("stremio.disabled")}
                trailing={
                  <Toggle
                    checked={current().enabled}
                    onChange={(on) => toggleStremioAddon(current().instanceId, on)}
                    label={t("common.enable_label", { name: manifest().name })}
                  />
                }
              />
            </ListSection>

            <View class="gap-3">
              <If when={current().configureUrl}>
                <View class="flex-row gap-3">
                  <Button
                    label={t("stremio.configure")}
                    icon="gear"
                    variant={needsSetup() ? "primary" : "secondary"}
                    size="lg"
                    class="flex-1"
                    disabled={refreshing() || savingConfig()}
                    onPress={openConfigureInApp}
                  />
                  <Button
                    label={t("stremio.openInBrowser")}
                    icon="globe"
                    variant="secondary"
                    size="lg"
                    class="flex-1"
                    disabled={refreshing() || savingConfig()}
                    onPress={() => void openConfigureInBrowser()}
                  />
                </View>
              </If>

              <Button
                label={t("stremio.refresh")}
                busyLabel={t("stremio.updating")}
                accessibilityLabel={t("stremio.refresh")}
                icon="refresh"
                variant="secondary"
                size="lg"
                busy={refreshing()}
                disabled={savingConfig()}
                class="self-stretch"
                onPress={() => void refresh()}
              />

              <If when={status()}>
                {(s) => (
                  <Text
                    class="px-1 text-[14px]"
                    classList={{ "text-success": s().ok, "text-destructive": !s().ok }}
                  >
                    {s().text}
                  </Text>
                )}
              </If>
            </View>

            <If when={manifest().config.length > 0}>
              <View class="gap-2">
                <Text role="header" class="px-1 text-[15px] text-muted-foreground">
                  {t("stremio.configuration")}
                </Text>
                <StremioConfigForm
                  manifestUrl={current().transportUrl}
                  fields={manifest().config}
                  busy={savingConfig()}
                  error={configError()}
                  onSubmit={saveNativeConfig}
                />
              </View>
            </If>

            <If when={browsableCatalogs().length > 0}>
              <ListSection title={t("stremio.catalogsPinned")}>
                <DividedList
                  each={browsableCatalogs()}
                  key={(spec) => pinnedCatalogKey(current().instanceId, spec.type, spec.id)}
                >
                  {(spec) => {
                    const key = () => pinnedCatalogKey(current().instanceId, spec().type, spec().id);
                    const catalogTitle = () =>
                      formatStremioCatalogTitle(
                        {
                          title: spec().name?.trim() || spec().id,
                          type: spec().type,
                          catalogId: spec().id,
                          instanceId: current().instanceId,
                          addonName: manifest().name,
                        },
                        browsableCatalogEntries(),
                        { includeType: true },
                      );
                    const checked = () => pinnedMap().get(key())?.enabled ?? false;
                    return (
                      <ListItem
                        title={catalogTitle()}
                        trailing={
                          <Toggle
                            checked={checked()}
                            onChange={(on) => toggleCatalogPin(current(), spec(), on)}
                            label={catalogTitle()}
                          />
                        }
                      />
                    );
                  }}
                </DividedList>
              </ListSection>
            </If>

            <Button
              label={t("stremio.remove")}
              icon="trash"
              variant="danger"
              size="lg"
              class="self-stretch"
              onPress={() => void remove()}
            />
          </PageBody>
        );
      }}
    </If>
  );
}
