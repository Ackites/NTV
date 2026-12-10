// Stremio addons management page: multi-instance addon list with status/resource badges, enable switches,
// priority reordering (up/down buttons + long-press menu), directory access, and one-tap preset installers.
import { signal, Text, View } from "nsh";
import { Stremio, type StremioManifest } from "ntv-native";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { type Move, moved, moveLabel, movesAt } from "../lib/order";
import { nav } from "../nav";
import {
  addonByTransportUrl,
  installStremioAddon,
  reorderStremioAddons,
  STREMIO_PRESET_ADDONS,
  type StremioAddonInstance,
  type StremioPresetAddon,
  stremioAddons,
  toggleStremioAddon,
} from "../store/stremio";
import { syncPinnedCatalogsForAddon } from "../store/stremio-catalogs";
import {
  Artwork,
  Badge,
  Button,
  DividedList,
  Empty,
  HoldMenu,
  IconButton,
  type IconName,
  IconTile,
  ListItem,
  ListSection,
  Page,
  PageBody,
  pageSignal,
  Pressable,
  TABULAR,
  Toggle,
} from "../ui";

const RESOURCE_ORDER = ["catalog", "meta", "stream", "subtitles", "addon_catalog"] as const;

type ResourceKey = (typeof RESOURCE_ORDER)[number];

/** Extracts unique normalized resource keys from a Stremio manifest in canonical display order. */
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

function isConfiguredInstance(addon: StremioAddonInstance): boolean {
  return addon.redactedUrl.includes("[redacted]");
}

let nextPresetTicket = 1;

export function StremioAddons() {
  const addons = () => stremioAddons();
  const installingPreset = signal<string | null>(null);
  const presetErrors = signal<Record<string, string>>({});
  const sig = pageSignal();
  let activePresetToken: string | null = null;
  const cancelPreset = () => {
    if (activePresetToken) {
      Stremio.cancel(activePresetToken);
      activePresetToken = null;
    }
  };
  sig.addEventListener("abort", cancelPreset, { once: true });

  const moveInstance = (index: number, move: Move) => {
    const ids = addons().map((a) => a.instanceId);
    const nextIds = moved(ids, index, move);
    reorderStremioAddons(nextIds);
  };

  const installPreset = async (preset: StremioPresetAddon) => {
    if (installingPreset() !== null) return;
    cancelPreset();
    const token = `stremio-preset-${nextPresetTicket++}`;
    activePresetToken = token;
    installingPreset.set(preset.id);
    presetErrors.update((prev) => {
      if (!prev[preset.id]) return prev;
      const next = { ...prev };
      delete next[preset.id];
      return next;
    });
    try {
      const installed = await installStremioAddon(preset.url, { token });
      if (sig.aborted || activePresetToken !== token) return;
      activePresetToken = null;
      if (installed.manifest.catalogs.length > 0) {
        syncPinnedCatalogsForAddon(installed, true);
      }
    } catch (err) {
      if (sig.aborted || activePresetToken !== token) return;
      activePresetToken = null;
      presetErrors.update((prev) => ({
        ...prev,
        [preset.id]: t("stremio.installFailed", { reason: errorMessage(err) }),
      }));
    } finally {
      if (!sig.aborted && activePresetToken === null) installingPreset.set(null);
    }
  };

  return (
    <Page
      title={t("stremio.addons")}
      onBack={() => nav.pop()}
      actions={
        <>
          <IconButton
            icon="grid"
            variant="glass"
            label={t("stremio.addonDirectory")}
            onPress={() => nav.push({ name: "stremio-addon-catalog" })}
          />
          <IconButton
            icon="plus"
            variant="glass"
            label={t("stremio.installTitle")}
            onPress={() => nav.push({ name: "stremio-install" })}
          />
        </>
      }
    >
      <PageBody>
        <If
          when={addons().length > 0}
          else={
            <Empty icon="grid" title={t("stremio.noAddons")}>
              <Button
                label={t("stremio.install")}
                icon="plus"
                onPress={() => nav.push({ name: "stremio-install" })}
              />
            </Empty>
          }
        >
          <ListSection title={tn("stremio.addonCount", addons().length)}>
            <DividedList each={addons()} key={(a) => a.instanceId} inset>
              {(addon, index) => (
                <AddonListRow
                  addon={addon()}
                  index={index()}
                  total={addons().length}
                  onMove={(move) => moveInstance(index(), move)}
                />
              )}
            </DividedList>
          </ListSection>
        </If>

        <ListSection title={t("stremio.presets")}>
          <DividedList each={STREMIO_PRESET_ADDONS} key={(p) => p.id} inset>
            {(preset) => {
              const installed = () => addonByTransportUrl(preset().url);
              const err = () => presetErrors()[preset().id] ?? null;
              return (
                <ListItem
                  title={preset().name}
                  subtitle={err() ?? hostOf(preset().url)}
                  leading={
                    <IconTile
                      icon={preset().id.includes("subtitles") ? "list" : "film"}
                      color={installed() ? "green" : "blue"}
                    />
                  }
                  trailing={
                    <If
                      when={installed()}
                      else={
                        <Button
                          label={t("stremio.install")}
                          busyLabel={t("stremio.installing")}
                          accessibilityLabel={`${t("stremio.install")} ${preset().name}`}
                          size="sm"
                          variant="secondary"
                          busy={installingPreset() === preset().id}
                          disabled={installingPreset() !== null && installingPreset() !== preset().id}
                          onPress={() => void installPreset(preset())}
                        />
                      }
                    >
                      <Badge label={t("stremio.installed")} variant="highlight" />
                    </If>
                  }
                  onPress={() => {
                    const existing = installed();
                    if (existing) nav.push({ name: "stremio-addon", instanceId: existing.instanceId });
                    else nav.push({ name: "stremio-install", url: preset().url });
                  }}
                  chevron={false}
                />
              );
            }}
          </DividedList>
        </ListSection>
      </PageBody>
    </Page>
  );
}

function AddonListRow(props: {
  addon: StremioAddonInstance;
  index: number;
  total: number;
  onMove: (move: Move) => void;
}) {
  const logoFailed = signal(false);
  const manifest = () => props.addon.manifest;
  const resources = () => resourceKeysOf(manifest());
  const needsSetup = () => manifest().behaviorHints.configurationRequired;
  const configured = () => !needsSetup() && isConfiguredInstance(props.addon);
  const canReorder = () => props.total > 1;
  const menuActions = () =>
    movesAt(props.index, props.total).map((move) => ({ id: move, label: moveLabel(move) }));

  return (
    <HoldMenu actions={menuActions()} onSelect={(id) => props.onMove(id as Move)}>
      <View class="min-h-[60px] flex-row items-center gap-2 px-4 py-3">
        <Pressable
          accessibilityLabel={manifest().name}
          onPress={() => nav.push({ name: "stremio-addon", instanceId: props.addon.instanceId })}
          class="min-w-0 flex-1 flex-row items-center gap-3"
        >
          <If
            when={manifest().logo && !logoFailed()}
            else={
              <IconTile
                icon={addonFallbackIcon(manifest())}
                color={props.addon.enabled && !needsSetup() ? "indigo" : "gray"}
              />
            }
          >
            <Artwork
              src={manifest().logo}
              fit="contain"
              onError={() => logoFailed.set(true)}
              class="size-7 rounded-[7px] bg-secondary"
            />
          </If>

          <View class="min-w-0 flex-1 gap-1">
            <View class="flex-row items-center gap-2">
              <Text class="shrink text-[17px] text-foreground line-clamp-1">{manifest().name}</Text>
              <Text class="text-[12px] text-muted-foreground" style={TABULAR}>
                {t("stremio.versionValue", { version: manifest().version })}
              </Text>
            </View>

            <View class="flex-row flex-wrap items-center gap-1">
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
          </View>
        </Pressable>

        <View class="flex-row items-center gap-1">
          <If when={canReorder()}>
            <View style={{ transform: [{ rotate: "180deg" }] }}>
              <IconButton
                icon="chevron-down"
                size="sm"
                variant="ghost"
                label={`${t("stremio.moveUp")} ${manifest().name}`}
                disabled={props.index === 0}
                onPress={() => props.onMove("up")}
              />
            </View>
            <IconButton
              icon="chevron-down"
              size="sm"
              variant="ghost"
              label={`${t("stremio.moveDown")} ${manifest().name}`}
              disabled={props.index >= props.total - 1}
              onPress={() => props.onMove("down")}
            />
          </If>
          <Toggle
            checked={props.addon.enabled}
            onChange={(checked) => toggleStremioAddon(props.addon.instanceId, checked)}
            label={t("common.enable_label", { name: manifest().name })}
          />
        </View>
      </View>
    </HoldMenu>
  );
}
